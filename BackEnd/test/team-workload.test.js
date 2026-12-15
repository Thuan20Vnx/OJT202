import { test } from 'node:test';
import assert from 'node:assert/strict';
import { teamWorkload } from '../src/services/team-workload.js';

const now = new Date('2026-12-02T03:00:00Z');
const deadline = (day) => new Date(`${day}T16:59:59.999Z`);
const task = (id, due, fields = {}) => ({
  id, key: id, title: id, project: 'p', assignee: 'nhu', contributors: [], parent: null,
  status: 'todo', estimateHours: 8, remainingHours: 8, spentHours: 0,
  dueDate: due ? deadline(due) : null, ...fields,
});
const projects = [{ id: 'p', name: 'Website', status: 'active', memberships: [{ user: 'nhu', role: 'member' }] }];
const members = [{ user: 'nhu', userRef: { id: 'nhu', name: 'Như' }, weeklyHours: 20 }];
const calculate = (week, tasks, extra = {}) => teamWorkload({ week, tasks, projects, members, capacities: [], logs: [], now, ...extra });

test('workload: overdue carries only into the current week, not every future week', () => {
  const tasks = [task('old', '2026-11-27', { remainingHours: 3 }), task('current', '2026-12-04', { remainingHours: 5 }), task('next', '2026-12-11', { remainingHours: 7 })];
  const current = calculate('2026-11-30', tasks);
  assert.equal(current.period, 'current');
  assert.equal(current.people[0].loadHours, 8);
  assert.equal(current.people[0].carriedOverHours, 3);
  assert.equal(current.people[0].loadPct, 40);
  assert.deepEqual(current.people[0].tasks.map((t) => t.id), ['old', 'current']);
  const next = calculate('2026-12-07', tasks);
  assert.equal(next.period, 'future');
  assert.equal(next.people[0].loadHours, 7);
  assert.equal(next.people[0].carriedOverHours, 0);
  assert.deepEqual(next.people[0].tasks.map((t) => t.id), ['next']);
  const empty = calculate('2026-12-14', tasks).people[0];
  assert.equal(empty.loadHours, 0);
  assert.equal(empty.loadPct, 0);
  assert.deepEqual(empty.tasks, []);
});

test('workload: past weeks use only dated worklogs; current forecasts include time already spent', () => {
  const tasks = [task('past', '2026-11-27', { status: 'done', remainingHours: 0, estimateHours: 10 }), task('future', '2026-12-11')];
  const logs = [
    { task: 'past', user: 'nhu', workDate: new Date('2026-11-23'), hours: 2 },
    { task: 'past', user: 'nhu', workDate: new Date('2026-11-30'), hours: 3 },
    { task: 'future', user: 'nhu', workDate: new Date('2026-11-24'), hours: 1 },
  ];
  const past = calculate('2026-11-23', tasks, { logs });
  assert.equal(past.loadBasis, 'logged');
  assert.equal(past.people[0].loadHours, 3);
  assert.equal(past.people[0].remainingHours, 0);
  assert.equal(past.people[0].loadPct, null);
  assert.equal(past.people[0].loggedHours, 3);
  assert.equal(past.people[0].logCount, 2);
  assert.equal(past.people[0].tasks.find((t) => t.id === 'future').countedInLoad, true);
  const current = calculate('2026-11-30', tasks, { logs }).people[0];
  assert.equal(current.loadHours, 3);
  assert.equal(current.loggedHours, 3);
  assert.deepEqual(current.tasks.map((t) => t.id), ['past']);
  assert.equal(calculate('2026-12-07', tasks, { logs }).people[0].loggedHours, 0);
});

test('workload: deadline boundaries use Vietnam calendar, workDate uses the stored DATE', () => {
  const tasks = [task('sunday', null, { dueDate: new Date('2026-12-06T16:59:59.999Z') }), task('monday', null, { dueDate: new Date('2026-12-06T17:00:00Z') })];
  assert.deepEqual(calculate('2026-11-30', tasks).people[0].tasks.map((t) => t.id), ['sunday']);
  assert.deepEqual(calculate('2026-12-07', tasks).people[0].tasks.map((t) => t.id), ['monday']);
  assert.throws(() => calculate('2026-12-02', tasks), /thứ Hai/);
});

