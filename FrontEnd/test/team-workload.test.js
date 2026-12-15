import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';
import TeamWorkload from '../src/pages/TeamWorkload.jsx';
import { AppCtx } from '../src/lib/app.jsx';
import { api } from '../src/lib/api.js';
import { closeSocket } from '../src/lib/socket.js';

const text = (node) => node.children.map((c) => typeof c === 'string' ? c : text(c)).join('');
const response = (period, fields = {}) => ({
  week: '2026-12-07', weekEnd: '2026-12-13', currentWeek: '2026-11-30', period,
  loadBasis: period === 'past' ? 'logged' : period === 'current' ? 'forecast' : 'remaining',
  people: [{ user: { _id: 'nhu', name: 'Như' }, loadHours: 6, remainingHours: 6, available: 12, capacitySource: 'week', loadPct: 50, logCount: 0, loggedHours: 0, carriedOverHours: 0, noDueCount: 0, missingEffortCount: 0, roleByProject: [], tasks: [], ...fields }],
});
async function mount(t) {
  globalThis.window = new EventTarget();
  let tree;
  await act(async () => { tree = create(React.createElement(MemoryRouter, null,
    React.createElement(AppCtx.Provider, { value: { wsId: 'ws', setProjectId() {} } }, React.createElement(TeamWorkload)))); });
  t.after(async () => { await act(() => tree.unmount()); closeSocket(); });
  return tree;
}

test('team workload: switching week fetches its Monday and replaces old tasks/hours with an empty future week', async (t) => {
  const task = { _id: 'old', key: 'TF-1', title: 'Việc tuần hiện tại', project: 'p', status: 'todo', progressPct: 0, countedInLoad: true, loadHours: 6, loggedHours: 0 };
  const get = t.mock.method(api, 'get', async (url) => url.includes('week=')
    ? response('future', { loadHours: 0, loadPct: 0, capacitySource: 'default', available: 20 })
    : response('current', { tasks: [task] }));
  const tree = await mount(t);
  assert.match(text(tree.root), /Việc tuần hiện tại/);
  const picker = tree.root.findByProps({ 'aria-label': 'Chọn tuần tải thành viên' });
  await act(async () => picker.props.onChange({ target: { value: '2026-12-09' } }));
  assert.equal(get.mock.calls.at(-1).arguments[0], '/workspaces/ws/team-workload?week=2026-12-07');
  assert.match(text(tree.root), /Tuần tương lai/);
  assert.match(text(tree.root), /0 h còn lại \/ 20 h khả dụng/);
  assert.match(text(tree.root), /Dùng khả dụng mặc định/);
  assert.match(text(tree.root), /Không có công việc được tính tải hoặc nhật ký/);
  assert.doesNotMatch(text(tree.root), /Việc tuần hiện tại/);
  await act(async () => tree.root.findAllByType('button').find((n) => text(n) === 'Tuần hiện tại').props.onClick());
  assert.equal(get.mock.calls.at(-1).arguments[0], '/workspaces/ws/team-workload');
});

test('team workload: past weeks show actual logs without inventing a historical plan or utilization', async (t) => {
  t.mock.method(api, 'get', async () => response('past', { loadHours: 10, loggedHours: 10, logCount: 1, remainingHours: 0, loadPct: null, available: null, capacitySource: 'default' }));
  const tree = await mount(t);
  assert.match(text(tree.root), /10 h đã ghi nhận/);
  assert.match(text(tree.root), /Không tính lại tải quá khứ/);
  assert.doesNotMatch(text(tree.root), /50%|20 h khả dụng|h kế hoạch/);
  assert.doesNotMatch(text(tree.root), /10 h còn lại/);
});

test('team workload: zero capacity with work never renders a misleading zero percent', async (t) => {
  t.mock.method(api, 'get', async () => response('future', { available: 0, loadPct: null, overloaded: true }));
  const tree = await mount(t);
  assert.match(text(tree.root), /Không có giờ khả dụng/);
  assert.match(text(tree.root), /6 h còn lại \/ 0 h khả dụng/);
  assert.doesNotMatch(text(tree.root), /0%/);
});

test('team workload: current forecast separates logged time, allocated remainder, and leave deductions', async (t) => {
  t.mock.method(api, 'get', async () => response('current', {
    loadHours: 10, loggedHours: 4, remainingHours: 6, available: 16,
    baseAvailable: 20, absenceHours: 4, absenceDays: 1, capacitySource: 'default',
    noStartCount: 1, canEditCapacity: true,
  }));
  const tree = await mount(t);
  assert.match(text(tree.root), /10 h dự kiến \/ 16 h khả dụng/);
  assert.match(text(tree.root), /4 h đã ghi \+ 6 h còn lại trong tuần/);
  assert.match(text(tree.root), /Khả dụng gốc 20 h, trừ 4 h cho 1 ngày nghỉ/);
  assert.match(text(tree.root), /thiếu ngày bắt đầu kế hoạch/);
  await act(async () => tree.root.findAllByType('button').find((n) => text(n) === 'Chỉnh giờ khả dụng').props.onClick());
  assert.match(text(tree.root), /sau khi đã tính lịch nghỉ/);
  assert.equal(tree.root.findByProps({ 'aria-label': 'Giờ khả dụng Như' }).props.value, '16');
});

test('team workload: previous/next navigation uses calendar weeks and summary deduplicates shared tasks', async (t) => {
  const shared = { _id: 'shared', key: 'TF-2', title: 'Việc chung', status: 'todo', progressPct: 0, countedInLoad: true, loadHours: 6, loggedHours: 0 };
  const data = response('current', { tasks: [shared], loggedHours: 2, overloaded: true });
  data.people.push({ ...data.people[0], user: { _id: 'dat', name: 'Đạt' }, loggedHours: 3, overloaded: false });
  const get = t.mock.method(api, 'get', async () => data);
  const tree = await mount(t);
  const cards = tree.root.findAll((n) => n.props.label === 'Công việc được tính tải');
  assert.equal(cards[0].props.value, 1);
  assert.equal(tree.root.findAll((n) => n.props.label === 'Người quá tải')[0].props.value, 1);
  assert.equal(tree.root.findAll((n) => n.props.label === 'Giờ nhật ký trong tuần')[0].props.value, '5');
  await act(async () => tree.root.findByProps({ 'aria-label': 'Xem tuần sau' }).props.onClick());
  assert.equal(get.mock.calls.at(-1).arguments[0], '/workspaces/ws/team-workload?week=2026-12-14');
  await act(async () => tree.root.findByProps({ 'aria-label': 'Xem tuần trước' }).props.onClick());
  assert.equal(get.mock.calls.at(-1).arguments[0], '/workspaces/ws/team-workload?week=2026-12-07');
});
