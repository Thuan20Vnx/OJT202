import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api.js';
import { useApp, useLoad } from '../lib/app.jsx';
import { useSocketEvent } from '../lib/hooks.js';
import { dates } from '../lib/dates.js';
import { hoursText, WORK_TYPES } from '../lib/delivery.js';
import { Avatar, Empty, ErrorBox, Icon, PageHeader, PageLoader, Pagination, Progress, StatCard, StatusChip } from '../components/ui.jsx';
import ScheduleComparison from '../components/ScheduleComparison.jsx';
import CapacityEditor from '../components/CapacityEditor.jsx';
import { t as tr, useI18n } from '../lib/i18n.js';

export default function TeamWorkload() {
  useI18n();
  const { wsId, setProjectId } = useApp();
  const navigate = useNavigate();
  const [week, setWeek] = useState('');
  const [selected, setSelected] = useState('');
  const [page, setPage] = useState(1);
  const { data, loading, error, reload } = useLoad(() => wsId ? api.get(`/workspaces/${wsId}/team-workload${week ? `?week=${week}` : ''}`) : Promise.resolve(null), [wsId, week]);
  useSocketEvent('task:changed', reload, [reload]);
  useSocketEvent('board:refresh', reload, [reload]);
  const person = data?.people.find((p) => p.user._id === selected) || data?.people[0];
  const historical = data?.period === 'past';
  const current = data?.period === 'current';
  const periodLabel = data?.period === 'past' ? tr('Tuần đã qua') : data?.period === 'future' ? tr('Tuần tương lai') : tr('Tuần hiện tại');
  const dayText = (value) => value?.split('-').reverse().join('/');
  const moveWeek = (offset) => {
    const base = week || data?.week || dates.dateKey(dates.weekRange().start);
    setWeek(dates.dateKey(dates.addDays(base, offset * 7)));
    setPage(1);
  };
  const countedTasks = new Set(data?.people.flatMap((p) => p.tasks.filter((t) => t.countedInLoad).map((t) => t._id)) || []).size;
  const overloadedCount = data?.people.filter((p) => p.overloaded).length ?? 0;
  const totalLogged = data?.people.reduce((sum, p) => sum + p.loggedHours, 0) ?? 0;
  return <div className="space-y-5 p-4 lg:p-6">
    <PageHeader title={tr("Tải công việc thành viên")} subtitle={tr('Dự báo công sức theo tuần thực hiện, đối chiếu với thời gian khả dụng và lịch nghỉ.')} actions={<button className="btn-outline" onClick={reload} disabled={loading}><Icon name="refresh" size={16} />{tr('Tải lại')}</button>} />
    <div className="flex flex-wrap items-end gap-3">
      <button className="btn-outline" aria-label={tr('Xem tuần trước')} onClick={() => moveWeek(-1)}><Icon name="chevron_left" size={18} />{tr('Tuần trước')}</button>
      <label className="block max-w-xs text-body-sm">{tr("Tuần bắt đầu (thứ Hai)")}<input aria-label={tr('Chọn tuần tải thành viên')} type="date" className="input mt-1" value={week || data?.week || ''} onChange={(e) => { setWeek(e.target.value ? dates.dateKey(dates.weekRange(e.target.value).start) : ''); setPage(1); }} /></label>
      <button className="btn-outline" aria-label={tr('Xem tuần sau')} onClick={() => moveWeek(1)}>{tr('Tuần sau')}<Icon name="chevron_right" size={18} /></button>
      <button className="btn-outline" onClick={() => { setWeek(''); setPage(1); }}>{tr('Tuần hiện tại')}</button>
    </div>
    {error ? <ErrorBox error={error} onRetry={reload} /> : loading && !data ? <PageLoader /> : data && <>
      <p className="text-body-sm font-semibold text-slate-700">{periodLabel} · {dayText(data.week)} – {dayText(data.weekEnd)} · {historical ? tr('Giờ thực tế đã ghi nhận') : current ? tr('Dự kiến cả tuần: đã ghi + còn lại được phân bổ') : tr('Giờ còn lại được phân bổ trong tuần')}</p>
      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label={historical ? tr('Công việc có nhật ký') : tr('Công việc được tính tải')} value={countedTasks} sub={tr('Một việc nhiều người chỉ đếm một lần')} icon="assignment" tone="blue" />
        <StatCard label={historical ? tr('Thành viên có nhật ký') : tr('Người quá tải')} value={historical ? data.people.filter((p) => p.logCount > 0).length : overloadedCount} sub={historical ? tr('Không suy diễn tải lịch sử từ kế hoạch hiện tại') : tr('So với khả dụng của tuần đã chọn')} icon="groups" tone={overloadedCount ? 'red' : 'green'} />
        <StatCard label={tr('Giờ nhật ký trong tuần')} value={hoursText(totalLogged)} sub={tr('Tổng giờ thực tế đã được ghi nhận')} icon="schedule" tone="purple" />
      </div>
      <p className="rounded-lg bg-amber-50 p-3 text-body-sm text-amber-900">{tr("Chỉ tổng hợp dự án bạn có quyền xem; không phải tổng tải toàn công ty nếu còn dự án ngoài quyền.")} {tr("Task chưa có hạn cần bổ sung kế hoạch trước khi đánh giá đủ tải.")}</p>
      <p className="rounded-lg bg-blue-50 p-3 text-body-sm text-blue-900">{historical
        ? tr('Tuần đã qua chỉ hiển thị nhật ký đúng ngày đã ghi. Không tính lại tải quá khứ từ hạn, ước lượng hay khả dụng hiện tại. Sửa nhật ký sẽ cập nhật số giờ thực tế tương ứng.')
        : data.period === 'future'
          ? tr('Chia đều giờ còn lại theo ngày làm việc thứ Hai–thứ Sáu, từ ngày bắt đầu kế hoạch (không trước hôm nay) đến hạn. Đây là dự báo, không phải lịch phân công từng ngày. Việc quá hạn cũ không lặp sang các tuần tương lai.')
          : tr('Dự kiến cả tuần = giờ nhật ký tuần này + giờ còn lại phân bổ cho tuần này. Phần còn lại chia theo ngày làm việc từ hôm nay đến hạn; việc quá hạn được đưa vào tuần hiện tại.')}</p>
      {!historical && <p className="text-body-sm text-slate-600">{tr('Lịch nghỉ cả ngày giảm khả dụng mặc định theo số ngày thứ Hai–thứ Sáu, không trừ trùng. Khả dụng riêng theo tuần là số giờ thực sự có thể làm sau nghỉ, nên không trừ thêm lần nữa.')}</p>}
      {!historical && <p className="text-body-sm text-slate-600">{tr('Lịch phân bổ chuẩn: thứ Hai–thứ Sáu. Việc chỉ nằm cuối tuần được giữ giờ ở tuần đến hạn; có thể chỉnh khả dụng riêng nếu làm cuối tuần.')}</p>}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{data.people.map((p) => <div key={p.user._id} className={`card p-4 ${person?.user._id === p.user._id ? 'ring-2 ring-blue-500' : ''}`}><button onClick={() => { setSelected(p.user._id); setPage(1); }} className="w-full text-left" aria-pressed={person?.user._id === p.user._id}>
        <div className="flex items-center gap-2"><Avatar user={p.user} size={32} /><span className="flex-1 font-semibold">{p.user.name}</span><strong className={`text-right tabular-nums ${p.overloaded ? 'text-rose-700' : 'text-blue-700'}`}>{historical ? tr('Nhật ký thực tế') : p.loadPct == null ? (p.missingCapacity ? tr('Chưa khai báo giờ khả dụng') : tr('Không có giờ khả dụng')) : `${p.loadPct}%`}</strong></div>
        <p className="mt-3 text-right text-body-sm tabular-nums">{historical ? tr('{0} h đã ghi nhận', [hoursText(p.loggedHours)]) : tr(current ? '{0} h dự kiến / {1} h khả dụng' : '{0} h còn lại / {1} h khả dụng', [hoursText(p.loadHours), p.available == null ? '—' : hoursText(p.available)])}</p>
        {!historical && <Progress value={p.missingCapacity ? 0 : p.loadPct ?? (p.overloaded ? 100 : 0)} className="mt-2" height="h-2" tone={p.overloaded ? 'bg-rose-500' : p.loadPct >= 80 ? 'bg-amber-500' : 'bg-blue-600'} />}
        {!historical && <p className="mt-1 text-right text-label-md text-slate-500">{p.capacitySource === 'week' ? tr('Khả dụng thực tế riêng của tuần, đã tính nghỉ') : p.capacitySource === 'default' ? tr('Dùng khả dụng mặc định của thành viên') : tr('Chưa khai báo giờ khả dụng')}</p>}
        {!historical && p.absenceHours > 0 && <p className="mt-1 text-body-sm text-amber-800">{tr('Khả dụng gốc {0} h, trừ {1} h cho {2} ngày nghỉ.', [hoursText(p.baseAvailable), hoursText(p.absenceHours), p.absenceDays])}</p>}
        {current && <p className="mt-1 text-body-sm text-slate-600">{tr('{0} h đã ghi + {1} h còn lại trong tuần', [hoursText(p.loggedHours), hoursText(p.remainingHours)])}</p>}
        <p className="mt-1 text-right text-label-md text-slate-500">{tr('{0} h đã ghi trong tuần đã chọn', [hoursText(p.loggedHours)])}</p>
        {historical && !p.logCount && <p className="mt-1 text-body-sm text-slate-500">{tr('Chưa có nhật ký trong tuần này; chưa xác nhận công sức thực tế.')}</p>}
        {p.carriedOverHours > 0 && <p className="mt-2 text-body-sm text-amber-800">{tr('Gồm {0} h tồn quá hạn từ tuần trước', [hoursText(p.carriedOverHours)])}</p>}
        {p.noDueCount > 0 && <p className="mt-2 text-body-sm text-amber-800">{tr('{0} việc chưa có hạn trong các dự án đang hoạt động, chưa xếp vào tuần nào.', [p.noDueCount])}</p>}
        {p.noStartCount > 0 && <p className="mt-2 text-body-sm text-amber-800">{tr('{0} việc thiếu ngày bắt đầu kế hoạch: tạm xếp vào ngày đến hạn, cần bổ sung để chia tải chính xác.', [p.noStartCount])}</p>}
        {p.absences?.map((a) => <p key={a._id || a.id} className="mt-2 rounded bg-amber-50 px-2 py-1 text-body-sm text-amber-900">{tr('Vắng')} {new Date(a.startDate).toLocaleDateString('vi-VN', { timeZone: 'UTC' })} – {new Date(a.endDate).toLocaleDateString('vi-VN', { timeZone: 'UTC' })}: {a.title}</p>)}
        {p.missingEffortCount > 0 && <p className="mt-2 text-body-sm text-amber-800">{tr("{0} việc chưa ước lượng; tải hiển thị mới là phần đã biết.", [p.missingEffortCount])}</p>}
      </button>{!historical && p.canEditCapacity && <CapacityEditor key={`${wsId}-${data.week}-${p.user._id}-${p.capacityVersion}`} workspaceId={wsId} member={{ ...p, weekStart: data.week }} onSaved={reload} />}</div>)}</div>
      {!person && <Empty title={tr("Chưa có thành viên trong các dự án bạn được xem")} />}
      {person && <section className="card space-y-4 p-4"><h2 className="font-semibold">{tr("Công việc của {0}", [person.user.name])}</h2><div className="flex flex-wrap gap-2">{person.roleByProject.map((p) => <span key={p._id || p.id} className="chip bg-slate-50">{p.name}: {({ pm: 'PM', member: tr('Thành viên'), viewer: tr('Chỉ xem') })[p.role] || p.role}</span>)}</div>
        <p className="text-body-sm text-slate-500">{tr('Chỉ liệt kê việc được tính tải hoặc có nhật ký của người này trong tuần đã chọn. Trạng thái và tiến độ là thông tin hiện tại.')}</p>
        {!person.tasks.length && <Empty title={tr('Không có công việc được tính tải hoặc nhật ký trong tuần đã chọn')} />}
        {person.tasks.slice((page - 1) * 20, page * 20).map((t) => <div key={t._id} className="grid gap-3 border-t border-slate-100 pt-4 lg:grid-cols-2"><div><button className="text-left font-semibold text-blue-700 hover:underline" onClick={() => { setProjectId(t.project); navigate(`?task=${t._id}`); }}>{t.key} · {t.title}</button><p className="my-2 text-body-sm text-slate-500">{t.projectName} · {tr(WORK_TYPES[t.workType] || "Chưa phân loại")}</p><StatusChip status={t.status} />
          <p className="mt-2 text-right text-body-sm tabular-nums">{tr('{0}% tiến độ hiện tại', [t.progressPct])}</p>
          {t.countedInLoad ? <p className="mt-1 text-right text-body-sm tabular-nums">{t.loadHours == null ? tr('Chưa ước lượng') : tr(historical ? '{0} h thực tế trong tuần' : current ? '{0} h dự kiến trong tuần' : '{0} h còn lại phân bổ trong tuần', [hoursText(t.loadHours)])}{t.carriedOver && ` · ${tr('Tồn quá hạn')}`}</p> : <p className="mt-1 text-body-sm text-slate-500">{tr('Không có công sức phân bổ trong tuần này.')}</p>}
          {!historical && t.allocatedHours != null && <p className="mt-1 text-label-md text-slate-500">{tr('Phân bổ tuần này {0} h / tổng còn lại của người này {1} h', [hoursText(t.allocatedHours), hoursText(t.remainingHours)])}</p>}
          <p className="mt-1 text-right text-label-md text-slate-500">{tr('{0} h nhật ký trong tuần đã chọn', [hoursText(t.loggedHours)])}</p>
        </div><ScheduleComparison task={t} /></div>)}
        <Pagination page={page} total={person.tasks.length} limit={20} onPage={setPage} />
      </section>}
    </>}
  </div>;
}