test('workload: capacities are selected per week; zero and absent data do not invent a percentage', () => {
  const tasks = [task('next', '2026-12-11'), task('later', '2026-12-18')];
  const capacities = [{ user: 'nhu', weekStart: new Date('2026-12-07'), hours: 16, version: 2 }, { user: 'nhu', weekStart: new Date('2026-12-14'), hours: 0, version: 1 }];
  const next = calculate('2026-12-07', tasks, { capacities }).people[0];
  assert.equal(next.available, 16);
  assert.equal(next.capacitySource, 'week');
  assert.equal(next.capacityVersion, 2);
  assert.equal(next.loadPct, 50);
  const zero = calculate('2026-12-14', tasks, { capacities }).people[0];
  assert.equal(zero.available, 0);
  assert.equal(zero.loadPct, null);
  assert.equal(zero.overloaded, true);
  const fallback = calculate('2026-12-21', tasks, { capacities }).people[0];
  assert.equal(fallback.available, 20);
  assert.equal(fallback.capacitySource, 'default');
  const missing = calculate('2026-12-07', tasks, { members: [{ ...members[0], weeklyHours: null }] }).people[0];
  assert.equal(missing.loadPct, null);
  assert.equal(missing.missingCapacity, true);
});

test('workload: leaves only, personal allocation, missing estimates and unscheduled work', () => {
  const tasks = [
    task('parent', '2026-12-11', { estimateHours: 100, remainingHours: 100 }),
    task('child', '2026-12-11', { parent: 'parent', contributors: [{ user: 'nhu', plannedHours: 6, remainingHours: 4 }, { user: 'other', plannedHours: 8, remainingHours: 8 }] }),
    task('unknown', '2026-12-11', { estimateHours: null, remainingHours: null }),
    task('no-due', null),
    task('done', '2026-12-11', { status: 'done' }),
    task('deleted', '2026-12-11', { deletedAt: now }),
    task('private', '2026-12-11', { project: 'private' }),
  ];
  const person = calculate('2026-12-07', tasks).people[0];
  assert.equal(person.loadHours, 4);
  assert.equal(person.remainingHours, 4);
  assert.equal(person.missingEffortCount, 1);
  assert.equal(person.noDueCount, 1);
  assert.deepEqual(person.tasks.map((t) => t.id), ['child', 'unknown']);
});

test('workload: archived work is historical only, and reassignment does not hide past worklogs', () => {
  const tasks = [task('old', '2026-11-27', { assignee: 'other' }), task('next', '2026-12-11')];
  const logs = [{ task: 'old', user: 'nhu', workDate: new Date('2026-11-25'), hours: 3 }, { task: 'private', user: 'nhu', workDate: new Date('2026-11-25'), hours: 99 }];
  const archived = [{ ...projects[0], status: 'archived' }];
  const past = calculate('2026-11-23', tasks, { logs, projects: archived }).people[0];
  assert.equal(past.loggedHours, 3);
  assert.equal(past.tasks.length, 1);
  assert.equal(past.tasks[0].countedInLoad, true);
  assert.equal(past.tasks[0].remainingHours, null);
  assert.equal(calculate('2026-12-07', tasks, { projects: archived }).people[0].loadHours, 0);
  assert.equal(calculate('2026-11-23', [task('historical', '2026-11-27')], { projects: archived }).people[0].loadHours, 0);
});

test('workload: a 20-hour two-week plan allocates 10 hours to each week rather than all to its deadline', () => {
  const tasks = [task('two-weeks', '2026-12-18', { plannedStartDate: deadline('2026-12-07'), remainingHours: 20 })];
  assert.equal(calculate('2026-12-07', tasks).people[0].loadHours, 10);
  assert.equal(calculate('2026-12-14', tasks).people[0].loadHours, 10);
  assert.equal(calculate('2026-12-21', tasks).people[0].loadHours, 0);
});

