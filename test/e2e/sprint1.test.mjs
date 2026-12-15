import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { smtpSandbox } from '../../BackEnd/test/helpers/smtp.js';

// Isolated DB/uploads: this suite never uses DATABASE_URL or the developer's stored files.
process.env.NODE_ENV = 'test';
process.env.MAIL_MODE = 'outbox';
process.env.DATABASE_URL = '';
const uploads = await fs.mkdtemp(path.join(os.tmpdir(), 'taskflow-sprint1-'));
process.env.UPLOAD_DIR = uploads;
process.env.AI_PROVIDER_ORDER = 'local';
const { createApp: createAiApp } = await import('../../AIService/src/app.js');
const aiServer = http.createServer(createAiApp());
await new Promise((resolve) => aiServer.listen(0, '127.0.0.1', resolve));
process.env.AI_SERVICE_URL = `http://127.0.0.1:${aiServer.address().port}`;
const db = await import('../../BackEnd/src/db.js');
const { config } = await import('../../BackEnd/src/config.js');
const { createApp } = await import('../../BackEnd/src/app.js');
const { initRealtime } = await import('../../BackEnd/src/services/realtime.js');
const { seedDemo, DEMO_PASSWORD } = await import('../../BackEnd/src/seed.js');
let server, realtime, browser, base, seed;
const errors = [];
const artifacts = path.resolve('.data/e2e');

before(async () => {
  await fs.mkdir(artifacts, { recursive: true });
  await db.connectDb({ ephemeral: true });
  seed = await seedDemo();
  server = http.createServer(createApp());
  realtime = initRealtime(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  config.clientUrl = base;
  const channel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined);
  browser = await chromium.launch({ channel, headless: true });
});

after(async () => {
  await browser?.close();
  await new Promise((r) => aiServer.close(r));
  if (realtime) await new Promise((r) => realtime.close(r));
  if (server?.listening) await new Promise((r) => server.close(r));
  await db.disconnectDb();
  await fs.rm(uploads, { recursive: true, force: true });
});

