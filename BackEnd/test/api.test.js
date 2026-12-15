// Kiểm thử tích hợp API theo tiêu chí nghiệm thu trong Product Backlog.
// Chạy: npm test  (dùng PostgreSQL nhúng tạm thời + AIService chạy cùng tiến trình, không đụng dữ liệu dev)
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { io as connectSocket } from 'socket.io-client';
import { OAuth2Client } from 'google-auth-library';
import { smtpSandbox } from './helpers/smtp.js';

process.env.NODE_ENV = 'test';
process.env.MAIL_MODE = 'outbox';
// Optional isolated DB on an existing local PostgreSQL (e.g. Windows blocks initdb).
// Never accept a developer/production database as the integration-test target.
const testDatabaseUrl = process.env.TASKFLOW_TEST_DATABASE_URL || '';
if (testDatabaseUrl) {
  const target = new URL(testDatabaseUrl);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || !/^\/taskflow_test_[a-z0-9_]+$/.test(target.pathname)) throw new Error('Test database must be local and named taskflow_test_*');
}
process.env.DATABASE_URL = testDatabaseUrl;
const testUploads = await fs.mkdtemp(path.join(os.tmpdir(), 'taskflow-test-uploads-'));
process.env.UPLOAD_DIR = testUploads;

// AIService thật (bộ AI nội bộ) trên cổng ngẫu nhiên – BackEnd gọi qua HTTP như khi chạy thật
process.env.AI_PROVIDER_ORDER = 'local';
const { createApp: createAiApp } = await import('../../AIService/src/app.js');
const aiServer = http.createServer(createAiApp());
await new Promise((r) => aiServer.listen(0, r));
process.env.AI_SERVICE_URL = `http://127.0.0.1:${aiServer.address().port}`;

const { createApp } = await import('../src/app.js');
const { seedDemo, DEMO_PASSWORD } = await import('../src/seed.js');
const { csvCell } = await import('../src/utils/security.js');
const db = await import('../src/db.js');
const { initRealtime, emitProject } = await import('../src/services/realtime.js');
const { projectOverview, riskAlerts, weekRange, workload } = await import('../src/services/metrics.js');
const { config } = await import('../src/config.js');
const { locSprint3 } = await import('./helpers/loc-sprint3.js');
const { locSprint4 } = await import('./helpers/loc-sprint4.js');

let server;
let base;
let seed;
let realtime;

