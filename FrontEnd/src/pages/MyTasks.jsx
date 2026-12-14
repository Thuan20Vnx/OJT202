import { t as tr, useI18n } from '../lib/i18n.js';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Avatar, Confirm, Empty, ErrorBox, Icon, PageHeader, PageLoader, Pagination, PriorityChip, Select, StatCard, StatusChip } from '../components/ui.jsx';
import { api, qs } from '../lib/api.js';
import { useApp, useLoad, useToast } from '../lib/app.jsx';
import { PROJECT_COLOR, STATUS, STATUS_ORDER, dueInfo, sod } from '../lib/format.js';
import { useDebouncedValue, useSocketEvent } from '../lib/hooks.js';
import { dates, timeZone } from '../lib/dates.js';
import { taskActions } from '../lib/task-actions.js';
import { unfinishedText, unfinishedWork } from '../lib/task-done.js';

const DEFAULT = { assignee: 'me', status: '', priority: '', due: '', project: '', search: '' };

function group(task) {
  if (task.status === 'done') return tr('Đã hoàn thành');
  if (!task.dueDate) return tr("Không có hạn");
  const days = Math.round((sod(task.dueDate) - sod()) / 86400000);
  if (task.status !== 'done' && new Date(task.dueDate).getTime() < Date.now()) return tr("Quá hạn");
  if (days === 0) return tr("Hôm nay");
  if (days >= 0 && new Date(task.dueDate) < dates.weekRange(new Date(), timeZone()).end) return tr("Tuần này");
  return tr("Sau này");
}
const getGroups = () => [tr("Quá hạn"), tr("Hôm nay"), tr("Tuần này"), tr("Sau này"), tr("Không có hạn"), tr('Đã hoàn thành')];

export default function MyTasks() {
  const { wsId } = useApp();
  return <MyTasksPage key={wsId} />;
}

