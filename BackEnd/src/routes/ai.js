import { Router } from 'express';
import { z } from 'zod';
import { USER, isId, nextSeq, populate, prisma } from '../db.js';
import { assertActiveSession, requireAuth } from '../middleware/auth.js';
import { assertManage, assertWrite, middlewareProject, projectAccess } from '../middleware/access.js';
import { logActivityIn } from '../services/activity.js';
import { withWorkspaceLock } from '../services/membership.js';
import { runAi, usageToday } from '../services/ai/gateway.js';
import { normalizePlanBudget, assertPersonalPlanBudget } from '../services/ai/plan-budget.js';
import { annotateConversation, collectSources, reportSourceRevision, sourceFingerprint } from '../services/ai/qa.js';
import { createAiDraft, loadDraft, plainJson, projectMembers } from '../services/ai/drafts.js';
import { buildReportData } from '../services/ai/report.js';
import { reportPeriod } from '../services/ai/report-period.js';
import { notify } from '../services/notify.js';
import { emitProject } from '../services/realtime.js';
import { badRequest, conflict, notFound, parse } from '../utils/http.js';
import { sha256 } from '../utils/security.js';
import { isDateInput, parseDate } from '../utils/dates.js';

const router = Router();
router.use(requireAuth);

router.get('/projects/:projectId/ai/usage', middlewareProject(), async (req, res) => {
  const ws = await prisma.workspace.findUnique({ where: { id: req.pa.project.workspace }, select: { id: true, ai: true } });
  res.json({ used: await usageToday(ws.id), limit: ws.ai.dailyLimit, enabled: ws.ai.enabled, features: ws.ai.features });
});

// ===================== LẬP KẾ HOẠCH =====================
/** Bản nháp của chính người dùng (người khác nhận 404) */
async function ownDraft(req, db = prisma) {
  const draft = isId(req.params.id) ? await db.aiDraft.findUnique({ where: { id: req.params.id } }) : null;
  if (!draft || draft.user !== req.user.id) throw notFound('Không tìm thấy bản nháp');
  return draft;
}

router.get('/projects/:projectId/ai/drafts', middlewareProject(), async (req, res) => {
  const type = req.query.type === 'meeting' ? 'meeting' : 'plan';
  const drafts = await prisma.aiDraft.findMany({ where: { project: req.pa.project.id, user: req.user.id, type }, orderBy: { createdAt: 'desc' }, take: 10 });
  res.json({ drafts: drafts.map((d) => ({ id: d.id, title: d.title, status: d.status, createdAt: d.createdAt, count: d.items.length, agent: d.input?.agent || null })) });
});

router.get('/ai/drafts/:id', async (req, res) => {
  const draft = await ownDraft(req);
  await projectAccess(req.user.id, draft.project);
  res.json({ draft: await loadDraft(draft.id) });
});

const createDraft = (req, type, title, input, items) =>
  createAiDraft({ project: req.pa.project, user: req.user, type, title, input, items, guard: (tx) => assertActiveSession(req, tx, true) });

router.post('/projects/:projectId/ai/plan', middlewareProject(), async (req, res) => {
  assertManage(req.pa);
  const body = normalizePlanBudget(parse(
    z.object({
      goal: z.string().trim().min(5, 'Mục tiêu quá ngắn').max(2000),
      deadline: z.string().nullable().optional(),
      people: z.number().int().min(1).max(50).nullable().optional(),
      maxHours: z.number().min(1).max(5000).nullable().optional(),
      hoursPerPerson: z.number().min(1).max(5000).nullable().optional(),
    }),
    req.body,
  ));
  if (body.deadline && !isDateInput(body.deadline)) throw badRequest('Hạn hoàn thành không hợp lệ');
  const deadline = body.deadline ? parseDate(body.deadline, req.user.timezone, true) : null;
  if (deadline && deadline.getTime() < Date.now()) throw badRequest('Hạn hoàn thành kế hoạch đã qua');
  const members = await projectMembers(req.pa.project);
  const out = await runAi({
    workspaceId: req.pa.project.workspace,
    userId: req.user.id,
    feature: 'planner',
    payload: { goal: body.goal, deadline: deadline?.toISOString() ?? null, people: body.people ?? null, maxHours: body.maxHours ?? null, hoursPerPerson: body.hoursPerPerson ?? null, members, timezone: req.user.timezone },
  });
  const draft = await createDraft(req, 'plan', body.goal.slice(0, 120), { ...body, deadline: deadline?.toISOString() ?? null, timezone: req.user.timezone }, out.items);
  res.status(201).json({ draft, meta: out._meta });
});