test('workload: only remaining weekdays get remaining effort; logged work is counted once in current forecast', () => {
  const tasks = [task('running', '2026-12-11', { plannedStartDate: deadline('2026-11-30'), remainingHours: 40 })];
  const logs = [{ task: 'running', user: 'nhu', workDate: new Date('2026-11-30'), hours: 4 }];
  const current = calculate('2026-11-30', tasks, { logs }).people[0];
  assert.equal(current.remainingHours, 15); // Wed–Fri: 3 / 8 business days.
  assert.equal(current.loadHours, 19);
  assert.equal(current.tasks[0].loadHours, 19);
  assert.equal(calculate('2026-12-07', tasks, { logs }).people[0].remainingHours, 25);
});

test('workload: fractional allocations conserve total hours and weekend-only plans are not lost', () => {
  const tasks = [task('fraction', '2026-12-18', { plannedStartDate: deadline('2026-12-04'), remainingHours: 1 })];
  const hours = ['2026-11-30', '2026-12-07', '2026-12-14'].map((week) => calculate(week, tasks).people[0].loadHours);
  assert.equal(Math.round(hours.reduce((a, b) => a + b, 0) * 100), 100);
  const weekend = [task('weekend', '2026-12-13', { plannedStartDate: deadline('2026-12-12'), remainingHours: 2 })];
  assert.equal(calculate('2026-12-07', weekend).people[0].loadHours, 2);
});

test('workload: missing start dates are explicit fallback warnings, not invented multiweek plans', () => {
  const tasks = [task('no-start', '2026-12-18')];
  assert.equal(calculate('2026-12-07', tasks).people[0].loadHours, 0);
  assert.equal(calculate('2026-12-14', tasks).people[0].loadHours, 8);
  assert.equal(calculate('2026-12-14', tasks).people[0].noStartCount, 1);
});

test('workload: a small overload must not round down to a displayed 100 percent', () => {
  const person = calculate('2026-12-07', [task('slightly-over', '2026-12-11', { remainingHours: 20.01 })]).people[0];
  assert.equal(person.loadPct, 100.05);
  assert.equal(person.overloaded, true);
});

test('workload: overlapping leave days reduce default capacity once; weekend leave is ignored; net overrides are preserved', () => {
  const tasks = [task('next', '2026-12-11')];
  const absence = (from, to) => ({ affectedUser: 'nhu', startDate: new Date(from), endDate: new Date(to), status: 'open' });
  const absences = [absence('2026-12-07', '2026-12-08'), absence('2026-12-08', '2026-12-08'), absence('2026-12-12', '2026-12-13')];
  const person = calculate('2026-12-07', tasks, { absences }).people[0];
  assert.equal(person.absenceDays, 2);
  assert.equal(person.absenceHours, 8);
  assert.equal(person.available, 12);
  const capacities = [{ user: 'nhu', weekStart: new Date('2026-12-07'), hours: 10, version: 1 }];
  const overridden = calculate('2026-12-07', tasks, { absences, capacities }).people[0];
  assert.equal(overridden.available, 10);
  assert.equal(overridden.absenceHours, 0);
  const full = calculate('2026-12-07', tasks, { absences: [absence('2026-12-07', '2026-12-11')] }).people[0];
  assert.equal(full.available, 0);
  assert.equal(full.loadPct, null);
  assert.equal(full.overloaded, true);
});

test('workload: editing current plans/default capacity cannot rewrite actual hours in the past', () => {
  const logs = [{ task: 'past', user: 'nhu', workDate: new Date('2026-11-25'), hours: 3 }];
  const before = calculate('2026-11-23', [task('past', '2026-11-27')], { logs }).people[0];
  const after = calculate('2026-11-23', [task('past', '2027-03-15', { remainingHours: 500, estimateHours: 900 })], { logs, members: [{ ...members[0], weeklyHours: 60 }] }).people[0];
  assert.equal(before.loadHours, 3);
  assert.equal(after.loadHours, 3);
  assert.equal(after.available, null);
  assert.equal(after.loadPct, null);
});
