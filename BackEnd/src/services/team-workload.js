import { addDays, dateKey } from '../utils/dates.js';
import { capacityWeek, currentCapacityWeek, effectiveCapacity } from './capacity.js';

const DAY = 86400000;
const round = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const dayNumber = (key) => Date.parse(key) / DAY;
const weekday = (day) => new Date(day * DAY).getUTCDay();

// Inclusive business-day count, O(1) even for long plans. Calendar keys prevent timezone drift.
function businessDays(from, to) {
  if (to < from) return 0;
  const length = to - from + 1;
  let result = Math.floor(length / 7) * 5;
  for (let i = 0; i < length % 7; i++) {
    const d = weekday(from + i);
    if (d !== 0 && d !== 6) result++;
  }
  return result;
}

// Cumulative rounding conserves total hours when a plan crosses multiple weeks.
function portion(hours, from, to, weekStart) {
  if (hours == null) return null;
  const days = businessDays(from, to);
  if (!days) return to >= weekStart && to < weekStart + 7 ? hours : 0;
  const before = businessDays(from, Math.min(to, weekStart - 1));
  const through = businessDays(from, Math.min(to, weekStart + 6));
  return round(round(hours * through / days) - round(hours * before / days));
}

/** Mon–Fri forecast, not an immutable historical plan.
 * Past weeks show dated worklogs only. Current load includes logged + scheduled remaining effort.
 * Weekly capacity is an explicit NET override; absences reduce only the default baseline.
 */