const itemPatch = z.object({
  key: z.string().min(1).max(100),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  estimateHours: z.number().min(0).max(1000).nullable().optional(),
  priority: z.enum(['low', 'medium', 'high']).optional(),
  assignee: z.uuid().nullable().optional(),
  dueDate: z
    .string()
    .refine((s) => !s || isDateInput(s), 'Ngày không hợp lệ; thời điểm phải có múi giờ')
    .nullable()
    .optional(),
  selected: z.boolean().optional(),
}).strict();

const planFields = {
  description: z.string().trim().min(1, 'Mỗi việc trong kế hoạch cần mô tả').max(2000),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(300)).min(1, 'Mỗi việc trong kế hoạch cần ít nhất một tiêu chí nghiệm thu').max(20),
  estimateHours: z.number().positive('Giờ ước lượng của mỗi việc trong kế hoạch phải lớn hơn 0').max(1000),
};
const planItemPatch = itemPatch.extend(z.object(planFields).partial().shape);
const approvalItem = itemPatch.omit({ key: true }).required({ title: true }).passthrough();
const planApprovalItem = approvalItem.extend(planFields);

const draftVersion = z.number().int().min(1);
const checkDraftVersion = (draft, version) => {
  if (draft.version !== version) throw conflict('Bản nháp đã thay đổi ở phiên khác. Hãy tải bản mới trước khi tiếp tục.', { code: 'AI_DRAFT_CHANGED', version: draft.version });
};

router.patch('/ai/drafts/:id', async (req, res) => {
  const initial = await ownDraft(req);
  const updated = await withWorkspaceLock(initial.workspace, async (tx) => {
    await assertActiveSession(req, tx, true);
    const draft = await ownDraft(req, tx);
    const access = await projectAccess(req.user.id, draft.project, tx);
    assertManage(access);
    const patchSchema = draft.type === 'plan' ? planItemPatch : itemPatch;
    const body = parse(z.object({ version: draftVersion, items: z.array(patchSchema).max(20).optional(), removeKeys: z.array(z.string().min(1).max(100)).max(20).optional() }).strict(), req.body);
    if (draft.status !== 'draft') throw badRequest('Bản nháp đã được duyệt hoặc hủy');
    checkDraftVersion(draft, body.version);
    const keys = (body.items || []).map((p) => p.key);
    if (new Set(keys).size !== keys.length) throw badRequest('Không được sửa cùng một mục nháp nhiều lần trong một yêu cầu');
    if ([...keys, ...(body.removeKeys || [])].some((key) => !draft.items.some((it) => it.key === key))) throw badRequest('Mục nháp không tồn tại');
    let items = draft.items;
    for (const p of body.items || []) {
      const it = items.find((x) => x.key === p.key);
      if (p.assignee && !access.project.members.includes(p.assignee)) throw badRequest('Người nhận phải là thành viên dự án');
      if (p.assignee) {
        const member = await tx.membership.findUnique({ where: { workspace_user: { workspace: initial.workspace, user: p.assignee } } });
        const projectMember = await tx.projectMember.findUnique({ where: { project_user: { project: draft.project, user: p.assignee } } });
        if (!member || member.role === 'viewer' || !projectMember || projectMember.role === 'viewer') throw badRequest('Người nhận phải có quyền làm việc trong dự án');
      }
      Object.assign(it, {
        ...p,
        dueDate: p.dueDate === undefined ? it.dueDate : p.dueDate ? parseDate(p.dueDate, req.user.timezone, true).toISOString() : null,
        assignee: p.assignee === undefined ? it.assignee : p.assignee || null,
      });
    }
    if (body.removeKeys) items = items.filter((x) => !body.removeKeys.includes(x.key));
    // Return this write's snapshot. A later writer must not supply the version for the editor's next save.
    const saved = await tx.aiDraft.update({ where: { id: draft.id }, data: { items, version: { increment: 1 } } });
    return populate(saved, 'items.assignee', 'user', USER, tx);
  });
  res.json({ draft: updated });
});