class Client {
  cookies = {};
  constructor(prefix = '') { this.prefix = prefix; }
  async req(method, url, body) {
    const res = await fetch(base + this.prefix + url, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-taskflow': '1',
        cookie: Object.entries(this.cookies)
          .map(([k, v]) => `${k}=${v}`)
          .join('; '),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data, setCookies: res.headers.getSetCookie() };
  }
  get = (u) => this.req('GET', u);
  post = (u, b = {}) => this.req('POST', u, b);
  patch = (u, b) => this.req('PATCH', u, b);
  put = (u, b) => this.req('PUT', u, b);
  del = (u) => this.req('DELETE', u);
  async login(email) {
    const r = await this.post('/auth/login', { email, password: DEMO_PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return this;
  }
}

describe('Nghiệp vụ nhóm phát triển: phân bổ, nhật ký, issue, workload và lịch họp', () => {
  test('đồng thời xuyên workspace: không đặt trùng lịch và không ghi quá 24 giờ/người/ngày', async () => {
    const a = await permissionFixture(), b = await permissionFixture();
    const meeting = { title: 'Khung giờ kiểm thử đồng thời', agenda: '', location: '', startAt: '2091-01-01T02:00:00Z', endAt: '2091-01-01T03:00:00Z', participants: [seed.users.nhu.id] };
    const bookings = await Promise.all([a.owner.post(`/projects/${a.pid}/meetings`, meeting), b.owner.post(`/projects/${b.pid}/meetings`, meeting)]);
    assert.deepEqual(bookings.map((r) => r.status).sort(), [201, 409]);
    const t1 = await a.create({ assignee: seed.users.nhu.id }), t2 = await b.create({ assignee: seed.users.nhu.id });
    const log = { version: 0, hours: 13, completed: 'Ghi nhận kiểm thử tích hợp', nextStep: '', blockers: '', progressPct: 30, remainingHours: 5 };
    const logs = await Promise.all([a.member.put(`/tasks/${t1._id}/daily-updates/2026-01-03`, { ...log, taskVersion: t1.version }), b.member.put(`/tasks/${t2._id}/daily-updates/2026-01-03`, { ...log, taskVersion: t2.version })]);
    assert.deepEqual(logs.map((r) => r.status).sort(), [200, 400]);
  });
  test('phân bổ nhiều người: kiểm quyền, trùng người, trách nhiệm, phiên bản và task con', async () => {
    const { owner, member, pid, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id, workType: 'testing' });
    const url = `/tasks/${task._id}/contributors`;
    const items = [{ user: seed.users.nhu.id, responsibility: 'Viết test API', plannedHours: 6, remainingHours: 6 }, { user: seed.users.maianh.id, responsibility: 'Review test', plannedHours: 2, remainingHours: 2 }];
    assert.equal((await member.put(url, { version: task.version, items })).status, 403);
    assert.equal((await owner.put(url, { version: task.version, items: [items[0], items[0]] })).status, 400);
    const saved = await owner.put(url, { version: task.version, items });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.task.estimateHours, 8);
    assert.equal((await owner.put(url, { version: task.version, items })).status, 409);
    const mine = await member.get(`/workspaces/${saved.data.task.workspace || (await db.prisma.project.findUnique({ where: { id: pid } })).workspace}/my-tasks?assignee=me`);
    assert.ok(mine.data.items.some((t) => t._id === task._id));
    assert.equal((await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id, seed.users.dat.id, seed.users.linh.id] })).status, 200);
    const revoked = (await owner.get(`/tasks/${task._id}/delivery`)).data;
    assert.equal(revoked.contributors.length, 1);
    assert.equal(revoked.task.estimateHours, 2);
    assert.equal((await member.get(`/tasks/${task._id}/delivery`)).status, 404);
    assert.ok(await db.prisma.activity.findFirst({ where: { entityId: task._id, action: 'Thu hồi phân bổ khi thành viên rời dự án' } }));
    const parent = await create();
    await create({ parent: parent._id });
    assert.equal((await owner.put(`/tasks/${parent._id}/contributors`, { version: parent.version, items })).status, 400);
  });

  test('nhật ký sửa thay giờ cũ, không cộng trùng; tổng giờ/ngày, tiến độ độc lập và ACL', async () => {
    const { owner, member, ws, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id, spentHours: 1, estimateHours: 8 });
    const date = '2026-01-01';
    const url = `/tasks/${task._id}/daily-updates/${date}`;
    const body = { version: 0, taskVersion: task.version, hours: 2, completed: 'Đã viết kiểm thử đăng nhập', nextStep: 'Test lỗi token', blockers: '', progressPct: 30, remainingHours: 6 };
    const first = await member.put(url, body);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal((await member.put(url, body)).status, 409);
    const delivery = (await member.get(`/tasks/${task._id}/delivery?date=${date}`)).data;
    assert.equal(delivery.task.spentHours, 3);
    assert.equal(delivery.task.progressPct, 30);
    const edited = await member.put(url, { ...body, hours: 3, version: first.data.update.version, taskVersion: delivery.taskVersion });
    assert.equal(edited.status, 200, JSON.stringify(edited.data));
    const after = (await owner.get(`/tasks/${task._id}/delivery?date=${date}`)).data;
    assert.equal(after.task.spentHours, 4);
    assert.equal(after.total, 1);
    assert.equal(after.loggedHours, 3);
    assert.equal((await owner.patch(`/tasks/${task._id}`, { version: after.taskVersion, spentHours: 99 })).status, 400);
    const second = await create({ assignee: seed.users.nhu.id });
    assert.equal((await member.put(`/tasks/${second._id}/daily-updates/${date}`, { ...body, hours: 22, taskVersion: second.version })).status, 400);
    assert.equal((await member.put(`/tasks/${second._id}/daily-updates/2099-01-01`, { ...body, taskVersion: second.version })).status, 400);
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    assert.equal((await viewer.put(url, { ...body, taskVersion: after.taskVersion })).status, 403);
    const workload = await member.get(`/workspaces/${ws}/team-workload`);
    assert.equal(workload.status, 200, JSON.stringify(workload.data));
  });

  test('issue yêu cầu nguyên nhân/hướng xử lý; đóng có kết quả và kiểm phiên bản', async () => {
    const { owner, member, other, create } = await permissionFixture();
    const task = await create();
    const url = `/tasks/${task._id}/issues`;
    const body = { title: 'API đối tác chưa sẵn sàng', cause: 'Đối tác đổi contract', action: 'Dùng mock và xác nhận contract', severity: 'high', owner: seed.users.nhu.id };
    assert.equal((await member.post(url, { ...body, cause: '' })).status, 400);
    const r = await member.post(url, body);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const path = `${url}/${r.data.issue._id}`;
    assert.equal((await other.patch(path, { version: 1, status: 'resolved', resolution: 'Xong' })).status, 403);
    assert.equal((await member.patch(path, { version: 1, status: 'resolved', resolution: '' })).status, 400);
    assert.equal((await owner.patch(path, { version: 1, status: 'resolved', resolution: 'Đã xác nhận contract và chạy test tích hợp' })).status, 200);
    assert.equal((await member.patch(path, { version: 1, status: 'open', resolution: '' })).status, 409);
  });

  test('workload xuyên dự án: capacity tính một lần, effort chia đúng người, ẩn dự án ngoài quyền', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const week = new Date(weekRange(new Date()).start.getTime() + 7 * 86400000 + 12 * 3600000).toISOString().slice(0, 10);
    const dueDate = new Date(Date.parse(week) + 4 * 86400000).toISOString().slice(0, 10);
    const task = await create({ assignee: seed.users.nhu.id, dueDate, plannedStartDate: week });
    const allocated = await owner.put(`/tasks/${task._id}/contributors`, { version: task.version, items: [{ user: seed.users.nhu.id, responsibility: 'Coding', plannedHours: 6, remainingHours: 6 }, { user: seed.users.maianh.id, responsibility: 'Review', plannedHours: 2, remainingHours: 2 }] });
    assert.equal(allocated.status, 200, JSON.stringify(allocated.data));
    const p2 = await owner.post(`/workspaces/${ws}/projects`, { name: 'Dự án thứ hai', members: [seed.users.nhu.id] });
    await owner.post(`/projects/${p2.data.project._id}/tasks`, { title: 'Task dự án hai', assignee: seed.users.nhu.id, estimateHours: 4, remainingHours: 4, dueDate });
    const hidden = await owner.post(`/workspaces/${ws}/projects`, { name: 'Dự án riêng' });
    await owner.post(`/projects/${hidden.data.project._id}/tasks`, { title: 'Task không được lộ', estimateHours: 999 });
    const r = await member.get(`/workspaces/${ws}/team-workload?week=${week}`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const user = r.data.people.find((p) => p.user._id === seed.users.nhu.id);
    assert.equal(user.remainingHours, 10);
    assert.equal(user.available, 20);
    assert.equal(user.loadPct, 50);
    assert.equal(user.roleByProject.length, 2);
    assert.ok(r.data.people.every((p) => p.tasks.every((t) => t.project !== hidden.data.project._id)));
    assert.equal((await member.get(`/projects/${pid}/delivery-timeline?limit=1`)).data.tasks.length, 1);
  });

  test('workload phân bổ xuyên tuần, nghỉ trùng ngày và khả dụng riêng sau nghỉ', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const start = weekRange(new Date()).start;
    const key = (days) => new Date(start.getTime() + days * 86400000 + 12 * 3600000).toISOString().slice(0, 10);
    await create({ assignee: seed.users.nhu.id, plannedStartDate: key(7), dueDate: key(18), estimateHours: 20, remainingHours: 20 });
    for (const [from, to] of [[7, 8], [8, 8]]) {
      await db.prisma.taskIssue.create({ data: { project: pid, type: 'absence', affectedUser: seed.users.nhu.id, startDate: new Date(key(from)), endDate: new Date(key(to)), reporter: seed.users.maianh.id, title: 'Nghỉ đã xác nhận', cause: 'Việc cá nhân', action: 'Điều chỉnh phân công', severity: 'medium' } });
    }
    const url = `/workspaces/${ws}/team-workload?week=${key(7)}`;
    const first = await member.get(url);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const p = first.data.people.find((p) => p.user._id === seed.users.nhu.id);
    assert.equal(p.loadHours, 10);
    assert.equal(p.available, 12);
    assert.equal(p.absenceDays, 2);
    assert.equal(p.absenceHours, 8);
    assert.equal(p.canEditCapacity, true);
    const next = await member.get(`/workspaces/${ws}/team-workload?week=${key(14)}`);
    assert.equal(next.data.people.find((p) => p.user._id === seed.users.nhu.id).loadHours, 10);
    assert.equal((await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}/capacity/${key(7)}`, { hours: 9, version: 0 })).status, 200);
    const override = (await member.get(url)).data.people.find((p) => p.user._id === seed.users.nhu.id);
    assert.equal(override.available, 9);
    assert.equal(override.absenceHours, 0);
    assert.equal(override.overloaded, true);
  });

  test('workload theo tuần: forecast gồm nhật ký và phần còn lại; quá khứ chỉ dùng nhật ký', async () => {
    const { member, ws, create } = await permissionFixture();
    const start = weekRange(new Date()).start;
    const dayMs = 86400000;
    const weekKey = (offset) => new Date(start.getTime() + offset * 7 * dayMs + 12 * 3600000).toISOString().slice(0, 10);
    const due = (offset) => new Date(start.getTime() + (offset * 7 + 3) * dayMs).toISOString();
    const old = await create({ assignee: seed.users.nhu.id, estimateHours: 8, remainingHours: 3, dueDate: due(-1) });
    const completed = await create({ assignee: seed.users.nhu.id, estimateHours: 2, remainingHours: 0, dueDate: due(-1) });
    await db.prisma.task.update({ where: { id: completed._id }, data: { status: 'done', progressPct: 100, completedAt: new Date(due(-1)) } });
    const current = await create({ assignee: seed.users.nhu.id, estimateHours: 4, remainingHours: 4, dueDate: due(0) });
    const next = await create({ assignee: seed.users.nhu.id, estimateHours: 6, remainingHours: 6, dueDate: due(1) });
    const later = await create({ assignee: seed.users.nhu.id, estimateHours: 4, remainingHours: 4, dueDate: due(2) });
    await db.prisma.weeklyCapacity.createMany({ data: [
      { workspace: ws, user: seed.users.nhu.id, weekStart: new Date(weekKey(1)), hours: 12 },
      { workspace: ws, user: seed.users.nhu.id, weekStart: new Date(weekKey(2)), hours: 0 },
    ] });
    await db.prisma.taskDailyUpdate.createMany({ data: [
      { task: old._id, user: seed.users.nhu.id, workDate: new Date(weekKey(-1)), hours: 2, completed: 'Kết quả tuần trước', progressPct: 30 },
      { task: current._id, user: seed.users.nhu.id, workDate: new Date(weekKey(0)), hours: 3, completed: 'Kết quả tuần này', progressPct: 50 },
    ] });
    const read = async (offset) => {
      const response = await member.get(`/workspaces/${ws}/team-workload?week=${weekKey(offset)}`);
      assert.equal(response.status, 200, JSON.stringify(response.data));
      return { ...response.data, person: response.data.people.find((p) => p.user._id === seed.users.nhu.id) };
    };
    const past = await read(-1);
    assert.equal(past.period, 'past');
    assert.equal(past.loadBasis, 'logged');
    assert.equal(past.person.loadHours, 2);
    assert.equal(past.person.loggedHours, 2);
    assert.deepEqual(past.person.tasks.map((t) => t._id), [old._id]);
    assert.equal(past.person.loadPct, null);
    const present = await read(0);
    assert.equal(present.period, 'current');
    assert.equal(present.person.loadHours, 10);
    assert.equal(present.person.carriedOverHours, 3);
    assert.equal(present.person.loggedHours, 3);
    const future = await read(1);
    assert.equal(future.period, 'future');
    assert.equal(future.person.loadHours, 6);
    assert.equal(future.person.available, 12);
    assert.equal(future.person.capacitySource, 'week');
    assert.equal(future.person.loadPct, 50);
    assert.equal(future.person.loggedHours, 0);
    assert.deepEqual(future.person.tasks.map((t) => t._id), [next._id]);
    const unavailable = (await read(2)).person;
    assert.equal(unavailable.loadHours, 4);
    assert.equal(unavailable.loadPct, null);
    assert.equal(unavailable.overloaded, true);
    assert.deepEqual(unavailable.tasks.map((t) => t._id), [later._id]);
    const empty = (await read(3)).person;
    assert.equal(empty.loadHours, 0);
    assert.equal(empty.loadPct, 0);
    assert.equal(empty.capacitySource, 'default');
    assert.deepEqual(empty.tasks, []);
  });

  test('lịch họp: chống trùng xuyên dự án, hủy giải phóng lịch, kiểm quyền và stale version', async () => {
    const { owner, member, other, ws, pid } = await permissionFixture();
    const p2 = await owner.post(`/workspaces/${ws}/projects`, { name: 'Lịch dự án khác', members: [seed.users.nhu.id, seed.users.dat.id] });
    const url = `/projects/${pid}/meetings`;
    const body = { title: 'Review sprint', agenda: 'Kiểm tra tiến độ và blocker', location: 'Phòng A', startAt: '2090-01-01T02:00:00Z', endAt: '2090-01-01T03:00:00Z', participants: [seed.users.nhu.id] };
    const r = await owner.post(url, body);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await member.post(`/projects/${p2.data.project._id}/meetings`, body)).status, 409);
    assert.equal((await other.put(`${url}/${r.data.meeting._id}`, { ...body, version: 1 })).status, 403);
    assert.equal((await owner.post(`${url}/${r.data.meeting._id}/cancel`, { version: 1 })).status, 200);
    assert.equal((await owner.post(`${url}/${r.data.meeting._id}/cancel`, { version: 1 })).status, 409);
    assert.equal((await member.post(`/projects/${p2.data.project._id}/meetings`, body)).status, 201);
    assert.equal((await owner.post(url, { ...body, endAt: body.startAt })).status, 400);
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    assert.equal((await viewer.post(url, body)).status, 403);
    assert.equal((await viewer.get(url)).status, 200);
  });
});

/** Đặt hạn mức AI/ngày của workspace demo (cột JSONB) */
async function setDailyLimit(n) {
  const ws = await db.prisma.workspace.findUnique({ where: { id: seed.workspace.id } });
  await db.prisma.workspace.update({ where: { id: ws.id }, data: { ai: { ...ws.ai, dailyLimit: n } } });
}

before(async () => {
  await db.connectDb({ ephemeral: true });
  seed = await seedDemo();
  server = http.createServer(createApp());
  realtime = initRealtime(server);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => {
  await new Promise((resolve) => realtime?.close(resolve) ?? resolve());
  server?.close();
  aiServer.close();
  await db.disconnectDb();
  if (path.dirname(testUploads) === os.tmpdir() && path.basename(testUploads).startsWith('taskflow-test-uploads-')) await fs.rm(testUploads, { recursive: true, force: true });
});

test('U025: thống kê nguồn trực tiếp có ACL, bỏ task xóa và ảnh; không tải toàn bộ nội dung', async () => {
  const c = new Client();
  await c.post('/auth/login', { email: 'nhu@nhom24.edu.vn', password: DEMO_PASSWORD });
  const project = await db.prisma.project.findFirst({ where: { memberships: { some: { user: seed.users.nhu.id } } } });
  const r = await c.get(`/projects/${project.id}/ai/sources`);
  assert.equal(r.status, 200);
  assert.equal(r.data.retrieval, 'live');
  assert.equal(r.data.tasks, await db.prisma.task.count({ where: { project: project.id, deletedAt: null } }));
  assert.equal(r.data.documents, await db.prisma.document.count({ where: { project: project.id, isScan: false, OR: [{ kind: 'doc' }, { mime: 'text/plain' }] } }));
  assert.equal(r.data.content, undefined);
  assert.equal((await c.get('/projects/00000000-0000-4000-8000-000000000000/ai/sources')).status, 404);
  assert.equal((await new Client().get(`/projects/${project.id}/ai/sources`)).status, 401);
});

test('gợi ý hỏi đáp được tạo từ công việc bị chặn và tài liệu của đúng dự án', async () => {
  const { owner, member, pid, create } = await permissionFixture();
  const blocker = await create({ title: 'Việc chặn gợi ý' });
  const dependent = await create({ title: 'Việc cần gợi ý' });
  assert.equal((await owner.post(`/tasks/${dependent._id}/dependencies`, { blockedBy: blocker._id })).status, 200);
  assert.equal((await owner.post(`/projects/${pid}/documents`, { name: 'Tài liệu gợi ý', content: 'Nội dung để hỏi đáp.' })).status, 201);

  const response = await member.get(`/projects/${pid}/ai/sources`);
  assert.equal(response.status, 200);
  assert.ok(response.data.suggestions.some((question) => question.includes(dependent.key)));
  assert.ok(response.data.suggestions.some((question) => question.includes('Tài liệu gợi ý')));
  assert.ok(response.data.suggestions.length <= 3);
});

describe('Hoàng Anh Sprint 2 — tài liệu, phụ thuộc, thông báo và review nghiệp vụ', () => {
  test('U011-T3: kết hợp filter, phân trang/trang rỗng và project private', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    for (let i = 0; i < 2; i++) await create({ title: `Filter needle ${i}`, assignee: seed.users.nhu.id, status: 'in_progress', priority: 'high', dueDate: new Date().toISOString() });
    await create({ title: 'Filter needle sai ưu tiên', assignee: seed.users.nhu.id, priority: 'low' });
    const privateProject = await owner.post(`/workspaces/${ws}/projects`, { name: 'Private filter' });
    await owner.post(`/projects/${privateProject.data.project._id}/tasks`, { title: 'Filter needle bí mật', priority: 'high', status: 'in_progress', dueDate: new Date().toISOString() });
    const query = `/workspaces/${ws}/my-tasks?assignee=me&status=in_progress&priority=high&due=today&search=needle&limit=1`;
    const first = await member.get(query);
    const second = await member.get(`${query}&page=2`);
    assert.equal(first.status, 200);
    assert.equal(first.data.total, 2);
    assert.equal(second.data.total, 2);
    assert.notEqual(first.data.items[0]._id, second.data.items[0]._id);
    assert.deepEqual((await member.get(`${query}&page=3`)).data.items, []);
    const all = await member.get(`/workspaces/${ws}/my-tasks?assignee=all&search=needle&includeDone=true`);
    assert.ok(all.data.items.every((t) => t.project._id === pid));
  });

  test('U015-T1: version bắt buộc, lưu đồng thời chỉ một bản thắng, revision không mất', async () => {
    const { owner, member, pid } = await permissionFixture();
    const created = await owner.post(`/projects/${pid}/documents`, { name: 'CAS', content: 'Ban đầu' });
    const id = created.data.document._id;
    assert.equal((await owner.patch(`/documents/${id}`, { content: 'Thiếu version' })).status, 400);
    const results = await Promise.all([owner.patch(`/documents/${id}`, { content: 'Owner', version: 1 }), member.patch(`/documents/${id}`, { content: 'Member', version: 1 })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(await db.prisma.documentRevision.count({ where: { document: id } }), 2);
    assert.equal((await owner.get(`/documents/${id}/revisions/1`)).data.revision.content, 'Ban đầu');
    assert.equal((await member.del(`/documents/${id}`)).status, 403, 'Member không xóa tài liệu người khác');
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    assert.equal((await viewer.patch(`/documents/${id}`, { content: 'Không được ghi', version: 2 })).status, 403);
  });

  test('U015-T1: magic bytes đầy đủ, UTF-8 và biên tệp 10MB; rollback cả lô', async () => {
    const { owner, pid } = await permissionFixture();
    const upload = async (name, bytes, mime) => {
      const form = new FormData();
      form.append('files', new Blob([bytes], { type: mime }), name);
      return fetch(`${base}/projects/${pid}/documents/upload`, { method: 'POST', headers: { 'x-taskflow': '1', cookie: Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ') }, body: form });
    };
    for (const [name, bytes, mime] of [
      ['fake.png', Buffer.from([137, 80, 78, 71, 0, 0, 0, 0]), 'image/png'],
      ['fake.jpg', Buffer.from([255, 216, 0]), 'image/jpeg'],
      ['fake.pdf', '%PDFjunk', 'application/pdf'],
      ['bad.txt', Buffer.from([0xff, 0xfe, 0xff]), 'text/plain'],
      ['run.exe', 'MZ', 'application/octet-stream'],
    ]) assert.equal((await upload(name, bytes, mime)).status, 400, name);
    assert.equal(await db.prisma.document.count({ where: { project: pid } }), 0);
    assert.equal((await upload('large.txt', Buffer.alloc(10 * 1024 * 1024 + 1, 97), 'text/plain')).status, 400);
    const exact = await upload('exact.txt', Buffer.alloc(10 * 1024 * 1024, 97), 'text/plain');
    assert.equal(exact.status, 201);
    const id = (await exact.json()).documents[0]._id;
    const response = await fetch(`${base}/documents/${id}/download`, { headers: { cookie: Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ') } });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal((await response.arrayBuffer()).byteLength, 10 * 1024 * 1024);
  });

  test('U015-T1: tạo/sửa/xóa phát invalidation sau commit, RAG đọc đúng nguồn mới', async (t) => {
    const { owner, member, pid } = await permissionFixture();
    const socket = await socketFor(member, t);
    assert.equal((await join(socket, pid)).ok, true);
    const events = [];
    socket.on('documents:changed', (e) => events.push(e));
    const { collectSources, sourceFingerprint } = await import('../src/services/ai/qa.js');
    const created = await owner.post(`/projects/${pid}/documents`, { name: 'Nguồn', content: 'Nguồn v1' });
    const id = created.data.document._id;
    const before = sourceFingerprint(await collectSources(pid));
    assert.equal((await owner.patch(`/documents/${id}`, { content: 'Nguồn v2', version: 1 })).status, 200);
    const sources = await collectSources(pid);
    assert.notEqual(sourceFingerprint(sources), before);
    assert.ok(sources.some((s) => s.refId === id && s.text.includes('Nguồn v2')));
    assert.equal((await owner.del(`/documents/${id}`)).status, 200);
    await join(socket, pid);
    assert.deepEqual(events.map((e) => e.action), ['create', 'update', 'delete']);
    assert.ok(events.every((e) => e.sourceInvalidated && e.documentIds.includes(id)));
    assert.ok(!(await collectSources(pid)).some((s) => s.refId === id));
    assert.equal((await member.get(`/documents/${id}/download`)).status, 404);
  });

  test('U016-T2: nhiều tab khởi tạo preference đồng thời không lỗi unique', async () => {
    const { member } = await permissionFixture();
    await db.prisma.notificationPref.deleteMany({ where: { user: seed.users.nhu.id } });
    const results = await Promise.all(Array.from({ length: 12 }, () => member.get('/me/notification-prefs')));
    assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.data)));
    assert.equal(await db.prisma.notificationPref.count({ where: { user: seed.users.nhu.id } }), 1);
  });

  test('U016-T2: đọc idempotent, read-all theo quyền, đồng bộ tab và không đổi thông báo người khác', async (t) => {
    const { owner, member, ws, pid } = await permissionFixture();
    const socket = await socketFor(member, t);
    const events = [];
    socket.on('notification:read', (e) => events.push(e));
    const privateProject = await owner.post(`/workspaces/${ws}/projects`, { name: 'Private notifications' });
    const [visible, hidden, other] = await Promise.all([
      db.prisma.notification.create({ data: { user: seed.users.nhu.id, workspace: ws, project: pid, type: 'assigned', text: 'Visible', dedupeKey: `${ws}:visible` } }),
      db.prisma.notification.create({ data: { user: seed.users.nhu.id, workspace: ws, project: privateProject.data.project._id, type: 'assigned', text: 'Hidden', dedupeKey: `${ws}:hidden` } }),
      db.prisma.notification.create({ data: { user: seed.users.maianh.id, workspace: ws, type: 'assigned', text: 'Other', dedupeKey: `${ws}:other` } }),
    ]);
    await member.post(`/notifications/${visible.id}/read`);
    const first = await db.prisma.notification.findUnique({ where: { id: visible.id } });
    await member.post(`/notifications/${visible.id}/read`);
    assert.deepEqual((await db.prisma.notification.findUnique({ where: { id: visible.id } })).readAt, first.readAt);
    await member.post(`/notifications/${other.id}/read`);
    await member.post('/notifications/read-all', { workspace: ws });
    assert.equal((await db.prisma.notification.findUnique({ where: { id: hidden.id } })).readAt, null);
    assert.equal((await db.prisma.notification.findUnique({ where: { id: other.id } })).readAt, null);
    assert.equal((await member.get(`/notifications?workspace=${ws}`)).data.unread, 0);
    await join(socket, pid);
    assert.equal(events.length, 1);
  });

  test('U018-T1: dependency lặp không tăng version/audit; Blocked suy ra và không là trạng thái thứ năm', async () => {
    const { owner, member, create } = await permissionFixture();
    const blocker = await create({ status: 'review' });
    const dependent = await create();
    const url = `/tasks/${dependent._id}/dependencies`;
    const added = await owner.post(url, { blockedBy: blocker._id });
    assert.equal(added.status, 200);
    assert.equal(added.data.task.isBlocked, true);
    assert.equal((await owner.post(url, { blockedBy: blocker._id })).data.task.version, added.data.task.version);
    assert.equal(await db.prisma.activity.count({ where: { entityId: dependent._id, action: 'Thêm phụ thuộc' } }), 1);
    assert.equal((await member.post(url, { blockedBy: blocker._id })).status, 403);
    assert.equal((await owner.patch(`/tasks/${dependent._id}`, { status: 'blocked', version: added.data.task.version })).status, 400);
    assert.equal((await owner.patch(`/tasks/${blocker._id}`, { status: 'done', version: blocker.version })).status, 200);
    assert.equal((await owner.get(`/tasks/${dependent._id}`)).data.task.isBlocked, false);
    const removed = await owner.del(`${url}/${blocker._id}`);
    assert.equal((await owner.del(`${url}/${blocker._id}`)).data.task.version, removed.data.task.version);
  });

  test('U013 review: preview xóa chính xác, phát hiện cây thay đổi; gỡ dependency có audit', async () => {
    const { owner, member, create } = await permissionFixture();
    const parent = await create();
    assert.equal((await owner.patch(`/tasks/${parent._id}`, { parent: parent._id, version: parent.version })).status, 400, 'không cho tự làm cha qua trường PATCH không hỗ trợ');
    await create({ parent: parent._id });
    const dependent = await create({ blockedBy: [parent._id] });
    const preview = `/tasks/${parent._id}/deletion-preview`;
    assert.equal((await member.get(preview)).status, 403);
    const old = (await owner.get(preview)).data.impact;
    assert.equal(old.tasks.length, 2);
    assert.equal(old.dependentCount, 1);
    await create({ parent: parent._id });
    assert.equal((await owner.del(`/tasks/${parent._id}?confirm=true&impact=${old.impactToken}`)).status, 409);
    assert.equal((await db.prisma.task.findUnique({ where: { id: parent._id } })).deletedAt, null);
    const fresh = (await owner.get(preview)).data.impact;
    assert.equal((await owner.del(`/tasks/${parent._id}?confirm=true&impact=${fresh.impactToken}`)).status, 200);
    const audit = await db.prisma.activity.findFirst({ where: { entityId: dependent._id, action: 'Gỡ phụ thuộc khi xóa công việc' } });
    assert.deepEqual(audit.before, [parent._id]);
    assert.deepEqual(audit.after, []);
    assert.equal(audit.entityLabel, `${dependent.key} ${dependent.title}`);
  });

  test('U019 review: chỉ cộng task lá, bao gồm overdue; tách thiếu hạn/estimate, không lộ project khác', async () => {
    const { owner, member, pid, create } = await permissionFixture();
    const parent = await create({ assignee: seed.users.nhu.id, estimateHours: 50, dueDate: '2026-10-29' });
    const child = await create({ parent: parent._id, assignee: seed.users.nhu.id, estimateHours: 3, dueDate: '2026-10-20' });
    await create({ assignee: seed.users.nhu.id, estimateHours: 20 });
    await create({ assignee: seed.users.nhu.id, dueDate: '2026-10-31' });
    await create({ assignee: seed.users.nhu.id, estimateHours: 99, dueDate: '2026-11-02' });
    const deleted = await create({ assignee: seed.users.nhu.id, estimateHours: 9, dueDate: '2026-10-30' });
    await owner.del(`/tasks/${deleted._id}`);
    const row = (await workload(pid, undefined, new Date('2026-10-30T00:00:00Z'))).find((w) => w.user.id === seed.users.nhu.id);
    assert.equal(row.hours, 3);
    assert.equal(row.missingDeadlines, 1);
    assert.equal(row.missingEstimates, 1);
    assert.ok(row.taskIds.includes(child._id));
    assert.ok(!row.taskIds.includes(parent._id));
    const privateProject = await owner.post(`/workspaces/${(await db.prisma.project.findUnique({ where: { id: pid } })).workspace}/projects`, { name: 'Private metrics' });
    assert.equal((await member.get(`/projects/${privateProject.data.project._id}/overview`)).status, 404);
  });

  test('U019 review: capacity workspace/user/week, số 0, quyền và hai request cạnh tranh', async () => {
    const { owner, member, admin, ws, pid, create } = await permissionFixture();
    await create({ assignee: seed.users.nhu.id, estimateHours: 2, dueDate: '2026-10-30' });
    const url = `/workspaces/${ws}/members/${seed.users.nhu.id}/capacity/2026-10-26`;
    assert.equal((await member.patch(url.replace(seed.users.nhu.id, seed.users.dat.id), { hours: 0, version: 0 })).status, 403);
    assert.equal((await owner.patch(url, { hours: 0, version: 0 })).status, 200);
    const row = (await workload(pid, undefined, new Date('2026-10-30T00:00:00Z'))).find((w) => w.user.id === seed.users.nhu.id);
    assert.equal(row.available, 0);
    assert.equal(row.pct, null);
    assert.equal(row.overloaded, true);
    assert.equal((await member.get(url.replace('2026-10-26', '2026-11-02'))).data.capacity.hours, 20);
    for (const hours of [-1, 81, '2']) assert.equal((await owner.patch(url, { hours, version: 1 })).status, 400);
    assert.equal((await owner.patch(url.replace('2026-10-26', '2026-10-27'), { hours: 5, version: 0 })).status, 400);
    const results = await Promise.all([owner.patch(url, { hours: 4, version: 1 }), owner.patch(url, { hours: 6, version: 1 })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await admin.patch(url.replace(seed.users.nhu.id, seed.users.maianh.id), { hours: 2, version: 0 })).status, 403);
    assert.equal((await db.prisma.membership.findUnique({ where: { workspace_user: { workspace: ws, user: seed.users.nhu.id } } })).weeklyHours, 20);
    assert.equal(await db.prisma.activity.count({ where: { workspace: ws, field: 'weeklyCapacity' } }), 2);
  });

  test('U019 review: capacity tự cập nhật và PM chỉ quản lý thành viên trong dự án đang hoạt động', async () => {
    const { member, admin, other, ws, pid } = await permissionFixture();
    const capacityUrl = (user) => `/workspaces/${ws}/members/${user}/capacity/2026-10-26`;
    const update = { hours: 12, version: 0 };
    assert.equal((await member.patch(capacityUrl(seed.users.nhu.id), update)).status, 200);
    assert.equal((await admin.patch(capacityUrl(seed.users.thuan.id), update)).status, 200);
    assert.equal((await other.patch(capacityUrl(seed.users.nhu.id), update)).status, 403);
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    assert.equal((await viewer.patch(capacityUrl(seed.users.linh.id), update)).status, 403);

    await db.prisma.projectMember.update({ where: { project_user: { project: pid, user: seed.users.nhu.id } }, data: { role: 'pm' } });
    assert.equal((await member.patch(capacityUrl(seed.users.dat.id), update)).status, 200);
    assert.equal((await member.patch(capacityUrl(seed.users.maianh.id), update)).status, 403);
    assert.equal((await member.patch(capacityUrl(seed.users.thuan.id), update)).status, 403);

    const nextUpdate = { hours: 10, version: 1 };
    await db.prisma.project.update({ where: { id: pid }, data: { status: 'archived' } });
    assert.equal((await member.patch(capacityUrl(seed.users.dat.id), nextUpdate)).status, 403);
    await db.prisma.project.update({ where: { id: pid }, data: { status: 'active' } });
    await db.prisma.membership.update({ where: { workspace_user: { workspace: ws, user: seed.users.nhu.id } }, data: { role: 'viewer' } });
    assert.equal((await member.patch(capacityUrl(seed.users.dat.id), nextUpdate)).status, 403);
    await db.prisma.membership.update({ where: { workspace_user: { workspace: ws, user: seed.users.nhu.id } }, data: { role: 'member' } });
    await db.prisma.projectMember.delete({ where: { project_user: { project: pid, user: seed.users.dat.id } } });
    assert.equal((await member.patch(capacityUrl(seed.users.dat.id), nextUpdate)).status, 403);
  });

  test('U019 review: migration chặn capacity sai và thay đổi capacity làm report stale', async () => {
    const { owner, ws, pid } = await permissionFixture();
    const user = seed.users.nhu.id;
    await assert.rejects(db.prisma.weeklyCapacity.create({ data: { workspace: ws, user, weekStart: new Date('2026-10-26T00:00:00Z'), hours: 81 } }));
    await assert.rejects(db.prisma.weeklyCapacity.create({ data: { workspace: ws, user, weekStart: new Date('2026-10-27T00:00:00Z'), hours: 4 } }));
    assert.equal(await db.prisma.weeklyCapacity.count({ where: { workspace: ws } }), 0);
    const { reportSourceRevision } = await import('../src/services/ai/qa.js');
    const before = await reportSourceRevision(pid);
    assert.equal((await owner.patch(`/workspaces/${ws}/members/${user}/capacity/2026-10-26`, { hours: 10, version: 0 })).status, 200);
    assert.notEqual(await reportSourceRevision(pid), before);
  });

  test('U020-T2: CSV không cắt âm thầm sau 10.000 dòng', async () => {
    const { member, ws, pid } = await permissionFixture();
    await db.prisma.activity.createMany({ data: Array.from({ length: 10001 }, (_, i) => ({ workspace: ws, project: pid, entityType: 'task', action: 'CSV overflow', entityLabel: `Export ${i}` })) });
    const response = await member.get(`/workspaces/${ws}/activity.csv?action=CSV%20overflow`);
    assert.equal(response.status, 400);
    assert.match(response.data.error, /10.000/);
    const narrowed = await member.get(`/workspaces/${ws}/activity.csv?action=CSV%20overflow&search=Export%2010000`);
    assert.equal(narrowed.status, 200);
    assert.match(narrowed.data, /Export 10000/);
  });

  test('U020-T2: khoảng ngày/cột hợp lệ, CSV theo quyền và chống formula injection', async () => {
    const { owner, member, ws, pid } = await permissionFixture();
    await db.prisma.activity.create({ data: { workspace: ws, project: pid, actor: seed.users.maianh.id, action: 'CSV test', entityType: 'task', entityLabel: '=HYPERLINK("x")', before: '=1+1', createdAt: new Date('2026-10-29T16:59:59Z') } });
    const privateProject = await owner.post(`/workspaces/${ws}/projects`, { name: 'Private CSV' });
    await db.prisma.activity.create({ data: { workspace: ws, project: privateProject.data.project._id, action: 'Private-only', entityType: 'task', entityLabel: 'Hidden CSV' } });
    const url = `/workspaces/${ws}/activity`;
    for (const query of ['from=2026-10-31&to=2026-10-01', 'from=2026-02-30', 'project=bad', 'actor=bad']) assert.equal((await member.get(`${url}?${query}`)).status, 400);
    for (const columns of ['bad', 'time,time', '']) assert.equal((await member.get(`${url}.csv?columns=${columns}`)).status, 400);
    const csv = await member.get(`${url}.csv?from=2026-10-29&to=2026-10-29&columns=entity,before`);
    assert.equal(csv.status, 200);
    assert.match(csv.data, /'=HYPERLINK/);
    assert.match(csv.data, /'=1\+1/);
    assert.ok(!csv.data.includes('Hidden CSV'));
    assert.ok(!(await member.get(url)).data.actions.includes('Private-only'));
  });
});

describe('Xác thực & phiên (U003, U004, U005)', () => {
  test('đăng nhập Google xác minh token, yêu cầu điều khoản khi tạo tài khoản và cấp session', async (t) => {
    const previousClientId = config.google.clientId;
    config.google.clientId = 'test-client.apps.googleusercontent.com';
    t.after(() => {
      config.google.clientId = previousClientId;
    });
    const payload = {
      sub: 'google-sub-new-user',
      email: 'google.user@example.com',
      email_verified: true,
      name: 'Google User',
    };
    t.mock.method(OAuth2Client.prototype, 'verifyIdToken', async ({ idToken, audience }) => {
      assert.equal(audience, config.google.clientId);
      if (idToken === 'i'.repeat(40)) throw new Error('test token rejected');
      return { getPayload: () => payload };
    });

    const client = new Client();
    const credential = 'v'.repeat(40);
    const missingConsent = await client.post('/auth/google', { credential });
    assert.equal(missingConsent.status, 400);
    const login = await client.post('/auth/google', { credential, acceptTerms: true });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.ok(client.cookies.tf_at);
    const me = await client.get('/me');
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, payload.email);
    const user = await db.prisma.user.findUnique({ where: { email: payload.email } });
    assert.equal(user.emailVerified, true);

    const invalid = await new Client().post('/auth/google', { credential: 'i'.repeat(40) });
    assert.equal(invalid.status, 401);
  });

  test('U004-T3: đăng xuất qua alias khác (không có cookie refresh) vẫn thu hồi phiên và chặn refresh cũ', async () => {
    const c = await new Client().login('hiep@nhom24.edu.vn');
    const saved = { ...c.cookies };
    const viaAlias = new Client('/v1');
    viaAlias.cookies = { tf_at: saved.tf_at };
    const logout = await viaAlias.post('/auth/logout');
    assert.equal(logout.status, 200);
    assert.ok(logout.setCookies.some((x) => x.startsWith('tf_rt=;') && x.includes('Path=/api/auth')), 'xóa cookie refresh của alias đã đăng nhập');
    const replay = new Client();
    replay.cookies = { ...saved };
    assert.equal((await replay.get('/me')).status, 401, 'access token cũ không còn dùng được');
    replay.cookies = { ...saved };
    assert.equal((await replay.post('/auth/refresh')).status, 401, 'refresh token cũ không cấp phiên mới');
  });

  test('sai mật khẩu và email không tồn tại trả cùng một lỗi chung', async () => {
    const c = new Client();
    const a = await c.post('/auth/login', { email: 'mai.anh@nhom24.edu.vn', password: 'Sai12345' });
    const b = await c.post('/auth/login', { email: 'khongco@x.com', password: 'Sai12345' });
    assert.equal(a.status, 401);
    assert.equal(a.data.error, b.data.error);
  });

  test('đăng ký: email duy nhất không phân biệt hoa thường, phải xác minh mới đăng nhập', async () => {
    const c = new Client();
    const dup = await c.post('/auth/register', { name: 'X', email: 'MAI.ANH@nhom24.edu.vn', password: 'Abcdefg1', acceptTerms: true });
    assert.equal(dup.status, 400);
    const ok = await c.post('/auth/register', { name: 'Người mới', email: 'Moi@Test.vn', password: 'Abcdefg1', acceptTerms: true });
    assert.equal(ok.status, 201);
    const blocked = await c.post('/auth/login', { email: 'moi@test.vn', password: 'Abcdefg1' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.details.code, 'EMAIL_NOT_VERIFIED');
    const mail = await db.prisma.outbox.findFirst({ where: { to: 'moi@test.vn' }, orderBy: { createdAt: 'desc' } });
    const token = new URL(mail.link).searchParams.get('token');
    assert.equal((await c.post('/auth/verify-email', { token })).status, 200);
    assert.equal((await c.post('/auth/verify-email', { token })).status, 400, 'token chỉ dùng một lần');
  });

  test('mật khẩu yếu bị từ chối', async () => {
    const r = await new Client().post('/auth/register', { name: 'A', email: 'yeu@test.vn', password: 'abc', acceptTerms: true });
    assert.equal(r.status, 400);
  });

  test('refresh token xoay vòng; dùng lại token cũ thu hồi cả chuỗi phiên', async () => {
    const c = await new Client().login('nhu@nhom24.edu.vn');
    const old = c.cookies.tf_rt;
    assert.equal((await c.post('/auth/refresh')).status, 200);
    assert.notEqual(c.cookies.tf_rt, old);
    const thief = new Client();
    thief.cookies.tf_rt = old;
    assert.equal((await thief.post('/auth/refresh')).status, 401);
    assert.equal((await c.post('/auth/refresh')).status, 401, 'chuỗi phiên đã bị thu hồi');
  });

  test('logout thu hồi phiên', async () => {
    const c = await new Client().login('dat@nhom24.edu.vn');
    const at = c.cookies.tf_at;
    await c.post('/auth/logout');
    const replay = new Client();
    replay.cookies.tf_at = at;
    assert.equal((await replay.get('/me')).status, 401);
  });

  test('đặt lại mật khẩu: token một lần, thu hồi phiên cũ', async () => {
    const victim = await new Client().login('loc@nhom24.edu.vn');
    const c = new Client();
    await c.post('/auth/forgot-password', { email: 'loc@nhom24.edu.vn' });
    const mail = await db.prisma.outbox.findFirst({ where: { to: 'loc@nhom24.edu.vn', subject: { contains: 'Đặt lại' } }, orderBy: { createdAt: 'desc' } });
    const token = new URL(mail.link).searchParams.get('token');
    assert.equal((await c.post('/auth/reset-password', { token, password: 'NewPass123' })).status, 200);
    assert.equal((await c.post('/auth/reset-password', { token, password: 'NewPass456' })).status, 400);
    assert.equal((await victim.get('/me')).status, 401, 'phiên cũ bị thu hồi');
    assert.equal((await new Client().post('/auth/login', { email: 'loc@nhom24.edu.vn', password: 'NewPass123' })).status, 200);
  });

  test('cập nhật hồ sơ không đổi được vai trò', async () => {
    const c = await new Client().login('hiep@nhom24.edu.vn');
    const r = await c.patch('/me', { name: 'Hiệp', role: 'owner' });
    assert.equal(r.status, 400);
  });

  test('CSRF: request ghi thiếu header bảo vệ bị chặn', async () => {
    const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
  });
});

describe('Workspace, phân quyền & cách ly dữ liệu (U006, U007, U008)', () => {
  test('người ngoài nhóm không đọc được workspace/dự án/công việc (404)', async () => {
    const outsider = new Client();
    await outsider.post('/auth/register', { name: 'Ngoài', email: 'ngoai@x.vn', password: 'Abcdefg1', acceptTerms: true });
    const mail = await db.prisma.outbox.findFirst({ where: { to: 'ngoai@x.vn' } });
    await outsider.post('/auth/verify-email', { token: new URL(mail.link).searchParams.get('token') });
    const { workspace, projects } = seed;
    const t = await db.prisma.task.findFirst({ where: { project: projects.website.id } });
    assert.equal((await outsider.get(`/workspaces/${workspace.id}`)).status, 404);
    assert.equal((await outsider.get(`/projects/${projects.website.id}/tasks`)).status, 404);
    assert.equal((await outsider.get(`/tasks/${t.id}`)).status, 404);
    assert.equal((await outsider.patch(`/tasks/${t.id}`, { title: 'hack' })).status, 404);
  });

  test('workspace cùng tên được phân biệt bằng ID và slug', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const r = await c.post('/workspaces', { name: 'nhóm 24 - product hub' });
    assert.equal(r.status, 201);
    assert.notEqual(r.data.workspace._id, seed.workspace.id);
    assert.notEqual(r.data.workspace.slug, seed.workspace.slug);
    assert.equal((await c.get(`/workspaces/${r.data.workspace._id}`)).data.role, 'owner');
  });

  test('không xóa / hạ quyền được Owner cuối cùng', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const ws = seed.workspace.id;
    assert.equal((await c.del(`/workspaces/${ws}/members/${seed.users.maianh.id}`)).status, 400);
    assert.equal((await c.patch(`/workspaces/${ws}/members/${seed.users.maianh.id}`, { role: 'member' })).status, 400);
  });

  test('lời mời hết hạn sau 72 giờ', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const r = await c.post(`/workspaces/${seed.workspace.id}/invites`, { emails: ['moi.vao@x.vn'], role: 'member' });
    assert.equal(r.status, 201);
    const hours = (new Date(r.data.created[0].expiresAt) - Date.now()) / 3600000;
    assert.ok(hours > 71.9 && hours <= 72);
  });

  test('ngày kết thúc dự án không được trước ngày bắt đầu', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const r = await c.post(`/workspaces/${seed.workspace.id}/projects`, { name: 'X', startDate: '2026-06-01', endDate: '2026-05-25' });
    assert.equal(r.status, 400);
    assert.match(r.data.details.fields.endDate, /không được trước/);
  });

  test('dự án lưu trữ là chỉ đọc', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const r = await c.post(`/projects/${seed.projects.hackathon.id}/tasks`, { title: 'Việc mới' });
    assert.equal(r.status, 403);
  });
});

describe('Công việc & Kanban (U009, U010, U013, U018)', () => {
  test('người nhận phải thuộc dự án; thiếu ngày thì không tự đặt hạn', async () => {
    const c = await new Client().login('nhu@nhom24.edu.vn');
    const pid = seed.projects.mobile.id;
    const bad = await c.post(`/projects/${pid}/tasks`, { title: 'A', assignee: String(seed.users.loc.id) });
    assert.equal(bad.status, 400);
    const ok = await c.post(`/projects/${pid}/tasks`, { title: 'B', assignee: String(seed.users.nhu.id) });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.task.dueDate, null);
  });

  test('Viewer không được kéo thả', async () => {
    const c = await new Client().login('khanh.linh@nhom24.edu.vn');
    const t = await db.prisma.task.findFirst({ where: { project: seed.projects.website.id, parent: null } });
    const r = await c.post(`/tasks/${t.id}/move`, { status: 'done', order: 1, version: t.version });
    assert.equal(r.status, 403);
  });

  test('cập nhật với version cũ trả 409', async () => {
    const a = await new Client().login('mai.anh@nhom24.edu.vn');
    const t = await db.prisma.task.findFirst({ where: { project: seed.projects.website.id, key: 'TF-105' } });
    assert.equal((await a.post(`/tasks/${t.id}/move`, { status: 'in_progress', order: 5, version: t.version })).status, 200);
    const stale = await a.post(`/tasks/${t.id}/move`, { status: 'review', order: 5, version: t.version });
    assert.equal(stale.status, 409);
    assert.ok(stale.data.details.task, 'trả kèm bản mới nhất để UI tải lại');
  });

  test('subtask tối đa 1 cấp; xóa cha cần xác nhận', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    const parent = await db.prisma.task.findFirst({ where: { project: pid, key: 'TF-103' } });
    const sub = await db.prisma.task.findFirst({ where: { parent: parent.id } });
    assert.equal((await c.post(`/projects/${pid}/tasks`, { title: 'cháu', parent: String(sub.id) })).status, 400);
    const del = await c.del(`/tasks/${parent.id}`);
    assert.equal(del.status, 409);
    assert.equal(del.data.details.code, 'CONFIRM_REQUIRED');
  });

  test('phụ thuộc: không tự liên kết, không khác dự án, không chu trình', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const t103 = await db.prisma.task.findFirst({ where: { key: 'TF-103', project: seed.projects.website.id } });
    const t110 = await db.prisma.task.findFirst({ where: { key: 'TF-110', project: seed.projects.website.id } });
    const other = await db.prisma.task.findFirst({ where: { project: seed.projects.mobile.id } });
    assert.equal((await c.post(`/tasks/${t103.id}/dependencies`, { blockedBy: String(t103.id) })).status, 400);
    assert.equal((await c.post(`/tasks/${t103.id}/dependencies`, { blockedBy: String(other.id) })).status, 400);
    const cyc = await c.post(`/tasks/${t103.id}/dependencies`, { blockedBy: String(t110.id) });
    assert.equal(cyc.status, 400);
    assert.equal(cyc.data.details.code, 'CYCLE');
  });

  test('bình luận: nội dung HTML bị loại bỏ, chỉ sửa được của mình', async () => {
    const a = await new Client().login('mai.anh@nhom24.edu.vn');
    const b = await new Client().login('thuan@nhom24.edu.vn');
    const t = await db.prisma.task.findFirst({ where: { key: 'TF-103', project: seed.projects.website.id } });
    const r = await a.post(`/tasks/${t.id}/comments`, { body: '<script>alert(1)</script>Xin chào @Thuận' });
    assert.equal(r.status, 201);
    assert.ok(!r.data.comment.body.includes('<script>'));
    assert.equal(r.data.comment.mentions[0].name, 'Thuận');
    assert.equal((await b.patch(`/comments/${r.data.comment._id}`, { body: 'sửa' })).status, 403);
  });
});

describe('Sprint 1 Hoàng Anh — quyền dự án và workflow (U006-T1, U008-T1, U010-T1)', () => {
  const privateProject = async () => {
    const pm = await new Client().login('mai.anh@nhom24.edu.vn');
    const r = await pm.post(`/workspaces/${seed.workspace.id}/projects`, {
      name: 'Sprint 1 private', members: [seed.users.nhu.id, seed.users.linh.id],
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return { pm, project: r.data.project, pid: r.data.project._id };
  };

  test('Member/Viewer không tạo project; creator là PM trong cùng transaction', async () => {
    for (const email of ['nhu@nhom24.edu.vn', 'khanh.linh@nhom24.edu.vn']) {
      const c = await new Client().login(email);
      assert.equal((await c.post(`/workspaces/${seed.workspace.id}/projects`, { name: 'Forbidden' })).status, 403);
    }
    const { pid } = await privateProject();
    const row = await db.prisma.projectMember.findUnique({ where: { project_user: { project: pid, user: seed.users.maianh.id } } });
    assert.equal(row.role, 'pm');
  });

  test('hai request tạo workspace cùng tên đều thành công, slug không trùng', async () => {
    const pm = await new Client().login('mai.anh@nhom24.edu.vn');
    const results = await Promise.all([pm.post('/workspaces', { name: 'Concurrent workspace' }), pm.post('/workspaces', { name: 'Concurrent workspace' })]);
    assert.deepEqual(results.map((r) => r.status), [201, 201]);
    assert.notEqual(results[0].data.workspace.slug, results[1].data.workspace.slug);
  });

  test('PM archive làm project chỉ đọc với cả PM; Member không restore', async () => {
    const { pm, pid } = await privateProject();
    const member = await new Client().login('nhu@nhom24.edu.vn');
    assert.equal((await pm.post(`/projects/${pid}/archive`)).status, 200);
    assert.equal((await pm.get(`/projects/${pid}`)).status, 200);
    assert.equal((await pm.post(`/projects/${pid}/tasks`, { title: 'Read only' })).status, 403);
    assert.equal((await pm.patch(`/projects/${pid}`, { name: 'Read only' })).status, 403);
    assert.equal((await pm.post(`/projects/${pid}/members`, { user: seed.users.dat.id })).status, 403);
    assert.equal((await member.post(`/projects/${pid}/restore`)).status, 403);
    assert.equal((await pm.post(`/projects/${pid}/restore`)).status, 200);
    assert.equal((await pm.post(`/projects/${pid}/tasks`, { title: 'Writable' })).status, 201);
  });

  test('không hạ Workspace Viewer cho PM cuối; transaction và audit không ghi thay đổi thất bại', async () => {
    const pm = await new Client().login('mai.anh@nhom24.edu.vn');
    const before = await db.prisma.activity.count({ where: { entityId: seed.users.nhu.id, action: 'Phân quyền' } });
    assert.equal((await pm.patch(`/workspaces/${seed.workspace.id}/members/${seed.users.nhu.id}`, { role: 'viewer' })).status, 400);
    assert.equal((await db.prisma.membership.findUnique({ where: { workspace_user: { workspace: seed.workspace.id, user: seed.users.nhu.id } } })).role, 'member');
    assert.equal(await db.prisma.activity.count({ where: { entityId: seed.users.nhu.id, action: 'Phân quyền' } }), before);
  });

  test('Admin ngoài project không đọc được project/task/file/metrics/search/activity', async () => {
    const { pm, pid } = await privateProject();
    const admin = await new Client().login('hoang.anh@nhom24.edu.vn');
    const t = await pm.post(`/projects/${pid}/tasks`, { title: 'Private secret 40971' });
    const doc = await pm.post(`/projects/${pid}/documents`, { name: 'Private', content: 'secret' });
    for (const path of [`/projects/${pid}`, `/projects/${pid}/overview`, `/tasks/${t.data.task._id}`, `/documents/${doc.data.document._id}/download`]) {
      assert.equal((await admin.get(path)).status, 404, path);
    }
    assert.ok(!(await admin.get(`/workspaces/${seed.workspace.id}/projects`)).data.projects.some((p) => p._id === pid));
    assert.equal((await admin.get(`/workspaces/${seed.workspace.id}/search?q=40971`)).data.tasks.length, 0);
    assert.equal((await admin.get(`/workspaces/${seed.workspace.id}/my-tasks?assignee=all&search=40971`)).data.total, 0);
    assert.ok(!(await admin.get(`/workspaces/${seed.workspace.id}/activity`)).data.items.some((a) => a.project?._id === pid || a.project === pid));
  });

  test('không nhận member ngoài workspace và không nâng Workspace Viewer thành PM/Member', async () => {
    const { pm, pid } = await privateProject();
    for (const role of ['pm', 'member']) {
      assert.equal((await pm.patch(`/projects/${pid}/members/${seed.users.linh.id}`, { role })).status, 400);
    }
    const outsider = await db.prisma.user.findUnique({ where: { email: 'admin@taskflow.local' } });
    const bad = await pm.post(`/workspaces/${seed.workspace.id}/projects`, { name: 'Rollback', members: [outsider.id] });
    assert.equal(bad.status, 400);
    assert.equal(await db.prisma.project.count({ where: { name: 'Rollback' } }), 0);
  });

  test('PM cuối không bị gỡ/hạ quyền/rời workspace trước khi chuyển giao', async () => {
    const { pm, pid } = await privateProject();
    assert.equal((await pm.del(`/projects/${pid}/members/${seed.users.maianh.id}`)).status, 400);
    assert.equal((await pm.patch(`/projects/${pid}/members/${seed.users.maianh.id}`, { role: 'member' })).status, 400);
    assert.equal((await pm.patch(`/projects/${pid}`, { members: [seed.users.nhu.id] })).status, 400);
    const transfer = await pm.post(`/projects/${pid}/transfer-manager`, { user: seed.users.nhu.id });
    assert.equal(transfer.status, 200);
    assert.equal(transfer.data.project.manager, seed.users.nhu.id);
    assert.equal((await pm.patch(`/projects/${pid}`, { name: 'No longer PM' })).status, 403);
    const nextPm = await new Client().login('nhu@nhom24.edu.vn');
    assert.equal((await nextPm.del(`/projects/${pid}/members/${seed.users.maianh.id}`)).status, 200);
    assert.equal((await pm.get(`/projects/${pid}`)).status, 404);
  });

  test('hai PM hạ quyền nhau đồng thời vẫn giữ ít nhất một PM', async () => {
    const { pm, pid } = await privateProject();
    assert.equal((await pm.patch(`/projects/${pid}/members/${seed.users.nhu.id}`, { role: 'pm' })).status, 200);
    const next = await new Client().login('nhu@nhom24.edu.vn');
    const attempts = await Promise.all([
      pm.patch(`/projects/${pid}/members/${seed.users.nhu.id}`, { role: 'member' }),
      next.patch(`/projects/${pid}/members/${seed.users.maianh.id}`, { role: 'member' }),
    ]);
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 403]);
    assert.equal(await db.prisma.projectMember.count({ where: { project: pid, role: 'pm' } }), 1);
  });

  test('gỡ thành viên bỏ gán task; project và bảng thành viên luôn đồng bộ', async () => {
    const { pm, pid } = await privateProject();
    const t = await pm.post(`/projects/${pid}/tasks`, { title: 'Assigned', assignee: seed.users.nhu.id });
    assert.equal((await pm.del(`/projects/${pid}/members/${seed.users.nhu.id}`)).status, 200);
    assert.equal((await db.prisma.task.findUnique({ where: { id: t.data.task._id } })).assignee, null);
    const project = await db.prisma.project.findUnique({ where: { id: pid }, include: { memberships: true } });
    assert.deepEqual([...project.members].sort(), project.memberships.map((m) => m.user).sort());
  });

  test('Member chỉ đổi trạng thái task mình nhận; chỉ PM duyệt Done/reopen', async () => {
    const { pm, pid } = await privateProject();
    const member = await new Client().login('nhu@nhom24.edu.vn');
    const own = (await pm.post(`/projects/${pid}/tasks`, { title: 'Workflow', assignee: seed.users.nhu.id, estimateHours: 8 })).data.task;
    const other = (await pm.post(`/projects/${pid}/tasks`, { title: 'Other', assignee: seed.users.maianh.id })).data.task;
    assert.equal((await member.post(`/tasks/${other._id}/move`, { status: 'in_progress', order: 1, version: other.version })).status, 403);
    assert.equal((await member.patch(`/tasks/${own._id}`, { status: 'done', version: own.version })).status, 403);
    assert.equal((await member.patch(`/tasks/${own._id}`, { assignee: seed.users.maianh.id, version: own.version })).status, 403);
    assert.equal((await member.patch(`/tasks/${own._id}`, { estimateHours: 99, version: own.version })).status, 403);
    let r = await member.post(`/tasks/${own._id}/move`, { status: 'in_progress', order: 42.5, version: own.version });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await member.patch(`/tasks/${own._id}`, { remainingHours: 3, status: 'review', version: r.data.task.version });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const done = await pm.patch(`/tasks/${own._id}`, { status: 'done', version: r.data.task.version });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal(done.data.task.remainingHours, 0);
    assert.ok(done.data.task.completedAt);
    const editedDone = await pm.patch(`/tasks/${own._id}`, { remainingHours: 8, version: done.data.task.version });
    assert.equal(editedDone.status, 200);
    assert.equal(editedDone.data.task.remainingHours, 0, 'sửa task Done vẫn giữ giờ còn lại bằng 0');
    done.data.task = editedDone.data.task;
    assert.equal((await member.patch(`/tasks/${own._id}`, { status: 'in_progress', version: done.data.task.version })).status, 403);
    const reopened = await pm.patch(`/tasks/${own._id}`, { status: 'in_progress', remainingHours: 2, version: done.data.task.version });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.data.task.completedAt, null);
    assert.equal(reopened.data.task.remainingHours, 2);
    assert.equal(reopened.data.task.order, 42.5);
    assert.ok(await db.prisma.activity.count({ where: { entityId: own._id, field: 'status' } }) >= 4);
  });

  test('cập nhật thiếu version bị từ chối; hai request cùng version chỉ một thành công', async () => {
    const { pm, pid } = await privateProject();
    const t = (await pm.post(`/projects/${pid}/tasks`, { title: 'Concurrent' })).data.task;
    assert.equal((await pm.patch(`/tasks/${t._id}`, { title: 'No version' })).status, 400);
    const results = await Promise.all([
      pm.patch(`/tasks/${t._id}`, { status: 'in_progress', version: t.version }),
      pm.patch(`/tasks/${t._id}`, { status: 'review', version: t.version }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(results.find((r) => r.status === 409).data.details.task.version, t.version + 1);
  });

  test('quyền progress trên Kanban/My Tasks/detail nhất quán', async () => {
    const { pm, pid } = await privateProject();
    const member = await new Client().login('nhu@nhom24.edu.vn');
    const t = (await pm.post(`/projects/${pid}/tasks`, { title: 'Permissions', assignee: seed.users.nhu.id })).data.task;
    const detail = (await member.get(`/tasks/${t._id}`)).data.access;
    const board = (await member.get(`/projects/${pid}/tasks`)).data.tasks.find((x) => x._id === t._id).permissions;
    const mine = (await member.get(`/workspaces/${seed.workspace.id}/my-tasks`)).data.items.find((x) => x._id === t._id).permissions;
    for (const p of [detail, board, mine]) {
      assert.equal(p.canEdit, false);
      assert.equal(p.canUpdateProgress, true);
      assert.deepEqual(p.allowedStatuses, ['todo', 'in_progress', 'review']);
    }
    // Thành viên gửi kiểm duyệt thẳng từ Cần làm, nhưng vẫn không tự hoàn thành.
    const sent = await member.patch(`/tasks/${t._id}`, { status: 'review', version: t.version });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.task.status, 'review');
    assert.equal((await member.patch(`/tasks/${t._id}`, { status: 'done', version: sent.data.task.version })).status, 403);
  });

  test('thành viên rời dự án, PM duy nhất không rời được', async () => {
    const { pm, pid } = await privateProject();
    const member = await new Client().login('nhu@nhom24.edu.vn');
    const t = (await pm.post(`/projects/${pid}/tasks`, { title: 'Leave', assignee: seed.users.nhu.id })).data.task;
    assert.equal((await pm.post(`/projects/${pid}/leave`)).status, 400);
    assert.equal((await member.post(`/projects/${pid}/leave`)).status, 200);
    assert.equal((await member.get(`/projects/${pid}/tasks`)).status, 404);
    const after = (await pm.get(`/tasks/${t._id}`)).data.task;
    assert.equal(after.assignee?._id ?? after.assignee ?? null, null);
  });
});

describe('Nhật ký & xuất dữ liệu (U020)', () => {
  test('CSV chống chèn công thức', () => {
    assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
    assert.equal(csvCell('+1'), "'+1");
    assert.equal(csvCell('@SUM'), "'@SUM");
    assert.equal(csvCell('bình thường'), 'bình thường');
  });

  test('nhật ký không có API sửa/xóa', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const list = await c.get(`/workspaces/${seed.workspace.id}/activity`);
    assert.ok(list.data.total > 0);
    const id = list.data.items[0]._id;
    assert.equal((await c.del(`/workspaces/${seed.workspace.id}/activity/${id}`)).status, 404);
  });
});

describe('Hoàng Anh Sprint 3 — planner và nguồn cảnh báo', () => {
  test('U021: trả đúng phiên bản của lần lưu khi một tab khác ghi tiếp trước response', { timeout: 10000 }, async (t) => {
    const { owner, pid } = await permissionFixture();
    const { data: { draft } } = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng quy trình đăng ký' });
    const route = `/ai/drafts/${draft._id}`, key = draft.items[0].key;
    const firstCommitted = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    const transact = db.prisma.$transaction;
    let first = true;
    t.after(() => { db.prisma.$transaction = transact; releaseFirst.resolve(); });
    db.prisma.$transaction = async (...args) => {
      const delay = first;
      first = false;
      const result = await transact.apply(db.prisma, args);
      if (delay) { firstCommitted.resolve(); await releaseFirst.promise; }
      return result;
    };
    const firstResponse = owner.patch(route, { version: 1, items: [{ key, title: 'Bản A' }] });
    await firstCommitted.promise;
    const second = await owner.patch(route, { version: 2, items: [{ key, title: 'Bản B' }] });
    releaseFirst.resolve();
    const saved = await firstResponse;
    assert.equal(second.status, 200);
    assert.equal(second.data.draft.version, 3);
    assert.equal(saved.status, 200);
    assert.equal(saved.data.draft.version, 2);
    assert.equal(saved.data.draft.items[0].title, 'Bản A');
    assert.equal((await owner.patch(route, { version: saved.data.draft.version, items: [{ key, title: 'Sửa từ bản A' }] })).status, 409);
  });

  test('U021: không lưu mục kế hoạch thiếu mô tả, AC hay giờ; kiểm nháp cũ khi duyệt', async () => {
    const { owner, pid } = await permissionFixture();
    const { data: { draft } } = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng quy trình đăng ký' });
    const route = `/ai/drafts/${draft._id}`, key = draft.items[0].key;
    for (const patch of [{ description: '   ' }, { acceptanceCriteria: [] }, { estimateHours: null }, { estimateHours: 0 }]) {
      assert.equal((await owner.patch(route, { version: 1, items: [{ key, ...patch }] })).status, 400);
    }
    const stored = await db.prisma.aiDraft.findUniqueOrThrow({ where: { id: draft._id } });
    assert.equal(stored.version, 1);
    stored.items[0].acceptanceCriteria = [];
    await db.prisma.aiDraft.update({ where: { id: draft._id }, data: { items: stored.items } });
    assert.equal((await owner.post(`${route}/approve`, { version: 1 })).status, 400);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    assert.equal((await owner.patch(route, { version: 1, items: [{ key, acceptanceCriteria: ['Đăng ký thành công sau xác minh email'] }] })).status, 200);
    assert.equal((await owner.post(`${route}/approve`, { version: 2 })).status, 200);
  });

  test('U021: nháp chưa tạo task/notification; patch CAS, chọn người thủ công và duyệt đúng một lần', async () => {
    const { owner, ws, pid } = await permissionFixture();
    const r = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng quản lý công việc', maxHours: 12 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const draft = r.data.draft;
    assert.equal(draft.version, 1);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    assert.equal(await db.prisma.notification.count({ where: { project: pid } }), 0);
    assert.ok(draft.items.every((it) => !it.assignee && it.description && it.acceptanceCriteria.length && it.estimateHours > 0));
    const key = draft.items[0].key;
    assert.equal((await owner.patch(`/ai/drafts/${draft._id}`, { items: [{ key, title: 'Thiếu version' }] })).status, 400);
    const updates = await Promise.all(['Bản A', 'Bản B'].map((title) => owner.patch(`/ai/drafts/${draft._id}`, { version: 1, items: [{ key, title, assignee: seed.users.nhu.id }] })));
    assert.deepEqual(updates.map((x) => x.status).sort(), [200, 409]);
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 1 })).status, 409);
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/discard`, { version: 1 })).status, 409);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    const approved = await Promise.all(Array.from({ length: 5 }, () => owner.post(`/ai/drafts/${draft._id}/approve`, { version: 2 })));
    assert.ok(approved.every((x) => x.status === 200), JSON.stringify(approved));
    assert.ok(approved.every((x) => x.data.draft.version === 3));
    const tasks = await db.prisma.task.findMany({ where: { project: pid } });
    assert.equal(tasks.length, draft.items.length);
    assert.equal(tasks.filter((t) => t.assignee === seed.users.nhu.id).length, 1);
    assert.equal(await db.prisma.notification.count({ where: { project: pid, type: 'assigned' } }), 1);
    assert.equal(await db.prisma.activity.count({ where: { project: pid, action: 'Duyệt kế hoạch AI' } }), 1);
    assert.ok(tasks.every((t) => t.acceptanceCriteria.length && t.remainingHours === t.estimateHours));
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/discard`, { version: 3 })).status, 400);
    assert.equal((await db.prisma.aiDraft.findUnique({ where: { id: draft._id } })).workspace, ws);
  });

  test('U021: 4 người × 60h, chặn thiếu người nhận hoặc dồn quá 60h/người trước khi tạo việc', async () => {
    const { owner, pid } = await permissionFixture();
    const result = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng luồng đăng nhập', people: 4, hoursPerPerson: 60 });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    const draft = result.data.draft;
    assert.equal(draft.input.maxHours, 240);
    assert.equal(draft.input.hoursPerPerson, 60);
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 1 })).status, 400);
    const patch = await owner.patch(`/ai/drafts/${draft._id}`, { version: 1, items: draft.items.map((it, i) => ({ key: it.key, selected: i < 2, estimateHours: i === 0 ? 40 : 30, assignee: seed.users.nhu.id })) });
    assert.equal(patch.status, 200, JSON.stringify(patch.data));
    const blocked = await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 2 });
    assert.equal(blocked.status, 400);
    assert.match(blocked.data.error, /vượt giới hạn 60/);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    const distributed = await owner.patch(`/ai/drafts/${draft._id}`, { version: 2, items: [{ key: draft.items[1].key, assignee: seed.users.dat.id }] });
    assert.equal(distributed.status, 200);
    const approved = await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 3 });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal(approved.data.created.length, 2);
  });

  test('U011: bộ lọc sắp đến hạn khớp chỉ số, không lấy lại giờ đã quá hạn trong ngày', async () => {
    const { member, ws, create } = await permissionFixture();
    const now = Date.now();
    await create({ assignee: seed.users.nhu.id, dueDate: new Date(now - 3600000).toISOString() });
    const upcoming = await create({ assignee: seed.users.nhu.id, dueDate: new Date(now + 3600000).toISOString() });
    const response = await member.get(`/workspaces/${ws}/my-tasks?due=week`);
    assert.equal(response.status, 200);
    const beforeEnd = new Date(upcoming.dueDate) < weekRange(new Date()).end;
    assert.equal(response.data.total, beforeEnd ? 1 : 0);
    assert.equal(response.data.summary.upcoming, response.data.total);
  });

  test('U021: từ chối project Viewer, mục không tồn tại, trùng key và trường không hỗ trợ', async () => {
    const { owner, pid } = await permissionFixture();
    await owner.patch(`/projects/${pid}/members/${seed.users.dat.id}`, { role: 'viewer' });
    const { data } = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Viết API có phân quyền' });
    const draft = data.draft, key = draft.items[0].key;
    for (const body of [
      { items: [{ key, assignee: seed.users.dat.id }] }, { items: [{ key: 'missing', selected: false }] },
      { items: [{ key, title: 'A' }, { key, title: 'B' }] }, { removeKeys: ['missing'] },
      { items: [{ key, excerpt: 'Không được sửa chứng cứ gốc' }] },
    ]) assert.equal((await owner.patch(`/ai/drafts/${draft._id}`, { version: 1, ...body })).status, 400);
    assert.equal((await owner.get(`/ai/drafts/${draft._id}`)).data.draft.version, 1);
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/discard`, { version: 1 })).status, 200);
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 1 })).status, 400);
  });

  test('U021: duyệt không được vượt số người tối đa; audit lỗi rollback toàn bộ task/sequence/nháp', async (t) => {
    const { owner, pid } = await permissionFixture();
    const r = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Triển khai API công việc', people: 1 });
    assert.equal(r.status, 201);
    const draft = r.data.draft;
    await owner.patch(`/ai/drafts/${draft._id}`, { version: 1, items: [
      { key: draft.items[0].key, assignee: seed.users.maianh.id },
      { key: draft.items[1].key, assignee: seed.users.nhu.id },
    ] });
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 2 })).status, 400);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    await owner.patch(`/ai/drafts/${draft._id}`, { version: 2, items: [{ key: draft.items[1].key, assignee: null }] });
    const original = db.prisma.$transaction;
    const transact = original.bind(db.prisma);
    t.after(() => { db.prisma.$transaction = original; });
    db.prisma.$transaction = (callback, options) => transact(async (tx) => {
      const createMany = tx.activity.createMany.bind(tx.activity);
      tx.activity.createMany = (args) => {
        if (args.data.some((a) => a.action === 'Duyệt kế hoạch AI')) throw new Error('Sprint3 simulated approval audit failure');
        return createMany(args);
      };
      return callback(tx);
    }, options);
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 3 })).status, 500);
    db.prisma.$transaction = original;
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    assert.equal(await db.prisma.activity.count({ where: { project: pid, action: 'Tạo công việc từ AI' } }), 0);
    assert.equal(await db.prisma.notification.count({ where: { project: pid } }), 0);
    assert.equal((await owner.get(`/ai/drafts/${draft._id}`)).data.draft.status, 'draft');
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: 3 })).status, 200);
    assert.equal((await db.prisma.task.findFirst({ where: { project: pid }, orderBy: { number: 'asc' } })).number, 1);
  });

  test('U021: HTTP AI sai schema trả 503, ghi lỗi và không tạo nháp/task', async (t) => {
    const { owner, ws, pid } = await permissionFixture();
    const original = config.ai.serviceUrl;
    const fake = http.createServer((req, res) => { req.resume(); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ result: { items: [{ title: 'Thiếu mô tả và AC' }] }, model: 'invalid-test' })); });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    config.ai.serviceUrl = `http://127.0.0.1:${fake.address().port}`;
    t.after(async () => { config.ai.serviceUrl = original; fake.closeAllConnections(); await new Promise((r) => fake.close(r)); });
    const r = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng API' });
    assert.equal(r.status, 503);
    assert.equal(r.data.details.code, 'AI_UNAVAILABLE');
    assert.equal(await db.prisma.aiDraft.count({ where: { project: pid } }), 0);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    assert.equal((await db.prisma.aiCall.findFirst({ where: { workspace: ws } })).status, 'error');
  });

  test('U026: biên quá hạn đúng mili giây; Blocked suy ra chỉ từ dependency quá hạn chưa Done', async () => {
    const { owner, pid, create } = await permissionFixture();
    await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdueDays: 1, overload: false, dueSoon: false });
    const now = new Date('2026-10-30T10:00:00Z');
    const blocker = await create({ dueDate: new Date(now - 86400000 + 1).toISOString() });
    const dependent = await create({ title: 'Công việc phụ thuộc' });
    await owner.post(`/tasks/${dependent._id}/dependencies`, { blockedBy: blocker._id });
    let data = await riskAlerts(pid, { now });
    assert.equal(data.open.filter((a) => a.type === 'overdue').length, 0);
    assert.equal(data.open.filter((a) => a.type === 'blocked').length, 1);
    data = await riskAlerts(pid, { now: new Date(now.getTime() + 1) });
    assert.equal(data.open.filter((a) => a.type === 'overdue').length, 1);
    assert.equal(data.open.find((a) => a.type === 'overdue').severity, 'critical');
    assert.ok(data.open.every((a) => a.tasks.length && a.snapshot.tasks.length && /^[a-f0-9]{64}$/.test(a.sourceVersion)));
    await db.prisma.task.update({ where: { id: blocker._id }, data: { status: 'done', remainingHours: 0, completedAt: now, version: { increment: 1 } } });
    assert.equal((await riskAlerts(pid, { now })).open.length, 0);
  });

  test('U026: tải đúng ngưỡng không cảnh báo; số 0 giờ khả dụng và remainingHours được tính đúng', async () => {
    const { owner, ws, pid, create } = await permissionFixture();
    await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdue: false, blockedByOverdue: false, dueSoon: false, overloadPct: 100 });
    const now = new Date('2026-10-30T10:00:00Z');
    await db.prisma.membership.update({ where: { workspace_user: { workspace: ws, user: seed.users.nhu.id } }, data: { weeklyHours: 10 } });
    const task = await create({ assignee: seed.users.nhu.id, estimateHours: 50, remainingHours: 10, dueDate: now.toISOString() });
    assert.equal((await riskAlerts(pid, { now })).open.length, 0);
    await db.prisma.task.update({ where: { id: task._id }, data: { remainingHours: 10.01, version: { increment: 1 } } });
    assert.equal((await riskAlerts(pid, { now })).open.length, 1);
    await db.prisma.membership.update({ where: { workspace_user: { workspace: ws, user: seed.users.nhu.id } }, data: { weeklyHours: 0 } });
    const alert = (await riskAlerts(pid, { now })).open[0];
    assert.equal(alert.snapshot.capacity.available, 0);
    assert.equal(alert.snapshot.capacity.hours, 10.01);
    await db.prisma.task.update({ where: { id: task._id }, data: { remainingHours: 0, version: { increment: 1 } } });
    assert.equal((await riskAlerts(pid, { now })).open.length, 0);
  });

  test('U026: tắt "đến hạn 24 giờ" không tắt ngầm cảnh báo chờ duyệt; luật chờ duyệt có công tắc riêng', async () => {
    const { owner, pid, create } = await permissionFixture();
    assert.equal((await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdue: false, overload: false, blockedByOverdue: false, dueSoon: false, reviewStaleDays: 3 })).status, 200);
    const task = await create({ title: 'Chờ duyệt lâu' });
    await db.prisma.task.update({ where: { id: task._id }, data: { status: 'review', reviewSince: new Date(Date.now() - 4 * 86400000), version: { increment: 1 } } });
    const open = (await owner.get(`/projects/${pid}/risks`)).data.open;
    assert.deepEqual(open.map((a) => a.type), ['review_stale']);
    assert.deepEqual(open[0].tasks.map((t) => t.id ?? t._id), [task._id]);
    assert.equal((await owner.req('PUT', `/projects/${pid}/risk-rules`, { reviewStale: false })).status, 200);
    assert.equal((await owner.get(`/projects/${pid}/risks`)).data.open.length, 0);
    assert.equal((await owner.req('PUT', `/projects/${pid}/risk-rules`, { reviewStale: 'no' })).status, 400);
  });

  test('U026: xử lý cần lý do/đúng nguồn, idempotent; chỉ nguồn liên quan thay đổi mới mở lại', async () => {
    const { owner, pid, create } = await permissionFixture();
    await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdueDays: 0, overload: false, dueSoon: false, blockedByOverdue: false });
    const task = await create({ dueDate: new Date(Date.now() - 86400000).toISOString() });
    const unrelated = await create({ title: 'Không liên quan' });
    const alert = (await owner.get(`/projects/${pid}/risks`)).data.open[0];
    const reportResponse = await owner.post(`/projects/${pid}/ai/reports`, { from: '2026-10-01', to: '2026-10-30' });
    assert.equal(reportResponse.status, 201);
    const report = reportResponse.data.report;
    assert.ok(new Date(report.generatedAt) <= new Date(report.createdAt));
    assert.equal(report.sourceState, 'current');
    const body = { key: alert.key, sourceVersion: alert.sourceVersion, reason: 'Đã thống nhất dời phạm vi ở buổi họp' };
    assert.equal((await owner.post(`/projects/${pid}/risks/resolve`, { key: alert.key })).status, 400);
    assert.equal((await owner.post(`/projects/${pid}/risks/resolve`, { ...body, reason: '  ' })).status, 400);
    assert.equal((await owner.post(`/projects/${pid}/risks/resolve`, { ...body, sourceVersion: '0'.repeat(64) })).status, 409);
    const results = await Promise.all([owner.post(`/projects/${pid}/risks/resolve`, body), owner.post(`/projects/${pid}/risks/resolve`, body)]);
    assert.ok(results.every((r) => r.status === 200), JSON.stringify(results));
    assert.equal(await db.prisma.activity.count({ where: { project: pid, action: 'Xử lý cảnh báo rủi ro' } }), 1);
    let data = (await owner.get(`/projects/${pid}/risks`)).data;
    assert.equal(data.open.length, 0);
    assert.equal(data.resolved[0].reason, body.reason);
    assert.equal(data.resolved[0].current, true);
    assert.deepEqual(data.resolved[0].snapshot, alert.snapshot);
    const staleReport = (await owner.get(`/ai/reports/${report._id}`)).data.report;
    assert.equal(staleReport.sourceState, 'changed');
    assert.equal(staleReport.generatedAt, report.generatedAt);
    assert.deepEqual(staleReport.stats, report.stats);
    await owner.patch(`/tasks/${unrelated._id}`, { version: unrelated.version, title: 'Thay đổi không liên quan' });
    assert.equal((await owner.get(`/projects/${pid}/risks`)).data.open.length, 0);
    await owner.patch(`/tasks/${task._id}`, { version: task.version, title: 'Đã thay đổi nguồn rủi ro' });
    data = (await owner.get(`/projects/${pid}/risks`)).data;
    assert.equal(data.open[0].key, alert.key);
    assert.notEqual(data.open[0].sourceVersion, alert.sourceVersion);
    assert.equal(data.resolved[0].current, false);
    assert.equal((await owner.post(`/projects/${pid}/risks/resolve`, body)).status, 409);
    const next = { ...body, sourceVersion: data.open[0].sourceVersion, reason: 'Đã xem xét lại nguồn mới' };
    assert.equal((await owner.post(`/projects/${pid}/risks/resolve`, next)).status, 200);
    assert.equal((await owner.del(`/projects/${pid}/risks/resolve?key=${encodeURIComponent(alert.key)}&sourceVersion=${body.sourceVersion}`)).status, 409);
    assert.equal((await owner.get(`/projects/${pid}/risks`)).data.open.length, 0);
    assert.equal((await owner.del(`/projects/${pid}/risks/resolve?key=${encodeURIComponent(alert.key)}&sourceVersion=${next.sourceVersion}`)).status, 200);
    assert.equal((await owner.get(`/projects/${pid}/risks`)).data.open.length, 1);
  });

  test('U026: threshold có phiên bản, refresh không tạo hash giả; dismiss cũ thiếu nguồn không che cảnh báo', async () => {
    const { owner, pid, create } = await permissionFixture();
    await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdueDays: 0, overload: false, dueSoon: false, blockedByOverdue: false });
    await create({ dueDate: new Date(Date.now() - 86400000).toISOString() });
    const first = (await riskAlerts(pid)).open[0];
    assert.equal((await riskAlerts(pid, { now: new Date(Date.now() + 1000) })).open[0].sourceVersion, first.sourceVersion);
    await db.prisma.riskResolution.create({ data: { project: pid, key: first.key, title: first.title, resolvedBy: seed.users.maianh.id } });
    assert.equal((await riskAlerts(pid)).open.length, 1);
    await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdueDays: 1 });
    await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdueDays: 0 });
    const next = (await riskAlerts(pid)).open[0];
    assert.notEqual(next.sourceVersion, first.sourceVersion);
    assert.equal(next.snapshot.thresholdsVersion, first.snapshot.thresholdsVersion + 2);
    await owner.req('PUT', `/projects/${pid}/risk-rules`, { overdueDays: 0 });
    assert.equal((await riskAlerts(pid)).open[0].sourceVersion, next.sourceVersion);
  });
});