export function teamWorkload({ week, tasks, projects, members, capacities, logs, absences = [], now = new Date() }) {
  const weekStart = capacityWeek(week);
  const startDay = dayNumber(week);
  const logEnd = new Date(weekStart.getTime() + 7 * DAY);
  const today = dayNumber(dateKey(now));
  const currentWeek = currentCapacityWeek(now);
  const period = week < currentWeek ? 'past' : week > currentWeek ? 'future' : 'current';
  const historical = period === 'past';
  const loadBasis = historical ? 'logged' : period === 'current' ? 'forecast' : 'remaining';
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const readableTasks = tasks.filter((t) => projectById.has(t.project) && !t.deletedAt);
  const readableIds = new Set(readableTasks.map((t) => t.id));
  const parents = new Set(readableTasks.map((t) => t.parent).filter(Boolean));
  const weekLogs = logs.filter((l) => l.workDate >= weekStart && l.workDate < logEnd);
  const openLeaf = (t) => !parents.has(t.id) && t.status !== 'done' && projectById.get(t.project).status === 'active';
  const range = (t) => {
    if (!t.dueDate) return null;
    const due = dayNumber(dateKey(t.dueDate));
    if (due < today) return { from: today, to: today };
    return { from: Math.max(today, t.plannedStartDate ? dayNumber(dateKey(t.plannedStartDate)) : due), to: due };
  };
  const eligible = (t) => {
    if (historical || !openLeaf(t)) return false;
    const r = range(t);
    return r && (businessDays(r.from, r.to)
      ? businessDays(Math.max(r.from, startDay), Math.min(r.to, startDay + 6)) > 0
      : r.to >= startDay && r.to < startDay + 7);
  };

  const people = members.map((m) => {
    const assigned = readableTasks.filter((t) => t.contributors.length ? t.contributors.some((c) => c.user === m.user) : t.assignee === m.user);
    const assignedIds = new Set(assigned.map((t) => t.id));
    const contribution = (t) => t.contributors.find((c) => c.user === m.user);
    const remaining = (t) => t.status === 'done' ? 0 : t.contributors.length
      ? contribution(t)?.remainingHours ?? null
      : t.remainingHours ?? (t.estimateHours == null ? null : Math.max(0, t.estimateHours - t.spentHours));
    const allocation = (t) => { const r = range(t); return portion(remaining(t), r.from, r.to, startDay); };
    const scheduled = assigned.filter(eligible);
    const scheduledIds = new Set(scheduled.map((t) => t.id));
    const personLogs = weekLogs.filter((l) => l.user === m.user && readableIds.has(l.task));
    const loggedByTask = new Map();
    for (const log of personLogs) loggedByTask.set(log.task, (loggedByTask.get(log.task) || 0) + log.hours);
    const visible = readableTasks.filter((t) => scheduledIds.has(t.id) || loggedByTask.has(t.id));
    const loggedHours = round(personLogs.reduce((sum, l) => sum + l.hours, 0));
    const remainingHours = round(scheduled.reduce((sum, t) => sum + (allocation(t) ?? 0), 0));
    const loadHours = round(remainingHours + (period !== 'future' ? loggedHours : 0));
    const capacity = capacities.find((c) => c.user === m.user && c.weekStart.getTime() === weekStart.getTime());
    const resolved = effectiveCapacity(capacity?.hours, m.weeklyHours);
    const personAbsences = absences.filter((a) => a.affectedUser === m.user);
    const absentDays = new Set();
    for (const absence of personAbsences) {
      if (!absence.startDate || !absence.endDate || absence.status === 'resolved') continue;
      const from = dayNumber(new Date(absence.startDate).toISOString().slice(0, 10));
      const to = dayNumber(new Date(absence.endDate).toISOString().slice(0, 10));
      for (let day = startDay; day < startDay + 5; day++) if (day >= from && day <= to) absentDays.add(day);
    }
    const absenceHours = !historical && resolved.capacitySource === 'default' && resolved.available != null
      ? round(resolved.available * absentDays.size / 5) : 0;
    // Never compare historical work against today's mutable default capacity/absence schedule.
    const available = historical ? null : resolved.available == null ? null : round(Math.max(0, resolved.available - absenceHours));
    return {
      user: m.userRef, ...resolved, available,
      baseAvailable: resolved.available,
      absenceDays: absentDays.size, absenceHours, absences: personAbsences,
      capacityVersion: capacity?.version ?? 0,
      loadHours, remainingHours,
      carriedOverHours: period === 'current' ? round(scheduled.filter((t) => dateKey(t.dueDate) < week).reduce((sum, t) => sum + (allocation(t) ?? 0), 0)) : 0,
      missingEffortCount: scheduled.filter((t) => remaining(t) == null).length,
      noStartCount: historical ? 0 : assigned.filter((t) => openLeaf(t) && t.dueDate && !t.plannedStartDate).length,
      // Keep the percentage consistent with the strict overload boundary (e.g. 20.01 / 20).
      loadPct: available == null ? null : available > 0 ? round(loadHours / available * 100) : loadHours > 0 ? null : 0,
      overloaded: available != null && loadHours > available,
      loggedHours, logCount: personLogs.length,
      noDueCount: historical ? 0 : assigned.filter((t) => openLeaf(t) && !t.dueDate).length,
      roleByProject: projects.filter((p) => p.memberships.some((r) => r.user === m.user)).map((p) => ({ id: p.id, name: p.name, role: p.memberships.find((r) => r.user === m.user).role })),
      tasks: visible.map((t) => {
        const allocatedHours = scheduledIds.has(t.id) ? allocation(t) : 0;
        const logged = round(loggedByTask.get(t.id) || 0);
        return {
          id: t.id, key: t.key, title: t.title, project: t.project, projectName: projectById.get(t.project).name,
          status: t.status, priority: t.priority, workType: t.workType, progressPct: t.progressPct,
          plannedStartDate: t.plannedStartDate, dueDate: t.dueDate, actualStartDate: t.actualStartDate, actualEndDate: t.actualEndDate,
          remainingHours: assignedIds.has(t.id) ? remaining(t) : null, allocatedHours,
          countedInLoad: scheduledIds.has(t.id) || (period !== 'future' && loggedByTask.has(t.id)),
          loadHours: allocatedHours == null ? null : round(allocatedHours + (period !== 'future' ? logged : 0)),
          loggedHours: logged,
          carriedOver: period === 'current' && scheduledIds.has(t.id) && dateKey(t.dueDate) < week,
        };
      }),
    };
  });
  return { week, weekEnd: dateKey(addDays(week, 6)), currentWeek, period, loadBasis, allocationPolicy: 'business-days', people };
}