router.post('/ai/drafts/:id/discard', async (req, res) => {
  const initial = await ownDraft(req);
  await withWorkspaceLock(initial.workspace, async (tx) => {
    await assertActiveSession(req, tx, true);
    const draft = await ownDraft(req, tx);
    assertManage(await projectAccess(req.user.id, draft.project, tx));
    const { version } = parse(z.object({ version: draftVersion }).strict(), req.body);
    if (draft.status === 'approved') throw badRequest('Bản nháp đã được duyệt');
    if (draft.status === 'draft') {
      checkDraftVersion(draft, version);
      await tx.aiDraft.update({ where: { id: draft.id }, data: { status: 'discarded', version: { increment: 1 } } });
    }
  });
  res.json({ ok: true });
});

/**
 * Duyệt bản nháp => tạo công việc thật. Idempotent: mỗi item có aiDraftItem duy nhất
 * (UNIQUE project + aiDraftItem), bấm duyệt nhiều lần hoặc song song không tạo trùng.
 */
router.post('/ai/drafts/:id/approve', async (req, res) => {
  const initial = await ownDraft(req);
  const { project, created, newTasks } = await withWorkspaceLock(initial.workspace, async (tx) => {
    await assertActiveSession(req, tx, true);
    const draft = await ownDraft(req, tx);
    const access = await projectAccess(req.user.id, draft.project, tx);
    assertManage(access);
    const { version } = parse(z.object({ version: draftVersion }).strict(), req.body);
    if (draft.status === 'discarded') throw badRequest('Bản nháp đã bị hủy');
    if (draft.status === 'draft') {
      checkDraftVersion(draft, version);
      const selected = draft.items.filter((x) => x.selected);
      if (!selected.length) throw badRequest('Chọn ít nhất một công việc để duyệt');
      const schema = draft.type === 'plan' ? planApprovalItem : approvalItem;
      for (const item of selected) parse(schema, item);
      if (draft.type === 'meeting') {
        if (draft.input.sourceHash && sha256(draft.input.text) !== draft.input.sourceHash) throw conflict('Biên bản gốc đã thay đổi');
        for (const item of selected) {
          const { start, end } = item.sourceSpan || {};
          const valid = item.sourceSpan ? draft.input.text.slice(start, end) === item.excerpt : draft.input.text.includes(item.excerpt);
          if (!item.excerpt || !valid) throw badRequest('Trích đoạn không khớp biên bản gốc');
        }
      }
      if (draft.type === 'plan') {
        const total = selected.reduce((sum, it) => sum + (it.estimateHours ?? 0), 0);
        if (draft.input?.maxHours != null && total > draft.input.maxHours + 1e-9) throw badRequest(`Tổng giờ đã chọn vượt giới hạn ${draft.input.maxHours} giờ của kế hoạch`);
        const limit = draft.input?.deadline ? parseDate(draft.input.deadline, draft.input.timezone || req.user.timezone, true) : null;
        if (limit && selected.some((it) => it.dueDate && parseDate(it.dueDate, req.user.timezone, true) > limit))
          throw badRequest('Có công việc vượt hạn hoàn thành kế hoạch; hãy sửa hạn trước khi duyệt');
      }
    }
    const project = access.project;
    const created = [];
    const newTasks = [];
    const members = await tx.membership.findMany({ where: { workspace: project.workspace, user: { in: project.members }, role: { not: 'viewer' } }, select: { user: true } });
    const projectMembers = await tx.projectMember.findMany({ where: { project: project.id, role: { not: 'viewer' } }, select: { user: true } });
    const activeUsers = await tx.user.findMany({ where: { id: { in: project.members }, isLocked: false }, select: { id: true } });
    const eligible = new Set(projectMembers.map((m) => m.user).filter((id) => members.some((m) => m.user === id) && activeUsers.some((u) => u.id === id)));
    if (draft.status === 'draft' && draft.type === 'plan') assertPersonalPlanBudget(draft.input, draft.items.filter((it) => it.selected), eligible);
    if (draft.status === 'draft' && draft.type === 'plan' && draft.input?.people != null) {
      const recipients = new Set(draft.items.filter((it) => it.selected && eligible.has(it.assignee)).map((it) => it.assignee));
      if (recipients.size > draft.input.people) throw badRequest(`Số người nhận đã chọn vượt giới hạn ${draft.input.people} người của kế hoạch`);
    }
    const findCreated = async (aiDraftItem) => (await tx.task.findUnique({ where: { project_aiDraftItem: { project: project.id, aiDraftItem } }, select: { id: true } }))?.id;
    for (const it of draft.items.filter((x) => x.selected)) {
      if (it.createdTask) {
        created.push(it.createdTask);
        continue;
      }
      const aiDraftItem = `${draft.id}:${it.key}`;
      const existing = await findCreated(aiDraftItem);
      if (existing) {
        it.createdTask = existing;
        created.push(existing);
        continue;
      }
      const number = await nextSeq(`task:${project.id}`, tx);
      const task = await tx.task.create({
        data: {
          workspace: project.workspace,
          project: project.id,
          number,
          key: `${project.keyPrefix}-${number}`,
          title: it.title,
          description: [it.description, it.excerpt ? `Trích biên bản: “${it.excerpt}”` : ''].filter(Boolean).join('\n\n'),
          acceptanceCriteria: (it.acceptanceCriteria || []).join('\n'),
          estimateHours: it.estimateHours ?? null,
          remainingHours: it.estimateHours ?? null,
          priority: it.priority || 'medium',
          assignee: eligible.has(it.assignee) ? it.assignee : null,
          dueDate: it.dueDate ? parseDate(it.dueDate, req.user.timezone, true) : null,
          creator: req.user.id,
          sprint: project.sprint?.name || '',
          order: Date.now() + created.length,
          source: draft.type === 'meeting' ? 'ai_meeting' : 'ai_planner',
          aiDraftItem,
        },
      });
      it.createdTask = task.id;
      created.push(task.id);
      newTasks.push(task);
      await logActivityIn(tx, {
        workspace: task.workspace,
        project: task.project,
        actor: req.user.id,
        action: 'Tạo công việc từ AI',
        entityType: 'task',
        entityId: task.id,
        entityLabel: `${task.key} ${task.title}`,
      });
    }
    const first = draft.status !== 'approved';
    if (first) await tx.aiDraft.update({ where: { id: draft.id }, data: { items: draft.items, status: 'approved', approvedAt: new Date(), version: { increment: 1 } } });
    if (first) {
      await logActivityIn(tx, {
        workspace: project.workspace,
        project: project.id,
        actor: req.user.id,
        action: draft.type === 'meeting' ? 'Tạo việc từ biên bản họp' : 'Duyệt kế hoạch AI',
        entityType: 'ai',
        entityId: draft.id,
        entityLabel: draft.title,
        after: `${created.length} công việc`,
      });
    }
    return { project, created, newTasks };
  });
  for (const task of newTasks) {
    if (task.assignee)
      await notify({
        user: task.assignee,
        actor: req.user.id,
        type: 'assigned',
        workspace: task.workspace,
        project: task.project,
        task: task.id,
        text: `${req.user.name} đã giao cho bạn ${task.key} ${task.title}`,
        dedupeKey: `assigned:${task.id}:${task.assignee}`,
      });
  }
  emitProject(project.id, 'board:refresh', {});
  const tasks = await prisma.task.findMany({ where: { deletedAt: null, id: { in: created } }, select: { id: true, key: true, title: true, status: true, assignee: true } });
  res.json({ ok: true, created: tasks, draft: await loadDraft(initial.id) });
});