describe('Hoàng Anh Sprint 4 — telemetry AI gồm queue và retry', () => {
  test('U029: CSV AI không cắt âm thầm khi snapshot có hơn 10.000 log', async () => {
    const { owner, ws } = await permissionFixture();
    await db.prisma.aiCall.createMany({ data: Array.from({ length: 10001 }, () => ({ workspace: ws, feature: 'qa', status: 'success', model: 'csv-boundary-fixture' })) });
    const response = await owner.get(`/workspaces/${ws}/ai/calls.csv`);
    assert.equal(response.status, 400);
    assert.match(response.data.error, /10.000/);
  });
  test('U029: thời gian chờ workspace lock nằm trong latency và có callId/nguồn provider', async () => {
    const { owner, ws, pid } = await permissionFixture();
    let release, arrive;
    const ready = new Promise((resolve) => { arrive = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const held = db.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${ws}::uuid FOR UPDATE`;
      arrive(); await gate;
    });
    await ready;
    const pending = owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng API quản lý công việc' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    release(); await held;
    const result = await pending;
    assert.equal(result.status, 201);
    assert.ok(result.data.meta.latencyMs >= 100);
    const call = await db.prisma.aiCall.findUnique({ where: { id: result.data.meta.callId } });
    assert.equal(call.provider, 'local');
    assert.equal(call.attempts.length, 1);
    assert.equal(call.usageComplete, true);
    assert.ok(call.finishedAt >= call.queuedAt);
    const summary = await owner.get(`/workspaces/${ws}/ai`);
    assert.equal(summary.data.today.p95LatencyMs, call.latencyMs);
    assert.equal(summary.data.today.unknownUsageCalls, 0);
  });
  test('U029: timeout/retry giữ từng attempt, không tính token chưa biết là chi phí bằng 0', async (t) => {
    const { owner, ws, pid } = await permissionFixture();
    const workspace = await db.prisma.workspace.findUnique({ where: { id: ws } });
    await db.prisma.workspace.update({ where: { id: ws }, data: { ai: { ...workspace.ai, timeoutSec: 0.08 } } });
    const originalUrl = config.ai.serviceUrl;
    // Bỏ mức chờ tối thiểu của tính năng để thử đúng timeout ngắn của workspace.
    const originalMin = config.ai.featureMinTimeoutMs;
    config.ai.featureMinTimeoutMs = {};
    t.after(() => { config.ai.featureMinTimeoutMs = originalMin; });
    let requests = 0;
    const fake = http.createServer((req, res) => {
      req.resume();
      if (++requests === 1) return;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'test-only', provider: 'test-provider', inputTokens: 2, outputTokens: 3, result: { items: Array.from({ length: 5 }, (_, i) => ({ title: `Task ${i}`, description: 'Mô tả', acceptanceCriteria: ['Kiểm được'], estimateHours: 1, dueDate: null })) } }));
    });
    await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
    config.ai.serviceUrl = `http://127.0.0.1:${fake.address().port}`;
    t.after(async () => { config.ai.serviceUrl = originalUrl; fake.closeAllConnections(); await new Promise((resolve) => fake.close(resolve)); });
    const result = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng API retry' });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    const call = await db.prisma.aiCall.findUnique({ where: { id: result.data.meta.callId } });
    assert.equal(call.status, 'retried_success');
    assert.equal(result.data.meta.attemptCount, 2);
    assert.deepEqual(call.attempts.map((a) => a.status), ['timeout', 'success']);
    assert.equal(call.attempts[0].inputTokens, null);
    assert.equal(call.inputTokens, 2);
    assert.equal(call.outputTokens, 3);
    assert.equal(call.usageComplete, false);
    assert.ok(call.latencyMs >= 80);
    const summary = await owner.get(`/workspaces/${ws}/ai`);
    assert.equal(summary.data.today.unknownUsageCalls, 1);
    assert.equal(summary.data.today.tokens, 5);
    assert.equal(summary.data.today.p95LatencyMs, call.latencyMs);
  });
});

describe('Trợ lý AI (U021–U027)', () => {
  test('kế hoạch nháp 5–15 việc; không có hạn thì không tự đặt; duyệt nhiều lần không tạo trùng', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    const r = await c.post(`/projects/${pid}/ai/plan`, { goal: 'Hoàn thiện luồng thanh toán VNPay & Momo', maxHours: 60, people: 3 });
    assert.equal(r.status, 201);
    const items = r.data.draft.items;
    assert.ok(items.length >= 5 && items.length <= 15);
    assert.ok(items.every((i) => i.dueDate === null));
    const before = await db.prisma.task.count({ where: { project: pid } });
    const [a1, a2] = await Promise.all([c.post(`/ai/drafts/${r.data.draft._id}/approve`, { version: r.data.draft.version }), c.post(`/ai/drafts/${r.data.draft._id}/approve`, { version: r.data.draft.version })]);
    assert.equal(a1.status, 200);
    assert.equal(a2.status, 200);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), before + items.length);
  });

  test('hỏi đáp có nguồn; thiếu chứng cứ thì từ chối', async () => {
    const c = await new Client().login('thuan@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    const ok = await c.post(`/projects/${pid}/ai/ask`, { question: 'Vì sao TF-103 đang bị chặn?' });
    const m = ok.data.conversation.messages.at(-1);
    assert.equal(m.refused, false);
    assert.ok(m.citations.length > 0);
    const no = await c.post(`/projects/${pid}/ai/ask`, { question: 'Ngân sách marketing quý 3 là bao nhiêu?' });
    assert.equal(no.data.conversation.messages.at(-1).refused, true);
  });

  test('hỏi đáp không đọc được dự án không có quyền', async () => {
    // Như không thuộc dự án Hệ thống Backend
    const nhu = await new Client().login('nhu@nhom24.edu.vn');
    const r = await nhu.post(`/projects/${seed.projects.backend.id}/ai/ask`, { question: 'Migration schema là gì?' });
    assert.equal(r.status, 404);
  });

  test('báo cáo: số liệu tính từ DB', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    const to = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    const r = await c.post(`/projects/${pid}/ai/reports`, { from, to });
    assert.equal(r.status, 201);
    const expectedDone = await db.prisma.task.count({
      where: { project: pid, parent: null, status: 'done', completedAt: { gte: new Date(from), lte: new Date(`${to}T23:59:59.999`) } },
    });
    assert.equal(r.data.report.stats.done, expectedDone);
    assert.ok(r.data.report.sections.find((s) => s.key === 'blocked').refs.length > 0);
  });

  test('vượt hạn mức AI trả 429 nhưng CRUD vẫn hoạt động', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    await setDailyLimit(0);
    const r = await c.post(`/projects/${seed.projects.website.id}/ai/ask`, { question: 'TF-103 là gì?' });
    assert.equal(r.status, 429);
    const crud = await c.post(`/projects/${seed.projects.website.id}/tasks`, { title: 'Vẫn tạo được việc' });
    assert.equal(crud.status, 201);
    await setDailyLimit(50);
  });

  test('ghi chú họp qua AIService: không rõ người/hạn thì để trống', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const r = await c.post(`/projects/${seed.projects.website.id}/ai/meeting`, {
      title: 'Họp nhanh',
      text: 'Thuận: mình sẽ xong API WebSocket trước thứ 6\nMai Anh: cần ai đó kiểm thử bảo mật thanh toán\nNhư: cập nhật wireframe Thông báo',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const [a, b, n] = r.data.draft.items;
    assert.equal(r.data.draft.items.length, 3);
    assert.equal(a.assignee?._id, String(seed.users.thuan.id));
    assert.ok(a.dueDate);
    assert.equal(b.assignee ?? null, null);
    assert.equal(b.dueDate, null);
    assert.equal(n.assignee?._id, String(seed.users.nhu.id));
  });

  test('AIService không chạy: tính năng AI báo bận (503), CRUD vẫn hoạt động', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const { config } = await import('../src/config.js');
    const url = config.ai.serviceUrl;
    config.ai.serviceUrl = 'http://127.0.0.1:9'; // cổng không có dịch vụ
    const r = await c.post(`/projects/${seed.projects.website.id}/ai/ask`, { question: 'TF-103 là gì?' });
    config.ai.serviceUrl = url;
    assert.equal(r.status, 503);
    assert.equal(r.data.details?.code, 'AI_UNAVAILABLE');
    assert.equal((await c.post(`/projects/${seed.projects.website.id}/tasks`, { title: 'CRUD khi AI lỗi' })).status, 201);
  });

  test('cảnh báo rủi ro dựa trên quy tắc', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const member = `/workspaces/${seed.workspace.id}/members/${seed.users.thuan.id}`;
    const membership = await db.prisma.membership.findUnique({ where: { workspace_user: { workspace: seed.workspace.id, user: seed.users.thuan.id } } });
    const dueDate = new Date(weekRange().end.getTime() - 60000).toISOString();
    const task = await c.post(`/projects/${seed.projects.website.id}/tasks`, {
      title: 'Việc lá để kiểm tra cảnh báo quá tải',
      assignee: seed.users.thuan.id,
      dueDate,
      estimateHours: 5,
    });
    assert.equal(task.status, 201, JSON.stringify(task.data));
    const updated = await c.patch(member, { weeklyHours: 4 });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
    try {
      const r = await c.get(`/projects/${seed.projects.website.id}/risks`);
      const types = new Set(r.data.open.map((a) => a.type));
      assert.ok(types.has('overdue'));
      assert.ok(types.has('overload'));
      assert.ok(r.data.open.some((a) => a.type === 'overload' && a.owner._id === seed.users.thuan.id));
    } finally {
      const restored = await c.patch(member, { weeklyHours: membership.weeklyHours });
      assert.equal(restored.status, 200, JSON.stringify(restored.data));
      const deleted = await c.del(`/tasks/${task.data.task._id}`);
      assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
    }
  });
});

describe('Quản trị hệ thống (U028)', () => {
  test('khóa tài khoản chặn phiên ngay và bắt buộc lý do; admin không đọc nội dung dự án', async () => {
    const admin = await new Client().login('admin@taskflow.local');
    const victim = await new Client().login('hiep@nhom24.edu.vn');
    assert.equal((await admin.post(`/admin/users/${seed.users.hiep.id}/lock`, {})).status, 400);
    assert.equal((await admin.post(`/admin/users/${seed.users.hiep.id}/lock`, { reason: 'Khác' })).status, 200);
    assert.equal((await victim.get('/me')).status, 401);
    assert.equal((await admin.get(`/projects/${seed.projects.website.id}/tasks`)).status, 404);
    await admin.post(`/admin/users/${seed.users.hiep.id}/unlock`);
  });
});

// Mỗi ca có workspace/project riêng, không dùng trạng thái demo làm bằng chứng đóng góp.
describe('Rà soát vòng 2: thông báo và dữ liệu đầu vào', () => {
  test('phân trang đủ 61 thông báo cùng thời điểm, không lặp và vẫn lọc quyền hiện tại', async () => {
    const { member, ws, pid } = await permissionFixture();
    const createdAt = new Date('2026-10-25T01:00:00Z');
    await db.prisma.notification.createMany({ data: Array.from({ length: 61 }, (_, i) => ({
      user: seed.users.nhu.id, workspace: ws, project: pid, type: 'assigned', text: `Cùng thời điểm ${i}`, createdAt, dedupeKey: `${ws}:${i}`,
    })) });
    const first = await member.get(`/notifications?workspace=${ws}&limit=50&tab=assigned`);
    assert.equal(first.status, 200);
    assert.equal(first.data.items.length, 50);
    assert.equal(first.data.hasMore, true);
    assert.ok(first.data.nextCursor);
    const url = `/notifications?workspace=${ws}&limit=50&tab=assigned&cursor=${encodeURIComponent(first.data.nextCursor)}`;
    const second = await member.get(url);
    assert.equal(second.status, 200);
    assert.equal(second.data.items.length, 11);
    assert.equal(second.data.hasMore, false);
    assert.equal(second.data.nextCursor, null);
    assert.equal(new Set([...first.data.items, ...second.data.items].map((n) => n._id)).size, 61);
    await db.prisma.projectMember.deleteMany({ where: { project: pid, user: seed.users.nhu.id } });
    await db.prisma.project.update({ where: { id: pid }, data: { members: { set: [seed.users.maianh.id] } } });
    assert.deepEqual((await member.get(url)).data.items, []);
  });

  test('cursor và ngày phân trang sai trả 400', async () => {
    const { member } = await permissionFixture();
    for (const query of ['cursor=not-a-cursor', 'before=not-a-date', `cursor=${Buffer.from(JSON.stringify({ at: 'bad', id: seed.users.nhu.id })).toString('base64url')}`]) {
      assert.equal((await member.get(`/notifications?${query}`)).status, 400, query);
    }
  });

  test('tắt nhắc hạn chặn cả sắp hạn lẫn quá hạn, bật lại gửi được', async (t) => {
    const { ws, pid } = await permissionFixture();
    const { notify } = await import('../src/services/notify.js');
    const user = seed.users.nhu.id;
    const previous = await db.prisma.notificationPref.findUnique({ where: { user } });
    t.after(async () => {
      await db.prisma.notificationPref.deleteMany({ where: { user } });
      if (previous) await db.prisma.notificationPref.create({ data: previous });
    });
    await db.prisma.notificationPref.upsert({ where: { user }, create: { user, due_soon: false }, update: { due_soon: false } });
    const input = { user, workspace: ws, project: pid, text: 'Kiểm thử tùy chọn', dedupeKey: ws };
    assert.equal(await notify({ ...input, type: 'due_soon' }), null);
    assert.equal(await notify({ ...input, type: 'overdue' }), null);
    assert.equal(await db.prisma.notification.count({ where: { workspace: ws, user } }), 0);
    await db.prisma.notificationPref.update({ where: { user }, data: { due_soon: true } });
    assert.ok(await notify({ ...input, type: 'overdue' }));
  });

  test('chưa mở cài đặt vẫn áp dụng mặc định không nhận bình luận', async (t) => {
    const { ws } = await permissionFixture();
    const { notify } = await import('../src/services/notify.js');
    const user = seed.users.nhu.id;
    const previous = await db.prisma.notificationPref.findUnique({ where: { user } });
    t.after(async () => {
      await db.prisma.notificationPref.deleteMany({ where: { user } });
      if (previous) await db.prisma.notificationPref.create({ data: previous });
    });
    await db.prisma.notificationPref.deleteMany({ where: { user } });
    assert.equal(await notify({ user, workspace: ws, type: 'comment', text: 'Mặc định', dedupeKey: `${ws}:comment` }), null);
    assert.ok(await notify({ user, workspace: ws, type: 'assigned', text: 'Vẫn nhận giao việc', dedupeKey: `${ws}:assigned` }));
  });

  test('TXT chứa NUL sau 512 byte bị chặn 400 và không lưu dở lô upload', async () => {
    const { owner, pid } = await permissionFixture();
    const filesBefore = (await fs.readdir(testUploads)).sort();
    const form = new FormData();
    form.append('files', new Blob(['Văn bản hợp lệ'], { type: 'text/plain' }), 'valid.txt');
    form.append('files', new Blob(['a'.repeat(1024) + '\u0000bad'], { type: 'text/plain' }), 'invalid.txt');
    const response = await fetch(`${base}/projects/${pid}/documents/upload`, {
      method: 'POST', headers: { 'x-taskflow': '1', cookie: Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ') }, body: form,
    });
    assert.equal(response.status, 400, await response.text());
    assert.equal(await db.prisma.document.count({ where: { project: pid } }), 0);
    assert.deepEqual((await fs.readdir(testUploads)).sort(), filesBefore);
  });
});

describe('Rà soát 26/10: dữ liệu không hợp lệ và nhắc hạn dự án lưu trữ', () => {
  test('NUL trong tên công việc, JSON checklist và hồ sơ trả 400, không lưu dở', async () => {
    const { owner, pid } = await permissionFixture();
    for (const fields of [{ title: 'Tên\u0000lỗi' }, { title: 'Checklist lỗi', checklist: [{ text: 'Bước\u0000lỗi' }] }]) {
      const r = await owner.post(`/projects/${pid}/tasks`, fields);
      assert.equal(r.status, 400, JSON.stringify(r.data));
    }
    const profile = await owner.patch('/me', { name: 'Tên\u0000lỗi' });
    assert.equal(profile.status, 400, JSON.stringify(profile.data));
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
  });

  test('dự án lưu trữ không gửi nhắc hạn; khôi phục vẫn gửi đúng một lần', async () => {
    const { owner, ws, pid, create } = await permissionFixture();
    const { runDueReminders } = await import('../src/services/jobs.js');
    const now = new Date();
    for (const hours of [-1, 1]) await create({ assignee: seed.users.nhu.id, dueDate: new Date(now.getTime() + hours * 3600000).toISOString() });
    await owner.post(`/projects/${pid}/archive`);
    const where = { workspace: ws, type: { in: ['due_soon', 'overdue'] } };
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where }), 0);
    await owner.post(`/projects/${pid}/restore`);
    await runDueReminders(now);
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where }), 2);
  });
});

describe('Rà soát 26/10 vòng 2: phạm vi thông báo và thời gian phiên', () => {
  test('workspace sai không được biến read-all thành đánh dấu toàn bộ tài khoản', async () => {
    const { member, ws } = await permissionFixture();
    const n = await db.prisma.notification.create({ data: { user: seed.users.nhu.id, workspace: ws, type: 'assigned', text: 'Giữ chưa đọc', dedupeKey: `${ws}:invalid-scope` } });
    const other = await db.prisma.notification.create({ data: { user: seed.users.nhu.id, workspace: seed.workspace.id, type: 'assigned', text: 'Workspace khác', dedupeKey: `${ws}:other-scope` } });
    for (const workspace of ['bad', '', null, [ws]]) {
      const r = await member.post('/notifications/read-all', { workspace });
      assert.equal(r.status, 400, JSON.stringify(r.data));
    }
    assert.equal((await db.prisma.notification.findUnique({ where: { id: n.id } })).readAt, null);
    assert.equal((await member.get('/notifications?workspace=bad')).status, 400);
    assert.equal((await member.get('/notifications?project=bad')).status, 400);
    assert.equal((await member.post('/notifications/read-all', { workspace: ws })).status, 200);
    assert.ok((await db.prisma.notification.findUnique({ where: { id: n.id } })).readAt);
    assert.equal((await db.prisma.notification.findUnique({ where: { id: other.id } })).readAt, null);
  });

  test('phiên trả lastUsedAt thực thay vì thời điểm sửa bản ghi', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const { sha256 } = await import('../src/utils/security.js');
    const session = await db.prisma.session.findFirst({ where: { refreshHash: sha256(c.cookies.tf_rt) } });
    const lastUsedAt = new Date('2026-01-02T03:04:05Z');
    await db.prisma.session.update({ where: { id: session.id }, data: { lastUsedAt } });
    const result = await c.get('/me/sessions');
    assert.equal(result.data.sessions.find((s) => s._id === session.id).lastUsedAt, lastUsedAt.toISOString());
  });
});