async function context() {
  const ctx = await browser.newContext({ baseURL: base, viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  // Fonts/icons are decorative; the workflow must run without external network services.
  await ctx.route('**/*', (route) => route.request().url().startsWith(base) ? route.continue() : route.abort());
  return { ctx, page };
}

async function login(page, email) {
  await page.goto('/login');
  await page.getByLabel('Email công việc').fill(email);
  await page.locator('input[autocomplete="current-password"]').fill(DEMO_PASSWORD);
  await page.locator('form').getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

async function status(page, name) {
  await page.getByRole('button', { name: 'Đổi trạng thái công việc' }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Đổi trạng thái công việc' })).toContainText(name);
}

async function textContrast(locator, pseudo = null) {
  return locator.evaluate((el, pseudo) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = (color) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
    let surface = el;
    while (surface && rgba(getComputedStyle(surface).backgroundColor)[3] !== 255) surface = surface.parentElement;
    const background = surface ? getComputedStyle(surface).backgroundColor : '#fff';
    const foreground = getComputedStyle(el, pseudo).color;
    const luminance = (color) => rgba(color).slice(0, 3).map((n) => { const v = n / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
    const [bright, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return { foreground, background, ratio: (bright + 0.05) / (dark + 0.05) };
  }, pseudo);
}

test('Tải thành viên: chia công sức qua tuần, nghỉ trùng ngày, sửa khả dụng và lịch sử thực tế', { timeout: 90000 }, async () => {
  const owner = await context();
  const headers = { 'x-taskflow': '1' };
  const beforeErrors = errors.length;
  try {
    await login(owner.page, 'mai.anh@nhom24.edu.vn');
    const wsResponse = await owner.ctx.request.post('/api/v1/workspaces', { headers, data: { name: 'Kiểm thử phân bổ tải theo tuần' } });
    assert.equal(wsResponse.status(), 201, await wsResponse.text());
    const ws = (await wsResponse.json()).workspace._id;
    await db.prisma.membership.create({ data: { workspace: ws, user: seed.users.nhu.id, role: 'member' } });
    const response = await owner.ctx.request.post(`/api/v1/workspaces/${ws}/projects`, { headers, data: { name: 'Phân bổ tải hai tuần', members: [seed.users.nhu.id] } });
    assert.equal(response.status(), 201, await response.text());
    const project = (await response.json()).project;
    const { weekRange } = await import('../../BackEnd/src/utils/dates.js');
    const start = weekRange(new Date()).start;
    const key = (days) => new Date(start.getTime() + days * 86400000 + 12 * 3600000).toISOString().slice(0, 10);
    const made = await owner.ctx.request.post(`/api/v1/projects/${project._id}/tasks`, { headers, data: { title: 'Công việc 20 giờ kéo dài hai tuần', assignee: seed.users.nhu.id, estimateHours: 20, remainingHours: 20, plannedStartDate: key(7), dueDate: key(18) } });
    assert.equal(made.status(), 201, await made.text());
    const task = (await made.json()).task;
    for (const [from, to] of [[7, 8], [8, 8]]) await db.prisma.taskIssue.create({ data: { project: project._id, type: 'absence', affectedUser: seed.users.nhu.id, startDate: new Date(key(from)), endDate: new Date(key(to)), reporter: seed.users.maianh.id, title: 'Lịch nghỉ thử nghiệm', cause: 'Việc cá nhân', action: 'Điều chỉnh khả dụng', severity: 'medium' } });
    await db.prisma.taskDailyUpdate.create({ data: { task: task._id, user: seed.users.nhu.id, workDate: new Date(key(-7)), hours: 3, completed: 'Chuẩn bị yêu cầu', progressPct: 10 } });
    const page = owner.page;
    await page.evaluate(({ ws, pid }) => { localStorage.setItem('tf_ws', ws); localStorage.setItem('tf_project', pid); }, { ws, pid: project._id });
    await page.goto('/team');
    const picker = page.getByLabel('Chọn tuần tải thành viên');
    await picker.fill(key(7));
    await expect(page.getByText('10 h còn lại / 12 h khả dụng', { exact: true })).toBeVisible();
    await expect(page.getByText('Khả dụng gốc 20 h, trừ 8 h cho 2 ngày nghỉ.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /Như.*83\.33%/ }).click();
    await expect(page.getByText('Phân bổ tuần này 10 h / tổng còn lại của người này 20 h', { exact: true })).toBeVisible();
    const card = page.locator('div.card').filter({ has: page.getByRole('button', { name: /Như.*83\.33%/ }) });
    await card.getByRole('button', { name: 'Chỉnh giờ khả dụng', exact: true }).click();
    await card.getByRole('spinbutton', { name: 'Giờ khả dụng Như', exact: true }).fill('9');
    await card.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(page.getByText('10 h còn lại / 9 h khả dụng', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Như.*111\.11%/ })).toBeVisible();
    await page.getByRole('button', { name: 'Xem tuần sau' }).click();
    await expect(page.getByText('10 h còn lại / 20 h khả dụng', { exact: true })).toBeVisible();
    await picker.fill(key(-7));
    await expect(page.getByText('3 h đã ghi nhận', { exact: true })).toBeVisible();
    await expect(page.getByText('Không tính lại tải quá khứ', { exact: false })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors.slice(beforeErrors), []);
  } finally {
    await owner.ctx.close();
  }
});

test('Đồ án: lập Sprint, ghi giờ, giảng viên xem đóng góp và tải báo cáo', { timeout: 90000 }, async () => {
  const owner = await context();
  const student = await context();
  const mentor = await context();
  const errorsBefore = errors.length;
  const headers = { 'x-taskflow': '1' };
  const ws = seed.workspace.id;
  const sprintName = 'Sprint nghiệm thu';
  try {
    await login(owner.page, 'mai.anh@nhom24.edu.vn');
    const createProject = async (name, keyPrefix) => {
      const response = await owner.ctx.request.post(`/api/v1/workspaces/${ws}/projects`, {
        headers, data: { name, keyPrefix, members: [seed.users.nhu.id] },
      });
      assert.equal(response.status(), 201, await response.text());
      return (await response.json()).project;
    };
    const project = await createProject('Đồ án thử Sprint', 'UAT');
    const other = await createProject('Đồ án đối chiếu', 'CMP');
    const role = await owner.ctx.request.patch(`/api/v1/workspaces/${ws}/members/${seed.users.linh.id}`, {
      headers, data: { isMentor: true },
    });
    assert.equal(role.status(), 200, await role.text());

    const selectProject = async (page, id, url) => {
      await page.evaluate(({ ws, id }) => {
        localStorage.setItem('tf_ws', ws);
        localStorage.setItem('tf_project', id);
      }, { ws, id });
      await page.goto(url);
    };
    const page = owner.page;
    await selectProject(page, project._id, '/sprints');
    await page.getByRole('button', { name: 'Tạo Sprint' }).click();
    const sprintForm = page.getByRole('dialog', { name: 'Tạo Sprint' });
    await sprintForm.getByLabel('Tên Sprint').fill(sprintName);
    await sprintForm.getByLabel('Ngày bắt đầu').fill('2026-11-02');
    await sprintForm.getByLabel('Ngày kết thúc').fill('2026-11-15');
    await sprintForm.getByRole('button', { name: 'Lưu Sprint' }).click();
    const sprintCard = page.locator('section').filter({ has: page.getByRole('heading', { name: new RegExp(sprintName) }) });
    await sprintCard.getByRole('button', { name: 'Bắt đầu', exact: true }).click();
    await expect(sprintCard.getByText('Đang chạy')).toBeVisible();

    const taskResponse = await owner.ctx.request.post(`/api/v1/projects/${project._id}/tasks`, {
      headers, data: { title: 'Kiểm thử nộp báo cáo', assignee: seed.users.nhu.id, estimateHours: 5 },
    });
    assert.equal(taskResponse.status(), 201, await taskResponse.text());
    const { task } = await taskResponse.json();
    assert.equal(task.sprint, sprintName);
    await login(student.page, 'nhu@nhom24.edu.vn');
    await selectProject(student.page, project._id, `/board?task=${task._id}`);
    const detail = student.page.getByRole('dialog', { name: 'Chi tiết công việc' });
    await detail.getByRole('button', { name: /Tiến độ & cộng tác/ }).click();
    await detail.getByRole('button', { name: 'Nhật ký hằng ngày' }).click();
    await detail.getByLabel('Giờ đã làm trong ngày').fill('2');
    await detail.getByLabel('Giờ còn lại của tôi').fill('3');
    await detail.getByLabel('Tiến độ task (%)').fill('40');
    await detail.getByLabel('Đã làm được gì?').fill('Đã chạy bộ kiểm thử báo cáo');
    await detail.getByRole('button', { name: 'Lưu nhật ký' }).click();
    await expect(detail.getByText('Đã chạy bộ kiểm thử báo cáo', { exact: true })).toBeVisible();

    await login(mentor.page, 'khanh.linh@nhom24.edu.vn');
    await mentor.page.goto('/mentoring');
    const card = mentor.page.locator('article').filter({ has: mentor.page.getByRole('heading', { name: project.name, exact: true }) });
    await card.getByRole('button', { name: 'Đóng góp', exact: true }).click();
    const filter = mentor.page.getByRole('combobox', { name: 'Phạm vi' });
    await expect(mentor.page.getByText(/Tổng 2 giờ đã ghi trên 1 công việc/)).toBeVisible();
    await filter.click();
    await mentor.page.getByRole('option', { name: sprintName, exact: true }).click();
    await expect(filter).toContainText(sprintName);
    const csv = mentor.page.waitForEvent('download');
    await mentor.page.getByRole('button', { name: 'Xuất CSV' }).click();
    const csvFile = await csv;
    assert.equal(csvFile.suggestedFilename(), 'dong-gop-thanh-vien.csv');
    assert.match(await fs.readFile(await csvFile.path(), 'utf8'), /Giờ đã ghi/);

    await mentor.page.getByRole('button', { name: other.name, exact: true }).click();
    await expect(mentor.page).toHaveURL(/\/contributions$/);
    await expect(filter).toContainText('Toàn dự án');
    await expect(mentor.page.getByText(/Tổng 0 giờ đã ghi trên 0 công việc/)).toBeVisible();

    const csvRoute = '**/contributions.csv';
    await mentor.page.route(csvRoute, (route) => route.fulfill({ status: 503, json: { error: 'Tạm thời không xuất được CSV' } }));
    await mentor.page.getByRole('button', { name: 'Xuất CSV' }).click();
    await expect(mentor.page.getByText('Tạm thời không xuất được CSV')).toBeVisible();
    await mentor.page.unroute(csvRoute);
    const retry = mentor.page.waitForEvent('download');
    await mentor.page.getByRole('button', { name: 'Xuất CSV' }).click();
    assert.equal((await retry).suggestedFilename(), 'dong-gop-thanh-vien.csv');

    await page.goto('/ai/report');
    await page.getByRole('button', { name: 'Tạo báo cáo nháp' }).click();
    const report = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Xuất tệp' }).click();
    assert.match(await fs.readFile(await (await report).path(), 'utf8'), /Báo cáo/);
    assert.deepEqual(errors.slice(errorsBefore), []);
  } finally {
    await owner.ctx.request.patch(`/api/v1/workspaces/${ws}/members/${seed.users.linh.id}`, {
      headers, data: { isMentor: false },
    });
    await Promise.all([owner.ctx.close(), student.ctx.close(), mentor.ctx.close()]);
  }
});

test('Lộc Sprint 3: báo cáo mở nguồn thật; quản trị lỗi/thử lại, khóa và mở tài khoản', { timeout: 120000 }, async () => {
  const owner = await context();
  const system = await context();
  const member = await context();
  const errorStart = errors.length;
  const headers = { 'x-taskflow': '1' };
  try {
    await login(owner.page, 'mai.anh@nhom24.edu.vn');
    const made = await owner.ctx.request.post(`/api/v1/workspaces/${seed.workspace.id}/projects`, { headers, data: { name: 'Lộc Sprint 3 báo cáo', keyPrefix: 'LSP', members: [seed.users.nhu.id] } });
    assert.equal(made.status(), 201, await made.text());
    const project = (await made.json()).project;
    const created = await owner.ctx.request.post(`/api/v1/projects/${project._id}/tasks`, { headers, data: { title: 'Nguồn báo cáo Sprint 3' } });
    const task = (await created.json()).task;
    await db.prisma.task.update({ where: { id: task._id }, data: { status: 'done', completedAt: new Date(), remainingHours: 0 } });
    await owner.page.evaluate(({ ws, project }) => { localStorage.setItem('tf_ws', ws); localStorage.setItem('tf_project', project); }, { ws: seed.workspace.id, project: project._id });
    await owner.page.goto('/ai/report');
    const reportRequest = owner.page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/projects/${project._id}/ai/reports`));
    await owner.page.getByRole('button', { name: 'Tạo báo cáo', exact: false }).click();
    const period = (await reportRequest).postDataJSON();
    assert.ok(period.period_start && period.period_end);
    assert.equal(period.from, undefined);
    assert.ok(new Date(period.period_end) > new Date(period.period_start));
    await expect(owner.page.getByText('Đã hoàn thành (1 việc)', { exact: true })).toBeVisible();
    await owner.page.getByRole('button', { name: task.key, exact: true }).first().click();
    await expect(owner.page).toHaveURL(new RegExp(`task=${task._id}`));
    await expect(owner.page.getByRole('dialog')).toContainText(task.title);
    await owner.page.screenshot({ path: path.join(artifacts, 'loc-sprint3-report-source.png'), fullPage: true, animations: 'disabled' });

    await login(member.page, 'nhu@nhom24.edu.vn');
    await login(system.page, 'admin@taskflow.local');
    await system.page.route('**/api/v1/admin/users*', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Lỗi kiểm thử tải quản trị' }) }));
    await system.page.goto('/admin');
    await expect(system.page.getByRole('alert').filter({ hasText: 'Lỗi kiểm thử tải quản trị' })).toBeVisible();
    await system.page.unroute('**/api/v1/admin/users*');
    await system.page.getByRole('button', { name: 'Thử lại', exact: true }).click();
    await system.page.getByPlaceholder('Tìm theo tên hoặc email').fill('nhu@nhom24.edu.vn');
    const row = system.page.getByRole('row').filter({ hasText: 'nhu@nhom24.edu.vn' });
    await row.getByRole('button').click();
    await system.page.getByRole('menuitem', { name: 'Khóa tài khoản', exact: true }).click();
    const modal = system.page.getByRole('dialog');
    await modal.getByRole('combobox').click();
    await system.page.getByRole('option', { name: 'Khác', exact: true }).click();
    await modal.getByRole('textbox').fill('Nghiệm chứng local Sprint 3');
    await modal.getByRole('button', { name: 'Khóa tài khoản', exact: false }).click();
    await expect(row).toContainText('Đã khóa');
    assert.equal((await member.ctx.request.get('/api/v1/me')).status(), 401);
    await system.page.screenshot({ path: path.join(artifacts, 'loc-sprint3-admin-lock.png'), fullPage: true, animations: 'disabled' });
    await row.getByRole('button').click();
    await system.page.getByRole('menuitem', { name: 'Mở khóa', exact: true }).click();
    await expect(row).toContainText('Đang hoạt động');
    assert.equal((await member.ctx.request.get('/api/v1/me')).status(), 401, 'unlock must not resurrect a revoked session');
    await system.page.getByRole('button', { name: 'Nhật ký quản trị', exact: false }).click();
    await expect(system.page.getByText('Nghiệm chứng local Sprint 3', { exact: false })).toBeVisible();
    assert.deepEqual(errors.slice(errorStart), []);
  } finally {
    await db.prisma.user.update({ where: { id: seed.users.nhu.id }, data: { isLocked: false } });
    await Promise.all([owner.ctx.close(), system.ctx.close(), member.ctx.close()]);
  }
});

test('Nhóm phát triển: nhật ký, phân bổ, issue, timeline, tải thành viên và lịch họp', { timeout: 120000 }, async () => {
  const { ctx, page } = await context();
  const headers = { 'x-taskflow': '1' };
  try {
    await login(page, 'mai.anh@nhom24.edu.vn');
    const response = await ctx.request.post(`/api/workspaces/${seed.workspace.id}/projects`, { headers, data: { name: 'Demo nghiệp vụ phần mềm', keyPrefix: 'DEV', members: [seed.users.nhu.id] } });
    assert.equal(response.status(), 201);
    const project = (await response.json()).project;
    const created = await ctx.request.post(`/api/projects/${project._id}/tasks`, { headers, data: { title: 'Kiểm thử luồng đăng nhập', assignee: seed.users.maianh.id, workType: 'testing', plannedStartDate: '2026-01-01', dueDate: '2026-01-10', estimateHours: 8 } });
    assert.equal(created.status(), 201);
    const task = (await created.json()).task;
    await page.evaluate((id) => localStorage.setItem('tf_project', id), project._id);
    await page.goto(`/board?task=${task._id}`);
    const detail = page.getByRole('dialog', { name: 'Chi tiết công việc' });
    await detail.getByRole('button', { name: /Tiến độ & cộng tác/ }).click();
    await detail.getByRole('button', { name: 'Phân bổ effort', exact: true }).click();
    await detail.getByRole('button', { name: 'Thêm người thực hiện', exact: true }).click();
    await detail.getByLabel('Người thực hiện 1').click();
    await page.getByRole('option', { name: 'Mai Anh', exact: true }).click();
    await detail.getByLabel('Trách nhiệm 1').fill('Viết test tích hợp');
    await detail.getByLabel('Giờ phân bổ 1').fill('6');
    await detail.getByLabel('Giờ còn lại 1').fill('6');
    await detail.getByRole('button', { name: 'Thêm người thực hiện', exact: true }).click();
    await detail.getByLabel('Người thực hiện 2').click();
    await page.getByRole('option', { name: 'Như', exact: true }).click();
    await detail.getByLabel('Trách nhiệm 2').fill('Review test case');
    await detail.getByLabel('Giờ phân bổ 2').fill('2');
    await detail.getByLabel('Giờ còn lại 2').fill('2');
    const savedAllocation = page.waitForResponse((r) => r.url().endsWith(`/tasks/${task._id}/contributors`) && r.request().method() === 'PUT');
    await detail.getByRole('button', { name: 'Lưu phân bổ', exact: true }).click();
    assert.equal((await savedAllocation).status(), 200);
    await detail.getByRole('button', { name: 'Nhật ký hằng ngày', exact: true }).click();
    await detail.getByLabel('Giờ đã làm trong ngày').fill('2');
    await detail.getByLabel('Giờ còn lại của tôi').fill('4');
    await detail.getByLabel('Tiến độ task (%)').fill('30');
    await detail.getByLabel('Đã làm được gì?').fill('Đã viết test đăng nhập thành công');
    const savedLog = page.waitForResponse((r) => r.url().includes('/daily-updates/') && r.request().method() === 'PUT');
    await detail.getByRole('button', { name: 'Lưu nhật ký', exact: true }).click();
    assert.equal((await savedLog).status(), 200);
    await expect(detail.getByText('Đã viết test đăng nhập thành công', { exact: true })).toBeVisible();
    await detail.getByRole('button', { name: /^Vấn đề \(/ }).click();
    await detail.getByLabel('Tên vấn đề').fill('Chờ API xác thực');
    await detail.getByLabel('Nguyên nhân', { exact: true }).fill('Đối tác chưa chốt response');
    await detail.getByLabel('Hướng xử lý').fill('Dùng mock để tiếp tục test');
    await detail.getByRole('button', { name: 'Ghi nhận vấn đề', exact: true }).click();
    await expect(detail.getByRole('heading', { name: /Chờ API xác thực/ })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'delivery-task.png'), fullPage: true });
    await page.goto('/timeline');
    await expect(page.getByTestId('schedule-comparison')).toBeVisible();
    await expect(page.getByRole('img', { name: /^Kế hoạch:/ })).toBeVisible();
    await expect(page.getByRole('img', { name: /^Thực tế:/ })).toBeVisible();
    await page.goto('/team');
    await expect(page.getByRole('heading', { name: 'Tải công việc thành viên', exact: true })).toBeVisible();
    await expect(page.getByText(/Chỉ tổng hợp dự án bạn có quyền xem/)).toBeVisible();
    await page.goto('/meetings');
    await page.getByRole('button', { name: 'Đặt lịch họp', exact: true }).click();
    const meeting = page.getByRole('dialog');
    await meeting.getByLabel('Tên cuộc họp').fill('Review test case');
    await meeting.getByLabel('Bắt đầu họp').fill('2090-01-01T09:00');
    await meeting.getByLabel('Kết thúc họp').fill('2090-01-01T10:00');
    await meeting.getByLabel('Như', { exact: true }).check();
    await meeting.getByRole('button', { name: 'Lưu lịch họp', exact: true }).click();
    await expect(meeting).not.toBeVisible();
    await expect(page.getByRole('heading', { name: 'Review test case', exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'delivery-meeting.png'), fullPage: true });
    await page.getByRole('button', { name: 'Đặt lịch họp', exact: true }).click();
    await meeting.getByLabel('Tên cuộc họp').fill('Lịch trùng');
    await meeting.getByLabel('Bắt đầu họp').fill('2090-01-01T09:30');
    await meeting.getByLabel('Kết thúc họp').fill('2090-01-01T10:30');
    await meeting.getByRole('button', { name: 'Lưu lịch họp', exact: true }).click();
    await expect(meeting.getByRole('alert')).toContainText('trùng thời gian');
    await expect(meeting.getByLabel('Tên cuộc họp')).toHaveValue('Lịch trùng');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('Bốn ngày task: tạo, sửa, reload giữ đúng kế hoạch và thực tế', { timeout: 90000 }, async () => {
  const { ctx, page } = await context();
  try {
    await login(page, 'mai.anh@nhom24.edu.vn');
    const r = await ctx.request.post(`/api/workspaces/${seed.workspace.id}/projects`, { headers: { 'x-taskflow': '1' }, data: { name: 'Bốn ngày công việc', keyPrefix: 'DATE' } });
    assert.equal(r.status(), 201);
    const project = (await r.json()).project;
    await page.evaluate((id) => localStorage.setItem('tf_project', id), project._id);
    await page.goto('/board');
    await page.getByRole('button', { name: 'Tạo công việc', exact: true }).click();
    const create = page.getByRole('dialog');
    await create.getByLabel('Tên công việc').fill('Task có bốn mốc ngày');
    await create.getByLabel('Ngày bắt đầu kế hoạch', { exact: true }).fill('2026-10-01');
    await create.getByLabel('Ngày kết thúc kế hoạch', { exact: true }).fill('2026-10-31');
    await create.getByLabel('Ngày bắt đầu thực tế', { exact: true }).fill('2020-01-02');
    await create.getByLabel('Ngày kết thúc thực tế', { exact: true }).fill('2020-01-03');
    await create.getByRole('button', { name: 'Tạo công việc', exact: true }).click();
    await expect(create).not.toBeVisible();
    const task = await db.prisma.task.findFirst({ where: { project: project._id, title: 'Task có bốn mốc ngày' } });
    await page.goto(`/board?task=${task.id}`);
    const detail = page.getByRole('dialog', { name: 'Chi tiết công việc' });
    await expect(detail.getByLabel('Ngày bắt đầu kế hoạch', { exact: true })).toHaveValue('2026-10-01');
    await expect(detail.getByLabel('Ngày kết thúc kế hoạch', { exact: true })).toHaveValue('2026-10-31');
    await expect(detail.getByLabel('Ngày bắt đầu thực tế', { exact: true })).toHaveValue('2020-01-02');
    await expect(detail.getByLabel('Ngày kết thúc thực tế', { exact: true })).toHaveValue('2020-01-03');
    await detail.getByLabel('Ngày bắt đầu kế hoạch', { exact: true }).fill('2026-10-02');
    await detail.getByLabel('Ngày kết thúc thực tế', { exact: true }).fill('2020-01-04');
    const saved = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().endsWith(`/tasks/${task.id}`));
    await detail.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
    assert.equal((await saved).status(), 200);
    await page.reload();
    await expect(detail.getByLabel('Ngày bắt đầu kế hoạch', { exact: true })).toHaveValue('2026-10-02');
    await expect(detail.getByLabel('Ngày kết thúc thực tế', { exact: true })).toHaveValue('2020-01-04');
    await page.screenshot({ path: path.join(artifacts, 'task-four-dates.png'), fullPage: true });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('Như Sprint 2–4: My Tasks, comment retry/mention, nguồn tài liệu AI, capacity và responsive', { timeout: 120000 }, async () => {
  const owner = await context();
  const { page, ctx } = owner;
  try {
    await login(page, 'mai.anh@nhom24.edu.vn');
    const headers = { 'x-taskflow': '1' };
    const made = await ctx.request.post(`/api/workspaces/${seed.workspace.id}/projects`, { headers, data: { name: 'Như nghiệm chứng các sprint', keyPrefix: 'NHU', members: [seed.users.nhu.id] } });
    assert.equal(made.status(), 201);
    const project = (await made.json()).project;
    await page.evaluate(({ ws, project }) => { localStorage.setItem('tf_ws', ws); localStorage.setItem('tf_project', project); }, { ws: seed.workspace.id, project: project._id });
    const taskRes = await ctx.request.post(`/api/projects/${project._id}/tasks`, { headers, data: { title: 'Nhu kiểm thử tương tác', assignee: seed.users.maianh.id, estimateHours: 8 } });
    assert.equal(taskRes.status(), 201);
    const task = (await taskRes.json()).task;
    await page.goto('/my-tasks');
    const priorityFilter = page.getByRole('combobox', { name: 'Ưu tiên', exact: true });
    await priorityFilter.focus();
    await priorityFilter.press('ArrowDown');
    const listId = await priorityFilter.getAttribute('aria-controls');
    await expect(page.locator(`[id="${listId}"]`)).toHaveAttribute('role', 'listbox');
    await priorityFilter.press('ArrowDown');
    const activeOption = await priorityFilter.getAttribute('aria-activedescendant');
    await expect(page.locator(`[id="${activeOption}"]`)).toHaveAttribute('role', 'option');
    await priorityFilter.press('Enter');
    await expect(priorityFilter).toBeFocused();
    await expect(priorityFilter).toHaveAttribute('aria-expanded', 'false');
    await page.getByRole('button', { name: 'Bỏ bộ lọc Ưu tiên', exact: true }).click();
    await page.getByRole('textbox', { name: 'Tìm công việc', exact: true }).fill('Nhu kiểm thử');
    await expect(page.getByRole('button', { name: task.title, exact: true })).toBeVisible();
    await page.getByRole('button', { name: task.title, exact: true }).click();
    const comment = page.getByRole('textbox', { name: 'Nội dung bình luận' });
    await expect(comment).toBeVisible();
    await comment.fill('@Như');
    await comment.press('ArrowDown');
    await comment.press('Enter');
    await expect(comment).toHaveValue(/@.*Như /);
    await page.route(`**/api/v1/tasks/${task._id}/comments`, (route) => route.request().method() === 'POST' ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Lỗi gửi để thử lại' }) }) : route.continue());
    await comment.fill('Bình luận cần giữ khi lỗi');
    await comment.press('Control+Enter');
    await expect(page.getByRole('alert').filter({ hasText: 'Lỗi gửi để thử lại' })).toBeVisible();
    await expect(comment).toHaveValue('Bình luận cần giữ khi lỗi');
    await page.unroute(`**/api/v1/tasks/${task._id}/comments`);
    await comment.press('Control+Enter');
    await expect(comment).toHaveValue('');
    await expect(page.getByText('Bình luận cần giữ khi lỗi', { exact: true })).toBeVisible();

    const docRes = await ctx.request.post(`/api/projects/${project._id}/documents`, { headers, data: { name: 'Quy trình Sao Bắc', content: 'Mã nghiệm thu Sao Bắc là ORION742. Nhóm Sao Bắc chốt nghiệm thu vào thứ Sáu.' } });
    assert.equal(docRes.status(), 201);
    const doc = (await docRes.json()).document;
    await page.goto('/ai/qa');
    await page.getByRole('button', { name: 'Giải thích', exact: true }).first().click();
    await expect(page.getByText(/Nguồn được đọc trực tiếp khi hỏi; chưa có chỉ mục tìm kiếm nền\./)).toBeVisible();
    await page.getByRole('textbox', { name: 'Câu hỏi về dự án' }).fill('Mã nghiệm thu Sao Bắc là gì?');
    await page.getByRole('button', { name: 'Gửi qua AI của nhóm', exact: true }).click();
    await expect(page.getByText(/Mã nghiệm thu Sao Bắc là ORION742/).first()).toBeVisible();
    await expect(page.getByRole('button').filter({ hasText: `${doc.name} · đoạn 1` })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'nhu-qa-citation.png'), fullPage: true });
    await page.getByRole('button').filter({ hasText: `${doc.name} · đoạn 1` }).click();
    await expect(page).toHaveURL(new RegExp(`document=${doc._id}`));
    await expect(page.getByText('Trích đoạn nội dung', { exact: true })).toBeVisible();
    await expect(page.getByText(/Mã nghiệm thu Sao Bắc là ORION742/)).toBeVisible();
    await page.goto('/overview');
    await page.getByRole('button', { name: 'Chỉnh giờ khả dụng' }).first().click();
    const hours = page.getByRole('spinbutton', { name: /Giờ khả dụng/ });
    await hours.fill('0');
    await page.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(page.getByRole('spinbutton', { name: /Giờ khả dụng/ })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/my-tasks');
    await expect(page.getByRole('button', { name: task.title, exact: true })).toBeVisible();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const contrast = {};
    for (const theme of ['light', 'dark']) {
      if (theme === 'dark') {
        await page.getByRole('button', { name: 'Chuyển chế độ sáng/tối' }).click();
        await expect(page.locator('html')).toHaveClass(/dark/);
        await expect.poll(() => page.locator('.card').first().evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(20, 30, 48)');
      }
      contrast[theme] = {
        label: await textContrast(page.locator('.section-label').first()),
        placeholder: await textContrast(page.getByRole('textbox', { name: 'Tìm công việc', exact: true }), '::placeholder'),
      };
      for (const result of Object.values(contrast[theme])) assert.ok(result.ratio >= 4.5, `${theme} text contrast ${JSON.stringify(result)}`);
      await page.screenshot({ path: path.join(artifacts, `nhu-my-tasks-${theme}.png`), fullPage: true });
    }
    await page.getByRole('button', { name: 'Chuyển chế độ sáng/tối' }).click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    await fs.writeFile(path.join(artifacts, 'nhu-text-contrast.json'), JSON.stringify(contrast, null, 2));
    await page.screenshot({ path: path.join(artifacts, 'nhu-my-tasks-mobile.png'), fullPage: true });
    await page.goto('/documents');
    await expect(page.getByRole('button', { name: doc.name, exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'nhu-documents-mobile.png'), fullPage: true });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('Lộc Sprint 2: tìm mô tả, checklist, PM ẩn bình luận và phụ thuộc thử lại khi lỗi', { timeout: 90000 }, async (t) => {
  const { page, ctx } = await context();
  try {
    await login(page, 'mai.anh@nhom24.edu.vn');
    const headers = { 'x-taskflow': '1' };
    const projectUrl = `/api/v1/workspaces/${seed.workspace.id}/projects`;
    // Seed: Mai Anh owns the workspace; Như is already a workspace member.
    // Sprint numbers belong in the name: keyPrefix only accepts 2–5 letters.
    const projectData = { name: 'Loc Sprint2 E2E', keyPrefix: 'LSP', members: [seed.users.nhu.id] };
    const invalid = await ctx.request.post(projectUrl, { headers, data: { ...projectData, keyPrefix: 'LSP2' } });
    assert.equal(invalid.status(), 400, await invalid.text());
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.details.fields.keyPrefix, 'Mã dự án gồm 2–5 chữ cái');
    t.diagnostic(`LSP2 -> HTTP ${invalid.status()}: ${invalidBody.details.fields.keyPrefix}`);
    const response = await ctx.request.post(projectUrl, { headers, data: projectData });
    assert.equal(response.status(), 201, await response.text());
    t.diagnostic(`LSP -> HTTP ${response.status()} with the same seeded owner and member`);
    const project = (await response.json()).project;
    const created = await ctx.request.post(`/api/v1/projects/${project._id}/tasks`, { headers, data: { title: 'Nghiệm thu checklist', description: 'Từ khóa riêng loc2description', assignee: seed.users.maianh.id } });
    assert.equal(created.status(), 201);
    const task = (await created.json()).task;
    await db.prisma.comment.create({ data: { task: task._id, project: project._id, author: seed.users.nhu.id, body: 'Bình luận để kiểm tra quyền ẩn' } });
    await page.evaluate(({ ws, pid }) => { localStorage.setItem('tf_ws', ws); localStorage.setItem('tf_project', pid); }, { ws: seed.workspace.id, pid: project._id });
    await page.goto('/my-tasks');
    await page.getByRole('textbox', { name: 'Tìm công việc', exact: true }).fill('loc2description');
    await page.getByRole('button', { name: task.title, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Chi tiết công việc' });
    const input = dialog.getByPlaceholder('+ Thêm mục checklist', { exact: true });
    await input.fill('Checklist qua giao diện');
    await page.route(`**/api/v1/tasks/${task._id}`, (route) => route.request().method() === 'PATCH' ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Lỗi checklist để thử lại' }) }) : route.continue());
    await input.press('Enter');
    await expect(page.getByText('Lỗi checklist để thử lại', { exact: true })).toBeVisible();
    await expect(input).toHaveValue('Checklist qua giao diện');
    await page.unroute(`**/api/v1/tasks/${task._id}`);
    await input.press('Enter');
    await expect(input).toHaveValue('');
    const check = dialog.getByRole('checkbox', { name: 'Checklist qua giao diện', exact: true });
    // Controlled checkbox is confirmed by the server response, not optimistically.
    await check.click();
    await expect(check).toBeChecked();
    await dialog.getByRole('button', { name: 'Ẩn bình luận vi phạm', exact: true }).click();
    await expect(dialog.getByText('Bình luận để kiểm tra quyền ẩn', { exact: true })).toHaveCount(0);
    await page.reload();
    // My Tasks keeps ?task= in the URL, so reload restores the open dialog.
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Checklist qua giao diện', exact: true })).toBeChecked();
    await expect(dialog.getByText('Bình luận để kiểm tra quyền ẩn', { exact: true })).toHaveCount(0);
    await dialog.screenshot({ path: path.join(artifacts, 'loc-sprint2-checklist.png') });
    const dependency = await ctx.request.post(`/api/v1/projects/${project._id}/tasks`, { headers, data: { title: 'Blocker Sprint2' } });
    assert.equal(dependency.status(), 201);
    const blocker = (await dependency.json()).task;
    const listUrl = `**/api/v1/projects/${project._id}/tasks`;
    await page.route(listUrl, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Lỗi tải phụ thuộc để thử lại' }) }));
    await dialog.getByRole('button', { name: '+ Thêm phụ thuộc', exact: true }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: 'Lỗi tải phụ thuộc để thử lại' })).toBeVisible();
    await page.unroute(listUrl);
    await dialog.getByRole('button', { name: 'Thử lại', exact: true }).click();
    await dialog.getByRole('button').filter({ hasText: 'Blocker Sprint2' }).click();
    await expect(dialog.getByText('Bị chặn bởi', { exact: true })).toBeVisible();
    const removeUrl = `**/api/v1/tasks/${task._id}/dependencies/${blocker._id}`;
    await page.route(removeUrl, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Lỗi gỡ phụ thuộc để thử lại' }) }));
    await dialog.getByTitle('Gỡ phụ thuộc', { exact: true }).click();
    await expect(page.getByText('Lỗi gỡ phụ thuộc để thử lại', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Bị chặn bởi', { exact: true })).toBeVisible();
    await page.unroute(removeUrl);
    const composer = dialog.getByRole('textbox', { name: 'Nội dung bình luận', exact: true });
    await composer.fill('Bản nháp giữ qua lỗi tải bình luận');
    const commentsUrl = `**/api/v1/tasks/${task._id}/comments`;
    await page.route(commentsUrl, (route) => route.request().method() === 'GET'
      ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Lỗi tải bình luận để thử lại' }) })
      : route.continue());
    await dialog.getByTitle('Gỡ phụ thuộc', { exact: true }).click();
    await expect(dialog.getByText('Chưa có phụ thuộc', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('alert').filter({ hasText: 'Lỗi tải bình luận để thử lại' })).toBeVisible();
    await expect(composer).toHaveValue('Bản nháp giữ qua lỗi tải bình luận');
    await dialog.getByRole('textbox', { name: 'Tên công việc', exact: true }).fill('Bản nháp task giữ khi retry bình luận');
    await page.unroute(commentsUrl);
    await dialog.getByRole('button', { name: 'Thử lại', exact: true }).click();
    await expect(dialog.getByText('Lỗi tải bình luận để thử lại', { exact: true })).toHaveCount(0);
    await expect(composer).toHaveValue('Bản nháp giữ qua lỗi tải bình luận');
    await expect(dialog.getByRole('textbox', { name: 'Tên công việc', exact: true })).toHaveValue('Bản nháp task giữ khi retry bình luận');
    const persisted = await db.prisma.checklistItem.findFirstOrThrow({ where: { task: task._id } });
    assert.equal(persisted.isDone, true);
    assert.equal(await db.prisma.activity.count({ where: { project: project._id, action: 'Ẩn bình luận vi phạm' } }), 1);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('Như U031: My Tasks phân trang trên dataset 10.000 task', { timeout: 120000 }, async () => {
  const { ctx, page } = await context();
  try {
    await login(page, 'mai.anh@nhom24.edu.vn');
    const result = await ctx.request.post(`/api/workspaces/${seed.workspace.id}/projects`, { headers: { 'x-taskflow': '1' }, data: { name: 'Dataset UI 10000', keyPrefix: 'BIG' } });
    assert.equal(result.status(), 201);
    const project = (await result.json()).project;
    for (let batch = 0; batch < 10; batch++) {
      await db.prisma.task.createMany({ data: Array.from({ length: 1000 }, (_, i) => {
        const number = batch * 1000 + i + 1;
        return { workspace: seed.workspace.id, project: project._id, number, key: `BIG-${number}`, title: `Dataset lớn ${number}`, assignee: seed.users.maianh.id, creator: seed.users.maianh.id };
      }) });
    }
    await page.goto('/my-tasks');
    await page.getByRole('textbox', { name: 'Tìm công việc', exact: true }).fill('Dataset lớn');
    await expect(page.getByRole('button', { name: /^Dataset lớn \d+$/ })).toHaveCount(20);
    await expect(page.getByText(/trên 10000/)).toBeVisible();
    await page.getByRole('button', { name: 'Trang sau', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Dataset lớn \d+$/ })).toHaveCount(20);
    await expect(page.getByText(/21–40/)).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'nhu-my-tasks-10000.png'), fullPage: true });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('U003/U007/U009: SMTP register/invite → task → remaining hours → Review/Done → realtime draft', { timeout: 90000 }, async (t) => {
  const { messages } = await smtpSandbox(t, config);
  const owner = await context();
  const member = await context();
  try {
    const page = owner.page;
    await page.goto('/register');
    await page.getByLabel('Họ và tên').fill('Hoàng Anh E2E');
    await page.getByLabel('Email công việc').fill('hoanganh.e2e@example.test');
    await page.locator('input[autocomplete="new-password"]').fill(DEMO_PASSWORD);
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
    await expect(page.getByText('Đăng ký thành công!', { exact: true })).toBeVisible();
    const verificationToken = messages.at(-1).raw.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1];
    assert.ok(verificationToken, 'verification email received through SMTP');
    await page.goto(`/verify-email?token=${verificationToken}`);
    await expect(page).toHaveURL(/\/onboarding/, { timeout: 10000 });
    await page.getByLabel('Tên workspace').fill('Sprint 1 Hoàng Anh');
    await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
    await page.getByRole('button', { name: 'Bỏ qua bước này', exact: true }).click();
    await page.getByLabel('Tên dự án').fill('Review mentor Sprint 1');
    await page.getByRole('button', { name: 'Vào workspace', exact: true }).click();
    await expect(page).toHaveURL(/\/board/);
    const project = await db.prisma.project.findFirst({ where: { name: 'Review mentor Sprint 1' } });

    // A second real account accepts the workspace invitation, then PM adds it to the project.
    await login(member.page, 'nhu@nhom24.edu.vn');
    assert.equal((await owner.ctx.request.post(`/api/workspaces/${project.workspace}/invites`, { headers: { 'x-taskflow': '1' }, data: { emails: ['nhu@nhom24.edu.vn'], role: 'member' } })).status(), 201);
    const token = messages.at(-1).raw.match(/\/invite\/([A-Za-z0-9_-]+)/)?.[1];
    assert.ok(token, 'invitation email received through SMTP');
    assert.equal((await member.ctx.request.post(`/api/me/invites/${token}/accept`, { headers: { 'x-taskflow': '1' }, data: {} })).status(), 200);
    assert.equal((await owner.ctx.request.post(`/api/projects/${project.id}/members`, { headers: { 'x-taskflow': '1' }, data: { user: seed.users.nhu.id, role: 'member' } })).status(), 200);
    // A fresh load refreshes the project-member cache used by the assignee picker.
    await page.reload();
    await page.getByRole('button', { name: 'Tạo công việc', exact: true }).click();
    const create = page.getByRole('dialog');
    await create.getByLabel('Tên công việc').fill('Kiểm thử workflow Sprint 1');
    await create.getByLabel('Tiêu chí nghiệm thu').fill('Lưu đúng tiêu chí bằng tiếng Việt\n\nPM duyệt trước khi Done');
    await create.getByRole('button', { name: 'Chọn người nhận' }).click();
    await create.getByRole('button', { name: /Như/ }).click();
    await create.getByLabel('Tên công việc').scrollIntoViewIfNeeded();
    await create.screenshot({ path: path.join(artifacts, 'acceptance-create.png') });
    await create.getByRole('button', { name: 'Tạo công việc', exact: true }).click();
    await expect(create).not.toBeVisible();
    await expect(page.getByText('Kiểm thử workflow Sprint 1', { exact: true })).toBeVisible();
    const task = await db.prisma.task.findFirst({ where: { project: project.id, title: 'Kiểm thử workflow Sprint 1' } });
    assert.equal(task.acceptanceCriteria, 'Lưu đúng tiêu chí bằng tiếng Việt\n\nPM duyệt trước khi Done');

    await member.page.goto(`/board?task=${task.id}`);
    await expect(member.page.getByRole('dialog', { name: 'Chi tiết công việc' })).toBeVisible();
    await expect(member.page.getByLabel('Tiêu chí nghiệm thu')).toHaveValue(task.acceptanceCriteria);
    await expect(member.page.getByLabel('Tiêu chí nghiệm thu')).toBeDisabled();
    await status(member.page, 'Đang thực hiện');
    await member.page.getByLabel('Giờ còn lại').fill('2.5');
    await member.page.getByRole('button', { name: 'Lưu giờ còn lại', exact: true }).click();
    await expect.poll(async () => (await db.prisma.task.findUnique({ where: { id: task.id } })).remainingHours).toBe(2.5);
    await expect(member.page.getByRole('button', { name: 'Lưu giờ còn lại', exact: true })).toBeDisabled();
    await status(member.page, 'Đang kiểm duyệt');
    await member.page.getByRole('button', { name: 'Đổi trạng thái công việc' }).click();
    await expect(member.page.getByRole('button', { name: 'Hoàn thành', exact: true })).toHaveCount(0);
    await member.page.getByRole('button', { name: 'Đổi trạng thái công việc' }).click();
    await member.page.getByRole('button', { name: 'Đóng', exact: true }).click();
    await expect(member.page.getByRole('button', { name: 'Tạo công việc', exact: true })).toBeDisabled();

    await page.goto(`/board?task=${task.id}`);
    await status(page, 'Hoàn thành');
    await expect.poll(async () => (await db.prisma.task.findUnique({ where: { id: task.id } })).completedAt).not.toBeNull();
    await status(page, 'Đang thực hiện');
    assert.equal((await db.prisma.task.findUnique({ where: { id: task.id } })).completedAt, null);
    const revisedCriteria = 'Nghiệm thu sau khi kiểm tra quyền\n\nGiữ nguyên dòng trống';
    await page.getByLabel('Tiêu chí nghiệm thu').fill(revisedCriteria);
    await page.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
    await expect.poll(async () => (await db.prisma.task.findUnique({ where: { id: task.id } })).acceptanceCriteria).toBe(revisedCriteria);
    await page.reload();
    await expect(page.getByLabel('Tiêu chí nghiệm thu')).toHaveValue(revisedCriteria);
    await page.getByRole('dialog', { name: 'Chi tiết công việc' }).screenshot({ path: path.join(artifacts, 'acceptance-detail.png') });
    const title = page.getByRole('dialog').locator('textarea').first();
    await title.fill('Bản nháp chưa lưu của Lộc');
    const currentTask = await db.prisma.task.findUnique({ where: { id: task.id } });
    assert.equal((await owner.ctx.request.patch(`/api/tasks/${task.id}`, { headers: { 'x-taskflow': '1' },
      data: { description: 'Server updated while editing', version: currentTask.version } })).status(), 200);
    await expect(page.getByText('Công việc vừa được người khác cập nhật.', { exact: false })).toBeVisible();
    await expect(title).toHaveValue('Bản nháp chưa lưu của Lộc');
    await page.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
    await expect(title).toHaveValue('Bản nháp chưa lưu của Lộc');
    await page.getByRole('button', { name: 'Tải lại', exact: true }).click();
    await expect(title).toHaveValue('Kiểm thử workflow Sprint 1');
    await page.getByRole('button', { name: 'Đóng', exact: true }).click();
    await page.reload();
    await expect(page.getByText('Kiểm thử workflow Sprint 1', { exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'sprint1-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.locator('aside')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Mở/đóng menu' })).toHaveAttribute('aria-expanded', 'false');
    await page.screenshot({ path: path.join(artifacts, 'sprint1-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1366, height: 900 });
    const disposableResponse = await owner.ctx.request.post(`/api/projects/${project.id}/tasks`, {
      headers: { 'x-taskflow': '1' }, data: { title: 'Xóa mềm qua giao diện' },
    });
    assert.equal(disposableResponse.status(), 201);
    const disposable = (await disposableResponse.json()).task;
    await page.goto(`/board?task=${disposable._id}`);
    await page.getByRole('button', { name: 'Thao tác công việc', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Xóa công việc', exact: true }).click();
    await page.getByRole('button', { name: 'Xóa tất cả', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Chi tiết công việc' })).not.toBeVisible();
    assert.ok((await db.prisma.task.findUnique({ where: { id: disposable._id } })).deletedAt);
    await page.reload();
    await expect(page.getByText('Xóa mềm qua giao diện', { exact: true })).toHaveCount(0);
    await page.goto('/projects');
    await page.getByRole('button', { name: 'Thao tác dự án Review mentor Sprint 1' }).click();
    await page.getByRole('menuitem', { name: 'Sửa dự án', exact: true }).click();
    await page.getByLabel('Chuyển giao PM').selectOption(seed.users.nhu.id);
    await page.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
    await expect.poll(async () => (await db.prisma.project.findUnique({ where: { id: project.id } })).manager).toBe(seed.users.nhu.id);
    await expect(page.getByRole('dialog')).not.toBeVisible();
    await expect(page.getByRole('button', { name: 'Thao tác dự án Review mentor Sprint 1' })).toHaveCount(0);
    await member.page.reload();
    await expect(member.page.getByRole('button', { name: 'Tạo công việc', exact: true })).toBeEnabled();
    assert.deepEqual(errors, []);
  } catch (e) {
    await owner.page.screenshot({ path: path.join(artifacts, 'sprint1-failure.png'), fullPage: true });
    throw e;
  } finally {
    await owner.ctx.close();
    await member.ctx.close();
  }
});

test('Như U009/U010: keyboard, API rollback, hai tab xung đột giữ draft và logout', { timeout: 90000 }, async () => {
  const owner = await context();
  try {
    const page = owner.page;
    await login(page, 'mai.anh@nhom24.edu.vn');
    const headers = { 'x-taskflow': '1' };
    const wsResponse = await owner.ctx.request.post('/api/workspaces', { headers, data: { name: 'Như keyboard regression' } });
    assert.equal(wsResponse.status(), 201);
    const ws = (await wsResponse.json()).workspace._id;
    const projectResponse = await owner.ctx.request.post(`/api/workspaces/${ws}/projects`, { headers, data: { name: 'Như Sprint 1' } });
    assert.equal(projectResponse.status(), 201);
    const project = (await projectResponse.json()).project;
    const created = await owner.ctx.request.post(`/api/projects/${project._id}/tasks`, { headers, data: { title: 'Như keyboard task', priority: 'high', dueDate: '2026-10-28' } });
    assert.equal(created.status(), 201);
    const task = (await created.json()).task;
    await page.goto(`/board?task=${task._id}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Đóng', exact: true }).click();
    const select = page.getByRole('combobox', { name: `Trạng thái ${task.key}`, exact: true });
    await expect(select).toHaveValue('todo');
    await select.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await db.prisma.task.findUnique({ where: { id: task._id } })).status).toBe('in_progress');
    await page.reload();
    await expect(select).toHaveValue('in_progress');

    // Fault injection is restricted to this test's move endpoint.
    await page.route(`**/api/v1/tasks/${task._id}/move`, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Lỗi move kiểm thử' }) }));
    await select.selectOption('review');
    await expect(page.getByText('Lỗi move kiểm thử', { exact: true })).toBeVisible();
    await expect(select).toHaveValue('in_progress');
    await page.unroute(`**/api/v1/tasks/${task._id}/move`);

    const open = page.getByRole('button', { name: `Mở ${task.key}: Như keyboard task`, exact: true });
    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Chi tiết công việc' });
    await expect(dialog).toBeVisible();
    const description = dialog.getByPlaceholder('Chưa có mô tả');
    await description.fill('Bản nháp Như chưa lưu');
    const second = await owner.ctx.newPage();
    await second.goto(`/board?task=${task._id}`);
    const other = second.getByRole('dialog', { name: 'Chi tiết công việc' });
    await other.getByPlaceholder('Chưa có mô tả').fill('Nội dung đã lưu từ tab khác');
    await other.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
    await expect.poll(async () => (await db.prisma.task.findUnique({ where: { id: task._id } })).description).toBe('Nội dung đã lưu từ tab khác');
    await expect(description).toHaveValue('Bản nháp Như chưa lưu');
    await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
    await expect(dialog.getByText(/thay đổi chưa lưu của bạn sẽ mất/)).toBeVisible();
    await expect(description).toHaveValue('Bản nháp Như chưa lưu');
    await dialog.getByRole('button', { name: 'Tải lại', exact: true }).click();
    await expect(description).toHaveValue('Nội dung đã lưu từ tab khác');
    await page.screenshot({ path: path.join(artifacts, 'nhu-task-detail.png'), fullPage: true });
    await dialog.getByRole('button', { name: 'Đóng', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(select).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'nhu-keyboard-kanban.png'), fullPage: true });
    assert.equal((await owner.ctx.request.post('/api/v1/auth/logout', { headers, data: {} })).status(), 200);
    await page.goto('/board');
    await expect(page).toHaveURL(/\/login/);
    assert.deepEqual(errors, []);
  } finally {
    await owner.ctx.close();
  }
});

test('U010: kéo thẻ xuống cùng cột đúng vị trí, kể cả khi các vị trí cũ bị trùng', { timeout: 60000 }, async () => {
  const { ctx, page } = await context();
  try {
    await login(page, 'mai.anh@nhom24.edu.vn');
    const headers = { 'x-taskflow': '1' };
    const response = await ctx.request.post(`/api/workspaces/${seed.workspace.id}/projects`, { headers, data: { name: 'TaskFlow kiểm thứ tự Kanban', keyPrefix: 'RANK' } });
    assert.equal(response.status(), 201, await response.text());
    const { project } = await response.json();
    const ids = [];
    for (const title of ['Thẻ A', 'Thẻ B', 'Thẻ C', 'Thẻ D']) {
      const created = await ctx.request.post(`/api/projects/${project._id}/tasks`, { headers, data: { title } });
      assert.equal(created.status(), 201, await created.text());
      ids.push((await created.json()).task._id);
    }
    await db.prisma.task.updateMany({ where: { project: project._id }, data: { order: 0 } });
    await page.evaluate(({ workspace, id }) => {
      localStorage.setItem('tf_ws', workspace);
      localStorage.setItem('tf_project', id);
    }, { workspace: seed.workspace.id, id: project._id });
    await page.goto('/board');
    await page.getByRole('combobox', { name: 'Sắp xếp công việc' }).click();
    await page.getByRole('option', { name: 'Thứ tự thủ công', exact: true }).click();
    const ordered = [ids[1], ids[0], ids[2], ids[3]];
    const allCards = page.locator('[data-card]');
    await expect(allCards).toHaveCount(ids.length);
    const move = page.waitForResponse((res) => res.url().endsWith(`/tasks/${ids[0]}/move`) && res.request().method() === 'POST');
    await page.locator(`[data-card="${ids[0]}"] [draggable="true"]`).dragTo(page.locator(`[data-card="${ids[2]}"]`), {
      sourcePosition: { x: 10, y: 6 }, targetPosition: { x: 10, y: 5 },
    });
    const moved = await move;
    assert.equal(moved.status(), 200, await moved.text());
    for (const [i, id] of ordered.entries()) await expect(allCards.nth(i)).toHaveAttribute('data-card', id);
    await page.reload();
    await expect(allCards).toHaveCount(ids.length);
    for (const [i, id] of ordered.entries()) await expect(allCards.nth(i)).toHaveAttribute('data-card', id);
  } finally {
    await ctx.close();
  }
});

test('Hoàng Anh Sprint 2: thông báo hai tab, mất mạng, capacity tuần, preview xóa và CSV', { timeout: 120000 }, async () => {
  const owner = await context();
  const member = await context();
  const headers = { 'x-taskflow': '1' };
  try {
    await login(owner.page, 'mai.anh@nhom24.edu.vn');
    await login(member.page, 'nhu@nhom24.edu.vn');
    const wsResponse = await owner.ctx.request.post('/api/workspaces', { headers, data: { name: 'Hoàng Anh Sprint 2' } });
    assert.equal(wsResponse.status(), 201);
    const ws = (await wsResponse.json()).workspace._id;
    await db.prisma.membership.create({ data: { workspace: ws, user: seed.users.nhu.id, role: 'member' } });
    const projectResponse = await owner.ctx.request.post(`/api/workspaces/${ws}/projects`, { headers, data: { name: 'Cộng tác Sprint 2', members: [seed.users.nhu.id] } });
    assert.equal(projectResponse.status(), 201);
    const project = (await projectResponse.json()).project;
    const make = async (fields) => {
      const response = await owner.ctx.request.post(`/api/projects/${project._id}/tasks`, { headers, data: fields });
      assert.equal(response.status(), 201);
      return (await response.json()).task;
    };
    const parent = await make({ title: 'Sprint 2 parent', assignee: seed.users.nhu.id, estimateHours: 20, dueDate: new Date().toISOString() });
    const child = await make({ title: 'Sprint 2 child', parent: parent._id, assignee: seed.users.nhu.id, estimateHours: 2, dueDate: new Date().toISOString() });
    const dependent = await make({ title: 'Sprint 2 dependent', blockedBy: [child._id] });
    const docResponse = await owner.ctx.request.post(`/api/projects/${project._id}/documents`, { headers, data: { name: 'Sprint 2 retained file', content: 'Giữ lại tài liệu khi xóa cây công việc.', task: parent._id } });
    assert.equal(docResponse.status(), 201);
    const doc = (await docResponse.json()).document;
    for (const page of [owner.page, member.page]) {
      await page.evaluate(({ ws, project }) => { localStorage.setItem('tf_ws', ws); localStorage.setItem('tf_project', project); }, { ws, project: project._id });
    }
    await member.page.goto('/notifications');
    const second = await member.ctx.newPage();
    await second.goto('/notifications');
    const readAll = member.page.getByRole('button', { name: 'Đánh dấu tất cả đã đọc', exact: true });
    await expect(readAll).toBeEnabled();
    await member.page.getByRole('switch', { name: 'Nhắc trước hạn chót 24 giờ', exact: true }).click();
    await expect.poll(async () => (await db.prisma.notificationPref.findUnique({ where: { user: seed.users.nhu.id } })).due_soon).toBe(false);
    await readAll.click();
    await expect(second.getByRole('button', { name: 'Đánh dấu tất cả đã đọc', exact: true })).toBeDisabled();
    await member.page.screenshot({ path: path.join(artifacts, 'hoanganh-sprint2-notifications.png'), fullPage: true });
    await member.page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await member.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await member.page.screenshot({ path: path.join(artifacts, 'hoanganh-sprint2-notifications-mobile.png'), fullPage: true });
    await member.page.setViewportSize({ width: 1366, height: 900 });
    await member.ctx.setOffline(true);
    await expect(member.page.getByRole('status').filter({ hasText: 'Đang kết nối lại cập nhật trực tiếp.' })).toBeVisible({ timeout: 15000 });
    await member.ctx.setOffline(false);
    await expect(member.page.getByRole('button', { name: 'Tải lại ngay', exact: true })).toHaveCount(0, { timeout: 15000 });
    assert.equal((await member.ctx.request.get(`/api/documents/${doc._id}/download`)).status(), 200);

    await owner.page.goto('/overview');
    await owner.page.getByRole('button', { name: 'Chỉnh giờ khả dụng', exact: true }).nth(1).click();
    await owner.page.getByRole('spinbutton', { name: `Giờ khả dụng ${seed.users.nhu.name}`, exact: true }).fill('0');
    await owner.page.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(owner.page.getByRole('spinbutton', { name: /Giờ khả dụng/ })).toHaveCount(0);
    const overview = await (await owner.ctx.request.get(`/api/projects/${project._id}/overview`)).json();
    const load = overview.workload.find((w) => w.user._id === seed.users.nhu.id);
    assert.equal(load.hours, 2, 'task cha không được tính lặp');
    assert.equal(load.available, 0);
    assert.equal(load.capacitySource, 'week');
    await owner.page.screenshot({ path: path.join(artifacts, 'hoanganh-sprint2-weekly-capacity.png'), fullPage: true });

    await owner.page.goto(`/board?task=${parent._id}`);
    await owner.page.getByRole('button', { name: 'Thao tác công việc', exact: true }).click();
    await owner.page.getByRole('menuitem', { name: 'Xóa công việc', exact: true }).click();
    const preview = owner.page.getByRole('dialog').last();
    await expect(preview.getByText(/Xóa 2 công việc/)).toBeVisible();
    const late = await make({ title: 'Task con vừa được thêm', parent: parent._id });
    await preview.getByRole('button', { name: 'Xóa tất cả', exact: true }).click();
    await expect(preview.getByText(late.title, { exact: false })).toBeVisible();
    await owner.page.screenshot({ path: path.join(artifacts, 'hoanganh-sprint2-delete-preview.png'), fullPage: true });
    await preview.getByRole('button', { name: 'Xóa tất cả', exact: true }).click();
    await expect(owner.page.getByRole('dialog', { name: 'Chi tiết công việc', exact: true })).toHaveCount(0);
    assert.equal((await db.prisma.document.findUnique({ where: { id: doc._id } })).task, null);
    assert.deepEqual((await db.prisma.task.findUnique({ where: { id: dependent._id } })).blockedBy, []);

    await owner.page.goto('/settings/activity');
    await expect(owner.page.getByRole('button', { name: 'Xuất CSV', exact: true })).toBeVisible();
    await owner.page.getByRole('button', { name: 'Xuất CSV', exact: true }).click();
    const exportModal = owner.page.getByRole('dialog', { name: 'Xuất nhật ký ra CSV', exact: true });
    const exportButton = exportModal.getByRole('button', { name: 'Xuất CSV', exact: true });
    await expect(exportButton).toBeEnabled();
    const [csv] = await Promise.all([owner.page.waitForEvent('download', { timeout: 10000 }), exportButton.click()]);
    assert.match(await fs.readFile(await csv.path(), 'utf8'), /Xóa công việc/);
    await owner.page.screenshot({ path: path.join(artifacts, 'hoanganh-sprint2-activity.png'), fullPage: true });
    assert.deepEqual(errors, []);
  } catch (error) {
    await owner.page.screenshot({ path: path.join(artifacts, 'hoanganh-sprint2-failure.png'), fullPage: true });
    await fs.writeFile(path.join(artifacts, 'hoanganh-sprint2-failure.txt'), await owner.page.locator('body').innerText());
    throw error;
  } finally { await owner.ctx.close(); await member.ctx.close(); }
});

test('Hoàng Anh Sprint 3: planner hai tab, duyệt một lần, lý do xử lý rủi ro và biên bản có nguồn', { timeout: 120000 }, async () => {
  const { ctx, page } = await context();
  try {
    await login(page, 'mai.anh@nhom24.edu.vn');
    const headers = { 'x-taskflow': '1' };
    const wsResponse = await ctx.request.post('/api/workspaces', { headers, data: { name: 'Hoàng Anh Sprint 3 E2E' } });
    assert.equal(wsResponse.status(), 201);
    const ws = (await wsResponse.json()).workspace._id;
    const projectResponse = await ctx.request.post(`/api/workspaces/${ws}/projects`, { headers, data: { name: 'Hoàng Anh AI có duyệt', keyPrefix: 'HAAI' } });
    assert.equal(projectResponse.status(), 201);
    const project = (await projectResponse.json()).project;
    // Nút chính chạy theo lựa chọn đã lưu: chọn "AI của nhóm" (CI không có agent trên máy).
    await page.evaluate(({ ws, pid }) => { localStorage.setItem('tf_ws', ws); localStorage.setItem('tf_project', pid); localStorage.setItem('taskflow.engine', 'team'); }, { ws, pid: project._id });
    await page.goto('/ai/planner');
    const goal = 'Xây dựng quản lý công việc Sprint 3';
    await page.getByRole('textbox', { name: 'Mục tiêu kế hoạch', exact: true }).fill(goal);
    const [generated] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/projects/${project._id}/ai/plan`) && r.request().method() === 'POST'),
      page.getByRole('button', { name: 'Lập kế hoạch', exact: true }).last().click(),
    ]);
    assert.equal(generated.status(), 201);
    const draft = (await generated.json()).draft;
    assert.equal(await db.prisma.task.count({ where: { project: project._id } }), 0);
    // Only approve the item assigned in this scenario; new personal budgets
    // deliberately block approving unassigned items.
    const firstChoice = page.getByRole('checkbox', { name: `Chọn công việc ${draft.items[0].title}`, exact: true });
    await page.getByRole('checkbox', { name: 'Chọn tất cả', exact: true }).click();
    await expect(firstChoice).not.toBeChecked();
    await firstChoice.click();
    await expect(firstChoice).toBeChecked();
    await expect(page.getByRole('button', { name: /Duyệt & tạo/ })).toBeDisabled();
    await page.getByTitle('Sửa', { exact: true }).first().click();
    await page.getByLabel('Tên công việc', { exact: true }).fill('Nội dung Hoàng Anh chưa lưu');
    const second = await ctx.newPage();
    second.on('pageerror', (e) => errors.push(e.message));
    await second.goto('/ai/planner');
    await second.getByRole('button', { name: /Lịch sử \(/ }).click();
    await second.getByRole('button').filter({ hasText: goal }).click();
    await second.getByTitle('Sửa', { exact: true }).first().click();
    await second.getByLabel('Tên công việc', { exact: true }).fill('Đã sửa từ tab hai');
    await second.getByRole('button', { name: 'Lưu sửa', exact: true }).click();
    await expect(second.getByText('Đã sửa từ tab hai', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Lưu sửa', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Tải bản mới', exact: true })).toBeVisible();
    await expect(page.getByLabel('Tên công việc', { exact: true })).toHaveValue('Nội dung Hoàng Anh chưa lưu');
    await page.getByRole('button', { name: 'Tải bản mới', exact: true }).click();
    await expect(page.getByLabel('Tên công việc', { exact: true })).toHaveCount(0);
    const selectedCard = page.locator('div.card').filter({ has: page.getByRole('checkbox', { name: 'Chọn công việc Đã sửa từ tab hai', exact: true }) }).last();
    await selectedCard.getByTitle('Sửa', { exact: true }).click();
    await page.getByLabel('Tên công việc', { exact: true }).fill('Hoàng Anh duyệt công việc có AC');
    await page.getByRole('button', { name: 'Chọn người nhận', exact: true }).click();
    await page.getByRole('button', { name: /Mai Anh/ }).last().click();
    await page.getByRole('button', { name: 'Lưu sửa', exact: true }).click();
    await expect(page.getByText('Hoàng Anh duyệt công việc có AC', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Duyệt & tạo/ })).toBeEnabled();
    await page.locator('#main-content').evaluate((element) => { element.scrollTop = 0; });
    await page.screenshot({ path: path.join(artifacts, 'hoang-anh-sprint3-planner.png'), fullPage: true });
    await page.getByRole('button', { name: /Duyệt & tạo/ }).click();
    await expect(page.getByText('Đã duyệt – đã tạo công việc', { exact: true })).toBeVisible();
    const retry = await ctx.request.post(`/api/ai/drafts/${draft._id}/approve`, { headers, data: { version: 3 } });
    assert.equal(retry.status(), 200);
    assert.equal(await db.prisma.task.count({ where: { project: project._id } }), 1);
    assert.equal(await db.prisma.task.count({ where: { project: project._id, assignee: seed.users.maianh.id } }), 1);
    await second.close();

    const created = await ctx.request.post(`/api/projects/${project._id}/tasks`, { headers, data: { title: 'Nguồn cảnh báo Sprint 3', dueDate: new Date(Date.now() - 2 * 86400000).toISOString() } });
    assert.equal(created.status(), 201);
    const task = (await created.json()).task;
    await page.goto('/risks');
    await page.getByRole('button', { name: 'Diễn giải bằng AI' }).click();
    await expect(page.getByText('· Diễn giải bởi AI', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Đã xử lý', exact: true }).click();
    const modal = page.getByRole('dialog', { name: 'Xử lý cảnh báo rủi ro' });
    await expect(modal.getByRole('button', { name: 'Xác nhận xử lý', exact: true })).toBeDisabled();
    await modal.getByLabel('Lý do xử lý', { exact: true }).fill('Đã họp và thống nhất phương án xử lý');
    await modal.getByRole('button', { name: 'Xác nhận xử lý', exact: true }).click();
    await expect(modal).not.toBeVisible();
    await expect(page.getByText('Đã họp và thống nhất phương án xử lý', { exact: true })).toBeVisible();
    const changed = await ctx.request.patch(`/api/tasks/${task._id}`, { headers, data: { version: task.version, title: 'Nguồn cảnh báo đã thay đổi Sprint 3' } });
    assert.equal(changed.status(), 200);
    await expect(page.getByRole('button', { name: 'Đã xử lý', exact: true })).toBeVisible();
    await expect(page.getByText('Nguồn đã thay đổi hoặc cảnh báo không còn áp dụng', { exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'hoang-anh-sprint3-risks.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    const menu = page.getByRole('button', { name: 'Mở/đóng menu', exact: true });
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('aside')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Cảnh báo rủi ro', exact: true })).toBeVisible();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: path.join(artifacts, 'hoang-anh-sprint3-risks-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1366, height: 900 });

    await page.goto('/ai/meeting');
    await page.getByLabel('Tên cuộc họp', { exact: true }).fill('Hoàng Anh kiểm tra action items');
    await page.getByLabel('Biên bản / ghi chú họp (dán văn bản)', { exact: true }).fill('Cần ai đó kiểm thử API.\nMai Anh: mình sẽ viết tài liệu ngày 2099-02-15\nMai Anh: Không cần triển khai thanh toán nữa, hủy công việc này.');
    await page.getByRole('button', { name: 'Tách việc', exact: true }).click();
    await expect(page.getByRole('heading', { name: /Action items nháp.*2/ })).toBeVisible();
    const notes = page.getByLabel('Biên bản / ghi chú họp (dán văn bản)', { exact: true });
    const originalNotes = await notes.inputValue();
    await notes.fill('Lộc: gửi báo cáo mới cho Như');
    await expect(page.getByText(/Biên bản đã thay đổi/)).toBeVisible();
    await expect(page.getByRole('button', { name: /Duyệt & tạo/ })).toHaveCount(0);
    await notes.fill(originalNotes);
    await expect(page.getByRole('button', { name: 'Chưa rõ người phụ trách', exact: true })).toHaveCount(1);
    await page.screenshot({ path: path.join(artifacts, 'hoang-anh-sprint3-meeting.png'), fullPage: true });
    await page.getByRole('button', { name: /Duyệt & tạo/ }).click();
    await expect(page.getByText('Đã duyệt – đã tạo công việc', { exact: true })).toBeVisible();
    assert.equal(await db.prisma.task.count({ where: { project: project._id } }), 4); // 1 selected plan item + 1 risk source + 2 meeting items
    assert.deepEqual(errors, []);
  } catch (e) {
    await page.screenshot({ path: path.join(artifacts, 'hoang-anh-sprint3-failure.png'), fullPage: true });
    throw e;
  } finally { await ctx.close(); }
});

test('SMTP bị từ chối: màn hình cho gửi lại, không báo thư đã gửi thành công', { timeout: 30000 }, async (t) => {
  const { messages, state } = await smtpSandbox(t, config);
  const user = await context();
  try {
    state.reject = true;
    await user.page.goto('/register');
    await user.page.getByLabel('Họ và tên').fill('SMTP Retry E2E');
    await user.page.getByLabel('Email công việc').fill('smtp.retry.e2e@example.test');
    await user.page.locator('input[autocomplete="new-password"]').fill(DEMO_PASSWORD);
    await user.page.getByRole('checkbox').check();
    await user.page.getByRole('button', { name: 'Tạo tài khoản', exact: true }).click();
    await expect(user.page.getByText('Tài khoản đang chờ xác minh', { exact: true })).toBeVisible();
    await expect(user.page.getByText('Đăng ký thành công!', { exact: true })).toHaveCount(0);
    assert.equal(messages.length, 0);
    state.reject = false;
    await user.page.getByRole('button', { name: 'Gửi lại email', exact: true }).click();
    await expect(user.page.getByText('Đã yêu cầu gửi lại email xác minh.', { exact: false })).toBeVisible();
    assert.equal(messages.length, 1);
    const token = messages[0].raw.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1];
    await user.page.goto(`/verify-email?token=${token}`);
    await expect(user.page).toHaveURL(/\/onboarding/, { timeout: 10000 });
  } finally { await user.ctx.close(); }
});

test('Hoàng Anh Sprint 4: telemetry AI rõ token chưa biết, CSV và mobile', { timeout: 60000 }, async () => {
  const user = await context();
  try {
    await db.prisma.aiCall.create({ data: { workspace: seed.workspace.id, user: seed.users.maianh.id, feature: 'qa', model: 'E2E unknown token usage', provider: 'local', status: 'timeout', queuedAt: new Date(Date.now() - 100), finishedAt: new Date(), latencyMs: 100, usageComplete: false, attempts: [{ number: 1, status: 'timeout', inputTokens: null, outputTokens: null }] } });
    await login(user.page, 'mai.anh@nhom24.edu.vn');
    await user.page.evaluate(({ ws, project }) => { localStorage.setItem('tf_ws', ws); localStorage.setItem('tf_project', project); }, { ws: seed.workspace.id, project: seed.projects.website.id });
    await user.page.goto('/settings/ai');
    await expect(user.page.getByText('Token đã ghi nhận', { exact: true })).toBeVisible();
    await expect(user.page.getByText('Độ trễ p95', { exact: true })).toBeVisible();
    await expect(user.page.getByText('E2E unknown token usage', { exact: true })).toBeVisible();
    await expect(user.page.getByTitle('Chỉ gồm token đã biết; timeout có thể vẫn bị nhà cung cấp tính phí').first()).toContainText('≥');
    const [download] = await Promise.all([user.page.waitForEvent('download'), user.page.getByRole('button', { name: 'Xuất CSV', exact: true }).click()]);
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const csv = Buffer.concat(chunks).toString('utf8');
    assert.match(csv, /Token đầy đủ/);
    assert.match(csv, /Bắt đầu chờ/);
    assert.match(csv, /E2E unknown token usage/);
    await user.page.locator('#main-content').evaluate((element) => { element.scrollTop = 0; });
    await user.page.screenshot({ path: path.join(artifacts, 'hoang-anh-sprint4-ai-desktop.png'), fullPage: true });
    await user.page.setViewportSize({ width: 390, height: 844 });
    await expect(user.page.getByRole('button', { name: 'Mở/đóng menu', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await expect(user.page.locator('aside')).toHaveCount(0);
    assert.equal(await user.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await user.page.screenshot({ path: path.join(artifacts, 'hoang-anh-sprint4-ai-mobile.png'), fullPage: true });
    assert.deepEqual(errors, []);
  } finally { await user.ctx.close(); }
});

test('API v1: browser giữ refresh cookie đúng path, tự refresh và logout thu hồi phiên', { timeout: 30000 }, async () => {
  const user = await context();
  try {
    await login(user.page, 'mai.anh@nhom24.edu.vn');
    const original = (await user.ctx.cookies()).find((c) => c.name === 'tf_rt');
    assert.equal(original?.path, '/api/v1/auth');
    assert.equal(original?.httpOnly, true);
    await user.ctx.clearCookies({ name: 'tf_at' });
    const refreshed = user.page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/refresh') && r.status() === 200);
    await user.page.reload();
    await refreshed;
    await expect(user.page).toHaveURL(/\/overview/);
    const rotated = (await user.ctx.cookies()).find((c) => c.name === 'tf_rt');
    assert.equal(rotated?.path, '/api/v1/auth');
    assert.notEqual(rotated?.value, original?.value);
    const logout = await user.ctx.request.post('/api/v1/auth/logout', { headers: { 'x-taskflow': '1' } });
    assert.equal(logout.status(), 200);
    assert.equal((await user.ctx.cookies()).filter((c) => ['tf_at', 'tf_rt'].includes(c.name)).length, 0);
    await user.page.reload();
    await expect(user.page).toHaveURL(/\/login/);
  } finally { await user.ctx.close(); }
});
