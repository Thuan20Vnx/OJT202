import { addDays, dateKey, parseDate } from '../utils/dates.js';
import { capacityWeek, currentCapacityWeek, effectiveCapacity } from './capacity.js';

/** Group effort by deadline week. Only the current week inherits unfinished overdue work.
 * Past weeks show the estimates currently stored, not a reconstructed historical balance.
 * DATE worklogs/capacities use UTC calendar keys; task deadlines use the team's calendar.
 */
export function teamWorkload({ week, tasks, projects, members, capacities, logs, now = new Date() }) {
  const weekStart = capacityWeek(week);
  const start = parseDate(week);
  const end = addDays(start, 7);
  const logEnd = new Date(weekStart.getTime() + 7 * 86400000);
  const currentWeek = currentCapacityWeek(now);
  const period = week < currentWeek ? 'past' : week > currentWeek ? 'future' : 'current';
  const loadBasis = period === 'past' ? 'planned' : 'remaining';
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const readableTasks = tasks.filter((t) => projectById.has(t.project) && !t.deletedAt);
  const readableIds = new Set(readableTasks.map((t) => t.id));
  const parents = new Set(readableTasks.map((t) => t.parent).filter(Boolean));
  const weekLogs = logs.filter((l) => l.workDate >= weekStart && l.workDate < logEnd);
  const isInWeek = (t) => t.dueDate && t.dueDate >= start && t.dueDate < end;
  const isEligible = (t) => {
    if (parents.has(t.id)) return false;
    if (period === 'past') return isInWeek(t);
    if (t.status === 'done' || projectById.get(t.project).status !== 'active') return false;
    if (t.plannedStartDate && t.plannedStartDate >= end) return false;
    return isInWeek(t) || (period === 'current' && t.dueDate && t.dueDate < start);
  };
  const round = (n) => Math.round(n * 100) / 100;

  const people = members.map((m) => {
    const assigned = readableTasks.filter((t) => t.contributors.length ? t.contributors.some((c) => c.user === m.user) : t.assignee === m.user);
    const assignedIds = new Set(assigned.map((t) => t.id));
    const contribution = (t) => t.contributors.find((c) => c.user === m.user);
    const remaining = (t) => t.status === 'done' ? 0 : t.contributors.length
      ? contribution(t)?.remainingHours ?? null
      : t.remainingHours ?? (t.estimateHours == null ? null : Math.max(0, t.estimateHours - t.spentHours));
    const planned = (t) => t.contributors.length ? contribution(t)?.plannedHours ?? null : t.estimateHours;
    const effort = loadBasis === 'planned' ? planned : remaining;
    const scheduled = assigned.filter(isEligible);
    const scheduledIds = new Set(scheduled.map((t) => t.id));
    const personLogs = weekLogs.filter((l) => l.user === m.user && readableIds.has(l.task));
    const loggedByTask = new Map();
    for (const log of personLogs) loggedByTask.set(log.task, (loggedByTask.get(log.task) || 0) + log.hours);
    // Show only tasks counted this week or with this person's worklogs in this week.
    // A worklog remains visible even if the task has since been reassigned.
    const visible = readableTasks.filter((t) => scheduledIds.has(t.id) || loggedByTask.has(t.id));
    const loadHours = round(scheduled.reduce((sum, t) => sum + (effort(t) ?? 0), 0));
    const capacity = capacities.find((c) => c.user === m.user && c.weekStart.getTime() === weekStart.getTime());
    const resolved = effectiveCapacity(capacity?.hours, m.weeklyHours);
    const { available } = resolved;
    return {
      user: m.userRef,
      ...resolved,
      capacityVersion: capacity?.version ?? 0,
      loadHours,
      plannedHours: round(scheduled.reduce((sum, t) => sum + (planned(t) ?? 0), 0)),
      remainingHours: round(scheduled.reduce((sum, t) => sum + (remaining(t) ?? 0), 0)),
      carriedOverHours: period === 'current' ? round(scheduled.filter((t) => t.dueDate < start).reduce((sum, t) => sum + (remaining(t) ?? 0), 0)) : 0,
      missingEffortCount: scheduled.filter((t) => effort(t) == null).length,
      loadPct: available == null ? null : available > 0 ? Math.round(loadHours / available * 100) : loadHours > 0 ? null : 0,
      overloaded: available != null && loadHours > available,
      loggedHours: round(personLogs.reduce((sum, l) => sum + l.hours, 0)),
      logCount: personLogs.length,
      noDueCount: assigned.filter((t) => t.status !== 'done' && !t.dueDate && !parents.has(t.id) && projectById.get(t.project).status === 'active').length,
      roleByProject: projects.filter((p) => p.memberships.some((r) => r.user === m.user)).map((p) => ({ id: p.id, name: p.name, role: p.memberships.find((r) => r.user === m.user).role })),
      tasks: visible.map((t) => ({
        id: t.id, key: t.key, title: t.title, project: t.project, projectName: projectById.get(t.project).name,
        status: t.status, priority: t.priority, workType: t.workType, progressPct: t.progressPct,
        plannedStartDate: t.plannedStartDate, dueDate: t.dueDate, actualStartDate: t.actualStartDate, actualEndDate: t.actualEndDate,
        remainingHours: assignedIds.has(t.id) ? remaining(t) : null,
        countedInLoad: scheduledIds.has(t.id),
        loadHours: scheduledIds.has(t.id) ? effort(t) : null,
        loggedHours: round(loggedByTask.get(t.id) || 0),
        carriedOver: period === 'current' && scheduledIds.has(t.id) && t.dueDate < start,
      })),
    };
  });
  return { week, weekEnd: dateKey(addDays(start, 6)), currentWeek, period, loadBasis, people };
}