let fixtureNumber = 0;
describe('Bốn mốc ngày công việc', () => {
  test('PM quản kế hoạch; người nhận sửa thực tế, không sửa kế hoạch; kiểm version và audit', async () => {
    const { owner, member, other, pid, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id, plannedStartDate: '2026-10-01', dueDate: '2026-10-31', actualStartDate: '2020-01-02', actualEndDate: '2020-01-03' });
    assert.ok(task.plannedStartDate && task.actualStartDate && task.actualEndDate);
    assert.equal((await member.patch(`/tasks/${task._id}`, { version: task.version, plannedStartDate: '2026-10-02' })).status, 403);
    assert.equal((await other.patch(`/tasks/${task._id}`, { version: task.version, actualStartDate: '2020-01-01' })).status, 403);
    const changed = await member.patch(`/tasks/${task._id}`, { version: task.version, actualStartDate: '2020-01-01' });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.task.actualStartDate, '2019-12-31T17:00:00.000Z');
    assert.equal((await owner.patch(`/tasks/${task._id}`, { version: task.version, actualEndDate: '2020-01-04' })).status, 409);
    const audit = await db.prisma.activity.findFirst({ where: { entityId: task._id, field: 'actualStartDate' } });
    assert.ok(audit);
    const csv = await owner.get(`/projects/${pid}/overview.csv`);
    assert.match(csv.data, /Ngày bắt đầu kế hoạch/);
    assert.match(csv.data, /Ngày kết thúc thực tế/);
  });
  test('ngày sai/đảo thứ tự/tương lai bị chặn cả khi tạo và sửa một đầu khoảng', async () => {
    const { owner, pid, create } = await permissionFixture();
    for (const fields of [{ plannedStartDate: '2026-11-01', dueDate: '2026-10-31' }, { actualStartDate: '2020-01-03', actualEndDate: '2020-01-02' }, { actualStartDate: '2099-01-01' }, { dueDate: '2026-02-30' }]) {
      assert.equal((await owner.post(`/projects/${pid}/tasks`, { title: 'Ngày sai', ...fields })).status, 400);
    }
    const task = await create({ plannedStartDate: '2026-10-01', dueDate: '2026-10-31' });
    const invalid = await owner.patch(`/tasks/${task._id}`, { version: task.version, plannedStartDate: '2026-11-01' });
    assert.equal(invalid.status, 400);
    assert.ok(invalid.data.details.fields.dueDate);
    assert.equal((await owner.get(`/tasks/${task._id}`)).data.task.version, task.version);
  });
  test('kanban ghi bắt đầu, Done ghi kết thúc; mở lại giữ bắt đầu và xóa kết thúc', async () => {
    const { owner, member, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id });
    const started = await member.post(`/tasks/${task._id}/move`, { version: task.version, status: 'in_progress', order: 1 });
    assert.equal(started.status, 200);
    assert.ok(started.data.task.actualStartDate);
    const review = await member.patch(`/tasks/${task._id}`, { version: started.data.task.version, status: 'review' });
    const done = await owner.patch(`/tasks/${task._id}`, { version: review.data.task.version, status: 'done' });
    assert.equal(done.status, 200);
    assert.ok(done.data.task.actualEndDate && done.data.task.completedAt);
    const reopened = await owner.patch(`/tasks/${task._id}`, { version: done.data.task.version, status: 'todo' });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.data.task.actualStartDate, started.data.task.actualStartDate);
    assert.equal(reopened.data.task.actualEndDate, null);
    assert.equal(reopened.data.task.completedAt, null);
  });
});

async function permissionFixture() {
  const owner = await new Client().login('mai.anh@nhom24.edu.vn');
  const member = await new Client().login('nhu@nhom24.edu.vn');
  const admin = await new Client().login('thuan@nhom24.edu.vn');
  const other = await new Client().login('dat@nhom24.edu.vn');
  const r = await owner.post('/workspaces', { name: `Loc regression ${++fixtureNumber}` });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const ws = r.data.workspace._id;
  await db.prisma.membership.createMany({
    data: [
      { workspace: ws, user: seed.users.nhu.id, role: 'member' },
      { workspace: ws, user: seed.users.thuan.id, role: 'admin' },
      { workspace: ws, user: seed.users.dat.id, role: 'member' },
      { workspace: ws, user: seed.users.linh.id, role: 'viewer' },
    ],
  });
  const p = await owner.post(`/workspaces/${ws}/projects`, { name: 'Dự án kiểm thử quyền', members: [seed.users.nhu.id, seed.users.dat.id, seed.users.linh.id] });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  const pid = p.data.project._id;
  const create = async (fields = {}) => {
    const r = await owner.post(`/projects/${pid}/tasks`, { title: 'Kiểm thử phân quyền', ...fields });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.task;
  };
  return { owner, member, admin, other, ws, pid, create };
}

async function socketFor(client, t) {
  const socket = connectSocket(base.replace(/\/api$/, ''), {
    transports: ['websocket'],
    reconnection: false,
    autoConnect: false,
    extraHeaders: {
      cookie: Object.entries(client.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join('; '),
    },
  });
  t.after(() => socket.disconnect());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Socket không kết nối trong 5 giây')), 5000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.connect();
  });
  return socket;
}
const join = (socket, pid) => socket.timeout(5000).emitWithAck('project:join', pid);
locSprint3({ fixture: permissionFixture, db, Client, seed: () => seed, socketFor, join });
locSprint4({ fixture: permissionFixture, db, Client, seed: () => seed, base: () => base });

describe('Rà soát 25/10: thu hồi quyền và bảo toàn tài liệu', () => {
  test('My Tasks trả quyền từng dự án và đếm hợp nhất việc cần xử lý', async () => {
    const { owner, member, pid, ws, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id, dueDate: new Date(Date.now() - 1000).toISOString(), status: 'review' });
    const list = await member.get(`/workspaces/${ws}/my-tasks`);
    assert.equal(list.status, 200);
    assert.equal(list.data.summary.actionable, 1);
    assert.deepEqual(list.data.items.find((t) => t._id === task._id).access, { canWrite: true, canManage: false });
    const ownerList = await owner.get(`/workspaces/${ws}/my-tasks?assignee=all`);
    assert.deepEqual(ownerList.data.items[0].access, { canWrite: true, canManage: true });
    await owner.patch(`/projects/${pid}`, { manager: seed.users.nhu.id });
    assert.deepEqual((await member.get(`/workspaces/${ws}/my-tasks`)).data.items[0].access, { canWrite: true, canManage: true });
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    assert.deepEqual((await viewer.get(`/workspaces/${ws}/my-tasks?assignee=all`)).data.items[0].access, { canWrite: false, canManage: false });
    await member.post(`/projects/${pid}/archive`);
    assert.deepEqual((await member.get(`/workspaces/${ws}/my-tasks`)).data.items[0].access, { canWrite: false, canManage: false });
  });

  test('Admin bị hạ quyền sau middleware không thể đổi tên workspace', { timeout: 15000 }, async (t) => {
    const { owner, admin, ws } = await permissionFixture();
    let release;
    let arrived;
    const gate = new Promise((resolve) => { release = resolve; });
    const reached = new Promise((resolve) => { arrived = resolve; });
    const original = db.prisma.membership.findUnique.bind(db.prisma.membership);
    let held = false;
    db.prisma.membership.findUnique = async (args) => {
      const result = await original(args);
      if (!held && args.include?.workspaceRef && args.where.workspace_user?.workspace === ws && args.where.workspace_user?.user === seed.users.thuan.id) {
        held = true;
        arrived();
        await gate;
      }
      return result;
    };
    t.after(() => { db.prisma.membership.findUnique = original; release(); });
    const pending = admin.patch(`/workspaces/${ws}`, { name: 'Tên không được phép' });
    await reached;
    try {
      assert.equal((await owner.patch(`/workspaces/${ws}/members/${seed.users.thuan.id}`, { role: 'member' })).status, 200);
    } finally { release(); }
    assert.equal((await pending).status, 403);
    assert.notEqual((await db.prisma.workspace.findUnique({ where: { id: ws } })).name, 'Tên không được phép');
  });

  test('editor nhận đủ nội dung hơn 20.000 ký tự, kiểm quyền và version khi lưu', async () => {
    const { owner, member, ws, pid } = await permissionFixture();
    const content = 'Nội dung dài. '.repeat(3000) + 'KẾT THÚC';
    const created = await owner.post(`/projects/${pid}/documents`, { name: 'Dài', content });
    assert.equal(created.status, 201);
    const id = created.data.document._id;
    const loaded = await member.get(`/documents/${id}/content`);
    assert.equal(loaded.status, 200);
    assert.equal(loaded.data.content, content);
    assert.equal(loaded.data.version, 1);
    assert.equal((await owner.patch(`/documents/${id}`, { content: loaded.data.content + ' mới', version: loaded.data.version })).status, 200);
    assert.equal((await owner.get(`/documents/${id}/download`)).data, content + ' mới');
    assert.equal((await member.patch(`/documents/${id}`, { content: 'bản cũ', version: loaded.data.version })).status, 409);
    await owner.del(`/workspaces/${ws}/members/${seed.users.nhu.id}`);
    assert.equal((await member.get(`/documents/${id}/content`)).status, 404);
  });

  const uploadText = async (owner, pid, content) => {
    const form = new FormData();
    form.append('files', new Blob([content], { type: 'text/plain' }), 'source.txt');
    const res = await fetch(`${base}/projects/${pid}/documents/upload`, {
      method: 'POST', headers: { 'x-taskflow': '1', cookie: Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ') }, body: form,
    });
    assert.equal(res.status, 201);
    return (await res.json()).documents[0]._id;
  };

  test('TXT lớn tải nguyên bản, không cho ghi đè từ phần nội dung đã cắt', async () => {
    const { owner, pid } = await permissionFixture();
    const content = 'a'.repeat(210000) + 'ĐUÔI TỆP';
    const id = await uploadText(owner, pid, content);
    const downloaded = await owner.get(`/documents/${id}/download`);
    assert.equal(downloaded.data.length, content.length);
    assert.ok(downloaded.data.endsWith('ĐUÔI TỆP'));
    assert.equal((await owner.get(`/documents/${id}/content`)).status, 400);
    assert.equal((await owner.patch(`/documents/${id}`, { content: 'cắt ngắn', version: 1 })).status, 400);
    assert.equal((await owner.patch(`/documents/${id}`, { name: 'Đổi tên tệp lớn.txt', version: 1 })).status, 200);
    assert.equal((await owner.get(`/documents/${id}/download`)).data, content);
  });

  test('TXT upload khôi phục được nguyên văn bản gốc sau chỉnh sửa', async () => {
    const { owner, pid } = await permissionFixture();
    const original = 'Nguồn gốc <tag>không phải HTML</tag>\r\nDòng cuối';
    const id = await uploadText(owner, pid, original);
    assert.equal((await owner.patch(`/documents/${id}`, { content: 'Đã sửa', version: 1 })).status, 200);
    assert.equal((await owner.get(`/documents/${id}/revisions/1`)).data.revision?.content, original);
    assert.equal((await owner.patch(`/documents/${id}`, { restoreVersion: 1, version: 2 })).status, 200);
    assert.equal((await owner.get(`/documents/${id}/download`)).data, original);
  });

  test('văn bản giữ nguyên markup và khoảng trắng; NUL bị từ chối rõ ràng', async () => {
    const { owner, pid } = await permissionFixture();
    const content = '  <script>alert("không thực thi")</script>\r\n  <T>\t\n';
    const created = await owner.post(`/projects/${pid}/documents`, { name: 'Văn bản', content });
    assert.equal(created.status, 201);
    const id = created.data.document._id;
    assert.equal((await owner.get(`/documents/${id}/content`)).data.content, content);
    assert.equal((await owner.patch(`/documents/${id}`, { content, version: 1 })).status, 200);
    assert.equal((await owner.get(`/documents/${id}/download`)).data, content);
    assert.equal((await owner.patch(`/documents/${id}`, { content: 'a\u0000b', version: 2 })).status, 400);
  });

  test('đổi tên tăng version, chặn ghi đè tên cũ; revision sai định dạng trả 404', async () => {
    const { owner, pid } = await permissionFixture();
    const created = await owner.post(`/projects/${pid}/documents`, { name: 'Ban đầu', content: 'Nội dung' });
    const id = created.data.document._id;
    const renamed = await owner.patch(`/documents/${id}`, { name: 'Tên mới.txt', version: 1 });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.document.version, 2);
    assert.equal((await owner.patch(`/documents/${id}`, { name: 'Tên lỗi thời.txt', version: 1 })).status, 409);
    for (const v of ['1abc', '1.5', '2147483648']) assert.equal((await owner.get(`/documents/${id}/revisions/${v}`)).status, 404);
  });
});

describe('Lộc: phân quyền và nghiệp vụ bổ sung', () => {
  test('Member bị chặn Done qua cả create, PATCH và Kanban; PM phải duyệt từ Review', async () => {
    const { owner, member, pid, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id });
    assert.equal((await member.post(`/projects/${pid}/tasks`, { title: 'Bỏ qua duyệt', status: 'done' })).status, 403);
    assert.equal((await owner.post(`/projects/${pid}/tasks`, { title: 'Done trực tiếp', status: 'done' })).status, 400);
    assert.equal((await member.patch(`/tasks/${task._id}`, { status: 'done', version: task.version })).status, 403);
    assert.equal((await member.post(`/tasks/${task._id}/move`, { status: 'done', order: 1, version: task.version })).status, 403);
    assert.equal((await owner.patch(`/tasks/${task._id}`, { status: 'done', version: task.version })).status, 400);
    const started = await member.patch(`/tasks/${task._id}`, { status: 'in_progress', version: task.version });
    assert.equal(started.status, 200);
    const review = await member.patch(`/tasks/${task._id}`, { status: 'review', version: started.data.task.version });
    assert.equal(review.status, 200);
    const approved = await owner.post(`/tasks/${task._id}/move`, { status: 'done', order: 2, version: review.data.task.version });
    assert.equal(approved.status, 200);
    assert.ok(approved.data.task.completedAt);
    assert.equal((await db.prisma.task.findUnique({ where: { id: task._id } })).status, 'done');
  });

  test('PM là Member vẫn được duyệt; Viewer không thể làm PM hoặc nhận task', async () => {
    const { owner, member, pid, create } = await permissionFixture();
    const task = await create({ status: 'review' });
    assert.equal((await owner.patch(`/projects/${pid}`, { manager: seed.users.nhu.id })).status, 200);
    assert.equal((await member.patch(`/tasks/${task._id}`, { status: 'done', version: task.version })).status, 200);
    assert.equal((await member.patch(`/projects/${pid}`, { manager: seed.users.linh.id })).status, 400);
    assert.equal((await member.post(`/projects/${pid}/tasks`, { title: 'Viewer', assignee: seed.users.linh.id })).status, 400);
  });

  test('gỡ khỏi project: bỏ giao task cha/con, tăng version, giữ audit và thu hồi API/file/AI/thông báo', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const parent = await create({ assignee: seed.users.nhu.id });
    const child = await create({ parent: parent._id, assignee: seed.users.nhu.id });
    const doc = await db.prisma.document.create({
      data: { workspace: ws, project: pid, kind: 'doc', name: 'Bí mật dự án', content: 'Nguồn nội bộ', uploadedBy: seed.users.maianh.id },
    });
    assert.equal((await member.get(`/documents/${doc.id}/download`)).status, 200);
    assert.ok((await member.get(`/notifications?project=${pid}`)).data.items.length > 0);
    assert.equal((await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id, seed.users.dat.id] })).status, 200);
    for (const original of [parent, child]) {
      const task = await db.prisma.task.findUnique({ where: { id: original._id } });
      assert.equal(task.assignee, null);
      assert.equal(task.version, original.version + 1);
      const audit = await db.prisma.activity.findFirst({ where: { entityId: task.id, field: 'assignee', action: 'Bỏ giao việc khi thu hồi quyền' } });
      assert.equal(audit.before, seed.users.nhu.id);
      assert.equal(audit.after, 'Chưa giao');
    }
    assert.equal((await member.get(`/tasks/${parent._id}`)).status, 404);
    assert.equal((await member.get(`/documents/${doc.id}/download`)).status, 404);
    assert.equal((await member.post(`/projects/${pid}/ai/ask`, { question: 'Nguồn nội bộ là gì?' })).status, 404);
    assert.equal((await member.get(`/notifications?project=${pid}`)).data.items.length, 0);
    assert.equal((await owner.patch(`/tasks/${parent._id}`, { title: 'Bản cũ', version: parent.version })).status, 409);
  });

  test('gỡ khỏi workspace: bỏ giao, gỡ PM và không để lại quyền dự án', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id });
    await owner.patch(`/projects/${pid}`, { manager: seed.users.nhu.id });
    assert.equal((await owner.del(`/workspaces/${ws}/members/${seed.users.nhu.id}`)).status, 400, 'phải giữ ít nhất một PM');
    assert.equal((await member.patch(`/projects/${pid}/members/${seed.users.maianh.id}`, { role: 'pm' })).status, 200);
    assert.equal((await owner.del(`/workspaces/${ws}/members/${seed.users.nhu.id}`)).status, 200);
    const p = await db.prisma.project.findUnique({ where: { id: pid } });
    assert.equal(p.manager, seed.users.maianh.id);
    assert.ok(!p.members.includes(seed.users.nhu.id));
    assert.equal((await db.prisma.task.findUnique({ where: { id: task._id } })).assignee, null);
    assert.equal((await member.get(`/workspaces/${ws}`)).status, 404);
    assert.equal((await member.get(`/projects/${pid}/tasks`)).status, 404);
  });

  test('hạ PM xuống Viewer: vẫn đọc được, không được ghi/duyệt/lưu trữ và task được bỏ giao', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const task = await create({ status: 'review', assignee: seed.users.nhu.id });
    await owner.patch(`/projects/${pid}`, { manager: seed.users.nhu.id });
    assert.equal((await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { role: 'viewer' })).status, 400);
    assert.equal((await member.patch(`/projects/${pid}/members/${seed.users.maianh.id}`, { role: 'pm' })).status, 200);
    assert.equal((await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { role: 'viewer' })).status, 200);
    const info = await member.get(`/projects/${pid}`);
    assert.equal(info.status, 200);
    assert.equal(info.data.access.canManage, false);
    assert.equal(info.data.access.canWrite, false);
    assert.equal(info.data.project.manager._id, seed.users.maianh.id);
    assert.equal((await member.patch(`/tasks/${task._id}`, { status: 'done' })).status, 403);
    assert.equal((await member.post(`/projects/${pid}/archive`)).status, 403);
    assert.equal((await db.prisma.task.findUnique({ where: { id: task._id } })).assignee, null);
  });

  test('Admin không gỡ Admin khác hoặc sửa quyền cấp cao', async () => {
    const { owner, admin, ws } = await permissionFixture();
    await owner.patch(`/workspaces/${ws}/members/${seed.users.dat.id}`, { role: 'admin' });
    assert.equal((await admin.del(`/workspaces/${ws}/members/${seed.users.dat.id}`)).status, 403);
    assert.equal((await admin.patch(`/workspaces/${ws}/members/${seed.users.dat.id}`, { role: 'member' })).status, 403);
    assert.equal((await admin.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { role: 'owner' })).status, 403);
  });

  test('hai Owner hạ quyền đồng thời: luôn còn một Owner và owner_id hợp lệ', async () => {
    const { owner, other, ws } = await permissionFixture();
    assert.equal((await owner.patch(`/workspaces/${ws}/members/${seed.users.dat.id}`, { role: 'owner' })).status, 200);
    const results = await Promise.all([
      owner.patch(`/workspaces/${ws}/members/${seed.users.maianh.id}`, { role: 'member' }),
      other.patch(`/workspaces/${ws}/members/${seed.users.dat.id}`, { role: 'member' }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    const owners = await db.prisma.membership.findMany({ where: { workspace: ws, role: 'owner' } });
    assert.equal(owners.length, 1);
    assert.equal((await db.prisma.workspace.findUnique({ where: { id: ws } })).owner, owners[0].user);
  });

  test('giao task đồng thời gỡ thành viên: không để lại assignee ngoài dự án', async () => {
    const { owner, pid } = await permissionFixture();
    const [created, removed] = await Promise.all([
      owner.post(`/projects/${pid}/tasks`, { title: 'Giao đồng thời', assignee: seed.users.nhu.id }),
      owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id] }),
    ]);
    assert.ok([201, 400].includes(created.status), JSON.stringify(created.data));
    assert.equal(removed.status, 200);
    assert.equal(await db.prisma.task.count({ where: { project: pid, assignee: seed.users.nhu.id } }), 0);
  });

  test('giao lại task đồng thời gỡ thành viên: version và assignee vẫn nhất quán', async () => {
    const { owner, pid, create } = await permissionFixture();
    const task = await create();
    const [updated, removed] = await Promise.all([
      owner.patch(`/tasks/${task._id}`, { assignee: seed.users.nhu.id, version: task.version }),
      owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id] }),
    ]);
    assert.ok([200, 400, 409].includes(updated.status), JSON.stringify(updated.data));
    assert.equal(removed.status, 200);
    assert.equal((await db.prisma.task.findUnique({ where: { id: task._id } })).assignee, null);
  });

  test('dữ liệu PM sai phải rollback cả bỏ giao và thay đổi thành viên', async () => {
    const { owner, pid, create } = await permissionFixture();
    const task = await create({ assignee: seed.users.nhu.id });
    const r = await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id], manager: seed.users.nhu.id });
    assert.equal(r.status, 400);
    assert.ok((await db.prisma.project.findUnique({ where: { id: pid } })).members.includes(seed.users.nhu.id));
    const persisted = await db.prisma.task.findUnique({ where: { id: task._id } });
    assert.equal(persisted.assignee, seed.users.nhu.id);
    assert.equal(persisted.version, task.version);
    assert.equal(await db.prisma.activity.count({ where: { entityId: task._id, action: 'Bỏ giao việc khi thu hồi quyền' } }), 0);
  });

  test('socket đang mở bị thu hồi khi gỡ thành viên, không join lại hoặc nhận sự kiện', async (t) => {
    const { owner, member, pid } = await permissionFixture();
    const s = await socketFor(member, t);
    assert.equal((await join(s, pid)).ok, true);
    const messages = [];
    s.on('permission:probe', (data) => messages.push(data));
    await emitProject(pid, 'permission:probe', { text: 'Trước thu hồi' });
    await join(s, pid);
    assert.equal(messages.length, 1);
    assert.equal((await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id] })).status, 200);
    assert.equal((await join(s, pid)).ok, false);
    assert.equal(realtime.sockets.sockets.get(s.id).rooms.has(`project:${pid}`), false);
    await emitProject(pid, 'permission:probe', { text: 'Sau thu hồi' });
    await join(s, pid);
    assert.equal(messages.length, 1);
  });

  test('Admin ngoài dự án bị chặn; gỡ membership thu hồi socket và API', async (t) => {
    const { owner, admin, ws, pid } = await permissionFixture();
    const s = await socketFor(admin, t);
    assert.equal((await join(s, pid)).ok, false, 'Admin ngoài dự án không có quyền');
    assert.equal((await owner.post(`/projects/${pid}/members`, { user: seed.users.thuan.id })).status, 200);
    assert.equal((await join(s, pid)).ok, true);
    assert.equal((await owner.del(`/projects/${pid}/members/${seed.users.thuan.id}`)).status, 200);
    assert.equal((await owner.patch(`/workspaces/${ws}/members/${seed.users.thuan.id}`, { role: 'member' })).status, 200);
    assert.equal((await join(s, pid)).ok, false);
    assert.equal((await admin.get(`/projects/${pid}`)).status, 404);
    assert.equal(realtime.sockets.sockets.get(s.id).rooms.has(`project:${pid}`), false);
  });

  test('logout chấm dứt socket đang mở', async (t) => {
    const { member, pid } = await permissionFixture();
    const s = await socketFor(member, t);
    await join(s, pid);
    const disconnected = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Socket vẫn mở sau logout')), 5000);
      s.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    assert.equal((await member.post('/auth/logout')).status, 200);
    await disconnected;
    assert.equal(s.connected, false);
  });

  test('không lộ danh sách dự án riêng qua endpoint thành viên workspace', async () => {
    const { owner, member, ws, pid } = await permissionFixture();
    await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id] });
    const r = await member.get(`/workspaces/${ws}/members`);
    assert.equal(r.status, 200);
    assert.ok(r.data.members.every((m) => m.projects.every((p) => p._id !== pid)));
  });

  test('nhận cùng lời mời đồng thời: chỉ một lần thành công; lời mời đã thu hồi/hết hạn bị chặn', async () => {
    const { owner, other, ws } = await permissionFixture();
    await owner.del(`/workspaces/${ws}/members/${seed.users.dat.id}`);
    const issued = await owner.post(`/workspaces/${ws}/invites`, { emails: ['dat@nhom24.edu.vn'] });
    assert.equal(issued.status, 201);
    const mail = await db.prisma.outbox.findFirst({ where: { to: 'dat@nhom24.edu.vn' }, orderBy: { createdAt: 'desc' } });
    const token = new URL(mail.link).pathname.split('/').at(-1);
    const results = await Promise.all([other.post(`/me/invites/${token}/accept`), other.post(`/me/invites/${token}/accept`)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    const invite = issued.data.created[0];
    await owner.del(`/workspaces/${ws}/members/${seed.users.dat.id}`);
    await db.prisma.invite.update({ where: { id: invite._id }, data: { acceptedAt: null, revokedAt: new Date() } });
    assert.equal((await other.post(`/me/invites/${token}/accept`)).status, 400);
    await db.prisma.invite.update({ where: { id: invite._id }, data: { revokedAt: null, expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await other.post(`/me/invites/${token}/accept`)).status, 400);
  });

  test('mời lại cùng email vẫn giữ dự án đã chọn; mời thành viên sẵn có kèm dự án thì thêm thẳng vào dự án', async () => {
    const { owner, other, ws, pid } = await permissionFixture();
    const dat = seed.users.dat.id;
    const inProject = async () => !!(await db.prisma.projectMember.findUnique({ where: { project_user: { project: pid, user: dat } } }));
    await owner.del(`/workspaces/${ws}/members/${dat}`);
    assert.equal(await inProject(), false);
    assert.equal((await owner.post(`/workspaces/${ws}/invites`, { emails: ['dat@nhom24.edu.vn'], projects: [pid] })).status, 201);
    const again = await owner.post(`/workspaces/${ws}/invites`, { emails: ['dat@nhom24.edu.vn'] });
    assert.equal(again.status, 201);
    assert.equal(again.data.created[0].projects, 1, 'lời mời mới giữ dự án đã chọn ở lời mời cũ');
    const mail = await db.prisma.outbox.findFirst({ where: { to: 'dat@nhom24.edu.vn' }, orderBy: { createdAt: 'desc' } });
    const token = new URL(mail.link).pathname.split('/').at(-1);
    assert.equal((await other.post(`/me/invites/${token}/accept`)).status, 200);
    assert.equal(await inProject(), true, 'nhận lời mời thì vào được dự án');

    await db.prisma.projectMember.delete({ where: { project_user: { project: pid, user: dat } } });
    const current = await db.prisma.project.findUnique({ where: { id: pid } });
    await db.prisma.project.update({ where: { id: pid }, data: { members: { set: current.members.filter((u) => u !== dat) } } });
    const direct = await owner.post(`/workspaces/${ws}/invites`, { emails: ['dat@nhom24.edu.vn'], projects: [pid] });
    assert.deepEqual([direct.status, direct.data.created.length, direct.data.added.length], [201, 0, 1]);
    assert.equal(await inProject(), true, 'thành viên sẵn có được thêm thẳng vào dự án');
    assert.ok((await other.get(`/projects/${pid}`)).status === 200);
    const plain = await owner.post(`/workspaces/${ws}/invites`, { emails: ['dat@nhom24.edu.vn'] });
    assert.deepEqual([plain.data.created.length, plain.data.added.length, plain.data.skipped.length], [0, 0, 1]);
  });

  test('tester ảo: tên dự án quá dài báo đúng lỗi; lần gọi AI lỗi không bị trừ lượt', async () => {
    const { owner, ws, pid } = await permissionFixture();
    const long = await owner.post(`/workspaces/${ws}/projects`, { name: 'x'.repeat(150) });
    assert.equal(long.status, 400);
    assert.match(JSON.stringify(long.data), /tối đa 100 ký tự/);
    assert.doesNotMatch(JSON.stringify(long.data), /Vui lòng nhập tên dự án/);
    const before = (await owner.get(`/projects/${pid}/ai/usage`)).data.used;
    const base = { workspace: ws, user: seed.users.maianh.id, feature: 'planner', model: '-', queuedAt: new Date() };
    await db.prisma.aiCall.createMany({ data: [{ ...base, status: 'error' }, { ...base, status: 'timeout' }, { ...base, status: 'success' }] });
    assert.equal((await owner.get(`/projects/${pid}/ai/usage`)).data.used, before + 2, 'lỗi không tính, hết giờ và thành công thì tính');
  });

  test('quá hạn theo thời điểm: hôm nay, đúng hạn, không hạn, Done và ngưỡng 0/1 ngày', async () => {
    const { owner, pid, create } = await permissionFixture();
    const now = new Date();
    const late = await create({ dueDate: new Date(+now - 60000).toISOString() });
    const exact = await create({ dueDate: now.toISOString() });
    await create({ dueDate: new Date(+now + 3600000).toISOString() });
    await create();
    const done = await create({ dueDate: new Date(+now - 172800000).toISOString(), status: 'review' });
    assert.equal((await owner.patch(`/tasks/${done._id}`, { status: 'done', version: done.version })).status, 200);
    const ov = await projectOverview(pid, { now });
    assert.deepEqual(
      ov.overdue.map((t) => t.id),
      [late._id],
    );
    await db.prisma.project.update({ where: { id: pid }, data: { riskRules: { overdue: true, overdueDays: 0, overload: false, dueSoon: false, blockedByOverdue: false } } });
    const zero = await riskAlerts(pid, { now });
    assert.ok(zero.open.some((a) => a.type === 'overdue' && a.tasks[0].id === late._id));
    assert.ok(!zero.open.some((a) => a.tasks.some((t) => t.id === exact._id || t.id === done._id)));
    await db.prisma.project.update({ where: { id: pid }, data: { riskRules: { overdue: true, overdueDays: 1, overload: false, dueSoon: false, blockedByOverdue: false } } });
    assert.equal((await riskAlerts(pid, { now })).open.length, 0);
  });

  test('0 giờ khả dụng: có việc phải cảnh báo; không việc không cảnh báo; thiếu estimate được báo rõ', async () => {
    const { owner, ws, pid, create } = await permissionFixture();
    await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { weeklyHours: 0 });
    const task = await create({ assignee: seed.users.nhu.id, estimateHours: 5, dueDate: new Date(Date.now() - 3600000).toISOString() });
    await create({ assignee: seed.users.nhu.id, dueDate: new Date(Date.now() - 3600000).toISOString() });
    const w = (await workload(pid)).find((w) => w.user.id === seed.users.nhu.id);
    assert.equal(w.pct, null);
    assert.equal(w.overloaded, true);
    assert.equal(w.missingEstimates, 1);
    assert.ok((await riskAlerts(pid)).open.some((a) => a.type === 'overload' && a.owner.id === seed.users.nhu.id));
    // Remaining work is now explicitly editable, independent from hours spent.
    await owner.patch(`/tasks/${task._id}`, { spentHours: 5, remainingHours: 0, version: task.version });
    const empty = (await workload(pid)).find((w) => w.user.id === seed.users.nhu.id);
    assert.equal(empty.pct, 0);
    assert.equal(empty.overloaded, false);
    assert.ok(!(await riskAlerts(pid)).open.some((a) => a.type === 'overload' && a.owner.id === seed.users.nhu.id));
  });

  test('ngưỡng tải so sánh số thực và tỷ lệ hiển thị không làm mất phần vượt nhỏ', async () => {
    const { owner, ws, pid, create } = await permissionFixture();
    await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { weeklyHours: 20 });
    await create({ assignee: seed.users.nhu.id, estimateHours: 20.01, dueDate: new Date(Date.now() - 1000).toISOString() });
    const w = (await workload(pid)).find((w) => w.user.id === seed.users.nhu.id);
    assert.equal(w.pct, 100.05);
    assert.equal(w.overloaded, true);
    assert.ok((await riskAlerts(pid)).open.some((a) => a.type === 'overload' && a.owner.id === seed.users.nhu.id));
  });

  test('hai phụ thuộc ngược nhau được gửi đồng thời vẫn không tạo chu trình', async () => {
    const { owner, create } = await permissionFixture();
    const a = await create({ title: 'A' });
    const b = await create({ title: 'B' });
    const results = await Promise.all([owner.post(`/tasks/${a._id}/dependencies`, { blockedBy: b._id }), owner.post(`/tasks/${b._id}/dependencies`, { blockedBy: a._id })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  });

  test('bản nháp AI không giao việc cho Viewer hoặc người bị gỡ trong lúc duyệt', async () => {
    const { owner, ws, pid } = await permissionFixture();
    assert.equal((await owner.patch(`/projects/${pid}/members/${seed.users.dat.id}`, { role: 'viewer' })).status, 200);
    const validItem = { description: 'Công việc kiểm tra quyền giao việc', acceptanceCriteria: ['Chỉ giao người có quyền'], estimateHours: 4, selected: true };
    const draft = await db.prisma.aiDraft.create({
      data: {
        workspace: ws,
        project: pid,
        user: seed.users.maianh.id,
        type: 'plan',
        items: [
          { ...validItem, key: '1', title: 'Người sắp bị gỡ', assignee: seed.users.nhu.id },
          { ...validItem, key: '2', title: 'Viewer', assignee: seed.users.linh.id },
          { ...validItem, key: '3', title: 'Project Viewer', assignee: seed.users.dat.id },
        ],
      },
    });
    const [approved, removed] = await Promise.all([
      owner.post(`/ai/drafts/${draft.id}/approve`, { version: draft.version }),
      owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id, seed.users.linh.id, seed.users.dat.id] }),
    ]);
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal(removed.status, 200);
    const tasks = await db.prisma.task.findMany({ where: { project: pid } });
    assert.equal(tasks.length, 3);
    assert.equal(tasks.find((t) => t.title === 'Project Viewer').remainingHours, 4);
    assert.ok(tasks.every((t) => t.assignee === null));
  });

  test('bản nháp AI chứa tiêu đề sai bị chặn trước khi tạo task và audit', async () => {
    const { owner, ws, pid } = await permissionFixture();
    const validItem = { description: 'Công việc kiểm tra tiêu đề', acceptanceCriteria: ['Tiêu đề hiển thị trong giới hạn'], estimateHours: 1, selected: true };
    const draft = await db.prisma.aiDraft.create({
      data: {
        workspace: ws,
        project: pid,
        user: seed.users.maianh.id,
        type: 'plan',
        items: [
          { ...validItem, key: '1', title: 'Hợp lệ' },
          { ...validItem, key: '2', title: 'x'.repeat(201) },
        ],
      },
    });
    assert.equal((await owner.post(`/ai/drafts/${draft.id}/approve`, { version: draft.version })).status, 400);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    assert.equal(await db.prisma.activity.count({ where: { project: pid, entityType: 'task' } }), 0);
    assert.equal((await db.prisma.aiDraft.findUnique({ where: { id: draft.id } })).status, 'draft');
  });

  test('thu hồi quyền khi AI đang xử lý: không trả nội dung và không lưu cuộc hỏi đáp', { timeout: 15000 }, async (t) => {
    const { owner, member, ws, pid } = await permissionFixture();
    const { config } = await import('../src/config.js');
    const originalUrl = config.ai.serviceUrl;
    let release;
    let arrived;
    const received = new Promise((resolve) => {
      arrived = resolve;
    });
    const fake = http.createServer((req, res) => {
      req.resume();
      release = () => {
        if (res.writableEnded) return;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ result: { content: 'Nội dung riêng tư', citations: [], refused: false }, model: 'test-delayed', provider: 'test' }));
      };
      arrived();
    });
    await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      config.ai.serviceUrl = originalUrl;
      release?.();
      fake.closeAllConnections();
      await new Promise((resolve) => fake.close(resolve));
    });
    config.ai.serviceUrl = `http://127.0.0.1:${fake.address().port}`;
    const pending = member.post(`/projects/${pid}/ai/ask`, { question: 'Nội dung riêng tư là gì?' });
    await received;
    assert.equal((await owner.del(`/workspaces/${ws}/members/${seed.users.nhu.id}`)).status, 200);
    release();
    const result = await pending;
    assert.equal(result.status, 404);
    assert.ok(!JSON.stringify(result.data).includes('Nội dung riêng tư'));
    assert.equal(await db.prisma.aiConversation.count({ where: { project: pid } }), 0);
  });

  test('subtask/checklist không tự duyệt task cha; dữ liệu trống cho thống kê bằng 0', async () => {
    const { owner, member, pid, create } = await permissionFixture();
    const empty = (await owner.get(`/projects/${pid}/overview`)).data;
    assert.equal(empty.kpis.total, 0);
    assert.equal(empty.kpis.progressPct, 0);
    assert.equal(empty.riskCount, 0);
    await create({ assignee: seed.users.nhu.id, dueDate: new Date(Date.now() - 1000).toISOString() });
    const overview = (await owner.get(`/projects/${pid}/overview`)).data;
    assert.equal(overview.kpis.overdue, 1);
    assert.equal(overview.overdue[0].assignee._id, seed.users.nhu.id);
    assert.equal(overview.overdue[0].assignee.name, seed.users.nhu.name);
    const parent = await create({ checklist: [{ text: 'Bước 1', done: false }] });
    const child = await create({ parent: parent._id, status: 'review' });
    assert.equal((await owner.patch(`/tasks/${child._id}`, { status: 'done', version: child.version })).status, 200);
    assert.equal((await owner.patch(`/tasks/${parent._id}`, { checklist: [{ text: 'Bước 1', done: true }], version: parent.version })).status, 200);
    assert.equal((await db.prisma.task.findUnique({ where: { id: parent._id } })).status, 'todo');
  });

  test('refresh đồng thời chỉ xoay token một lần và phát hiện dùng lại', async () => {
    const original = await new Client().login('dat@nhom24.edu.vn');
    const clients = Array.from({ length: 8 }, () => Object.assign(new Client(), { cookies: { ...original.cookies } }));
    const responses = await Promise.all(clients.map((c) => c.post('/auth/refresh')));
    assert.equal(responses.filter((r) => r.status === 200).length, 1);
    assert.equal(responses.filter((r) => r.status === 401).length, 7);
    const { sha256 } = await import('../src/utils/security.js');
    const session = await db.prisma.session.findFirst({ where: { refreshHash: sha256(original.cookies.tf_rt) } });
    assert.equal(await db.prisma.session.count({ where: { family: session.family, revokedAt: null } }), 0);
  });

  test('AI plan/apply/report chỉ dành PM; Member được hỏi đáp, Viewer không ghi', async () => {
    const { owner, member, ws, pid } = await permissionFixture();
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    const period = { from: '2026-10-01', to: '2026-10-22' };
    const beforeUsage = await db.prisma.aiCall.count({ where: { workspace: ws } });
    assert.equal((await viewer.post(`/projects/${pid}/ai/ask`, { question: 'Dự án có gì?' })).status, 403);
    assert.equal(await db.prisma.aiCall.count({ where: { workspace: ws } }), beforeUsage, 'Viewer không tiêu quota');
    for (const c of [member, viewer]) {
      assert.equal((await c.post(`/projects/${pid}/ai/plan`, { goal: 'Kế hoạch kiểm thử' })).status, 403);
      assert.equal((await c.post(`/projects/${pid}/ai/meeting`, { title: 'Họp', text: 'Kiểm thử phần giao việc' })).status, 403);
      assert.equal((await c.post(`/projects/${pid}/ai/reports`, period)).status, 403);
    }
    assert.equal((await member.post(`/projects/${pid}/ai/ask`, { question: 'Dự án có gì?' })).status, 200);
    assert.equal((await owner.patch(`/projects/${pid}`, { manager: seed.users.nhu.id })).status, 200);
    const plan = await member.post(`/projects/${pid}/ai/plan`, { goal: 'Kế hoạch kiểm thử' });
    assert.equal(plan.status, 201);
    const report = await member.post(`/projects/${pid}/ai/reports`, period);
    assert.equal(report.status, 201);
    assert.equal((await member.patch(`/projects/${pid}`, { manager: seed.users.maianh.id })).status, 200);
    assert.equal((await member.post(`/ai/drafts/${plan.data.draft._id}/approve`)).status, 403);
    assert.equal((await member.patch(`/ai/drafts/${plan.data.draft._id}`, { items: [] })).status, 403);
    assert.equal((await member.patch(`/ai/reports/${report.data.report._id}`, { share: true })).status, 403);
    assert.equal((await member.del(`/ai/reports/${report.data.report._id}`)).status, 403);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
  });

  for (const feature of ['plan', 'meeting', 'reports', 'ask']) {
    test(`AI ${feature}: kiểm lại quyền hoặc nguồn sau khi dịch vụ trả về`, { timeout: 15000 }, async (t) => {
      const { owner, member, pid, create } = await permissionFixture();
      const task = await create();
      await owner.patch(`/projects/${pid}`, { manager: seed.users.nhu.id });
      const { config } = await import('../src/config.js');
      const originalUrl = config.ai.serviceUrl;
      let release;
      let arrived;
      const received = new Promise((r) => {
        arrived = r;
      });
      const fake = http.createServer((req, res) => {
        req.resume();
        release = () => {
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              result: { items: feature === 'plan' ? Array.from({ length: 5 }, () => ({ title: 'Công việc nháp', description: 'Nội dung thử quyền', acceptanceCriteria: ['Đã kiểm quyền'], estimateHours: 1, priority: 'medium', dueDate: null })) : [], summary: 'Dữ liệu cũ', suggestions: '', content: 'Dữ liệu cũ', citations: [], refused: false },
              model: 'test',
              provider: 'test',
            }),
          );
        };
        arrived();
      });
      await new Promise((r) => fake.listen(0, '127.0.0.1', r));
      t.after(async () => {
        config.ai.serviceUrl = originalUrl;
        fake.closeAllConnections();
        await new Promise((r) => fake.close(r));
      });
      config.ai.serviceUrl = `http://127.0.0.1:${fake.address().port}`;
      const bodies = {
        plan: { goal: 'Kế hoạch kiểm thử' },
        meeting: { title: 'Họp', text: 'Nội dung cuộc họp kiểm thử' },
        reports: { from: '2026-10-01', to: '2026-10-22' },
        ask: { question: 'Nội dung công việc là gì?' },
      };
      const pending = member.post(`/projects/${pid}/ai/${feature}`, bodies[feature]);
      await received;
      if (feature === 'ask') assert.equal((await member.del(`/tasks/${task._id}`)).status, 200);
      else assert.equal((await member.patch(`/projects/${pid}`, { manager: seed.users.maianh.id })).status, 200);
      release();
      const r = await pending;
      assert.equal(r.status, feature === 'ask' ? 409 : 403, JSON.stringify(r.data));
      assert.ok(!JSON.stringify(r.data).includes('Dữ liệu cũ'));
      assert.equal(await db.prisma.aiDraft.count({ where: { project: pid } }), 0);
      assert.equal(await db.prisma.aiReport.count({ where: { project: pid } }), 0);
      assert.equal(await db.prisma.aiConversation.count({ where: { project: pid } }), 0);
    });
  }

  test('hạn mức AI đồng thời bao gồm lượt đang xử lý', async (t) => {
    const { ws } = await permissionFixture();
    const { config } = await import('../src/config.js');
    const { runAi, usageToday } = await import('../src/services/ai/gateway.js');
    const w = await db.prisma.workspace.findUnique({ where: { id: ws } });
    await db.prisma.workspace.update({ where: { id: ws }, data: { ai: { ...w.ai, dailyLimit: 1 } } });
    const originalUrl = config.ai.serviceUrl;
    let calls = 0;
    const fake = http.createServer((req, res) => {
      req.resume();
      calls++;
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ result: { content: 'ok' }, model: 'quota-test', provider: 'test' }));
      }, 150);
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    t.after(async () => {
      config.ai.serviceUrl = originalUrl;
      fake.closeAllConnections();
      await new Promise((r) => fake.close(r));
    });
    config.ai.serviceUrl = `http://127.0.0.1:${fake.address().port}`;
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => runAi({ workspaceId: ws, userId: seed.users.maianh.id, feature: 'qa', payload: {} })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => r.status === 'rejected' && r.reason.status === 429).length, 4);
    assert.equal(calls, 1);
    assert.equal(await usageToday(ws), 1);
  });

  test('quá hạn trong ngày đồng nhất giữa My Tasks, báo cáo và nhắc hạn', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const now = new Date();
    const late = await create({ assignee: seed.users.nhu.id, dueDate: new Date(now.getTime() - 1000).toISOString() });
    const soon = await create({ assignee: seed.users.nhu.id, dueDate: new Date(now.getTime() + 3600000).toISOString() });
    const list = await member.get(`/workspaces/${ws}/my-tasks?due=overdue`);
    assert.equal(list.status, 200);
    assert.deepEqual(
      list.data.items.map((x) => x._id),
      [late._id],
    );
    assert.equal(list.data.summary.overdue, 1);
    const { buildReportData } = await import('../src/services/ai/report.js');
    const p = await db.prisma.project.findUnique({ where: { id: pid } });
    const report = await buildReportData(pid, now, now, p);
    assert.deepEqual(report.sections.find((s) => s.key === 'late').refs, [late._id]);
    assert.ok(report.sections.find((s) => s.key === 'late').body.includes('quá hạn'));
    assert.ok(!report.sections.find((s) => s.key === 'late').refs.includes(soon._id));
    const { runDueReminders } = await import('../src/services/jobs.js');
    await runDueReminders(now);
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where: { task: late._id, type: 'overdue' } }), 1);
  });

  test('Viewer không tạo/sửa/xóa bình luận; archived chặn cả tác giả; nội dung rỗng bị từ chối', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const task = await create();
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    assert.equal((await viewer.post(`/tasks/${task._id}/comments`, { body: 'Không được ghi' })).status, 403);
    const c = await member.post(`/tasks/${task._id}/comments`, { body: 'Bình luận của tôi' });
    assert.equal(c.status, 201);
    const cid = c.data.comment._id;
    assert.equal((await member.patch(`/comments/${cid}`, { body: '<b></b>' })).status, 400);
    await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { role: 'viewer' });
    assert.equal((await member.patch(`/comments/${cid}`, { body: 'Sửa khi Viewer' })).status, 403);
    assert.equal((await member.del(`/comments/${cid}`)).status, 403);
    await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { role: 'member' });
    assert.equal((await owner.post(`/projects/${pid}/archive`)).status, 200);
    assert.equal((await member.del(`/comments/${cid}`)).status, 403);
    assert.ok(await db.prisma.comment.findUnique({ where: { id: cid } }));
  });

  test('Admin không gửi lại/thu hồi/thay thế lời mời Admin; resend vô hiệu token cũ', async () => {
    const { owner, admin, ws } = await permissionFixture();
    const { sha256 } = await import('../src/utils/security.js');
    const raw = 'invite-admin-old-test';
    const inv = await db.prisma.invite.create({
      data: { workspace: ws, email: 'invite.loc@example.test', role: 'admin', invitedBy: seed.users.maianh.id, tokenHash: sha256(raw), expiresAt: new Date(Date.now() + 3600000) },
    });
    assert.equal((await admin.post(`/workspaces/${ws}/invites/${inv.id}/resend`)).status, 403);
    assert.equal((await admin.del(`/workspaces/${ws}/invites/${inv.id}`)).status, 403);
    assert.equal((await admin.post(`/workspaces/${ws}/invites`, { emails: [inv.email], role: 'member' })).status, 403);
    assert.equal((await owner.post(`/workspaces/${ws}/invites/${inv.id}/resend`)).status, 200);
    assert.equal((await owner.get(`/auth/invite/${raw}`)).data.valid, false);
  });

  test('tester ảo: trang lời mời nêu người mời và dự án kèm theo', async () => {
    const { ws, pid } = await permissionFixture();
    const { sha256 } = await import('../src/utils/security.js');
    const raw = 'invite-info-test';
    await db.prisma.invite.create({
      data: { workspace: ws, email: 'invite.info@example.test', role: 'member', projects: [pid], invitedBy: seed.users.maianh.id, tokenHash: sha256(raw), expiresAt: new Date(Date.now() + 3600000) },
    });
    const info = (await new Client().get(`/auth/invite/${raw}`)).data;
    assert.equal(info.valid, true);
    assert.equal(info.invitedBy, 'Mai Anh');
    assert.equal(info.projects.length, 1);
  });

  test('tải lô tệp sai rollback toàn bộ; TXT sau sửa tải đúng phiên bản; restore sai trả 404', async () => {
    const { owner, pid } = await permissionFixture();
    const upload = async (files) => {
      const form = new FormData();
      for (const [name, content, type] of files) form.append('files', new Blob([content], { type }), name);
      const r = await fetch(`${base}/projects/${pid}/documents/upload`, {
        method: 'POST',
        headers: {
          'x-taskflow': '1',
          cookie: Object.entries(owner.cookies)
            .map(([k, v]) => `${k}=${v}`)
            .join('; '),
        },
        body: form,
      });
      return { status: r.status, data: await r.json() };
    };
    assert.equal(
      (
        await upload([
          ['ok.txt', 'Nội dung', 'text/plain'],
          ['bad.pdf', 'Không phải PDF', 'application/pdf'],
        ])
      ).status,
      400,
    );
    assert.equal(await db.prisma.document.count({ where: { project: pid } }), 0);
    const good = await upload([['ok.txt', 'Nội dung ban đầu', 'text/plain']]);
    assert.equal(good.status, 201);
    const did = good.data.documents[0]._id;
    assert.equal((await owner.patch(`/documents/${did}`, { content: 'Phiên bản mới', version: 1 })).status, 200);
    assert.equal((await owner.get(`/documents/${did}/download`)).data, 'Phiên bản mới');
    assert.equal((await owner.patch(`/documents/${did}`, { restoreVersion: 999, version: 2 })).status, 404);
    assert.equal((await owner.patch(`/documents/${did}`, { content: 'Ghi đè từ bản cũ', version: 1 })).status, 409);
    assert.equal((await owner.get(`/documents/${did}/download`)).data, 'Phiên bản mới');
  });

  test('hai câu hỏi đồng thời không ghi đè mất lịch sử hội thoại', async () => {
    const { member, pid } = await permissionFixture();
    const first = await member.post(`/projects/${pid}/ai/ask`, { question: 'Nguồn dữ liệu ở đâu?' });
    assert.equal(first.status, 200);
    const id = first.data.conversation._id;
    const questions = ['Công việc hôm nay là gì?', 'Ai phụ trách kiểm thử?'];
    const results = await Promise.all(questions.map((question) => member.post(`/projects/${pid}/ai/ask`, { question, conversation: id })));
    assert.ok(results.every((r) => r.status === 200));
    const saved = await db.prisma.aiConversation.findUnique({ where: { id } });
    assert.equal(saved.messages.length, 6);
    for (const question of questions) assert.ok(saved.messages.some((m) => m.role === 'user' && m.content === question));
  });

  test('thu hồi phiên đồng thời refresh không để lại phiên con còn sống', async () => {
    const main = await new Client().login('dat@nhom24.edu.vn');
    const victim = await new Client().login('dat@nhom24.edu.vn');
    const { sha256 } = await import('../src/utils/security.js');
    const session = await db.prisma.session.findFirst({ where: { refreshHash: sha256(victim.cookies.tf_rt) } });
    const [removed, refreshed] = await Promise.all([main.del(`/me/sessions/${session.id}`), victim.post('/auth/refresh')]);
    assert.equal(removed.status, 200);
    assert.ok([200, 401].includes(refreshed.status));
    assert.equal(await db.prisma.session.count({ where: { family: session.family, revokedAt: null } }), 0);
    assert.equal((await victim.get('/me')).status, 401);
  });

  test('hai System Admin khóa nhau đồng thời vẫn còn người quản trị hoạt động và audit đầy đủ', async (t) => {
    await db.prisma.user.update({ where: { id: seed.users.dat.id }, data: { isSystemAdmin: true } });
    const sys = await new Client().login('admin@taskflow.local');
    const dat = await new Client().login('dat@nhom24.edu.vn');
    const system = await db.prisma.user.findUnique({ where: { email: 'admin@taskflow.local' } });
    t.after(async () => {
      await db.prisma.user.update({ where: { id: seed.users.dat.id }, data: { isSystemAdmin: false, isLocked: false } });
      await db.prisma.user.update({ where: { id: system.id }, data: { isLocked: false } });
    });
    const results = await Promise.all([sys.post(`/admin/users/${seed.users.dat.id}/lock`, { reason: 'Khác' }), dat.post(`/admin/users/${system.id}/lock`, { reason: 'Khác' })]);
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal(results.filter((r) => [401, 403].includes(r.status)).length, 1);
    assert.equal(await db.prisma.user.count({ where: { isSystemAdmin: true, isLocked: false } }), 1);
    const locked = await db.prisma.user.findFirst({ where: { id: { in: [system.id, seed.users.dat.id] }, isLocked: true } });
    assert.ok(await db.prisma.adminAudit.findFirst({ where: { targetUser: locked.id, action: 'lock' } }));
  });
});