function MyTasksPage() {
  useI18n();
  const { wsId, me, projects, setProjectId } = useApp();
  const toast = useToast();
  const navigate = useNavigate();
  const [f, setF] = useState(DEFAULT);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [doneAsk, setDoneAsk] = useState(null);
  const [collapsed, setCollapsed] = useState({});
  const search = useDebouncedValue(f.search);
  const pending = useRef(new Set());
  const [busyIds, setBusyIds] = useState(new Set());
  const query = { ...f, search };
  const { data, error, loading, reload } = useLoad(
    () => api.get(`/workspaces/${wsId}/my-tasks${qs({ ...query, includeDone: f.status.includes('done') ? 'true' : '', page, limit })}`),
    [wsId, JSON.stringify(query), page, limit],
  );
  useSocketEvent('task:changed', () => reload(), [reload]);

  const set = (k, v) => {
    setF((s) => ({ ...s, [k]: v }));
    setPage(1);
  };
  const active = Object.entries(f).filter(([k, v]) => v && !(k === 'assignee' && v === 'me'));
  const hour = new Date().getHours();
  const greet = hour < 11 ? tr("Chào buổi sáng") : hour < 14 ? tr("Chào buổi trưa") : hour < 18 ? tr("Chào buổi chiều") : tr("Chào buổi tối");

  const toggleDone = (t) => setStatus(t, taskActions(t).nextStatus);
  const setStatus = async (t, status, confirmed = false) => {
    if (!status || pending.current.has(t._id)) return;
    if (status === 'done' && t.status !== 'done' && !confirmed && !t.isBlocked && unfinishedWork(t).any) { setDoneAsk({ task: t, run: () => setStatus(t, status, true) }); return; }
    pending.current.add(t._id);
    setBusyIds(new Set(pending.current));
    try {
      await api.patch(`/tasks/${t._id}`, { status, version: t.version });
      reload();
    } catch (e) {
      toast(e.message, 'error');
      reload();
    } finally {
      pending.current.delete(t._id);
      setBusyIds(new Set(pending.current));
    }
  };

  const items = data?.items || [];
  const s = data?.summary || {};
  const byGroup = getGroups().map((g) => ({ g, items: items.filter((t) => group(t) === g) })).filter((x) => x.items.length);

  return (
    <div className="mx-auto max-w-7xl p-6">
      <PageHeader
        title={`${greet}, ${me?.name || ''} 👋`}
        subtitle={
          <>{tr("Bạn có ")}<b className="text-blue-700">{data ? s.actionable ?? 0 : '–'}{tr(" việc")}</b>{tr(" cần xử lý hôm nay.")}</>
        }
        actions={
          <div className="flex rounded-lg border border-slate-200 bg-white p-0.5">
            <span className="flex items-center gap-1.5 rounded-md bg-blue-50 px-2.5 py-1 text-label-md font-semibold text-blue-700">
              <Icon name="format_list_bulleted" size={16} />{tr(" Danh sách")}</span>
            <button onClick={() => navigate('/board')} className="flex items-center gap-1.5 px-2.5 py-1 text-label-md text-slate-500 hover:text-slate-800">
              <Icon name="view_kanban" size={16} />{tr(" Bảng")}</button>
          </div>
        }
      />
      <div className="mb-5 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label={tr("Hôm nay")}
          value={s.today ?? '–'}
          sub={tr("Việc đến hạn trong ngày")}
          icon="today"
          tone="blue"
          active={f.due === 'today'}
          onClick={() => set('due', f.due === 'today' ? '' : 'today')}
        />
        <StatCard
          label={tr("Quá hạn")}
          value={s.overdue ?? '–'}
          sub={tr("Cần xử lý ngay")}
          icon="error"
          tone="red"
          active={f.due === 'overdue'}
          onClick={() => set('due', f.due === 'overdue' ? '' : 'overdue')}
        />
        <StatCard
          label={tr("Sắp đến hạn")}
          value={s.upcoming ?? '–'}
          sub={tr("Từ nay đến cuối tuần")}
          icon="schedule"
          tone="amber"
          active={f.due === 'week'}
          onClick={() => set('due', f.due === 'week' ? '' : 'week')}
        />
        <StatCard
          label={tr("Hoàn thành")}
          value={s.doneWeek ?? '–'}
          sub={tr("Trong 7 ngày qua")}
          icon="task_alt"
          tone="green"
          active={f.status === 'done'}
          onClick={() => set('status', f.status === 'done' ? '' : 'done')}
        />
      </div>

      <div className="card mb-4 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Icon name="search" size={16} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input aria-label={tr("Tìm công việc")} className="input h-9 pl-8 text-body-sm" placeholder={tr("Tìm theo tên, mã hoặc mô tả công việc")} value={f.search} onChange={(e) => set('search', e.target.value)} />
          </div>
          <Select aria-label={tr("Người nhận")} className="input h-9 w-auto text-body-sm" value={f.assignee} onChange={(e) => set('assignee', e.target.value)}>
            <option value="me">{tr("Giao cho: Tôi")}</option>
            <option value="all">{tr("Giao cho: Tất cả")}</option>
            <option value="unassigned">{tr("Chưa giao")}</option>
          </Select>
          <Select aria-label={tr("Trạng thái")} className="input h-9 w-auto text-body-sm" value={f.status} onChange={(e) => set('status', e.target.value)}>
            <option value="">{tr("Trạng thái: Chưa xong")}</option>
            {STATUS_ORDER.map((st) => (
              <option key={st} value={st}>
                {STATUS[st].label}
              </option>
            ))}
          </Select>
          <Select aria-label={tr("Ưu tiên")} className="input h-9 w-auto text-body-sm" value={f.priority} onChange={(e) => set('priority', e.target.value)}>
            <option value="">{tr("Ưu tiên: Tất cả")}</option>
            <option value="high">{tr("Cao")}</option>
            <option value="medium">{tr("Trung bình")}</option>
            <option value="low">{tr("Thấp")}</option>
          </Select>
          <Select aria-label={tr("Hạn chót")} className="input h-9 w-auto text-body-sm" value={f.due} onChange={(e) => set('due', e.target.value)}>
            <option value="">{tr("Hạn chót: Tất cả")}</option>
            <option value="today">{tr("Hôm nay")}</option>
            <option value="week">{tr("Tuần này")}</option>
            <option value="overdue">{tr("Quá hạn")}</option>
            <option value="none">{tr("Không có hạn")}</option>
          </Select>
          <Select aria-label={tr("Dự án")} className="input h-9 w-auto text-body-sm" value={f.project} onChange={(e) => set('project', e.target.value)}>
            <option value="">{tr("Dự án: Tất cả")}</option>
            {projects.map((p) => (
              <option key={p._id} value={p._id}>
                {p.name}
              </option>
            ))}
          </Select>
        </div>
        {active.length > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-label-md font-normal text-slate-500">{tr("Đang áp dụng:")}{active.map(([k, v]) => (
              <span key={k} className="chip border-blue-200 bg-blue-50 text-blue-700">
                {{ assignee: tr("Người nhận"), status: tr("Trạng thái"), priority: tr("Ưu tiên"), due: tr("Hạn"), project: tr("Dự án"), search: tr("Tìm") }[k]}:{' '}
                {k === 'project' ? projects.find((p) => p._id === v)?.name : k === 'status' ? STATUS[v]?.label : k === 'search' ? v : ({ all: tr("Tất cả"), unassigned: tr("Chưa giao"), high: tr("Cao"), medium: tr("Trung bình"), low: tr("Thấp"), today: tr("Hôm nay"), week: tr("Tuần này"), overdue: tr("Quá hạn"), none: tr("Không có hạn") }[v] || v)}
                <button aria-label={tr("Bỏ bộ lọc {0}", [{ assignee: tr("Người nhận"), status: tr("Trạng thái"), priority: tr("Ưu tiên"), due: tr("Hạn chót"), project: tr("Dự án"), search: tr("Tìm công việc") }[k]])} onClick={() => set(k, k === 'assignee' ? 'me' : '')}>
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
            <button className="ml-1 font-semibold text-blue-600 hover:underline" onClick={() => (setF(DEFAULT), setPage(1))}>{tr("Đặt lại bộ lọc")}</button>
          </div>
        )}
      </div>

      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? (
        <PageLoader />
      ) : !items.length && !error ? (
        <div className="card">
          {JSON.stringify(f) === JSON.stringify(DEFAULT) ? (
            <Empty
              icon="assignment_ind"
              title={tr("Bạn chưa có công việc nào cần làm")}
              action={<button className="btn-outline" onClick={() => navigate('/board')}>{tr("Xem Bảng công việc")}</button>}
            >{tr("Khi PM giao việc cho bạn, việc sẽ hiện ở đây. Trong lúc chờ, xem Bảng công việc để nắm dự án.")}</Empty>
          ) : (
          <Empty
            icon="filter_alt_off"
            title={tr("Không có công việc nào khớp bộ lọc")}
            action={
              <button className="btn-outline" onClick={() => { setF(DEFAULT); setPage(1); }}>{tr("Đặt lại bộ lọc")}</button>
            }
          >{tr("Thử bỏ bớt điều kiện lọc hoặc chọn “Giao cho: Tất cả”.")}</Empty>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {byGroup.map(({ g, items: list }) => (
            <div key={g} className="card overflow-hidden">
              <button
                aria-expanded={!collapsed[g]}
                onClick={() => setCollapsed((c) => ({ ...c, [g]: !c[g] }))}
                className="flex w-full items-center gap-2 border-b border-slate-100 bg-slate-50/60 px-4 py-2.5 text-left"
              >
                <Icon name={collapsed[g] ? 'chevron_right' : 'expand_more'} size={18} className="text-slate-400" />
                <span className={`text-label-lg font-semibold ${g === tr("Quá hạn") ? 'text-rose-600' : 'text-slate-800'}`}>{g}</span>
                <span className="rounded-full bg-slate-200 px-2 text-label-sm text-slate-600">{list.length}</span>
              </button>
              {!collapsed[g] && (
                <div className="divide-y divide-slate-100">
                  {list.map((t) => {
                    const actions = taskActions(t);
                    const due = dueInfo(t.dueDate, t.status);
                    const blocked = (t.blockedBy || []).some((b) => b && b.status !== 'done');
                    return (
                      <div key={t._id} className="group flex flex-wrap items-center gap-2 px-3 py-2.5 hover:bg-slate-50 sm:flex-nowrap sm:gap-3 sm:px-4">
                        <input type="checkbox" aria-label={`${actions.label} ${t.key}`} title={actions.label} className="form-checkbox h-4 w-4 rounded text-blue-600" checked={t.status === 'done'} disabled={!actions.nextStatus || busyIds.has(t._id)} onChange={() => toggleDone(t)} />
                        <span className="w-16 shrink-0 font-mono text-label-md text-slate-500">{t.key}</span>
                        <button
                          className="order-first w-full min-w-0 truncate text-left text-body-md text-slate-900 hover:text-blue-700 sm:order-none sm:w-auto sm:flex-1"
                          onClick={() => {
                            setProjectId(t.project._id);
                            navigate({ search: `?task=${t._id}` });
                          }}
                          title={t.title}
                        >
                          {t.title}
                        </button>
                        {blocked && (
                          <span className="chip border-rose-200 bg-rose-50 text-rose-700">
                            <Icon name="block" size={12} />{tr(" Đang bị chặn")}</span>
                        )}
                        <span className="flex min-w-0 max-w-[9rem] items-center gap-1.5 whitespace-nowrap text-label-md text-slate-600 lg:max-w-none">
                          <span className={`h-2 w-2 rounded-full ${PROJECT_COLOR[t.project?.color]}`} />
                          <span className="truncate">{t.project?.name}</span>
                        </span>
                        <span className="hidden md:inline-flex">
                          <StatusChip status={t.status} />
                        </span>
                        <PriorityChip priority={t.priority} />
                        <span
                          className={`whitespace-nowrap text-right text-label-md sm:w-28 ${due?.tone === 'danger' ? 'font-semibold text-rose-600' : 'text-slate-500'}`}
                        >
                          {due ? due.text : tr("Không có hạn")}
                        </span>
                        <span className="hidden w-12 text-label-md font-normal text-slate-500 xl:block">{t.subtasks.total ? `${t.subtasks.done}/${t.subtasks.total}` : ''}</span>
                        <span className="hidden w-8 items-center gap-0.5 text-label-md font-normal text-slate-400 xl:flex">
                          {t.commentCount > 0 && (
                            <>
                              <Icon name="chat_bubble_outline" size={14} />
                              {t.commentCount}
                            </>
                          )}
                        </span>
                        <Avatar user={t.assignee} size={24} />
                        {t.permissions?.canUpdateProgress && (
                          <Select aria-label={`${tr("Đổi trạng thái nhanh")} ${t.key}`} disabled={busyIds.has(t._id)} className="input h-7 w-28 shrink-0 py-0 text-label-md" value={t.status} onChange={(e) => setStatus(t, e.target.value)} title={tr("Đổi trạng thái nhanh")}>
                            {(t.permissions.allowedStatuses || []).map((st) => (
                              <option key={st} value={st}>
                                {STATUS[st].label}
                              </option>
                            ))}
                          </Select>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
          <div className="card">
            <Pagination page={page} total={data?.total || 0} limit={limit} onPage={setPage} onLimit={(n) => (setLimit(n), setPage(1))} />
          </div>
        </div>
      )}
      <Confirm
        open={!!doneAsk}
        title={tr("Vẫn chuyển sang Hoàn thành?")}
        confirmText={tr("Vẫn hoàn thành")}
        onClose={() => setDoneAsk(null)}
        onConfirm={() => { const a = doneAsk; setDoneAsk(null); a.run(); }}
      >
        <p>{doneAsk && tr("{0} còn {1}.", [doneAsk.task.key, unfinishedText(unfinishedWork(doneAsk.task))])}</p>
      </Confirm>
    </div>
  );
}