// ===================== GHI CHÚ HỌP =====================
router.post('/projects/:projectId/ai/meeting', middlewareProject(), async (req, res) => {
  assertManage(req.pa);
  const body = parse(z.object({ title: z.string().trim().min(1, 'Nhập tên cuộc họp').max(200), text: z.string().trim().min(10, 'Biên bản quá ngắn').max(30000) }), req.body);
  const members = await projectMembers(req.pa.project);
  const out = await runAi({ workspaceId: req.pa.project.workspace, userId: req.user.id, feature: 'meeting', payload: { text: body.text, members, timezone: req.user.timezone } });
  const draft = await createDraft(req, 'meeting', body.title, body, out.items);
  res.status(201).json({ draft, meta: out._meta });
});

// ===================== BÁO CÁO TIẾN ĐỘ =====================
async function loadReport(report) {
  if (report.periodConvention === 'exclusive-end') {
    report.period_start = report.from;
    report.period_end = report.to;
  }
  const revision = await reportSourceRevision(report.project);
  report.sourceState = !report.sourceRevision ? 'unknown' : report.sourceRevision === revision ? 'current' : 'changed';
  const expectedSources = report.sourceTasks.length;
  const select = { key: true, title: true, status: true };
  await Promise.all([
    populate(report, 'sections.refs', 'task', select),
    populate(report, 'sourceTasks', 'task', select),
    populate(report, 'user', 'user', USER),
  ]);
  report.missingSources = expectedSources - report.sourceTasks.length;
  return report;
}