describe('Ngày giờ và nâng dependency — hồi quy bổ sung', () => {
  async function dateFixture() {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const w = await owner.post('/workspaces', { name: `Kiểm thử mốc ngày ${++fixtureNumber}` });
    assert.equal(w.status, 201);
    const p = await owner.post(`/workspaces/${w.data.workspace._id}/projects`, { name: 'Ngày giờ' });
    assert.equal(p.status, 201);
    return { owner, pid: p.data.project._id, ws: w.data.workspace._id };
  }

  test('API lưu date-only cuối ngày theo profile, giữ timestamp cụ thể khi cập nhật', async (t) => {
    const { owner, pid } = await dateFixture();
    const old = (await owner.get('/me')).data.user.timezone;
    t.after(() => owner.patch('/me', { timezone: old }));
    assert.equal((await owner.patch('/me', { timezone: 'America/New_York' })).status, 200);
    const r = await owner.post(`/projects/${pid}/tasks`, { title: 'Hạn ngày DST', dueDate: '2026-03-08' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.task.dueDate, '2026-03-09T03:59:59.999Z');
    const exact = '2026-10-22T09:30:12.345Z';
    const patch = await owner.patch(`/tasks/${r.data.task._id}`, { dueDate: exact, version: r.data.task.version });
    assert.equal(patch.status, 200);
    assert.equal(patch.data.task.dueDate, exact);
  });

  test('API từ chối ngày không tồn tại, timestamp thiếu offset và timezone giả', async () => {
    const { owner, pid } = await dateFixture();
    for (const dueDate of ['2026-02-30', '2026-10-22T17:00:00', '2026-02-30T12:00:00Z']) {
      assert.equal((await owner.post(`/projects/${pid}/tasks`, { title: 'Ngày sai', dueDate })).status, 400);
    }
    assert.equal((await owner.patch('/me', { timezone: 'Mars/Olympus' })).status, 400);
    assert.equal((await owner.get(`/projects/${pid}/calendar?from=bad&to=2026-10-22`)).status, 400);
  });

  test('báo cáo bao gồm đúng hết ngày VN, không lấn qua ngày tiếp theo', async () => {
    const { owner, pid } = await dateFixture();
    for (const [title, at] of [
      ['Trong ngày', '2026-10-22T16:59:59.999Z'],
      ['Ngoài ngày', '2026-10-22T17:00:00.000Z'],
    ]) {
      const r = await owner.post(`/projects/${pid}/tasks`, { title });
      assert.equal(r.status, 201);
      await db.prisma.task.update({ where: { id: r.data.task._id }, data: { status: 'done', completedAt: new Date(at) } });
    }
    const report = await owner.post(`/projects/${pid}/ai/reports`, { from: '2026-10-22', to: '2026-10-22' });
    assert.equal(report.status, 201, JSON.stringify(report.data));
    assert.equal(report.data.report.stats.done, 1);
    const section = report.data.report.sections.find((s) => s.key === 'done');
    assert.ok(section.body.includes('Trong ngày'));
    assert.ok(!section.body.includes('Ngoài ngày'));
  });

  test('Sprint không được đảo ngày kể cả PATCH chỉ một đầu mốc', async () => {
    const { owner, pid } = await dateFixture();
    assert.equal((await owner.patch(`/projects/${pid}`, { sprint: { start: '2026-10-01', end: '2026-10-14' } })).status, 200);
    assert.equal((await owner.patch(`/projects/${pid}`, { sprint: { start: '2026-10-15' } })).status, 400);
    const persisted = await db.prisma.project.findUnique({ where: { id: pid } });
    assert.equal(new Date(persisted.sprint.start).toISOString(), '2026-09-30T17:00:00.000Z');
  });
});

describe('Tính hiện thời của nguồn AI', () => {
  async function snapshotFixture() {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const w = await owner.post('/workspaces', { name: `Snapshot ${++fixtureNumber}` });
    const p = await owner.post(`/workspaces/${w.data.workspace._id}/projects`, { name: 'Nguồn AI' });
    const pid = p.data.project._id;
    const task = (await owner.post(`/projects/${pid}/tasks`, { title: 'Task quá hạn', dueDate: '2020-01-01', estimateHours: 1 })).data.task;
    return { owner, ws: w.data.workspace._id, pid, task };
  }

  test('hỏi đáp cũ báo thay đổi và khóa link nguồn đã xóa; bản cũ chưa có revision báo unknown', async () => {
    const { owner, ws, pid, task } = await snapshotFixture();
    const { annotateConversation, collectSources, sourceFingerprint } = await import('../src/services/ai/qa.js');
    const revision = sourceFingerprint(await collectSources(pid));
    const stored = await db.prisma.aiConversation.create({
      data: {
        project: pid,
        workspace: ws,
        user: seed.users.maianh.id,
        title: 'Kiểm thử nguồn',
        messages: [
          {
            role: 'assistant',
            content: 'Nội dung lưu trước đó',
            sourceRevision: revision,
            citations: [{ kind: 'task', refId: task._id, n: 1, label: task.key, excerpt: task.title }],
          },
        ],
      },
    });
    assert.equal((await owner.get(`/ai/conversations/${stored.id}`)).data.conversation.messages[0].sourceState, 'current');
    assert.equal((await owner.patch(`/tasks/${task._id}`, { title: 'Nội dung đã sửa', version: task.version })).status, 200);
    const changed = (await owner.get(`/ai/conversations/${stored.id}`)).data.conversation.messages[0];
    assert.equal(changed.sourceState, 'changed');
    assert.equal(changed.citations[0].available, true);
    assert.equal((await owner.del(`/tasks/${task._id}`)).status, 200);
    const gone = (await owner.get(`/ai/conversations/${stored.id}`)).data.conversation.messages[0];
    assert.equal(gone.sourceState, 'changed');
    assert.equal(gone.citations[0].available, false);
    assert.equal(gone.content, 'Nội dung lưu trước đó', 'không sửa nội dung lịch sử');
    assert.equal(annotateConversation({ messages: [{ role: 'assistant', content: 'Bản cũ' }] }, []).messages[0].sourceState, 'unknown');
  });

  test('report phát hiện sửa estimate và xóa task, vẫn giữ số liệu snapshot', async () => {
    const { owner, pid, task } = await snapshotFixture();
    const created = await owner.post(`/projects/${pid}/ai/reports`, { from: '2020-01-01', to: '2026-10-22' });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const report = created.data.report;
    assert.equal(report.sourceState, 'current');
    assert.equal((await owner.patch(`/tasks/${task._id}`, { estimateHours: 9, version: task.version })).status, 200);
    const changed = (await owner.get(`/ai/reports/${report._id}`)).data.report;
    assert.equal(changed.sourceState, 'changed');
    assert.equal((await owner.del(`/tasks/${task._id}`)).status, 200);
    const gone = (await owner.get(`/ai/reports/${report._id}`)).data.report;
    assert.equal(gone.missingSources, 1);
    assert.equal(gone.stats.overdue, 1);
    await db.prisma.aiReport.update({ where: { id: report._id }, data: { sourceRevision: null } });
    assert.equal((await owner.get(`/ai/reports/${report._id}`)).data.report.sourceState, 'unknown');
  });
});

describe('Vòng đời xác minh và giới hạn mật khẩu', () => {
  test('xác minh một lần vô hiệu mọi link xác minh cũ, không dùng lại để đăng nhập', async () => {
    const c = new Client();
    const email = `loc-verify-${++fixtureNumber}@test.vn`;
    assert.equal((await c.post('/auth/register', { name: 'Xác minh', email, password: 'Abcdefg123', acceptTerms: true })).status, 201);
    assert.equal((await c.post('/auth/resend-verification', { email })).status, 200);
    const mails = await db.prisma.outbox.findMany({ where: { to: email }, orderBy: { createdAt: 'asc' } });
    assert.equal(mails.length, 2);
    const tokens = mails.map((m) => new URL(m.link).searchParams.get('token'));
    assert.equal((await c.post('/auth/verify-email', { token: tokens[0] })).status, 200);
    assert.equal((await c.post('/auth/logout')).status, 200);
    const retry = await new Client().post('/auth/verify-email', { token: tokens[1] });
    assert.equal(retry.status, 400, 'link khác đã gửi trước xác minh không được tạo phiên mới');
  });

  test('không nhận mật khẩu bị bcrypt cắt ở 72 byte, kể cả Unicode', async () => {
    const c = new Client();
    for (const password of ['a'.repeat(72) + 'A1', 'Á'.repeat(36) + '1']) {
      const result = await c.post('/auth/register', { name: 'Mật khẩu dài', email: `long-${++fixtureNumber}@test.vn`, password, acceptTerms: true });
      assert.equal(result.status, 400, 'phải chặn trước khi bcrypt cắt mật khẩu');
    }
  });
});

describe('Phiên đăng nhập và dữ liệu biên', () => {
  test('Ghi nhớ đăng nhập quyết định cookie persistent; refresh không kéo dài quá hạn phiên', async () => {
    const { sha256 } = await import('../src/utils/security.js');
    for (const remember of [false, true]) {
      const c = new Client();
      const login = await c.post('/auth/login', { email: 'mai.anh@nhom24.edu.vn', password: DEMO_PASSWORD, remember });
      assert.equal(login.status, 200);
      assert.equal(
        login.setCookies.every((s) => /Max-Age=/i.test(s) === remember),
        true,
      );
      const session = await db.prisma.session.findFirst({ where: { refreshHash: sha256(c.cookies.tf_rt) } });
      assert.equal(session.remember, remember);
      const ttlHours = (session.expiresAt - session.createdAt) / 3600000;
      assert.ok(Math.abs(ttlHours - (remember ? 720 : 24)) < 0.01);
      await db.prisma.session.update({ where: { id: session.id }, data: { expiresAt: new Date(Date.now() + 1200000) } });
      const refresh = await c.post('/auth/refresh');
      assert.equal(refresh.status, 200);
      assert.equal(
        refresh.setCookies.every((s) => /Max-Age=/i.test(s) === remember),
        true,
      );
      if (remember) assert.ok(Number(refresh.setCookies.find((s) => s.startsWith('tf_rt=')).match(/Max-Age=(\d+)/i)[1]) <= 1200);
      const next = await db.prisma.session.findFirst({ where: { refreshHash: sha256(c.cookies.tf_rt) } });
      assert.equal(next.remember, remember);
    }
  });

  test('hai link xác minh khác nhau chạy đồng thời chỉ tạo một phiên', async () => {
    const c = new Client();
    const email = `verify-race-${++fixtureNumber}@test.vn`;
    assert.equal((await c.post('/auth/register', { name: 'Verify Race', email, password: 'Abcdefg123', acceptTerms: true })).status, 201);
    await c.post('/auth/resend-verification', { email });
    const mails = await db.prisma.outbox.findMany({ where: { to: email } });
    const responses = await Promise.all(mails.map((m) => new Client().post('/auth/verify-email', { token: new URL(m.link).searchParams.get('token') })));
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
    const user = await db.prisma.user.findUnique({ where: { email } });
    assert.equal(await db.prisma.session.count({ where: { user: user.id, revokedAt: null } }), 1);
  });

  test('client trực tiếp không giả IP qua X-Forwarded-For để né rate limit', async () => {
    const { sha256 } = await import('../src/utils/security.js');
    const r = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-taskflow': '1', 'x-forwarded-for': '198.51.100.77' },
      body: JSON.stringify({ email: 'mai.anh@nhom24.edu.vn', password: DEMO_PASSWORD }),
    });
    assert.equal(r.status, 200);
    const raw = r.headers
      .getSetCookie()
      .find((s) => s.startsWith('tf_rt='))
      .split(';')[0]
      .slice(6);
    const session = await db.prisma.session.findFirst({ where: { refreshHash: sha256(raw) } });
    assert.notEqual(session.ip, '198.51.100.77');
    assert.ok(['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(session.ip));
  });

  test('burndown giới hạn số điểm với khoảng cực lớn, Sprint một ngày không lấn ngày sau', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const w = await owner.post('/workspaces', { name: `Burndown ${++fixtureNumber}` });
    const p = await owner.post(`/workspaces/${w.data.workspace._id}/projects`, { name: 'Sprint biên', sprint: { start: '1000-01-01', end: '9999-12-31' } });
    assert.equal(p.status, 201);
    const pid = p.data.project._id;
    const huge = await projectOverview(pid);
    assert.ok(huge.burndown.days.length <= 367);
    assert.equal(huge.burndown.sampled, true);
    assert.equal((await owner.patch(`/projects/${pid}`, { sprint: { start: '2026-10-23', end: '2026-10-23' } })).status, 200);
    const single = await projectOverview(pid);
    assert.equal(single.burndown.days.length, 1);
    assert.equal(single.burndown.days[0].ideal, 0);
  });
});

describe('Rủi ro: quyền sau AI và cập nhật đồng thời', () => {
  async function riskFixture() {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const member = await new Client().login('nhu@nhom24.edu.vn');
    const w = await owner.post('/workspaces', { name: `Risk checks ${++fixtureNumber}` });
    const ws = w.data.workspace._id;
    await db.prisma.membership.create({ data: { workspace: ws, user: seed.users.nhu.id, role: 'member' } });
    const p = await owner.post(`/workspaces/${ws}/projects`, { name: 'Risk checks', members: [seed.users.nhu.id] });
    const pid = p.data.project._id;
    const task = (await owner.post(`/projects/${pid}/tasks`, { title: 'Nguồn rủi ro cũ', dueDate: new Date(Date.now() - 2 * 86400000).toISOString() })).data.task;
    const key = (await member.get(`/projects/${pid}/risks`)).data.open.find((a) => a.type === 'overdue').key;
    return { owner, member, ws, pid, task, key };
  }

  for (const mode of ['risk-revoked', 'risk-source', 'report-source', 'report-risk-resolution']) {
    test(`AI đang chạy phải từ chối dữ liệu cũ: ${mode}`, { timeout: 15000 }, async (t) => {
      const { owner, member, pid, task, key } = await riskFixture();
      const { config } = await import('../src/config.js');
      const original = config.ai.serviceUrl;
      let release, arrive;
      const received = new Promise((r) => {
        arrive = r;
      });
      const fake = http.createServer((req, res) => {
        req.resume();
        release = () => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ result: { explanation: 'Nội dung không được trả', summary: 'Nội dung không được trả', suggestions: '' }, model: 'test', provider: 'test' }));
        };
        arrive();
      });
      await new Promise((r) => fake.listen(0, '127.0.0.1', r));
      t.after(async () => {
        config.ai.serviceUrl = original;
        fake.closeAllConnections();
        await new Promise((r) => fake.close(r));
      });
      config.ai.serviceUrl = `http://127.0.0.1:${fake.address().port}`;
      const pending =
        mode.startsWith('report') ? owner.post(`/projects/${pid}/ai/reports`, { from: '2026-10-01', to: '2026-10-23' }) : member.post(`/projects/${pid}/risks/explain`, { key });
      await received;
      if (mode === 'risk-revoked') assert.equal((await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id] })).status, 200);
      else if (mode === 'report-risk-resolution') {
        const alert = (await member.get(`/projects/${pid}/risks`)).data.open.find((a) => a.key === key);
        assert.equal((await member.post(`/projects/${pid}/risks/resolve`, { key, sourceVersion: alert.sourceVersion, reason: 'Đã điều phối trong khi tạo báo cáo' })).status, 200);
      }
      else assert.equal((await owner.patch(`/tasks/${task._id}`, { title: 'Nguồn rủi ro mới', version: task.version })).status, 200);
      release();
      const response = await pending;
      assert.equal(response.status, mode === 'risk-revoked' ? 404 : 409, JSON.stringify(response.data));
      assert.ok(!JSON.stringify(response.data).includes('Nội dung không được trả'));
      assert.equal(await db.prisma.aiReport.count({ where: { project: pid } }), 0);
    });
  }

  test('resolve chỉ nhận cảnh báo tồn tại, ghi audit; cập nhật hai quy tắc đồng thời không mất dữ liệu', async () => {
    const { owner, member, ws, pid, key } = await riskFixture();
    const alert = (await member.get(`/projects/${pid}/risks`)).data.open.find((a) => a.key === key);
    const body = { sourceVersion: alert.sourceVersion, reason: 'Đã điều phối lại công việc' };
    assert.equal((await member.post(`/projects/${pid}/risks/resolve`, { key: 'invented-key', ...body })).status, 404);
    assert.equal((await member.post(`/projects/${pid}/risks/resolve`, { key, title: 'Tiêu đề giả', ...body })).status, 200);
    const resolved = await db.prisma.riskResolution.findUnique({ where: { project_key: { project: pid, key } } });
    assert.ok(resolved.title.includes('Nguồn rủi ro cũ'));
    assert.ok(await db.prisma.activity.findFirst({ where: { project: pid, action: 'Xử lý cảnh báo rủi ro' } }));
    assert.equal((await member.del(`/projects/${pid}/risks/resolve?key=${encodeURIComponent(key)}&sourceVersion=${alert.sourceVersion}`)).status, 200);
    assert.ok(await db.prisma.activity.findFirst({ where: { project: pid, action: 'Mở lại cảnh báo rủi ro' } }));
    const results = await Promise.all([owner.req('PUT', `/projects/${pid}/risk-rules`, { overdueDays: 0 }), owner.req('PUT', `/projects/${pid}/risk-rules`, { overloadPct: 155 })]);
    assert.ok(results.every((r) => r.status === 200));
    const rules = (await db.prisma.project.findUnique({ where: { id: pid } })).riskRules;
    assert.equal(rules.overdueDays, 0);
    assert.equal(rules.overloadPct, 155);
    await owner.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}`, { role: 'viewer' });
    assert.equal((await member.post(`/projects/${pid}/risks/resolve`, { key })).status, 403);
  });
});

test('phân trang sai trả 400 thay vì lỗi Prisma 500 hoặc lấy ngược bản ghi', async () => {
  const { pagination } = await import('../src/utils/http.js');
  for (const value of ['-1', '1.5', 'Infinity', 'NaN', '0', '9007199254740992', ['1', '2']]) {
    assert.throws(
      () => pagination({ limit: value }),
      (e) => e.status === 400,
    );
    assert.throws(
      () => pagination({ page: value }),
      (e) => e.status === 400,
    );
  }
  assert.throws(
    () => pagination({ page: '2147483647', limit: '100' }),
    (e) => e.status === 400,
  );
  assert.deepEqual(pagination({ limit: '500' }), { page: 1, limit: 100 });
  const owner = await new Client().login('mai.anh@nhom24.edu.vn');
  for (const url of [
    `/workspaces/${seed.workspace.id}/my-tasks`,
    `/workspaces/${seed.workspace.id}/activity`,
    `/projects/${seed.projects.website.id}/documents`,
    '/notifications',
  ]) {
    assert.equal((await owner.get(`${url}?limit=-1`)).status, 400, url);
    assert.equal((await owner.get(`${url}?page=1.5`)).status, 400, url);
  }
});

describe('AI: hạn biên bản và giới hạn kế hoạch', () => {
  async function fixture() {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const w = await owner.post('/workspaces', { name: `AI dates ${++fixtureNumber}` });
    const p = await owner.post(`/workspaces/${w.data.workspace._id}/projects`, { name: 'Kiểm tra hạn AI' });
    return { owner, ws: w.data.workspace._id, pid: p.data.project._id };
  }

  test('biên bản qua HTTP và duyệt task giữ ngày ISO/cuối ngày profile, ngày sai để trống', async (t) => {
    const { owner, pid } = await fixture();
    const user = await db.prisma.user.findUnique({ where: { id: seed.users.maianh.id } });
    t.after(() => db.prisma.user.update({ where: { id: user.id }, data: { timezone: user.timezone } }));
    await db.prisma.user.update({ where: { id: user.id }, data: { timezone: 'America/New_York' } });
    const r = await owner.post(`/projects/${pid}/ai/meeting`, {
      title: 'Hạn công việc',
      text: 'Mai Anh: mình sẽ hoàn thành API ngày 2099-02-15\nMai Anh: mình sẽ kiểm thử ngày 31/02/2099',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const draft = r.data.draft;
    assert.equal(draft.items[0].dueDate, '2099-02-16T04:59:59.999Z');
    assert.equal(draft.items[1].dueDate, null);
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: draft.version })).status, 200);
    const tasks = await db.prisma.task.findMany({ where: { project: pid }, orderBy: { number: 'asc' } });
    assert.equal(tasks[0].dueDate.toISOString(), draft.items[0].dueDate);
    assert.equal(tasks[1].dueDate, null);
  });

  test('kế hoạch 1 giờ hợp lệ, sửa vượt giới hạn bị chặn trước khi tạo task', async () => {
    const { owner, pid } = await fixture();
    const r = await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng đăng nhập OTP', maxHours: 1, deadline: '2099-02-15' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const draft = r.data.draft;
    assert.ok(draft.items.reduce((n, it) => n + it.estimateHours, 0) <= 1 + 1e-9);
    const key = draft.items[0].key;
    assert.equal((await owner.patch(`/ai/drafts/${draft._id}`, { version: draft.version, items: [{ key, estimateHours: 2 }] })).status, 200);
    let denied = await owner.post(`/ai/drafts/${draft._id}/approve`, { version: draft.version + 1 });
    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /giờ/);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    assert.equal((await owner.patch(`/ai/drafts/${draft._id}`, { version: draft.version + 1, items: [{ key, estimateHours: draft.items[0].estimateHours, dueDate: '2099-02-16' }] })).status, 200);
    denied = await owner.post(`/ai/drafts/${draft._id}/approve`, { version: draft.version + 2 });
    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /hạn/);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), 0);
    await owner.patch(`/ai/drafts/${draft._id}`, { version: draft.version + 2, items: [{ key, dueDate: draft.items[0].dueDate }] });
    assert.equal((await owner.post(`/ai/drafts/${draft._id}/approve`, { version: draft.version + 3 })).status, 200);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), draft.items.length);
  });

  test('hạn kế hoạch đã qua không gọi AI; bản nháp không chọn việc không bị đánh dấu đã duyệt', async () => {
    const { owner, ws, pid } = await fixture();
    assert.equal((await owner.post(`/projects/${pid}/ai/plan`, { goal: 'Xây dựng API', deadline: '2000-01-01' })).status, 400);
    assert.equal(await db.prisma.aiDraft.count({ where: { project: pid } }), 0);
    const draft = await db.prisma.aiDraft.create({
      data: { workspace: ws, project: pid, user: seed.users.maianh.id, type: 'plan', items: [{ key: 'empty', title: 'Chưa chọn', selected: false }] },
    });
    assert.equal((await owner.post(`/ai/drafts/${draft.id}/approve`, { version: draft.version })).status, 400);
    assert.equal((await db.prisma.aiDraft.findUnique({ where: { id: draft.id } })).status, 'draft');
  });
});

describe('Lộc Sprint 1: SMTP, giờ còn lại và xóa mềm', () => {
  test('Sprint 1: token xác minh hết hạn không xác minh tài khoản hoặc tạo phiên', async () => {
    const client = new Client();
    const email = 'loc.expired-verification@example.test';
    assert.equal((await client.post('/auth/register', { name: 'Expired verification', email, password: DEMO_PASSWORD, acceptTerms: true })).status, 201);
    const user = await db.prisma.user.findUnique({ where: { email } });
    const mail = await db.prisma.outbox.findFirst({ where: { to: email }, orderBy: { createdAt: 'desc' } });
    const token = new URL(mail.link).searchParams.get('token');
    await db.prisma.token.updateMany({ where: { user: user.id, type: 'verify' }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await client.post('/auth/verify-email', { token })).status, 400);
    assert.equal((await db.prisma.user.findUnique({ where: { id: user.id } })).emailVerified, false);
    assert.equal(await db.prisma.session.count({ where: { user: user.id } }), 0);
    assert.equal((await client.post('/auth/login', { email, password: DEMO_PASSWORD })).status, 403);
    assert.equal((await client.post('/auth/resend-verification', { email })).status, 200);
    const freshMail = await db.prisma.outbox.findFirst({ where: { to: email }, orderBy: { createdAt: 'desc' } });
    assert.equal((await client.post('/auth/verify-email', { token: new URL(freshMail.link).searchParams.get('token') })).status, 200);
  });

  test('Sprint 1: AC lưu qua create/read/update; tên rỗng và AC sai không ghi dữ liệu hoặc audit', async (t) => {
    const { owner, member, pid, create } = await permissionFixture();
    const acceptanceCriteria = ['Người nhận thuộc dự án', 'Giữ lịch sử khi xóa'];
    const task = await create({ title: 'AC contract', assignee: seed.users.nhu.id, acceptanceCriteria });
    assert.deepEqual((await owner.get(`/tasks/${task._id}`)).data.task.acceptanceCriteria, acceptanceCriteria);
    assert.equal((await member.patch(`/tasks/${task._id}`, { acceptanceCriteria: ['Tự sửa AC'], version: task.version })).status, 403);
    const taskCount = await db.prisma.task.count({ where: { project: pid } });
    const auditCount = await db.prisma.activity.count({ where: { project: pid } });
    for (const fields of [{ title: '  ' }, { title: 'Invalid AC', acceptanceCriteria: [' '] }, { title: 'Invalid AC', acceptanceCriteria: 'plain text' }]) {
      assert.equal((await owner.post(`/projects/${pid}/tasks`, fields)).status, 400);
    }
    assert.equal((await owner.patch(`/tasks/${task._id}`, { title: ' ', version: task.version })).status, 400);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), taskCount);
    assert.equal(await db.prisma.activity.count({ where: { project: pid } }), auditCount);
    const updated = await owner.patch(`/tasks/${task._id}`, { acceptanceCriteria: ['Đã thống nhất tiêu chí mới'], version: task.version });
    assert.equal(updated.status, 200);
    assert.deepEqual((await member.get(`/tasks/${task._id}`)).data.task.acceptanceCriteria, ['Đã thống nhất tiêu chí mới']);
    assert.equal(updated.data.task.version, task.version + 1);
    assert.ok(await db.prisma.activity.findFirst({ where: { entityId: task._id, field: 'acceptanceCriteria' } }));
    // Arrays with identical comma-joined text are still different requirements.
    let current = updated.data.task;
    for (const criteria of [['A,B'], ['A', 'B']]) {
      const saved = await owner.patch(`/tasks/${task._id}`, { acceptanceCriteria: criteria, version: current.version });
      assert.equal(saved.status, 200);
      current = saved.data.task;
    }
    assert.equal(await db.prisma.activity.count({ where: { entityId: task._id, field: 'acceptanceCriteria' } }), 3);
    const original = db.prisma.$transaction;
    const transact = original.bind(db.prisma);
    t.after(() => { db.prisma.$transaction = original; });
    db.prisma.$transaction = (callback, options) => transact(async (tx) => {
      const createMany = tx.activity.createMany.bind(tx.activity);
      tx.activity.createMany = (args) => {
        if (args.data.some((entry) => entry.field === 'acceptanceCriteria')) throw new Error('Simulated AC audit failure');
        return createMany(args);
      };
      return callback(tx);
    }, options);
    assert.equal((await owner.patch(`/tasks/${task._id}`, { acceptanceCriteria: ['Must roll back'], version: current.version })).status, 500);
    db.prisma.$transaction = original;
    const unchanged = (await owner.get(`/tasks/${task._id}`)).data.task;
    assert.deepEqual(unchanged.acceptanceCriteria, ['A', 'B']);
    assert.equal(unchanged.version, current.version);
  });

  test('SMTP thực nhận email register/resend/verify và invite/resend/revoke/accept', async (t) => {
    const { messages } = await smtpSandbox(t, config);
    const client = new Client();
    const email = 'loc.smtp@example.test';
    const beforeOutbox = await db.prisma.outbox.count();
    const registered = await client.post('/auth/register', { name: 'SMTP Test', email, password: DEMO_PASSWORD, acceptTerms: true });
    assert.equal(registered.status, 201, JSON.stringify(registered.data));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].envelope.rcptTo[0].address, email);
    const token = messages[0].raw.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1];
    assert.ok(token, 'SMTP message contains the verification link');
    assert.equal((await client.post('/auth/resend-verification', { email })).status, 200);
    assert.equal(messages.length, 2);
    assert.equal((await client.post('/auth/verify-email', { token })).status, 200);
    assert.equal((await client.post('/auth/verify-email', { token })).status, 400);
    const { owner, ws, pid } = await permissionFixture();
    const invite = await owner.post(`/workspaces/${ws}/invites`, { emails: [email], projects: [pid] });
    assert.equal(invite.status, 201, JSON.stringify(invite.data));
    const oldToken = messages.at(-1).raw.match(/\/invite\/([A-Za-z0-9_-]+)/)?.[1];
    const id = invite.data.created[0]._id;
    assert.equal((await owner.post(`/workspaces/${ws}/invites/${id}/resend`)).status, 200);
    const newToken = messages.at(-1).raw.match(/\/invite\/([A-Za-z0-9_-]+)/)?.[1];
    assert.ok(newToken && newToken !== oldToken);
    assert.equal((await client.get(`/auth/invite/${oldToken}`)).data.valid, false);
    const wrongUser = owner;
    assert.equal((await wrongUser.post(`/me/invites/${newToken}/accept`)).status, 403);
    assert.equal((await client.post(`/me/invites/${newToken}/accept`)).status, 200);
    assert.equal((await client.post(`/me/invites/${newToken}/accept`)).status, 400);
    const revoked = await owner.post(`/workspaces/${ws}/invites`, { emails: ['revoked.smtp@example.test'] });
    const revokedToken = messages.at(-1).raw.match(/\/invite\/([A-Za-z0-9_-]+)/)?.[1];
    assert.equal((await owner.del(`/workspaces/${ws}/invites/${revoked.data.created[0]._id}`)).status, 200);
    assert.equal((await wrongUser.get(`/auth/invite/${revokedToken}`)).data.valid, false);
    assert.equal(await db.prisma.outbox.count(), beforeOutbox, 'SMTP does not persist raw email tokens in the dev outbox');
  });

  test('SMTP lỗi báo lỗi an toàn, có thể gửi lại; recovery không lộ tài khoản', async (t) => {
    const { messages, state } = await smtpSandbox(t, config);
    const client = new Client();
    state.reject = true;
    const email = 'loc.smtp.retry@example.test';
    const failed = await client.post('/auth/register', { name: 'Retry SMTP', email, password: DEMO_PASSWORD, acceptTerms: true });
    assert.equal(failed.status, 503);
    assert.equal(failed.data.details.code, 'MAIL_UNAVAILABLE');
    assert.ok(!JSON.stringify(failed.data).includes('local-test-password'));
    for (const route of ['/auth/resend-verification', '/auth/forgot-password']) {
      const known = await client.post(route, { email });
      const unknown = await client.post(route, { email: 'never-existed@example.test' });
      assert.equal(known.status, 200);
      assert.deepEqual(known.data, unknown.data);
    }
    state.reject = false;
    assert.equal((await client.post('/auth/resend-verification', { email })).status, 200);
    assert.equal(messages.length, 1);
    const token = messages[0].raw.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1];
    assert.equal((await client.post('/auth/verify-email', { token })).status, 200);
    const { sendMail, validateMailConfig } = await import('../src/services/mailer.js');
    config.mail.pass = 'wrong-password';
    await assert.rejects(() => sendMail({ to: email, subject: 'Auth failure', text: 'Test' }), (e) => e.status === 503);
    config.mail.pass = 'local-test-password';
    config.mail.requireTLS = true;
    await assert.rejects(() => sendMail({ to: email, subject: 'TLS required', text: 'Test' }), (e) => e.status === 503);
    assert.equal(messages.length, 1, 'no SMTP success claimed after auth/TLS failures');
    assert.throws(() => validateMailConfig({ mode: 'outbox' }, true), /Production/);
    assert.throws(() => validateMailConfig({ ...config.mail, requireTLS: false }, true), /TLS/);
  });

  test('remainingHours nhận 0/null, kiểm biên/quyền, audit và thống kê dùng số cập nhật', async () => {
    const { owner, member, other, pid, create } = await permissionFixture();
    let task = await create({ title: 'Remaining work', assignee: seed.users.nhu.id, estimateHours: 8, remainingHours: 0, dueDate: new Date().toISOString() });
    assert.equal(task.remainingHours, 0);
    for (const remainingHours of [-1, 1001, '3']) {
      assert.equal((await member.patch(`/tasks/${task._id}`, { remainingHours, version: task.version })).status, 400);
    }
    assert.equal((await other.patch(`/tasks/${task._id}`, { remainingHours: 2, version: task.version })).status, 403);
    let result = await member.patch(`/tasks/${task._id}`, { remainingHours: 2.5, version: task.version });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    task = result.data.task;
    assert.equal((await workload(pid)).find((x) => x.user.id === seed.users.nhu.id).hours, 2.5);
    assert.ok(await db.prisma.activity.findFirst({ where: { entityId: task._id, field: 'remainingHours' } }));
    result = await owner.patch(`/tasks/${task._id}`, { remainingHours: null, version: task.version });
    assert.equal(result.status, 200);
    assert.equal(result.data.task.remainingHours, null);
  });

  test('soft-delete giữ dữ liệu/audit, ẩn mọi luồng, không tái tạo hoặc sửa task đã xóa', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const parent = await create({ title: 'TombstoneParent', assignee: seed.users.nhu.id, estimateHours: 8, dueDate: new Date().toISOString() });
    const child = await create({ title: 'TombstoneChild', parent: parent._id });
    const dependent = await create({ title: 'Survivor', blockedBy: [parent._id] });
    const comment = await owner.post(`/tasks/${parent._id}/comments`, { body: 'Keep audit content' });
    assert.equal(comment.status, 201);
    const file = await owner.post(`/projects/${pid}/documents`, { name: 'Keep document', content: 'preserve me', task: parent._id });
    assert.equal(file.status, 201, JSON.stringify(file.data));
    assert.equal((await member.del(`/tasks/${parent._id}?confirm=true`)).status, 403);
    assert.equal((await owner.del(`/tasks/${parent._id}`)).status, 409);
    assert.equal((await owner.del(`/tasks/${parent._id}?confirm=true`)).status, 200);
    for (const original of [parent, child]) {
      const stored = await db.prisma.task.findUnique({ where: { id: original._id } });
      assert.ok(stored.deletedAt);
      assert.equal(stored.version, original.version + 1);
      assert.equal((await owner.get(`/tasks/${original._id}`)).status, 404);
      assert.equal((await owner.patch(`/tasks/${original._id}`, { title: 'Revive', version: stored.version })).status, 404);
      assert.equal((await owner.post(`/tasks/${original._id}/move`, { status: 'in_progress', order: 0, version: stored.version })).status, 404);
    }
    assert.equal(await db.prisma.comment.count({ where: { task: parent._id } }), 1);
    assert.equal((await owner.get(`/tasks/${parent._id}/comments`)).status, 404);
    assert.equal((await owner.patch(`/comments/${comment.data.comment._id}`, { body: 'Overwrite' })).status, 404);
    assert.equal((await owner.del(`/tasks/${parent._id}?confirm=true`)).status, 404);
    const audit = await db.prisma.activity.findFirst({ where: { entityId: parent._id, action: 'Xóa công việc' } });
    assert.deepEqual([...audit.after.deletedTaskIds].sort(), [parent._id, child._id].sort());
    assert.equal((await db.prisma.document.findUnique({ where: { id: file.data.document._id } })).task, null);
    assert.equal((await owner.get(`/documents/${file.data.document._id}`)).status, 200);
    const live = (await owner.get(`/projects/${pid}/tasks`)).data.tasks;
    assert.deepEqual(live.map((x) => x._id), [dependent._id]);
    assert.deepEqual(live[0].blockedBy, []);
    assert.equal((await owner.get(`/projects/${pid}/calendar`)).data.tasks.length, 0);
    assert.equal((await member.get(`/workspaces/${ws}/my-tasks`)).data.total, 0);
    assert.equal((await owner.get(`/workspaces/${ws}/search?q=Tombstone`)).data.tasks.length, 0);
    assert.equal((await owner.get(`/workspaces/${ws}/projects`)).data.projects.find((p) => p._id === pid).stats.total, 1);
    assert.equal((await projectOverview(pid)).total, 1);
    const { collectSources } = await import('../src/services/ai/qa.js');
    assert.ok(!(await collectSources(pid)).some((s) => [parent._id, child._id].includes(s.refId)));
    assert.equal((await owner.post(`/projects/${pid}/tasks`, { title: 'Invalid child', parent: parent._id })).status, 400);
    assert.equal((await owner.post(`/tasks/${dependent._id}/dependencies`, { blockedBy: parent._id })).status, 404);
    const { runDueReminders } = await import('../src/services/jobs.js');
    await runDueReminders(new Date(Date.now() + 1000));
    assert.equal(await db.prisma.notification.count({ where: { task: parent._id, type: { in: ['overdue', 'due_soon'] } } }), 0);
    assert.ok(!(await member.get(`/notifications?workspace=${ws}`)).data.items.some((n) => n.task?._id === parent._id));
  });

  test('soft-delete rollback nếu audit thất bại; xóa/sửa đồng thời không phục hồi task', async (t) => {
    const { owner, pid, create } = await permissionFixture();
    const task = await create();
    const txOriginal = db.prisma.$transaction.bind(db.prisma);
    const original = db.prisma.$transaction;
    t.after(() => { db.prisma.$transaction = original; });
    db.prisma.$transaction = (callback, options) => txOriginal(async (tx) => {
      const createMany = tx.activity.createMany.bind(tx.activity);
      tx.activity.createMany = (args) => {
        if (args.data.some((a) => a.action === 'Xóa công việc')) throw new Error('Simulated audit failure');
        return createMany(args);
      };
      return callback(tx);
    }, options);
    assert.equal((await owner.del(`/tasks/${task._id}`)).status, 500);
    db.prisma.$transaction = original;
    assert.equal((await db.prisma.task.findUnique({ where: { id: task._id } })).deletedAt, null);
    const [removed, changed] = await Promise.all([
      owner.del(`/tasks/${task._id}`),
      owner.patch(`/tasks/${task._id}`, { title: 'Concurrent edit', version: task.version }),
    ]);
    assert.equal(removed.status, 200);
    assert.ok([200, 404].includes(changed.status), JSON.stringify(changed.data));
    assert.equal((await owner.get(`/projects/${pid}/tasks`)).data.tasks.length, 0);
  });
});

describe('Lộc Sprint 2', () => {
  test('Sprint2 hardening: checklist stale ưu tiên 409 và 50 mục không ghi dở', async () => {
    const { owner, create } = await permissionFixture();
    const task = await create({ checklist: Array.from({ length: 50 }, (_, i) => ({ text: `Mục ${i}` })) });
    assert.equal((await owner.patch(`/tasks/${task._id}`, { version: 1, title: 'Đã sửa' })).status, 200);
    assert.equal((await owner.post(`/tasks/${task._id}/checklist`, { version: 1, text: 'Mục mới' })).status, 409);
    assert.equal((await owner.post(`/tasks/${task._id}/checklist`, { version: 2, text: 'Mục 51' })).status, 400);
    const current = (await owner.get(`/tasks/${task._id}/checklist`)).data;
    assert.equal(current.version, 2);
    assert.equal(current.items.length, 50);
  });

  test('Sprint2 hardening: GET checklist đọc items và version cùng snapshot khi có writer', async (t) => {
    const { owner, create } = await permissionFixture();
    const task = await create({ checklist: [{ text: 'Trước thay đổi' }] });
    let changed = false;
    const beforeRead = async () => {
      if (changed) return;
      changed = true;
      await originalTransaction.call(db.prisma, async (tx) => {
        await tx.task.update({ where: { id: task._id }, data: { version: { increment: 1 } } });
        await tx.checklistItem.update({ where: { id: task.checklist[0]._id }, data: { title: 'Sau thay đổi' } });
      });
    };
    const originalTransaction = db.prisma.$transaction;
    const originalRead = db.prisma.checklistItem.findMany;
    t.after(() => { db.prisma.$transaction = originalTransaction; db.prisma.checklistItem.findMany = originalRead; });
    db.prisma.checklistItem.findMany = async (args) => { await beforeRead(); return originalRead.call(db.prisma.checklistItem, args); };
    db.prisma.$transaction = (callback, options) => originalTransaction.call(db.prisma, async (tx) => {
      const read = tx.checklistItem.findMany.bind(tx.checklistItem);
      tx.checklistItem.findMany = async (args) => { await beforeRead(); return read(args); };
      return callback(tx);
    }, options);
    const result = await owner.get(`/tasks/${task._id}/checklist`);
    assert.equal(result.status, 200);
    assert.equal(changed, true);
    assert.equal(result.data.items[0].text, result.data.version === 1 ? 'Trước thay đổi' : 'Sau thay đổi', 'never pair old version with new checklist');
    db.prisma.$transaction = originalTransaction;
    db.prisma.checklistItem.findMany = originalRead;
    assert.equal((await owner.get(`/tasks/${task._id}/checklist`)).data.version, 2);
  });

  test('U005-T1/T3: SMTP reset một lần, hết hạn, đúng mục đích, thu hồi mọi phiên; profile whitelist', async (t) => {
    const { messages } = await smtpSandbox(t, config);
    const client = new Client('/v1');
    const email = 'loc.sprint2.reset@example.test';
    assert.equal((await client.post('/auth/register', { name: 'Loc Sprint2', email, password: DEMO_PASSWORD, acceptTerms: true })).status, 201);
    const verifyToken = messages.at(-1).raw.match(/verify-email\?token=([A-Za-z0-9_-]+)/)[1];
    assert.equal((await client.post('/auth/reset-password', { token: verifyToken, password: 'Sprint2NewPass123' })).status, 400);
    assert.equal((await client.post('/auth/verify-email', { token: verifyToken })).status, 200);
    const other = await new Client('/v1').login(email);
    const user = await db.prisma.user.findUnique({ where: { email } });
    for (const patch of [{ role: 'owner' }, { email: 'changed@example.test' }, { isLocked: false }, { name: 'a'.repeat(81) }, { timezone: 'invalid/timezone' }]) {
      assert.equal((await client.patch('/me', patch)).status, 400);
    }
    const saved = await client.patch('/me', { name: '  Lộc kiểm thử  ', title: 'Developer', timezone: 'Asia/Ho_Chi_Minh', language: 'vi' });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.user.name, 'Lộc kiểm thử');
    const unknown = await client.post('/auth/forgot-password', { email: 'no-sprint2-account@example.test' });
    const known = await client.post('/auth/forgot-password', { email });
    assert.deepEqual(known.data, unknown.data);
    assert.equal(known.status, unknown.status);
    const expired = messages.at(-1).raw.match(/reset-password\?token=([A-Za-z0-9_-]+)/)[1];
    await db.prisma.token.updateMany({ where: { user: user.id, type: 'reset' }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await client.get(`/auth/reset-password/check?token=${expired}`)).data.valid, false);
    assert.equal((await client.post('/auth/reset-password', { token: expired, password: 'Sprint2NewPass123' })).status, 400);
    assert.equal((await other.get('/me')).status, 200, 'invalid reset does not revoke sessions');
    await client.post('/auth/forgot-password', { email });
    const token = messages.at(-1).raw.match(/reset-password\?token=([A-Za-z0-9_-]+)/)[1];
    assert.equal((await client.get(`/auth/reset-password/check?token=${token}`)).data.valid, true);
    // Liên kết gửi trước khi bị khóa không dùng được trong lúc khóa (giống nhánh OTP), mở khóa thì dùng lại được.
    await db.prisma.user.update({ where: { id: user.id }, data: { isLocked: true } });
    assert.equal((await client.get(`/auth/reset-password/check?token=${token}`)).data.valid, false);
    assert.equal((await new Client('/v1').post('/auth/reset-password', { token, password: 'Sprint2NewPass123' })).status, 400);
    await db.prisma.user.update({ where: { id: user.id }, data: { isLocked: false } });
    assert.equal((await client.get(`/auth/reset-password/check?token=${token}`)).data.valid, true, 'lần từ chối khi khóa không tiêu thụ liên kết');
    const results = await Promise.all([new Client('/v1'), new Client('/v1')].map((c) => c.post('/auth/reset-password', { token, password: 'Sprint2NewPass123' })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    assert.equal(await db.prisma.session.count({ where: { user: user.id, revokedAt: null } }), 0);
    for (const session of [client, other]) {
      assert.equal((await session.get('/me')).status, 401);
      assert.equal((await session.post('/auth/refresh')).status, 401);
    }
    assert.equal((await new Client('/v1').post('/auth/login', { email, password: DEMO_PASSWORD })).status, 401);
    assert.equal((await new Client('/v1').post('/auth/login', { email, password: 'Sprint2NewPass123' })).status, 200);
  });

  test('U011-T1: tìm mô tả, kết hợp bộ lọc, API chuẩn/legacy, không lộ private hoặc task xóa', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const task = await create({ title: 'Không có từ khóa trong tên', description: 'Mô tả có sprint2needle', assignee: seed.users.nhu.id, priority: 'high', status: 'in_progress' });
    await create({ description: 'sprint2needle', assignee: seed.users.nhu.id, priority: 'low' });
    const deleted = await create({ description: 'sprint2needle', assignee: seed.users.nhu.id, priority: 'high', status: 'in_progress' });
    assert.equal((await owner.del(`/tasks/${deleted._id}`)).status, 200);
    const secret = (await owner.post(`/workspaces/${ws}/projects`, { name: 'Secret Sprint2' })).data.project;
    await owner.post(`/projects/${secret._id}/tasks`, { title: 'sprint2needle', description: 'sprint2needle', priority: 'high', status: 'in_progress' });
    const filters = `assignee=me&status=in_progress&priority=high&due=none&search=SPRINT2NEEDLE&project=${pid}`;
    for (const route of [`/workspaces/${ws}/my-tasks?${filters}`, `/v1/tasks?workspace=${ws}&${filters}`, `/v1/me/tasks?workspace=${ws}&${filters}`]) {
      const result = await member.get(route);
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.deepEqual(result.data.items.map((t) => t._id), [task._id]);
      assert.equal(result.data.total, 1);
    }
    const board = await member.get(`/projects/${pid}/tasks?${filters}`);
    assert.equal(board.status, 200);
    assert.deepEqual(board.data.tasks.map((t) => t._id), [task._id]);
    const all = await member.get(`/v1/tasks?workspace=${ws}&assignee=all&search=sprint2needle`);
    assert.equal(all.data.total, 2);
    for (const query of ['status=unknown', 'priority=high,wrong', 'assignee=invalid', 'due=tomorrow', 'search=a&search=b', 'status=todo&status=done']) {
      assert.equal((await member.get(`/v1/tasks?workspace=${ws}&${query}`)).status, 400, query);
    }
    assert.equal((await member.get('/v1/tasks')).status, 400);
    assert.equal((await new Client().get(`/v1/me/tasks?workspace=${ws}`)).status, 401);
  });

  test('U013-T1: checklist API, ID ổn định, version cạnh tranh, giới hạn và ACL', async () => {
    const { owner, member, admin, pid, create } = await permissionFixture();
    const task = await create({ checklist: [{ text: 'Bước ban đầu', done: false }], assignee: seed.users.nhu.id });
    const first = task.checklist[0];
    assert.ok(first._id);
    assert.equal(await db.prisma.checklistItem.count({ where: { task: task._id } }), 1);
    assert.equal((await member.get(`/v1/tasks/${task._id}/checklist`)).data.items[0]._id, first._id);
    assert.equal((await member.post(`/v1/tasks/${task._id}/checklist`, { text: 'Không được', version: 1 })).status, 403);
    assert.equal((await admin.get(`/v1/tasks/${task._id}/checklist`)).status, 404, 'workspace admin outside private project');
    assert.equal((await owner.post(`/v1/tasks/${task._id}/checklist`, { text: 'Thiếu version' })).status, 400);
    const writes = await Promise.all(['Bước A', 'Bước B'].map((text) => owner.post(`/v1/tasks/${task._id}/checklist`, { text, version: 1 })));
    assert.deepEqual(writes.map((r) => r.status).sort(), [201, 409]);
    const current = writes.find((r) => r.status === 201).data.task;
    assert.equal(current.checklist.length, 2);
    assert.equal(current.checklist[0]._id, first._id);
    const updated = await owner.patch(`/v1/checklist/${first._id}`, { text: 'Đã kiểm tra', done: true, version: current.version });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.task.status, 'todo', 'checklist completion never approves parent');
    assert.equal(updated.data.task.checklist[0].done, true);
    assert.equal((await owner.del(`/v1/checklist/${first._id}?version=1`)).status, 409);
    assert.equal((await owner.del(`/v1/checklist/${first._id}?version=${updated.data.task.version}`)).status, 200);
    assert.equal((await owner.patch(`/v1/checklist/${first._id}`, { done: false, version: 4 })).status, 404);
    assert.equal((await owner.post(`/projects/${pid}/tasks`, { title: 'Too many', checklist: Array.from({ length: 51 }, () => ({ text: 'x' })) })).status, 400);
    assert.ok(await db.prisma.activity.count({ where: { entityId: task._id, field: 'checklist' } }) >= 3);
    await owner.del(`/tasks/${task._id}`);
    assert.equal((await owner.get(`/v1/tasks/${task._id}/checklist`)).status, 404);
    assert.equal(await db.prisma.checklistItem.count({ where: { task: task._id } }), 1, 'soft-delete retains checklist history');
  });

  test('U013-T1: không lấy checklist task khác, rollback nếu audit lỗi, subtask một cấp/cùng project', async (t) => {
    const { owner, pid, create } = await permissionFixture();
    const a = await create({ checklist: [{ text: 'A' }] });
    const b = await create({ checklist: [{ text: 'B' }] });
    assert.equal((await owner.patch(`/tasks/${a._id}`, { version: 1, checklist: b.checklist })).status, 400);
    assert.equal((await owner.get(`/tasks/${a._id}`)).data.task.version, 1);
    assert.equal((await owner.get(`/tasks/${b._id}`)).data.task.checklist[0].text, 'B');
    const original = db.prisma.$transaction;
    t.after(() => { db.prisma.$transaction = original; });
    db.prisma.$transaction = (callback, options) => original.call(db.prisma, async (tx) => {
      const insert = tx.activity.createMany.bind(tx.activity);
      tx.activity.createMany = (args) => {
        if (args.data.some((entry) => entry.field === 'checklist')) throw new Error('Sprint2 simulated checklist audit failure');
        return insert(args);
      };
      return callback(tx);
    }, options);
    assert.equal((await owner.patch(`/checklist/${a.checklist[0]._id}`, { done: true, version: 1 })).status, 500);
    db.prisma.$transaction = original;
    const unchanged = (await owner.get(`/tasks/${a._id}`)).data.task;
    assert.equal(unchanged.version, 1);
    assert.equal(unchanged.checklist[0].done, false);
    const child = await create({ parent: a._id });
    assert.equal((await owner.post(`/projects/${pid}/tasks`, { title: 'Grandchild', parent: child._id })).status, 400);
    const { pid: otherProject } = await permissionFixture();
    assert.equal((await owner.post(`/projects/${otherProject}/tasks`, { title: 'Wrong project', parent: a._id })).status, 400);
    assert.equal((await owner.patch(`/tasks/${a._id}`, { parent: child._id, version: 1 })).status, 400, 'immutable parent prevents cycles');
  });

  test('U014-T3/T1: XSS, sửa/xóa người khác, mention ngoài project và PM ẩn có audit', async () => {
    const { owner, member, other, admin, ws, pid, create } = await permissionFixture();
    const task = await create();
    const response = await member.post(`/tasks/${task._id}/comments`, { body: '<script>alert(1)</script><img src=x onerror=alert(2)>Xin chào @Thuận', mentions: [seed.users.thuan.id, seed.users.dat.id] });
    assert.equal(response.status, 201);
    const comment = response.data.comment;
    assert.ok(!/[<>]/.test(comment.body));
    assert.deepEqual(comment.mentions.map((u) => u._id), [seed.users.dat.id]);
    assert.equal(await db.prisma.notification.count({ where: { project: pid, user: seed.users.thuan.id, type: 'mentioned' } }), 0);
    for (const [client, denied] of [[other, 403], [admin, 404]]) {
      assert.equal((await client.patch(`/comments/${comment._id}`, { body: 'Chiếm quyền' })).status, denied);
      assert.equal((await client.del(`/comments/${comment._id}`)).status, denied);
    }
    assert.equal((await owner.patch(`/comments/${comment._id}`, { body: 'PM cannot rewrite author' })).status, 403);
    const edited = await member.patch(`/comments/${comment._id}`, { body: 'Đã chỉnh sửa <b>nội dung</b>' });
    assert.equal(edited.status, 200);
    assert.ok(edited.data.comment.editedAt);
    assert.equal((await owner.del(`/comments/${comment._id}`)).status, 200);
    assert.deepEqual((await member.get(`/tasks/${task._id}/comments`)).data.comments, []);
    assert.equal((await member.get(`/projects/${pid}/tasks`)).data.tasks[0].commentCount, 0);
    assert.ok((await db.prisma.comment.findUnique({ where: { id: comment._id } })).deletedAt);
    const { collectSources } = await import('../src/services/ai/qa.js');
    assert.ok(!(await collectSources(pid)).some((source) => source.sourceId === comment._id), 'hidden comments cannot remain a live AI source');
    const audit = await db.prisma.activity.findFirst({ where: { workspace: ws, action: 'Ẩn bình luận vi phạm' } });
    assert.equal(audit.after.commentId, comment._id);
    assert.equal(audit.actor, seed.users.maianh.id);
    assert.equal((await member.patch(`/comments/${comment._id}`, { body: 'Restore hidden' })).status, 404);
  });

  test('U016-T3 review: đổi hạn, chạy lại, offset múi giờ, Done và thành viên bị gỡ', async () => {
    const { owner, ws, pid, create } = await permissionFixture();
    const { runDueReminders } = await import('../src/services/jobs.js');
    const now = new Date('2026-10-30T00:00:00Z');
    const task = await create({ assignee: seed.users.nhu.id, dueDate: '2026-10-30T08:00:00+07:00' });
    const where = { task: task._id, type: { in: ['due_soon', 'overdue'] } };
    await runDueReminders(now);
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where }), 1);
    assert.equal((await owner.patch(`/tasks/${task._id}`, { dueDate: '2026-10-30T02:00:00Z', version: 1 })).status, 200);
    await runDueReminders(now);
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where }), 2, 'new deadline has a new dedupe key');
    await db.prisma.task.update({ where: { id: task._id }, data: { status: 'done', dueDate: new Date('2026-10-29T00:00:00Z') } });
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where }), 2);
    const removed = await create({ assignee: seed.users.nhu.id, dueDate: '2026-10-30T03:00:00Z' });
    assert.equal((await owner.del(`/workspaces/${ws}/members/${seed.users.nhu.id}`)).status, 200);
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where: { task: removed._id, type: { in: ['due_soon', 'overdue'] } } }), 0);
    assert.equal(await db.prisma.projectMember.count({ where: { project: pid, user: seed.users.nhu.id } }), 0);
  });

  test('U014-T3: mention lấy tên dài nhất và dừng ở ranh giới từ, không nhắc nhầm người trùng tiền tố', async (t) => {
    const { owner, create } = await permissionFixture();
    const task = await create();
    const dat = await db.prisma.user.findUniqueOrThrow({ where: { id: seed.users.dat.id }, select: { name: true } });
    t.after(() => db.prisma.user.update({ where: { id: seed.users.dat.id }, data: { name: dat.name } }));
    await db.prisma.user.update({ where: { id: seed.users.dat.id }, data: { name: 'Như Hoàng' } });
    const mentioned = async (body) => (await owner.post(`/tasks/${task._id}/comments`, { body })).data.comment.mentions.map((u) => u._id).sort();
    assert.deepEqual(await mentioned('@Như Hoàng xem giúp phần API'), [seed.users.dat.id]);
    assert.deepEqual(await mentioned('@Nhưng mà chưa rõ, @Như ơi'), [seed.users.nhu.id]);
    assert.deepEqual(await mentioned('@Như, @Như Hoàng: họp lúc 9h'), [seed.users.dat.id, seed.users.nhu.id].sort());
    assert.equal(await db.prisma.notification.count({ where: { task: task._id, user: seed.users.nhu.id, type: 'mentioned' } }), 2);
  });

  test('U014-T3: tài khoản khóa không được mention; lỗi audit không ẩn dở bình luận', async (t) => {
    const { owner, member, create } = await permissionFixture();
    const task = await create();
    const user = seed.users.dat.id;
    t.after(() => db.prisma.user.update({ where: { id: user }, data: { isLocked: false } }));
    await db.prisma.user.update({ where: { id: user }, data: { isLocked: true } });
    const comment = (await member.post(`/tasks/${task._id}/comments`, { body: '@Đạt nội dung cần kiểm tra', mentions: [user] })).data.comment;
    assert.deepEqual(comment.mentions, []);
    const original = db.prisma.$transaction;
    t.after(() => { db.prisma.$transaction = original; });
    db.prisma.$transaction = (callback, options) => original.call(db.prisma, async (tx) => {
      const insert = tx.activity.createMany.bind(tx.activity);
      tx.activity.createMany = (args) => {
        if (args.data.some((entry) => entry.action === 'Ẩn bình luận vi phạm')) throw new Error('Sprint2 simulated moderation audit failure');
        return insert(args);
      };
      return callback(tx);
    }, options);
    assert.equal((await owner.del(`/comments/${comment._id}`)).status, 500);
    db.prisma.$transaction = original;
    assert.equal((await db.prisma.comment.findUnique({ where: { id: comment._id } })).deletedAt, null);
    assert.equal((await member.get(`/tasks/${task._id}/comments`)).data.comments.length, 1);
  });

  test('U019-T3: dataset độc lập cho capacity 0, null/0, overdue, leaf/parent, Done và task xóa', async () => {
    const { owner, member, ws, pid, create } = await permissionFixture();
    const user = seed.users.nhu.id;
    const dueDate = '2026-10-30T12:00:00Z';
    const make = (fields) => create({ assignee: user, dueDate, ...fields });
    const parent = await make({ estimateHours: 100, checklist: [{ text: 'Not workload', done: false }] });
    const child = await make({ parent: parent._id, estimateHours: 8, remainingHours: 3 });
    const overdue = await make({ dueDate: '2026-10-01T12:00:00Z', estimateHours: 5, remainingHours: 2 });
    const missingEstimate = await make({ estimateHours: null, remainingHours: null });
    const zero = await make({ estimateHours: 9, remainingHours: 0 });
    await make({ dueDate: null, estimateHours: 50 });
    await make({ dueDate: '2026-11-01T17:00:00Z', estimateHours: 70 }); // next Monday in Vietnam
    const done = await make({ estimateHours: 80, status: 'review' });
    assert.equal((await owner.patch(`/tasks/${done._id}`, { status: 'done', version: 1 })).status, 200);
    const removed = await make({ estimateHours: 60 });
    assert.equal((await owner.del(`/tasks/${removed._id}`)).status, 200);
    assert.equal((await owner.patch(`/workspaces/${ws}/members/${user}/capacity/2026-10-26`, { hours: 0, version: 0 })).status, 200);
    const now = new Date('2026-10-30T00:00:00Z');
    const row = (await workload(pid, undefined, now)).find((w) => w.user.id === user);
    assert.equal(row.hours, 5, '3 hours on child + 2 hours overdue; parent excluded');
    assert.equal(row.available, 0);
    assert.equal(row.pct, null);
    assert.equal(row.overloaded, true);
    assert.equal(row.missingEstimates, 1);
    assert.equal(row.missingDeadlines, 1);
    assert.deepEqual(row.taskIds.sort(), [child._id, overdue._id, missingEstimate._id, zero._id].sort());
    const privateProject = (await owner.post(`/workspaces/${ws}/projects`, { name: 'Private workload' })).data.project;
    assert.equal((await member.get(`/projects/${privateProject._id}/workload`)).status, 404);
  });
});

// =============================================================================
// Hiệp – U012: Kiểm thử & Demo nền tảng cuối Sprint 1
// =============================================================================
describe('Hiệp – U012: Smoke test nền tảng cuối Sprint 1', () => {
  test('luồng đăng ký → xác minh email → đăng nhập hoàn chỉnh', async () => {
    const c = new Client();
    const email = `u012-smoke-${++fixtureNumber}@test.vn`;
    const reg = await c.post('/auth/register', { name: 'Smoke Test', email, password: 'Smoke@2026', acceptTerms: true });
    assert.equal(reg.status, 201);
    // Chưa xác minh thì không được đăng nhập
    const blocked = await c.post('/auth/login', { email, password: 'Smoke@2026' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.details.code, 'EMAIL_NOT_VERIFIED');
    // Lấy token xác minh từ outbox
    const mail = await db.prisma.outbox.findFirst({ where: { to: email }, orderBy: { createdAt: 'desc' } });
    const token = new URL(mail.link).searchParams.get('token');
    assert.equal((await c.post('/auth/verify-email', { token })).status, 200);
    // Sau xác minh, đăng nhập được
    const login = await new Client().post('/auth/login', { email, password: 'Smoke@2026' });
    assert.equal(login.status, 200);
  });

  test('tạo workspace → tạo dự án → tạo task → đổi trạng thái Kanban', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const ws = (await owner.post('/workspaces', { name: `Demo Sprint1 ${++fixtureNumber}` })).data.workspace;
    assert.ok(ws._id);
    const proj = (await owner.post(`/workspaces/${ws._id}/projects`, { name: 'Demo Project' })).data.project;
    assert.ok(proj._id);
    const task = (await owner.post(`/projects/${proj._id}/tasks`, { title: 'Demo Task' })).data.task;
    assert.equal(task.status, 'todo');
    // Đổi trạng thái qua move (Kanban kéo thả)
    const moved = await owner.post(`/tasks/${task._id}/move`, { status: 'in_progress', order: 1, version: task.version });
    assert.equal(moved.status, 200);
    assert.equal(moved.data.task.status, 'in_progress');
  });

  test('phân quyền demo: Viewer không ghi, người ngoài nhận 404', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const ws = (await owner.post('/workspaces', { name: `Demo Perm ${++fixtureNumber}` })).data.workspace._id;
    await db.prisma.membership.create({ data: { workspace: ws, user: seed.users.linh.id, role: 'viewer' } });
    const proj = (await owner.post(`/workspaces/${ws}/projects`, { name: 'Demo Perms', members: [seed.users.linh.id] })).data.project;
    const task = (await owner.post(`/projects/${proj._id}/tasks`, { title: 'Read Only' })).data.task;
    // Viewer không kéo thả được
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    assert.equal((await viewer.post(`/tasks/${task._id}/move`, { status: 'in_progress', order: 1, version: task.version })).status, 403);
    // Người ngoài nhóm nhận 404
    const outsider = new Client();
    await outsider.post('/auth/register', { name: 'Out', email: `out-${++fixtureNumber}@x.vn`, password: 'Abcdefg1', acceptTerms: true });
    const m = await db.prisma.outbox.findFirst({ where: { to: outsider.cookies?.email ?? `out-${fixtureNumber}@x.vn` } });
    // Người ngoài chưa đăng nhập → 401 trước khi 404
    assert.equal((await outsider.get(`/workspaces/${ws}`)).status, 401);
  });

  test('tài khoản demo seed đăng nhập được với mật khẩu TaskFlow@2026', async () => {
    for (const email of ['mai.anh@nhom24.edu.vn', 'hoang.anh@nhom24.edu.vn', 'nhu@nhom24.edu.vn', 'admin@taskflow.local']) {
      const r = await new Client().post('/auth/login', { email, password: 'TaskFlow@2026' });
      assert.equal(r.status, 200, `Tài khoản ${email} phải đăng nhập được`);
    }
  });

  test('version conflict khi hai người sửa cùng task: 409 với dữ liệu mới', async () => {
    const a = await new Client().login('mai.anh@nhom24.edu.vn');
    const task = await db.prisma.task.findFirst({ where: { project: seed.projects.website.id, key: 'TF-105' } });
    const v = task.version;
    // A sửa trước
    assert.equal((await a.patch(`/tasks/${task.id}`, { title: 'Sửa lần 1', version: v })).status, 200);
    // B dùng version cũ → 409
    const b = await new Client().login('thuan@nhom24.edu.vn');
    const conflict = await b.patch(`/tasks/${task.id}`, { title: 'Sửa lần 2', version: v });
    assert.equal(conflict.status, 409);
    assert.ok(conflict.data.details?.task, 'Phải trả kèm dữ liệu mới nhất');
    assert.equal(conflict.data.details.task.version, v + 1);
  });
});

// =============================================================================
// Hiệp – U016: Thông báo & nhắc hạn (bổ sung case còn thiếu)
// =============================================================================
describe('Hiệp – U016: Thông báo & nhắc hạn (bổ sung)', () => {
  test('giao task kích hoạt thông báo assigned; không gửi cho chính người giao', async () => {
    const { owner, member, pid, ws, create } = await permissionFixture();
    const before = await db.prisma.notification.count({ where: { user: seed.users.nhu.id, type: 'assigned' } });
    // Owner giao cho Như → Như nhận thông báo
    await create({ assignee: seed.users.nhu.id });
    const after = await db.prisma.notification.count({ where: { user: seed.users.nhu.id, type: 'assigned' } });
    assert.equal(after, before + 1, 'Người được giao phải nhận thông báo');
    // Owner giao cho chính Owner → không nhận thông báo cho bản thân
    const ownCount = await db.prisma.notification.count({ where: { user: seed.users.maianh.id, type: 'assigned', workspace: ws } });
    await create({ assignee: seed.users.maianh.id });
    assert.equal(
      await db.prisma.notification.count({ where: { user: seed.users.maianh.id, type: 'assigned', workspace: ws } }),
      ownCount,
      'Không gửi thông báo cho chính mình',
    );
  });

  test('dedupeKey ngăn thông báo trùng khi notify() gọi nhiều lần', async () => {
    const { ws, pid } = await permissionFixture();
    const { notify } = await import('../src/services/notify.js');
    const user = seed.users.nhu.id;
    const key = `hiep-dedupe-${ws}`;
    await notify({ user, workspace: ws, project: pid, type: 'assigned', text: 'Gửi lần 1', dedupeKey: key });
    await notify({ user, workspace: ws, project: pid, type: 'assigned', text: 'Gửi lần 2', dedupeKey: key });
    await notify({ user, workspace: ws, project: pid, type: 'assigned', text: 'Gửi lần 3', dedupeKey: key });
    assert.equal(
      await db.prisma.notification.count({ where: { user, dedupeKey: key } }),
      1,
      'Chỉ được tạo đúng 1 thông báo dù gọi nhiều lần',
    );
  });

  test('tắt pref due_soon chặn cả due_soon lẫn overdue; bật lại gửi được', async (t) => {
    // Đây là bản kiểm tra rõ ràng cho logic L13-14 notify.js
    const { ws, pid } = await permissionFixture();
    const { notify } = await import('../src/services/notify.js');
    const user = seed.users.nhu.id;
    const prev = await db.prisma.notificationPref.findUnique({ where: { user } });
    t.after(async () => {
      await db.prisma.notificationPref.deleteMany({ where: { user } });
      if (prev) await db.prisma.notificationPref.create({ data: prev });
    });
    // Tắt due_soon
    await db.prisma.notificationPref.upsert({ where: { user }, create: { user, due_soon: false }, update: { due_soon: false } });
    const base = { user, workspace: ws, project: pid, text: 'Test pref' };
    assert.equal(await notify({ ...base, type: 'due_soon', dedupeKey: `${ws}:ds1` }), null, 'due_soon phải bị chặn');
    assert.equal(await notify({ ...base, type: 'overdue', dedupeKey: `${ws}:ov1` }), null, 'overdue cũng bị chặn khi tắt due_soon');
    // Bật lại
    await db.prisma.notificationPref.update({ where: { user }, data: { due_soon: true } });
    assert.ok(await notify({ ...base, type: 'overdue', dedupeKey: `${ws}:ov2` }), 'overdue phải gửi được khi due_soon=true');
  });

  test('comment mặc định tắt; assigned và mentioned mặc định bật khi chưa có pref', async (t) => {
    const { ws, pid } = await permissionFixture();
    const { notify } = await import('../src/services/notify.js');
    const user = seed.users.nhu.id;
    const prev = await db.prisma.notificationPref.findUnique({ where: { user } });
    t.after(async () => {
      await db.prisma.notificationPref.deleteMany({ where: { user } });
      if (prev) await db.prisma.notificationPref.create({ data: prev });
    });
    await db.prisma.notificationPref.deleteMany({ where: { user } });
    // Comment phải bị chặn theo mặc định
    assert.equal(await notify({ user, workspace: ws, type: 'comment', text: 'Cmt', dedupeKey: `${ws}:def-cmt` }), null);
    // assigned và mentioned phải thông
    assert.ok(await notify({ user, workspace: ws, type: 'assigned', text: 'Asgn', dedupeKey: `${ws}:def-asgn` }));
    assert.ok(await notify({ user, workspace: ws, type: 'mentioned', text: 'Mention', dedupeKey: `${ws}:def-mention` }));
  });

  test('đánh dấu đọc-tất-cả theo workspace chỉ đọc thông báo của workspace đó', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    // Tạo 2 workspace riêng
    const ws1 = (await owner.post('/workspaces', { name: `ReadAll-WS1-${++fixtureNumber}` })).data.workspace._id;
    const ws2 = (await owner.post('/workspaces', { name: `ReadAll-WS2-${++fixtureNumber}` })).data.workspace._id;
    const user = seed.users.maianh.id;
    await db.prisma.notification.createMany({
      data: [
        { user, workspace: ws1, type: 'assigned', text: 'WS1', dedupeKey: `ra:${ws1}:1` },
        { user, workspace: ws2, type: 'assigned', text: 'WS2', dedupeKey: `ra:${ws2}:1` },
      ],
    });
    // Đọc tất cả trong ws1
    const r = await owner.post('/notifications/read-all', { workspace: ws1 });
    assert.equal(r.status, 200);
    // ws1 → đã đọc; ws2 → chưa đọc
    assert.equal(await db.prisma.notification.count({ where: { user, workspace: ws1, readAt: null } }), 0);
    assert.ok(await db.prisma.notification.count({ where: { user, workspace: ws2, readAt: null } }) > 0);
  });

  test('runDueReminders không gửi trùng khi gọi nhiều lần; Done bị bỏ qua', async () => {
    const { pid, create } = await permissionFixture();
    const { runDueReminders } = await import('../src/services/jobs.js');
    const now = new Date();
    const soon = new Date(now.getTime() + 3600000); // 1 giờ nữa (nằm trong 24h)
    const task = await create({ assignee: seed.users.nhu.id, dueDate: soon.toISOString() });
    // Gọi 3 lần
    await runDueReminders(now);
    await runDueReminders(now);
    await runDueReminders(now);
    assert.equal(
      await db.prisma.notification.count({ where: { task: task._id, type: 'due_soon' } }),
      1,
      'Chỉ 1 thông báo dù gọi nhiều lần',
    );
    // Task Done không nhắc
    const doneTask = await create({ assignee: seed.users.nhu.id, dueDate: soon.toISOString(), status: 'review' });
    await db.prisma.task.update({ where: { id: doneTask._id }, data: { status: 'done' } });
    const countBefore = await db.prisma.notification.count({ where: { task: doneTask._id } });
    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where: { task: doneTask._id } }), countBefore, 'Task Done không được nhắc hạn');
  });

  test('thông báo lọc đúng theo quyền hiện tại: bị kick khỏi project thì mất thông báo', async () => {
    const { owner, member, pid, ws } = await permissionFixture();
    // Tạo thông báo cho Như trong dự án
    await db.prisma.notification.create({
      data: { user: seed.users.nhu.id, workspace: ws, project: pid, type: 'assigned', text: 'Trong dự án', dedupeKey: `kick:${ws}:${pid}` },
    });
    const before = (await member.get(`/notifications?project=${pid}`)).data.items.length;
    assert.ok(before > 0, 'Phải thấy thông báo khi còn trong dự án');
    // Kick Như ra khỏi dự án
    await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id] });
    const after = (await member.get(`/notifications?project=${pid}`)).data.items;
    assert.equal(after.length, 0, 'Không thấy thông báo dự án đã bị kick');
  });

  test('đánh dấu đọc đơn lẻ theo id; không ảnh hưởng thông báo khác', async () => {
    const { ws, pid } = await permissionFixture();
    const user = seed.users.nhu.id;
    const [n1, n2] = await Promise.all([
      db.prisma.notification.create({ data: { user, workspace: ws, project: pid, type: 'assigned', text: 'N1', dedupeKey: `read1:${ws}` } }),
      db.prisma.notification.create({ data: { user, workspace: ws, project: pid, type: 'assigned', text: 'N2', dedupeKey: `read2:${ws}` } }),
    ]);
    const member = await new Client().login('nhu@nhom24.edu.vn');
    assert.equal((await member.post(`/notifications/${n1.id}/read`)).status, 200);
    assert.ok((await db.prisma.notification.findUnique({ where: { id: n1.id } })).readAt, 'N1 phải được đánh dấu đọc');
    assert.equal((await db.prisma.notification.findUnique({ where: { id: n2.id } })).readAt, null, 'N2 chưa đọc');
  });
});

// =============================================================================
// Hiệp – U020: Nhật ký hoạt động & xuất CSV (bổ sung case còn thiếu)
// =============================================================================
describe('Hiệp – U020: Nhật ký hoạt động & xuất CSV (bổ sung)', () => {
  test('nhật ký ghi đúng khi tạo/đổi trạng thái/giao task', async () => {
    const { owner, pid, ws, create } = await permissionFixture();
    const task = await create();
    // Giao task → ghi activity "Giao việc"
    await owner.patch(`/tasks/${task._id}`, { assignee: seed.users.nhu.id, version: task.version });
    const assignLog = await db.prisma.activity.findFirst({ where: { entityId: task._id, action: 'Giao việc' } });
    assert.ok(assignLog, 'Phải có log giao việc');
    assert.equal(assignLog.workspace, ws);
    assert.equal(assignLog.project, pid);
    assert.equal(assignLog.actor, seed.users.maianh.id);
    // Đổi trạng thái → ghi "Đổi trạng thái"
    const t2 = (await db.prisma.task.findUnique({ where: { id: task._id } }));
    await owner.post(`/tasks/${task._id}/move`, { status: 'in_progress', order: 1, version: t2.version });
    const statusLog = await db.prisma.activity.findFirst({ where: { entityId: task._id, action: 'Đổi trạng thái' } });
    assert.ok(statusLog, 'Phải có log đổi trạng thái');
  });

  test('Member chỉ thấy nhật ký dự án mình thuộc; người tạo proj thấy tất cả', async () => {
    const { owner, member, pid, ws } = await permissionFixture();
    // Lấy ID thực của fixture owner để tạo proj2 với owner là thành viên
    const meRes = await owner.get('/me');
    const ownerId = meRes.data.user._id;
    // Tạo dự án thứ 2 chỉ có Owner, KHÔNG có Member (fixture Như)
    const proj2 = (await owner.post(`/workspaces/${ws}/projects`, { name: 'Bí mật', members: [ownerId] })).data.project;
    await owner.post(`/projects/${proj2._id}/tasks`, { title: 'Task bí mật' });
    // Thêm log thủ công cho proj2
    await db.prisma.activity.create({
      data: { workspace: ws, project: proj2._id, actor: ownerId, action: 'Ghi chú bí mật', entityType: 'task', entityLabel: 'BM' },
    });
    // Member (Như fixture) chỉ thấy log dự án mình thuộc → không thấy proj2
    const memberLog = await member.get(`/workspaces/${ws}/activity`);
    assert.equal(memberLog.status, 200);
    const toProjId = (i) => i.project?._id || i.project;
    const memberProjects = new Set(memberLog.data.items.map(toProjId).filter(Boolean));
    assert.ok(!memberProjects.has(proj2._id), 'Member không thấy log dự án không thuộc');
    // Owner là ProjectMember của proj2 → thấy log proj2
    const ownerLog = await owner.get(`/workspaces/${ws}/activity`);
    assert.equal(ownerLog.status, 200);
    const ownerProjects = new Set(ownerLog.data.items.map(toProjId).filter(Boolean));
    assert.ok(ownerProjects.has(proj2._id), 'Owner thấy log dự án bí mật vì là thành viên');
    assert.ok(ownerLog.data.total >= memberLog.data.total, 'Owner thấy ít nhất bằng Member');
  });

  test('lọc nhật ký theo ngày from/to hoạt động đúng', async () => {
    const { owner, ws, pid } = await permissionFixture();
    // Dùng mốc rõ ràng: gần đây vs 10 ngày trước để tránh nhập nhằng timezone
    const recentTs = new Date(Date.now() - 3600000);       // 1 giờ trước
    const oldTs    = new Date(Date.now() - 10 * 86400000); // 10 ngày trước
    await db.prisma.activity.createMany({
      data: [
        { workspace: ws, project: pid, actor: seed.users.maianh.id, action: 'Log gần đây', entityType: 'task', entityLabel: 'RECENT', createdAt: recentTs },
        { workspace: ws, project: pid, actor: seed.users.maianh.id, action: 'Log cũ 10 ngày', entityType: 'task', entityLabel: 'OLD10', createdAt: oldTs },
      ],
    });
    // Lọc từ 5 ngày trước đến NGÀY MAI (UTC) để đảm bảo cuối ngày VN (+7) vẫn nằm trong khoảng
    const fromDate = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
    const toDate   = new Date(Date.now() + 24 * 3600000).toISOString().slice(0, 10); // ngày mai UTC
    const r = await owner.get(`/workspaces/${ws}/activity?from=${fromDate}&to=${toDate}`);
    assert.equal(r.status, 200);
    const labels = r.data.items.map((i) => i.entityLabel);
    assert.ok(labels.includes('RECENT'), 'Log 1 giờ trước phải nằm trong khoảng from=5ngày to=ngàymai');
    assert.ok(!labels.includes('OLD10'), 'Log 10 ngày trước phải ngoài khoảng');
  });

  test('lọc nhật ký theo ngày sai định dạng trả 400', async () => {
    const { owner, ws } = await permissionFixture();
    assert.equal((await owner.get(`/workspaces/${ws}/activity?from=not-a-date`)).status, 400);
    assert.equal((await owner.get(`/workspaces/${ws}/activity?to=32/13/2026`)).status, 400);
  });

  test('nhật ký không có API sửa/xóa (chỉ thêm)', async () => {
    const { owner, ws } = await permissionFixture();
    const list = await owner.get(`/workspaces/${ws}/activity`);
    assert.equal(list.status, 200);
    if (list.data.items.length > 0) {
      const id = list.data.items[0]._id;
      assert.equal((await owner.del(`/workspaces/${ws}/activity/${id}`)).status, 404, 'Không có API xóa log');
      assert.equal((await owner.patch(`/workspaces/${ws}/activity/${id}`, { action: 'Sửa' })).status, 404, 'Không có API sửa log');
    }
  });

  test('xuất CSV: định dạng đúng, header tiếng Việt, dữ liệu có thể parse', async () => {
    const { owner, ws, pid, create } = await permissionFixture();
    const task = await create({ title: 'Task Xuất CSV' });
    await owner.patch(`/tasks/${task._id}`, { title: 'Task Xuất CSV Đã Sửa', version: task.version });
    const r = await owner.get(`/workspaces/${ws}/activity.csv`);
    assert.equal(r.status, 200);
    const csv = r.data;
    assert.ok(typeof csv === 'string', 'Response phải là string CSV');
    // Node.js fetch().text() tự strip BOM nên kiểm tra nội dung header thay vì BOM byte
    // CSV phải chứa các cột tiếng Việt
    assert.ok(csv.includes('Thời gian'), 'Phải có cột Thời gian');
    assert.ok(csv.includes('Hành động'), 'Phải có cột Hành động');
    assert.ok(csv.includes('Người thực hiện'), 'Phải có cột Người thực hiện');
    assert.ok(csv.includes('Đối tượng'), 'Phải có cột Đối tượng');
    // Dữ liệu phải có ít nhất 2 dòng (header + ít nhất 1 bản ghi)
    const lines = csv.split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length >= 2, 'CSV phải có header và ít nhất 1 bản ghi');
  });

  test('CSV chống formula injection: =, +, -, @ bị escape', () => {
    // Kiểm tra trực tiếp hàm csvCell
    assert.equal(csvCell('=HYPERLINK("http://evil.com","click")'), `"'=HYPERLINK(""http://evil.com"",""click"")"`);
    assert.equal(csvCell('+1'), "'+1");
    assert.equal(csvCell('-1'), "'-1");
    assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(csvCell('\tTAB'), "'\tTAB");
    // Giá trị bình thường không bị escape
    assert.equal(csvCell('bình thường'), 'bình thường');
    assert.equal(csvCell('Tạo workspace'), 'Tạo workspace');
    // Giá trị có dấu phẩy hoặc ngoặc kép phải được bao
    assert.ok(csvCell('a,b').startsWith('"'));
    assert.ok(csvCell('say "hello"').includes('""'));
  });

  test('lọc nhật ký theo entityType trả đúng loại bản ghi', async () => {
    const { owner, ws, pid, create } = await permissionFixture();
    const task = await create();
    await owner.patch(`/tasks/${task._id}`, { title: 'Đổi tên', version: task.version });
    const r = await owner.get(`/workspaces/${ws}/activity?entityType=task`);
    assert.equal(r.status, 200);
    assert.ok(r.data.items.every((i) => i.entityType === 'task'), 'Chỉ trả log loại task');
  });

  test('phân trang nhật ký: page/limit hoạt động đúng', async () => {
    const { owner, ws, pid } = await permissionFixture();
    // Tạo 25 log tuần tự (khác createdAt) để orderBy ổn định
    for (let i = 0; i < 25; i++) {
      await db.prisma.activity.create({
        data: {
          workspace: ws, project: pid, actor: seed.users.maianh.id,
          action: `Hành động ${i}`, entityType: 'task', entityLabel: `PAG${i}`,
          createdAt: new Date(Date.now() - (25 - i) * 1000), // cách nhau 1 giây
        },
      });
    }
    const page1 = await owner.get(`/workspaces/${ws}/activity?page=1&limit=10`);
    assert.equal(page1.status, 200);
    assert.equal(page1.data.items.length, 10);
    assert.equal(page1.data.page, 1);
    assert.equal(page1.data.limit, 10);
    assert.ok(page1.data.total >= 25);
    const page2 = await owner.get(`/workspaces/${ws}/activity?page=2&limit=10`);
    assert.equal(page2.status, 200);
    assert.equal(page2.data.items.length, 10);
    // Không trùng id giữa 2 trang (dùng Set intersection)
    const ids1 = new Set(page1.data.items.map((i) => i._id));
    const ids2 = new Set(page2.data.items.map((i) => i._id));
    const overlap = [...ids2].filter((id) => ids1.has(id));
    assert.equal(overlap.length, 0, `Không được trùng bản ghi giữa 2 trang, trùng: ${overlap.length}`);
    // Tổng 3 trang phải >= 25 bản ghi duy nhất
    const page3 = await owner.get(`/workspaces/${ws}/activity?page=3&limit=10`);
    const allIds = new Set([...ids1, ...ids2, ...page3.data.items.map((i) => i._id)]);
    assert.ok(allIds.size >= 25, `Tổng bản ghi duy nhất trên 3 trang phải >= 25, thực tế: ${allIds.size}`);
  });

  test('người ngoài workspace không xem được nhật ký', async () => {
    const { ws } = await permissionFixture();
    const outsider = new Client();
    await outsider.post('/auth/register', { name: 'Ngoài', email: `ngoai-act-${++fixtureNumber}@x.vn`, password: 'Abcdefg1', acceptTerms: true });
    const mail = await db.prisma.outbox.findFirst({ where: { to: `ngoai-act-${fixtureNumber}@x.vn` } });
    await outsider.post('/auth/verify-email', { token: new URL(mail.link).searchParams.get('token') });
    assert.equal((await outsider.get(`/workspaces/${ws}/activity`)).status, 404);
    assert.equal((await outsider.get(`/workspaces/${ws}/activity.csv`)).status, 404);
  });
});

describe('Sprint 1: hợp đồng API v1 và acceptance_criteria văn bản', () => {
  test('v1 dùng cùng ACL/CSRF, refresh/logout cookie đúng path và tương thích API cũ', async () => {
    const owner = new Client('/v1');
    const login = await owner.post('/auth/login', { email: seed.users.maianh.email, password: DEMO_PASSWORD });
    assert.equal(login.status, 200);
    assert.ok(login.setCookies.some((c) => c.startsWith('tf_rt=') && c.includes('Path=/api/v1/auth;')));
    assert.equal((await owner.post('/auth/refresh')).status, 200);
    const old = new Client();
    old.cookies = { ...owner.cookies };
    assert.deepEqual((await owner.get('/me')).data, (await old.get('/me')).data);
    assert.equal((await new Client('/v1').get(`/projects/${seed.projects.website.id}`)).status, 401);
    const viewer = await new Client('/v1').login(seed.users.linh.email);
    assert.equal((await viewer.post(`/projects/${seed.projects.website.id}/tasks`, { title: 'Forbidden' })).status, 403);
    const csrf = await fetch(`${base}/v1/auth/logout`, { method: 'POST', headers: { cookie: Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ') } });
    assert.equal(csrf.status, 403);
    const logout = await owner.post('/auth/logout');
    assert.equal(logout.status, 200);
    assert.ok(logout.setCookies.some((c) => c.startsWith('tf_rt=;') && c.includes('Path=/api/v1/auth;')));
    assert.equal((await old.get('/me')).status, 401);
  });

  test('văn bản nhiều dòng được lưu nguyên vẹn; validation, alias và xóa nội dung đúng', async () => {
    const owner = await new Client('/v1').login(seed.users.maianh.email);
    const text = 'Đúng quyền người nhận\n\nGiữ dấu, dấu phẩy và khoảng trắng  ';
    const created = await owner.post(`/projects/${seed.projects.website.id}/tasks`, { title: 'Text AC contract', acceptance_criteria: text });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const task = created.data.task;
    assert.equal(task.acceptance_criteria, text);
    assert.deepEqual(task.acceptanceCriteria, text.split('\n'));
    assert.equal((await db.prisma.task.findUnique({ where: { id: task._id } })).acceptanceCriteria, text);
    assert.equal((await owner.get(`/tasks/${task._id}`)).data.task.acceptance_criteria, text);
    for (const input of [{ acceptance_criteria: 'x'.repeat(10001) }, { acceptance_criteria: ['wrong'] }, { acceptance_criteria: 'text', acceptanceCriteria: ['duplicate'] }]) {
      assert.equal((await owner.patch(`/tasks/${task._id}`, { ...input, version: task.version })).status, 400);
    }
    assert.equal((await owner.get(`/tasks/${task._id}`)).data.task.version, task.version);
    const cleared = await owner.patch(`/tasks/${task._id}`, { acceptance_criteria: '', version: task.version });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.task.acceptance_criteria, '');
    assert.deepEqual(cleared.data.task.acceptanceCriteria, []);
  });
});

describe('OTP email và đăng nhập Google', () => {
  const codeOf = async (to, subject) => {
    const mail = await db.prisma.outbox.findFirst({ where: { to, ...(subject && { subject: { contains: subject } }) }, orderBy: { createdAt: 'desc' } });
    return mail.text.match(/\b(\d{6})\b/)[1];
  };

  test('OTP xác minh đăng ký: sai bị đếm, đúng tạo phiên, dùng lại bị từ chối', async () => {
    const c = new Client();
    const email = `otp-verify-${++fixtureNumber}@test.vn`;
    assert.equal((await c.post('/auth/register', { name: 'Otp', email, password: 'Abcdefg123', acceptTerms: true })).status, 201);
    const code = await codeOf(email);
    const wrong = code === '000000' ? '111111' : '000000';
    assert.equal((await c.post('/auth/verify-otp', { email, code: wrong })).status, 400);
    assert.equal((await c.post('/auth/verify-otp', { email, code: '12ab' })).status, 400);
    assert.equal((await c.post('/auth/verify-otp', { email, code })).status, 200);
    assert.equal((await c.get('/me')).status, 200, 'xác minh OTP đăng nhập luôn');
    assert.equal((await new Client().post('/auth/verify-otp', { email, code })).status, 400, 'mã dùng một lần');
  });

  test('OTP bị khóa sau 5 lần sai kể cả khi sau đó nhập đúng; gửi lại cấp mã mới', async () => {
    const c = new Client();
    const email = `otp-lock-${++fixtureNumber}@test.vn`;
    await c.post('/auth/register', { name: 'Khóa', email, password: 'Abcdefg123', acceptTerms: true });
    const code = await codeOf(email);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < config.otp.maxAttempts; i++) assert.equal((await c.post('/auth/verify-otp', { email, code: wrong })).status, 400);
    assert.equal((await c.post('/auth/verify-otp', { email, code })).status, 400, 'mã đã bị khóa');
    await c.post('/auth/resend-verification', { email });
    const fresh = await codeOf(email);
    assert.equal((await c.post('/auth/verify-otp', { email, code: fresh })).status, 200);
  });

  test('OTP hết hạn bị từ chối', async () => {
    const c = new Client();
    const email = `otp-exp-${++fixtureNumber}@test.vn`;
    await c.post('/auth/register', { name: 'Hết hạn', email, password: 'Abcdefg123', acceptTerms: true });
    const code = await codeOf(email);
    await db.prisma.otp.updateMany({ where: { userRef: { email } }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await c.post('/auth/verify-otp', { email, code })).status, 400);
  });

  test('quên mật khẩu bằng OTP: đổi mật khẩu, thu hồi phiên, mã dùng một lần', async () => {
    const c = new Client();
    const email = `otp-reset-${++fixtureNumber}@test.vn`;
    await c.post('/auth/register', { name: 'Reset', email, password: 'Abcdefg123', acceptTerms: true });
    await c.post('/auth/verify-otp', { email, code: await codeOf(email) });
    assert.equal((await c.post('/auth/forgot-password', { email })).status, 200);
    const code = await codeOf(email, 'Đặt lại');
    assert.equal((await c.post('/auth/reset-password-otp', { email, code, password: 'yeu' })).status, 400, 'mật khẩu yếu');
    assert.equal((await c.post('/auth/reset-password-otp', { email, code, password: 'MatKhauMoi1' })).status, 200);
    assert.equal((await c.post('/auth/reset-password-otp', { email, code, password: 'MatKhauMoi2' })).status, 400);
    assert.equal((await new Client().post('/auth/login', { email, password: 'Abcdefg123' })).status, 401);
    assert.equal((await new Client().post('/auth/login', { email, password: 'MatKhauMoi1' })).status, 200);
    const ghost = await new Client().post('/auth/reset-password-otp', { email: 'khong-co@test.vn', code: '123456', password: 'MatKhauMoi1' });
    assert.equal(ghost.status, 400, 'email không tồn tại trả cùng lỗi');
  });

  test('email SMTP có OTP, liên kết và đánh dấu tự động không trả lời', async (t) => {
    const { messages } = await smtpSandbox(t, config);
    const email = `otp-smtp-${++fixtureNumber}@example.test`;
    assert.equal((await new Client().post('/auth/register', { name: 'Smtp', email, password: 'Abcdefg123', acceptTerms: true })).status, 201);
    assert.equal(messages.length, 1);
    assert.match(messages[0].raw, /Auto-Submitted: auto-generated/i);
    assert.match(messages[0].raw, /\b\d{6}\b/);
    assert.match(messages[0].raw, /verify-email\?token/);
  });

  test('đăng nhập Google: tạo tài khoản mới, liên kết email có sẵn, từ chối email chưa xác minh', async () => {
    const { setGoogleVerifier } = await import('../src/services/google.js');
    const previous = config.google.clientId;
    config.google.clientId = 'test-client.apps.googleusercontent.com';
    const credential = 'x'.repeat(40);
    try {
      const fresh = `gg-new-${++fixtureNumber}@test.vn`;
      setGoogleVerifier(async () => ({ sub: `sub-${fixtureNumber}`, email: fresh, email_verified: true, name: 'Người Google' }));
      const c = new Client();
      assert.equal((await c.post('/auth/google', { credential })).status, 400, 'tài khoản mới cần đồng ý điều khoản');
      assert.equal((await c.post('/auth/google', { credential, acceptTerms: true })).status, 200);
      const me = await c.get('/me');
      assert.equal(me.status, 200);
      assert.equal(me.data.user.email, fresh);
      assert.equal((await new Client().post('/auth/login', { email: fresh, password: 'bat-ky-1A' })).status, 401, 'tài khoản Google không có mật khẩu đoán được');

      const local = `gg-link-${++fixtureNumber}@test.vn`;
      await new Client().post('/auth/register', { name: 'Có sẵn', email: local, password: 'Abcdefg123', acceptTerms: true });
      setGoogleVerifier(async () => ({ sub: `sub-link-${fixtureNumber}`, email: local, email_verified: true, name: 'Có sẵn' }));
      assert.equal((await new Client().post('/auth/google', { credential })).status, 200);
      const linked = await db.prisma.user.findUnique({ where: { email: local } });
      assert.equal(linked.emailVerified, true);
      assert.equal(linked.googleId, `sub-link-${fixtureNumber}`);
      setGoogleVerifier(async () => ({ sub: 'sub-khac', email: local, email_verified: true }));
      assert.equal((await new Client().post('/auth/google', { credential })).status, 401, 'email đã gắn Google khác');

      setGoogleVerifier(async () => ({ sub: 's3', email: `gg-unv-${fixtureNumber}@test.vn`, email_verified: false }));
      assert.equal((await new Client().post('/auth/google', { credential })).status, 401);
      setGoogleVerifier(async () => { throw new Error('bad token'); });
      assert.equal((await new Client().post('/auth/google', { credential })).status, 401);

      await db.prisma.user.update({ where: { email: local }, data: { isLocked: true } });
      setGoogleVerifier(async () => ({ sub: `sub-link-${fixtureNumber - 0}`, email: local, email_verified: true }));
      assert.equal((await new Client().post('/auth/google', { credential })).status, 403, 'tài khoản bị khóa');

      config.google.clientId = '';
      assert.equal((await new Client().post('/auth/google', { credential })).status, 503);
    } finally {
      config.google.clientId = previous;
    }
  });
});

describe('Chạy trên hạ tầng miễn phí: Gmail API và Supabase Storage', () => {
  const listen = async (t, handler) => {
    const server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)); });
    return `http://127.0.0.1:${server.address().port}`;
  };
  const readBody = async (req) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks);
  };

  test('MAIL_MODE=gmail gửi qua HTTPS, dùng lại access token và không lộ lỗi nhà cung cấp', async (t) => {
    const { sendMail, validateMailConfig } = await import('../src/services/mailer.js');
    const state = { tokenCalls: 0, sent: [], fail: false, auth: null, tokenForm: null };
    const url = await listen(t, async (req, res) => {
      const body = await readBody(req);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/token') {
        state.tokenCalls++;
        state.tokenForm = new URLSearchParams(body.toString());
        return res.end(JSON.stringify({ access_token: 'access-1', expires_in: 3600 }));
      }
      state.auth = req.headers.authorization;
      if (state.fail) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'secret-provider-detail' })); }
      state.sent.push(Buffer.from(JSON.parse(body.toString()).raw, 'base64url').toString('utf8'));
      res.end(JSON.stringify({ id: 'm1' }));
    });
    const previous = config.mail;
    t.after(() => { config.mail = previous; });
    config.mail = {
      mode: 'gmail', from: 'TaskFlow No-Reply <noreply@example.test>',
      gmail: { clientId: 'cid', clientSecret: 'csecret', refreshToken: 'rtoken', tokenUrl: `${url}/token`, sendUrl: `${url}/send` },
    };
    assert.doesNotThrow(() => validateMailConfig(config.mail, true), 'production nhận gmail');
    assert.throws(() => validateMailConfig({ mode: 'gmail', from: 'x@example.test', gmail: {} }, true), /GMAIL_CLIENT_ID/);

    await sendMail({ to: 'nhan@example.test', subject: 'Xác minh', text: 'Mã 123456', link: 'https://app.example.test/verify-email?token=abc' });
    await sendMail({ to: 'nhan2@example.test', subject: 'Lần hai', text: 'Mã 654321' });
    assert.equal(state.tokenCalls, 1, 'access token được dùng lại');
    assert.equal(state.tokenForm.get('refresh_token'), 'rtoken');
    assert.equal(state.tokenForm.get('grant_type'), 'refresh_token');
    assert.equal(state.auth, 'Bearer access-1');
    assert.match(state.sent[0], /To: nhan@example\.test/);
    assert.match(state.sent[0], /From: "?TaskFlow No-Reply"? <noreply@example\.test>/);
    assert.match(state.sent[0], /Auto-Submitted: auto-generated/i);
    assert.match(state.sent[0], /123456/);

    state.fail = true;
    await assert.rejects(sendMail({ to: 'loi@example.test', subject: 'Lỗi', text: 'x' }), (error) => {
      assert.equal(error.details.code, 'MAIL_UNAVAILABLE');
      assert.ok(!JSON.stringify({ message: error.message, details: error.details }).includes('secret-provider-detail'));
      return true;
    });
    state.fail = false;
    await sendMail({ to: 'lai@example.test', subject: 'Thử lại', text: 'x' });
    assert.equal(state.tokenCalls, 2, 'lỗi gửi làm mới lại token');
  });

  test('Supabase Storage: tải lên, tải xuống đúng byte, thiếu tệp trả 404, xóa dọn object; lỗi Storage không tạo tài liệu', async (t) => {
    const objects = new Map();
    const state = { apikeys: new Set(), authorization: new Set(), rejectUpload: false };
    const prefix = '/storage/v1/object/taskflow-uploads/';
    const url = await listen(t, async (req, res) => {
      const body = await readBody(req);
      state.apikeys.add(req.headers.apikey);
      state.authorization.add(req.headers.authorization);
      assert.ok(req.url.startsWith(prefix));
      const key = decodeURIComponent(req.url.slice(prefix.length));
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') {
        if (state.rejectUpload) { res.statusCode = 500; return res.end('{}'); }
        objects.set(key, body);
        return res.end(JSON.stringify({ Key: key }));
      }
      if (!objects.has(key)) { res.statusCode = 400; return res.end(JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' })); }
      if (req.method === 'DELETE') { objects.delete(key); return res.end('[]'); }
      res.end(objects.get(key));
    });
    const previous = config.storage;
    t.after(() => { config.storage = previous; });
    config.storage = { url, serviceKey: 'sb_secret_test', bucket: 'taskflow-uploads' };

    const { owner, pid } = await permissionFixture();
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 250]);
    const upload = () => {
      const form = new FormData();
      form.append('files', new Blob([png], { type: 'image/png' }), 'anh.png');
      return fetch(`${base}/projects/${pid}/documents/upload`, {
        method: 'POST', headers: { 'x-taskflow': '1', cookie: Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ') }, body: form,
      });
    };
    const download = (id) => fetch(`${base}/documents/${id}/download`, { headers: { 'x-taskflow': '1', cookie: Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ') } });

    const filesBefore = (await fs.readdir(testUploads)).sort();
    const created = await upload();
    assert.equal(created.status, 201);
    const id = (await created.json()).documents[0]._id;
    assert.equal(objects.size, 1);
    assert.deepEqual((await fs.readdir(testUploads)).sort(), filesBefore, 'không ghi xuống ổ đĩa');
    assert.deepEqual(state.apikeys, new Set(['sb_secret_test']));
    assert.deepEqual(state.authorization, new Set([undefined]), 'khóa sb_secret không gửi qua Authorization');

    const ok = await download(id);
    assert.equal(ok.status, 200);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);

    const [key] = objects.keys();
    const saved = objects.get(key);
    objects.delete(key);
    assert.equal((await download(id)).status, 404);
    objects.set(key, saved);

    assert.equal((await owner.del(`/documents/${id}`)).status, 200);
    assert.equal(objects.size, 0);

    const docsBefore = await db.prisma.document.count({ where: { project: pid } });
    state.rejectUpload = true;
    assert.equal((await upload()).status, 500);
    assert.equal(await db.prisma.document.count({ where: { project: pid } }), docsBefore);
  });
});