router.get('/projects/:projectId/ai/reports', middlewareProject(), async (req, res) => {
  const reports = await prisma.aiReport.findMany({
    where: { project: req.pa.project.id, OR: [{ user: req.user.id }, { status: 'shared' }] },
    omit: { sections: true },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  await Promise.all([
    populate(reports, 'user', 'user', USER),
    populate(reports, 'sourceTasks', 'task', { id: true }),
  ]);
  for (const report of reports) report.sourceTasks = report.sourceTasks.map((task) => task.id);
  res.json({ reports });
});

router.get('/ai/reports/:id', async (req, res) => {
  const report = isId(req.params.id) ? await prisma.aiReport.findUnique({ where: { id: req.params.id } }) : null;
  if (!report) throw notFound('Không tìm thấy báo cáo');
  await projectAccess(req.user.id, report.project);
  if (report.status !== 'shared' && report.user !== req.user.id) throw notFound('Không tìm thấy báo cáo');
  res.json({ report: await loadReport(report) });
});

router.post('/projects/:projectId/ai/reports', middlewareProject(), async (req, res) => {
  assertManage(req.pa);
  const template = z.enum(['week', 'sprint', 'lecturer']).default('week');
  const body = parse(z.union([
    z.object({ period_start: z.string(), period_end: z.string(), template }).strict(),
    z.object({ from: z.string(), to: z.string(), template }).strict(),
  ]), req.body);
  const project = req.pa.project;
  const period = reportPeriod(body, project.timezone);
  const { from, to, timezone } = period;
  const revision = await reportSourceRevision(project.id);
  const data = await buildReportData(project.id, from, to, project);
  // AIService chỉ viết tóm tắt & đề xuất từ số liệu đã tính sẵn bằng truy vấn DB
  const narrative = await runAi({
    workspaceId: project.workspace,
    userId: req.user.id,
    feature: 'report',
    payload: {
      project: { name: project.name },
      data: { stats: data.stats, sections: data.sections.map(({ title, body }) => ({ title, body })), risks: data.risks.map(({ title, type }) => ({ title, type })) },
      from: from.toISOString(),
      to: to.toISOString(),
    },
  });
  const tpl = { week: 'Báo cáo tiến độ tuần', sprint: 'Báo cáo Sprint', lecturer: 'Báo cáo cho giảng viên' }[body.template];
  const fmt = (d) => d.toLocaleDateString('vi-VN', { timeZone: timezone, day: '2-digit', month: '2-digit' });
  const report = await withWorkspaceLock(project.workspace, async (tx) => {
    await assertActiveSession(req, tx, true);
    const currentAccess = await projectAccess(req.user.id, project.id, tx);
    assertManage(currentAccess);
    if (currentAccess.project.timezone !== timezone) throw conflict('Múi giờ dự án đã thay đổi. Vui lòng tạo lại báo cáo.', { code: 'AI_SOURCES_CHANGED' });
    if ((await reportSourceRevision(project.id)) !== revision) throw conflict('Nguồn dự án đã thay đổi trong lúc tạo báo cáo. Vui lòng tạo lại.', { code: 'AI_SOURCES_CHANGED' });
    return tx.aiReport.create({
      data: {
        workspace: project.workspace,
        project: project.id,
        user: req.user.id,
        title: `${tpl} ${fmt(from)}–${fmt(new Date(to.getTime() - 1))} – ${project.name}`,
        template: body.template,
        ...period,
        sourceRevision: revision,
        generatedAt: data.generatedAt,
        stats: data.stats,
        sections: [
          { key: 'summary', title: 'Tóm tắt', body: data.summary, refs: data.sourceTasks, aiSuggested: false },
          ...data.sections,
          { key: 'suggestions', title: 'Đề xuất', body: narrative.suggestions, refs: data.risks.flatMap((r) => r.tasks.map((t) => t.id)).slice(0, 10), aiSuggested: true },
        ],
        sourceTasks: data.sourceTasks,
      },
    });
  });
  res.status(201).json({ report: await loadReport(report), meta: narrative._meta });
});

router.patch('/ai/reports/:id', async (req, res) => {
  const found = isId(req.params.id) ? await prisma.aiReport.findUnique({ where: { id: req.params.id } }) : null;
  if (!found || found.user !== req.user.id) throw notFound('Không tìm thấy báo cáo');
  const updated = await withWorkspaceLock(found.workspace, async (tx) => {
    await assertActiveSession(req, tx, true);
    assertManage(await projectAccess(req.user.id, found.project, tx));
    const report = await tx.aiReport.findUniqueOrThrow({ where: { id: found.id } });
    const body = parse(
      z.object({
        title: z.string().trim().min(1).max(200).optional(),
        sections: z.array(z.object({ key: z.string(), title: z.string().max(200).optional(), body: z.string().max(20000).optional() })).optional(),
        removeKeys: z.array(z.string()).optional(),
        share: z.boolean().optional(),
      }),
      req.body,
    );
    // Chia sẻ là bước publish: snapshot đã chia sẻ bất biến, muốn cập nhật thì tạo báo cáo mới.
    if (report.status === 'shared') {
      if (body.title || body.sections?.length || body.removeKeys?.length)
        throw conflict('Báo cáo đã chia sẻ là bản chốt, không sửa được. Hãy tạo báo cáo mới nếu cần cập nhật.', { code: 'REPORT_SHARED' });
      return report;
    }
    const data = {};
    if (body.title) data.title = body.title;
    let sections = report.sections;
    for (const s of body.sections || []) {
      const sec = sections.find((x) => x.key === s.key);
      if (sec) Object.assign(sec, s);
    }
    if (body.removeKeys) sections = sections.filter((s) => !body.removeKeys.includes(s.key));
    data.sections = sections;
    if (body.share && report.status !== 'shared') {
      Object.assign(data, { status: 'shared', sharedAt: new Date() });
      await logActivityIn(tx, {
        workspace: report.workspace,
        project: report.project,
        actor: req.user.id,
        action: 'Chia sẻ báo cáo',
        entityType: 'ai',
        entityId: report.id,
        entityLabel: data.title || report.title,
      });
    }
    return tx.aiReport.update({ where: { id: report.id }, data });
  });
  res.json({ report: await loadReport(updated) });
});

router.delete('/ai/reports/:id', async (req, res) => {
  const report = isId(req.params.id) ? await prisma.aiReport.findFirst({ where: { id: req.params.id, user: req.user.id } }) : null;
  if (report)
    await withWorkspaceLock(report.workspace, async (tx) => {
      await assertActiveSession(req, tx, true);
      assertManage(await projectAccess(req.user.id, report.project, tx));
      await tx.aiReport.deleteMany({ where: { id: report.id, user: req.user.id, status: 'draft' } });
    });
  res.json({ ok: true });
});

// ===================== HỎI ĐÁP DỰ ÁN =====================
router.get('/projects/:projectId/ai/sources', middlewareProject(), async (req, res) => {
  const project = req.pa.project.id;
  const [tasks, documents, latestTask, latestDocument, taskSamples, blockedTasks, documentSample] = await Promise.all([
    prisma.task.count({ where: { project, deletedAt: null } }),
    prisma.document.count({ where: { project, isScan: false, OR: [{ kind: 'doc' }, { mime: 'text/plain' }] } }),
    prisma.task.findFirst({ where: { project, deletedAt: null }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
    prisma.document.findFirst({ where: { project, isScan: false, OR: [{ kind: 'doc' }, { mime: 'text/plain' }] }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
    prisma.task.findMany({
      where: { project, deletedAt: null, status: { not: 'done' } },
      orderBy: { updatedAt: 'desc' },
      take: 3,
      select: { id: true, key: true, blockedBy: true },
    }),
    prisma.task.findMany({
      where: { project, deletedAt: null, status: { not: 'done' }, blockedBy: { isEmpty: false } },
      orderBy: { updatedAt: 'desc' },
      take: 10,
      select: { key: true, blockedBy: true },
    }),
    prisma.document.findFirst({
      where: { project, isScan: false, OR: [{ kind: 'doc' }, { mime: 'text/plain' }] },
      orderBy: { updatedAt: 'desc' },
      select: { name: true },
    }),
  ]);
  const blockerIds = [...new Set(blockedTasks.flatMap((task) => task.blockedBy))];
  const openBlockers = blockerIds.length
    ? new Set((await prisma.task.findMany({ where: { id: { in: blockerIds }, project, deletedAt: null, status: { not: 'done' } }, select: { id: true } })).map((task) => task.id))
    : new Set();
  const blockedTask = blockedTasks.find((task) => task.blockedBy.some((id) => openBlockers.has(id)));
  const suggestions = [];
  if (blockedTask) suggestions.push(`Vì sao ${blockedTask.key} đang bị chặn và cần xử lý việc nào trước?`);
  const taskSample = taskSamples.find((task) => task.key !== blockedTask?.key);
  if (taskSample) suggestions.push(`Trạng thái, người phụ trách và hạn chót của ${taskSample.key} là gì?`);
  if (documentSample) suggestions.push(`Tóm tắt nội dung chính của tài liệu ${documentSample.name}`);
  res.json({ tasks, documents, retrieval: 'live', latestTaskAt: latestTask?.updatedAt || null, latestDocumentAt: latestDocument?.updatedAt || null, suggestions });
});
router.get('/projects/:projectId/ai/conversations', middlewareProject(), async (req, res) => {
  const convs = await prisma.aiConversation.findMany({ where: { project: req.pa.project.id, user: req.user.id }, orderBy: { updatedAt: 'desc' }, take: 20 });
  res.json({ conversations: convs.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, count: c.messages.length, agent: c.messages.findLast((m) => m.agent)?.agent ?? null })) });
});

router.get('/ai/conversations/:id', async (req, res) => {
  const conv = isId(req.params.id) ? await prisma.aiConversation.findFirst({ where: { id: req.params.id, user: req.user.id } }) : null;
  if (!conv) throw notFound('Không tìm thấy cuộc hỏi đáp');
  await projectAccess(req.user.id, conv.project);
  res.json({ conversation: annotateConversation(conv, await collectSources(conv.project)) });
});

router.post('/projects/:projectId/ai/ask', middlewareProject(), async (req, res) => {
  assertWrite(req.pa);
  const body = parse(z.object({ question: z.string().trim().min(3, 'Câu hỏi quá ngắn').max(1000), conversation: z.string().optional() }), req.body);
  const project = req.pa.project;
  const existing = isId(body.conversation) ? await prisma.aiConversation.findFirst({ where: { id: body.conversation, user: req.user.id, project: project.id } }) : null;
  // Lọc quyền TRƯỚC khi tìm kiếm: chỉ dữ liệu của dự án đã kiểm quyền
  const sources = await collectSources(project.id);
  const out = await runAi({ workspaceId: project.workspace, userId: req.user.id, feature: 'qa', payload: { question: body.question, projectName: project.name, sources } });
  // Kiểm lại quyền trước khi trả kết quả (phòng quyền bị thu hồi trong lúc AI chạy)
  const conversation = await withWorkspaceLock(project.workspace, async (tx) => {
    await assertActiveSession(req, tx, true);
    assertWrite(await projectAccess(req.user.id, project.id, tx));
    if (sourceFingerprint(sources) !== sourceFingerprint(await collectSources(project.id))) {
      throw conflict('Nguồn dự án đã thay đổi trong lúc AI trả lời. Vui lòng hỏi lại để dùng dữ liệu mới nhất.', { code: 'AI_SOURCES_CHANGED' });
    }
    const now = new Date().toISOString();
    const current = existing ? await tx.aiConversation.findUnique({ where: { id: existing.id } }) : null;
    if (existing && !current) throw conflict('Cuộc hỏi đáp đã bị xóa. Vui lòng tạo cuộc hỏi đáp mới.');
    const messages = [
      ...(current?.messages || []),
      { role: 'user', content: body.question, createdAt: now },
      plainJson({ role: 'assistant', content: out.content, refused: out.refused, citations: out.citations, sourceRevision: sourceFingerprint(sources), createdAt: now }),
    ];
    return current
      ? tx.aiConversation.update({ where: { id: current.id }, data: { messages } })
      : tx.aiConversation.create({ data: { workspace: project.workspace, project: project.id, user: req.user.id, title: body.question.slice(0, 80), messages } });
  });
  res.json({ conversation: annotateConversation(conversation, sources), meta: out._meta });
});

router.delete('/ai/conversations/:id', async (req, res) => {
  if (isId(req.params.id)) await prisma.aiConversation.deleteMany({ where: { id: req.params.id, user: req.user.id } });
  res.json({ ok: true });
});

export default router;