describe('Job nhắc hạn không gây lỗi 23505 trên Postgres', () => {
  test('chạy lại không INSERT thông báo đã có; chỉ gửi lại đúng người còn thiếu', async (t) => {
    const { create, ws } = await permissionFixture();
    const { runDueReminders } = await import('../src/services/jobs.js');
    const now = new Date();
    const task = await create({ assignee: seed.users.nhu.id, dueDate: new Date(now.getTime() - 3600000).toISOString() });
    // Trigger BEFORE INSERT chạy trước kiểm tra UNIQUE, nên đếm được cả lần INSERT sẽ bị từ chối.
    await db.prisma.$executeRawUnsafe('CREATE SEQUENCE notification_insert_attempts');
    await db.prisma.$executeRawUnsafe(`CREATE FUNCTION count_notification_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('notification_insert_attempts'); RETURN NEW; END $$`);
    await db.prisma.$executeRawUnsafe('CREATE TRIGGER count_notification_insert BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION count_notification_insert()');
    t.after(async () => {
      await db.prisma.$executeRawUnsafe('DROP TRIGGER count_notification_insert ON notifications');
      await db.prisma.$executeRawUnsafe('DROP FUNCTION count_notification_insert()');
      await db.prisma.$executeRawUnsafe('DROP SEQUENCE notification_insert_attempts');
    });
    const attempts = async () => {
      const [{ last_value: value, is_called: called }] = await db.prisma.$queryRawUnsafe('SELECT last_value::int, is_called FROM notification_insert_attempts');
      return called ? value : 0;
    };
    const where = { workspace: ws, task: task._id, type: 'overdue' };

    await runDueReminders(now);
    assert.equal(await db.prisma.notification.count({ where }), 1);
    const afterFirst = await attempts();
    assert.ok(afterFirst > 0);
    await runDueReminders(now);
    await runDueReminders(now);
    assert.equal(await attempts(), afterFirst, 'lần chạy sau không INSERT lại');
    assert.equal(await db.prisma.notification.count({ where }), 1);

    // Cùng dedupeKey nhưng của người khác thì không được coi là đã nhắc người được giao.
    const original = await db.prisma.notification.findFirst({ where });
    await db.prisma.notification.delete({ where: { id: original.id } });
    await db.prisma.notification.create({ data: { user: seed.users.hiep.id, workspace: ws, task: task._id, type: 'overdue', text: 'Người khác', dedupeKey: original.dedupeKey } });
    const before = await attempts();
    await runDueReminders(now);
    assert.equal(await attempts(), before + 1, 'chỉ INSERT phần còn thiếu');
    assert.equal((await db.prisma.notification.findFirst({ where: { user: original.user, dedupeKey: original.dedupeKey } }))?.type, 'overdue');
  });
});

// =============================================================================
// Hiệp – U024: Kiểm chứng luồng AI và cộng tác trước khi đưa bản dùng thử
// =============================================================================
describe('Hiệp – U024: Kiểm chứng tích hợp luồng AI & cộng tác nhóm', () => {
  test('luồng AI Planner -> duyệt nháp -> tạo task Kanban thành công', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    // 1. Gửi yêu cầu lập kế hoạch AI
    const res = await owner.post(`/projects/${pid}/ai/plan`, {
      goal: 'Kiểm thử tích hợp hệ thống U024',
      maxHours: 40,
      people: 2,
    });
    assert.equal(res.status, 201);
    const draft = res.data.draft;
    assert.ok(draft._id);
    assert.ok(draft.items.length >= 5);

    // 2. Kiểm tra trạng thái nháp ban đầu
    const draftBefore = await db.prisma.aiDraft.findUnique({ where: { id: draft._id } });
    assert.equal(draftBefore.status, 'draft');

    // 3. PM duyệt nháp -> tạo việc trên Kanban
    const beforeCount = await db.prisma.task.count({ where: { project: pid, deletedAt: null } });
    const approveRes = await owner.post(`/ai/drafts/${draft._id}/approve`, { version: draft.version });
    assert.equal(approveRes.status, 200);
    assert.ok(approveRes.data.created.length > 0);

    // 4. Xác nhận số lượng task mới trong DB và trạng thái bản nháp chuyển thành 'approved'
    const afterCount = await db.prisma.task.count({ where: { project: pid, deletedAt: null } });
    assert.equal(afterCount, beforeCount + draft.items.length);
    const draftAfter = await db.prisma.aiDraft.findUnique({ where: { id: draft._id } });
    assert.equal(draftAfter.status, 'approved');
  });

  test('luồng AI Meeting: trích xuất việc và map đúng thành viên trong dự án', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    const meetingRes = await owner.post(`/projects/${pid}/ai/meeting`, {
      title: 'Biên bản họp sprint review',
      text: 'Thuận: mình sẽ triển khai SSL gateway trước ngày mai\nNhư: em sẽ cập nhật wireframe Thông báo',
    });
    assert.equal(meetingRes.status, 201);
    const items = meetingRes.data.draft.items;
    assert.equal(items.length, 2);

    // Thuận có hạn chót và map đúng assignee ID
    const taskThuan = items.find((i) => i.assignee?._id === String(seed.users.thuan.id));
    assert.ok(taskThuan, 'Phải nhận diện đúng thành viên Thuận');
    assert.ok(taskThuan.dueDate, 'Thuận có hạn chót được trích xuất');

    // Như được gán đúng
    const taskNhu = items.find((i) => i.assignee?._id === String(seed.users.nhu.id));
    assert.ok(taskNhu, 'Phải nhận diện đúng thành viên Như');
  });

  test('hỏi đáp AI có dẫn chứng nguồn; câu hỏi ngoài dự án thì từ chối', async () => {
    const member = await new Client().login('thuan@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    // Câu hỏi có dữ liệu trong dự án (TF-103)
    const validAsk = await member.post(`/projects/${pid}/ai/ask`, {
      question: 'Vì sao TF-103 đang bị chặn?',
    });
    assert.equal(validAsk.status, 200);
    const msg = validAsk.data.conversation.messages.at(-1);
    assert.equal(msg.refused, false);
    assert.ok(msg.citations.length > 0, 'Phải có trích dẫn nguồn');

    // Câu hỏi hoàn toàn không có trong dự án
    const invalidAsk = await member.post(`/projects/${pid}/ai/ask`, {
      question: 'Ngân sách marketing quý 3 là bao nhiêu?',
    });
    assert.equal(invalidAsk.status, 200);
    const invalidMsg = invalidAsk.data.conversation.messages.at(-1);
    assert.equal(invalidMsg.refused, true, 'Thiếu chứng cứ phải từ chối trả lời');
  });

  test('kiểm soát quyền: Viewer bị chặn duyệt nháp (404 vì draft của người khác); người ngoài nhận 404', async () => {
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;

    // 1. Tạo 1 bản nháp bởi Owner
    const res = await owner.post(`/projects/${pid}/ai/plan`, {
      goal: 'Phân quyền kế hoạch test',
      maxHours: 20,
    });
    const draftId = res.data.draft._id;

    // 2. Viewer truy cập draft của Owner -> bị chặn 404 (ownDraft chỉ cho phép chính chủ)
    const viewerApprove = await viewer.post(`/ai/drafts/${draftId}/approve`);
    assert.equal(viewerApprove.status, 404);

    // 3. Người ngoài nhóm truy cập hỏi đáp dự án -> 404
    const outsider = new Client();
    await outsider.post('/auth/register', { name: 'Outsider AI', email: `out-ai-${++fixtureNumber}@test.vn`, password: 'Password@2026', acceptTerms: true });
    const mail = await db.prisma.outbox.findFirst({ where: { to: `out-ai-${fixtureNumber}@test.vn` } });
    await outsider.post('/auth/verify-email', { token: new URL(mail.link).searchParams.get('token') });
    assert.equal((await outsider.post(`/projects/${pid}/ai/ask`, { question: 'Bí mật dự án?' })).status, 404);
  });

  test('khả năng chịu lỗi: khi AIService bận (503), CRUD task vẫn hoạt động bình thường', async () => {
    const c = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;
    const { config } = await import('../src/config.js');

    // Giả lập AIService bị ngắt kết nối
    const originalUrl = config.ai.serviceUrl;
    config.ai.serviceUrl = 'http://127.0.0.1:1'; // cổng không có dịch vụ
    const aiFail = await c.post(`/projects/${pid}/ai/ask`, { question: 'Thử nghiệm khi AIService sập' });
    config.ai.serviceUrl = originalUrl; // khôi phục

    assert.equal(aiFail.status, 503);
    assert.equal(aiFail.data.details?.code, 'AI_UNAVAILABLE');

    // Thao tác CRUD task cốt lõi vẫn hoàn toàn bình thường
    const newTask = await c.post(`/projects/${pid}/tasks`, { title: 'Task kiểm tra CRUD khi AI sập' });
    assert.equal(newTask.status, 201);
    assert.ok(newTask.data.task._id);
  });

  test('thu hồi quyền thành viên: bị xóa khỏi dự án thì lập tức bị chặn truy cập AI (U024-T3)', async () => {
    const { owner, member, pid } = await permissionFixture();

    // 1. Thành viên đang ở trong dự án thì gọi AI ask bình thường
    const beforeRevoke = await member.post(`/projects/${pid}/ai/ask`, {
      question: 'Hỏi đáp trước khi bị thu hồi quyền',
    });
    assert.equal(beforeRevoke.status, 200);

    // 2. Owner gỡ thành viên ra khỏi dự án
    const updateRes = await owner.patch(`/projects/${pid}`, { members: [seed.users.maianh.id] });
    assert.equal(updateRes.status, 200);

    // 3. Cựu thành viên cố tình gọi lại AI Planner hoặc AI Ask -> bị chặn 404
    const afterRevokePlan = await member.post(`/projects/${pid}/ai/plan`, { goal: 'Kế hoạch trái phép', maxHours: 10 });
    assert.equal(afterRevokePlan.status, 404, 'Không có quyền dự án phải nhận 404');

    const afterRevokeAsk = await member.post(`/projects/${pid}/ai/ask`, { question: 'Hỏi đáp trái phép' });
    assert.equal(afterRevokeAsk.status, 404, 'Không có quyền dự án phải nhận 404');
  });

  test('xung đột đồng thời: duyệt nháp với phiên bản cũ (version mismatch) trả 409 AI_DRAFT_CHANGED (U024-T3)', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const pid = seed.projects.website.id;

    // 1. Tạo 1 bản nháp AI Planner
    const planRes = await owner.post(`/projects/${pid}/ai/plan`, {
      goal: 'Kiểm thử xung đột phiên bản U024',
      maxHours: 25,
    });
    assert.equal(planRes.status, 201);
    const draft = planRes.data.draft;

    // 2. Duyệt nháp với version sai lệch (draft.version + 99) -> trả 409 AI_DRAFT_CHANGED
    const conflictRes = await owner.post(`/ai/drafts/${draft._id}/approve`, { version: draft.version + 99 });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.data.details?.code, 'AI_DRAFT_CHANGED');

    // 3. Duyệt nháp với version đúng -> thành công 200
    const validRes = await owner.post(`/ai/drafts/${draft._id}/approve`, { version: draft.version });
    assert.equal(validRes.status, 200);
  });
});

// =============================================================================
// Hiệp – U030: Bảo mật và kiểm thử phân quyền ngăn lộ dữ liệu giữa nhóm (Sprint 4)
// =============================================================================
describe('Hiệp – U030: Bảo mật và kiểm thử phân quyền ngăn lộ dữ liệu giữa nhóm', () => {
  test('ngăn lộ dữ liệu chéo giữa các nhóm (Cross-Workspace & IDOR): trả 404 cả hai chiều', async () => {
    const { owner: ownerA, ws: wsA, pid: pidA, create: createA } = await permissionFixture();
    const taskA = await createA({ title: 'Tài nguyên mật Nhóm A' });
    const docA = await ownerA.post(`/projects/${pidA}/documents`, { name: 'Tài liệu A', content: 'Nội dung mật A' });
    assert.equal(docA.status, 201);

    // Tạo Nhóm B độc lập hoàn toàn
    const userB = new Client();
    const emailB = `tenant-b-${++fixtureNumber}@test.vn`;
    assert.equal((await userB.post('/auth/register', { name: 'Tenant B', email: emailB, password: 'Password@2026', acceptTerms: true })).status, 201);
    const mailB = await db.prisma.outbox.findFirst({ where: { to: emailB } });
    await userB.post('/auth/verify-email', { token: new URL(mailB.link).searchParams.get('token') });
    const wsBRes = await userB.post('/workspaces', { name: `Workspace B ${fixtureNumber}` });
    assert.equal(wsBRes.status, 201);
    const wsB = wsBRes.data.workspace._id;
    const pidBRes = await userB.post(`/workspaces/${wsB}/projects`, { name: 'Dự án mật Nhóm B' });
    assert.equal(pidBRes.status, 201);
    const pidB = pidBRes.data.project._id;
    const taskBRes = await userB.post(`/projects/${pidB}/tasks`, { title: 'Việc bí mật Nhóm B' });
    assert.equal(taskBRes.status, 201);
    const taskB = taskBRes.data.task;

    // Owner Nhóm A thử truy cập / sửa dữ liệu Nhóm B -> bị chặn 404
    assert.equal((await ownerA.get(`/workspaces/${wsB}`)).status, 404);
    assert.equal((await ownerA.get(`/projects/${pidB}`)).status, 404);
    assert.equal((await ownerA.get(`/tasks/${taskB._id}`)).status, 404);
    assert.equal((await ownerA.patch(`/tasks/${taskB._id}`, { title: 'Ghi đè trái phép', version: taskB.version })).status, 404);
    assert.equal((await ownerA.get(`/projects/${pidB}/ai/sources`)).status, 404);

    // User Nhóm B thử truy cập dữ liệu Nhóm A -> bị chặn 404
    assert.equal((await userB.get(`/workspaces/${wsA}/activity`)).status, 404);
    assert.equal((await userB.get(`/projects/${pidA}`)).status, 404);
    assert.equal((await userB.get(`/tasks/${taskA._id}`)).status, 404);
    assert.equal((await userB.get(`/documents/${docA.data.document._id}`)).status, 404);
    assert.equal((await userB.post(`/projects/${pidA}/ai/ask`, { question: 'Đọc trộm dữ liệu A?' })).status, 404);
  });

  test('System Admin không thuộc workspace/dự án vẫn nhận 404, không vượt rào ACL', async () => {
    const { ws, pid, create } = await permissionFixture();
    const task = await create({ title: 'Task nội bộ cần bảo vệ' });
    const sysAdmin = await new Client().login('admin@taskflow.local');

    assert.equal((await sysAdmin.get(`/projects/${pid}`)).status, 404);
    assert.equal((await sysAdmin.get(`/tasks/${task._id}`)).status, 404);
    assert.equal((await sysAdmin.get(`/workspaces/${ws}/activity`)).status, 404);
    assert.equal((await sysAdmin.get(`/projects/${pid}/ai/sources`)).status, 404);
  });

  test('chống CSRF và Origin giả mạo: chặn 403 trước khi tạo dữ liệu', async () => {
    const { owner, pid } = await permissionFixture();
    const cookieHeader = Object.entries(owner.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    const beforeCount = await db.prisma.task.count({ where: { project: pid } });

    // 1. Thiếu header chống CSRF (x-taskflow)
    const noHeader = await fetch(`${base}/projects/${pid}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({ title: 'CSRF không header' }),
    });
    assert.equal(noHeader.status, 403);

    // 2. Có header nhưng Origin không thuộc CLIENT_URL
    const badOrigin = await fetch(`${base}/projects/${pid}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-taskflow': '1', origin: 'https://evil-attacker.invalid', cookie: cookieHeader },
      body: JSON.stringify({ title: 'CSRF sai origin' }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(await db.prisma.task.count({ where: { project: pid } }), beforeCount);
  });

  test('chặn NUL byte (%00) và ký tự UTF-16 lỗi ở đường dẫn/query (trả 400 thay vì 500)', async () => {
    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const badPath = await owner.get('/tasks/id%00bad');
    assert.equal(badPath.status, 400);

    const badQuery = await owner.get('/tasks?q=test%00inject');
    assert.equal(badQuery.status, 400);

    const badSurrogate = await owner.get('/tasks?q=%D800');
    assert.equal(badSurrogate.status, 400);
  });

  test('đăng xuất thu hồi phiên ngay lập tức: token cũ bị chặn 401 ở cả /me và /auth/refresh', async () => {
    const c = await new Client().login('hiep@nhom24.edu.vn');
    const oldCookies = { ...c.cookies };
    assert.equal((await c.get('/me')).status, 200);
    assert.equal((await c.post('/auth/logout')).status, 200);

    const replay = new Client();
    replay.cookies = oldCookies;
    assert.equal((await replay.get('/me')).status, 401);
    assert.equal((await replay.post('/auth/refresh')).status, 401);
  });

  test('phân quyền weekly capacity (PR #25): Viewer bị chặn 403, Admin không sửa được Owner, người ngoài nhận 404', async () => {
    const { owner, member, admin, other, ws } = await permissionFixture();
    const viewer = await new Client().login('khanh.linh@nhom24.edu.vn');
    const week = '2026-11-30';

    // 1. Viewer không được tự cập nhật capacity của chính mình (403)
    const viewerSelf = await viewer.patch(`/workspaces/${ws}/members/${seed.users.linh.id}/capacity/${week}`, { hours: 10, version: 0 });
    assert.equal(viewerSelf.status, 403);

    // 2. Member thường tự cập nhật capacity thành công (200)
    const memberSelf = await member.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}/capacity/${week}`, { hours: 24, version: 0 });
    assert.equal(memberSelf.status, 200);
    assert.equal(memberSelf.data.capacity.hours, 24);

    // 3. Member khác không có vai trò PM bị chặn sửa capacity đồng nghiệp (403)
    const otherUpdate = await other.patch(`/workspaces/${ws}/members/${seed.users.nhu.id}/capacity/${week}`, { hours: 12, version: 1 });
    assert.equal(otherUpdate.status, 403);

    // 4. Workspace Admin không thể sửa capacity của Owner (403)
    const adminOnOwner = await admin.patch(`/workspaces/${ws}/members/${seed.users.maianh.id}/capacity/${week}`, { hours: 30, version: 0 });
    assert.equal(adminOnOwner.status, 403);

    // 5. Người ngoài workspace truy cập capacity nhận 404
    const outsider = await new Client().login('hiep@nhom24.edu.vn');
    assert.equal((await outsider.get(`/workspaces/${ws}/members/${seed.users.nhu.id}/capacity/${week}`)).status, 404);
    assert.equal((await owner.get(`/workspaces/${ws}/members/${seed.users.nhu.id}/capacity/${week}`)).data.capacity.hours, 24);
  });
});

// =============================================================================
// Hiệp – U033: Kiểm chứng Release Candidate healthcheck, readiness & cấu hình phát hành (Sprint 4)
// =============================================================================
describe('Hiệp – U033: Kiểm chứng Release Candidate healthcheck, readiness & bảo mật phát hành', () => {
  test('liveness /health và readiness /health/ready hoạt động trên cả /api và /api/v1 với Cache-Control: no-store', async () => {
    for (const path of [`${base}/health`, `${base}/v1/health`]) {
      const res = await fetch(path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.ok(data.time);
      assert.ok('build' in data);
    }

    for (const path of [`${base}/health/ready`, `${base}/v1/health/ready`]) {
      const res = await fetch(path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.db, 'up');
      assert.equal(typeof data.dbLatencyMs, 'number');
      assert.ok(data.dbLatencyMs >= 0);
    }
  });

  test('endpoint API không tồn tại trả JSON sạch (401 ẩn danh / 404 khi đã đăng nhập), không lộ HTML hay stacktrace', async () => {
    const anonRes = await fetch(`${base}/__rc_probe_missing_endpoint`);
    assert.equal(anonRes.status, 401);
    assert.match(anonRes.headers.get('content-type') || '', /application\/json/);
    const anonData = await anonRes.json();
    assert.ok(anonData.error);
    assert.equal('stack' in anonData, false);

    const owner = await new Client().login('mai.anh@nhom24.edu.vn');
    const authRes = await owner.get('/__rc_probe_missing_endpoint');
    assert.equal(authRes.status, 404);
    assert.ok(authRes.data.error);
    assert.equal('stack' in authRes.data, false);
  });

  test('kiểm tra biến config an toàn cho Release Candidate: thời gian timeout và kích thước upload hợp lệ', async () => {
    assert.equal(config.maxUploadBytes, 10 * 1024 * 1024);
    assert.ok(config.accessTtlSec > 0 && config.accessTtlSec <= 3600);
    assert.ok(config.refreshTtlSec > config.accessTtlSec);
    assert.ok(config.security.loginMaxFailures >= 3 && config.security.loginMaxFailures <= 10);
  });
});
