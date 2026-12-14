import { t as tr, useI18n } from '../lib/i18n.js';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';
import { useApp, useToast } from '../lib/app.jsx';
import { PRIORITY, STATUS, STATUS_ORDER } from '../lib/format.js';
import { useProjectInfo } from '../lib/hooks.js';
import { Avatar, Field, Icon, Modal, Select, Spinner } from './ui.jsx';
import TaskDates from './TaskDates.jsx';
import { WORK_TYPES } from '../lib/delivery.js';
import LabelPicker from './LabelPicker.jsx';

const empty = (status = 'todo') => ({
  title: '',
  description: '',
  acceptanceCriteria: '',
  subtasks: [],
  status: status === 'done' ? 'review' : status,
  assignee: '',
  dueDate: '',
  workType: 'development',
  plannedStartDate: '',
  actualStartDate: '',
  actualEndDate: '',
  priority: 'medium',
  estimateHours: '',
  labels: [],
  collaborators: [],
  sprint: null,
});

export function MemberPicker({ members = [], value, onChange, placeholder = tr("Chưa giao"), allowEmpty = true }) {
  useI18n();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => !ref.current?.contains(e.target) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const sel = members.find((m) => m._id === value);
  const list = members.filter((m) => m.role !== 'viewer' && m.projectRole !== 'viewer' && m.name.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="relative" ref={ref}>
      <button type="button" aria-label={tr("Chọn người nhận")} aria-expanded={open} onClick={() => setOpen((o) => !o)} onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }} className="input flex items-center justify-between gap-2 text-left">
        <span className="flex min-w-0 items-center gap-2">
          <Avatar user={sel} size={22} />
          <span className={`truncate ${sel ? 'text-slate-800' : 'text-slate-400'}`}>{sel ? sel.name : placeholder}</span>
        </span>
        <Icon name="expand_more" className="text-slate-400" />
      </button>
      {open && (
        <div onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); ref.current?.querySelector('button')?.focus(); } }} className="animate-slide-in absolute left-0 right-0 z-50 mt-1 rounded-xl border border-slate-200 bg-white p-1.5 shadow-pop">
          <div className="relative mb-1">
            <Icon name="search" size={16} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input autoFocus aria-label={tr("Tìm thành viên dự án")} className="input h-8 pl-8 text-body-sm" placeholder={tr("Tìm thành viên...")} value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="scroll-thin max-h-56 overflow-y-auto">
            {allowEmpty && (
              <button
                type="button"
                onClick={() => (onChange(''), setOpen(false))}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-body-sm text-slate-500 hover:bg-slate-50"
              >
                <Avatar user={null} size={22} />{tr(" Chưa giao")}</button>
            )}
            {list.map((m) => (
              <button
                type="button"
                key={m._id}
                onClick={() => (onChange(m._id), setOpen(false))}
                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-body-sm hover:bg-slate-50 ${m._id === value ? 'bg-blue-50' : ''}`}
              >
                <Avatar user={m} size={22} />
                <span className="flex-1 truncate text-slate-800">{m.name}</span>
                <span className="text-label-sm text-slate-400">{m.jobTitle}</span>
              </button>
            ))}
          </div>
          <p className="mt-1 border-t border-slate-100 px-2 pt-1.5 text-label-md font-normal text-slate-400">{tr("Chỉ thành viên của dự án mới được giao")}</p>
        </div>
      )}
    </div>
  );
}

/** @param {{open: boolean, onClose: () => void, defaultStatus?: string, projectId?: string, onCreated?: (task: {_id: string}) => void}} props */
export default function CreateTaskModal({ open, onClose, defaultStatus, projectId: forcedProject, onCreated }) {
  useI18n();
  const { project, me, canManageProject } = useApp();
  const pid = forcedProject || project?._id;
  const info = useProjectInfo(open ? pid : null);
  const toast = useToast();
  const [f, setF] = useState(empty(defaultStatus));
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const [newSub, setNewSub] = useState('');
  const [sprints, setSprints] = useState([]);
  const files = useRef(null);
  const [picked, setPicked] = useState([]);
  const submitting = useRef(false);
  const continuation = useRef(null);
  const [partial, setPartial] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const canCreate = info?.access?.canManage === true && (forcedProject || canManageProject);

  useEffect(() => {
    if (open) {
      setF(empty(defaultStatus));
      setErrors({});
      setPicked([]);
      setNewSub('');
      continuation.current = null;
      setPartial(false);
      setUncertain(false);
    }
  }, [open, defaultStatus, pid]);
  useEffect(() => {
    if (!open || !pid) return undefined;
    let active = true;
    Promise.resolve().then(() => api.get(`/projects/${pid}/sprints`)).then((d) => { if (active) setSprints((d?.sprints || []).filter((s) => s.status !== 'closed')); }).catch(() => {});
    return () => { active = false; };
  }, [open, pid]);

  const set = (k) => (v) => setF((s) => ({ ...s, [k]: v?.target ? v.target.value : v }));
  const collaborators = f.collaborators.filter((id) => id !== f.assignee);
  const workers = (info?.project?.members || []).filter((m) => m.role !== 'viewer' && m.projectRole !== 'viewer');
  const close = () => {
    if (submitting.current) return;
    if (continuation.current) onCreated?.(continuation.current.task);
    onClose();
  };

  const submit = async () => {
    if (submitting.current || !canCreate || uncertain) return;
    if (!f.title.trim()) return setErrors({ title: tr("Vui lòng nhập tên công việc") });
    if (collaborators.length && !f.assignee) return setErrors({ assignee: tr("Chọn người chịu trách nhiệm chính trước") });
    if (collaborators.length && !(Number(f.estimateHours) > 0)) return setErrors({ estimateHours: tr("Nhập giờ ước lượng để chia cho những người cùng làm") });
    if (collaborators.length && f.subtasks.length) return setErrors({ assignee: tr("Công việc có việc con thì phân công ở từng việc con") });
    submitting.current = true;
    setBusy(true);
    setErrors({});
    try {
      const task = continuation.current?.task || (await api.post(`/projects/${pid}/tasks`, {
        title: f.title,
        description: f.description,
        acceptance_criteria: f.acceptanceCriteria,
        status: f.status,
        priority: f.priority,
        assignee: f.assignee || null,
        dueDate: f.dueDate || null, // để trống => không có hạn chót
        workType: f.workType,
        plannedStartDate: f.plannedStartDate || null,
        ...(f.actualStartDate && { actualStartDate: f.actualStartDate }),
        ...(f.actualEndDate && { actualEndDate: f.actualEndDate }),
        estimateHours: f.estimateHours === '' ? null : Number(f.estimateHours),
        labels: f.labels,
        ...(collaborators.length && { collaborators }),
        ...(f.sprint !== null && { sprint: f.sprint }),
      })).task;
      continuation.current ||= { task, nextChild: 0, subtasks: [...f.subtasks], assignee: f.assignee || null };
      while (continuation.current.nextChild < continuation.current.subtasks.length) {
        const title = continuation.current.subtasks[continuation.current.nextChild];
        await api.post(`/projects/${pid}/tasks`, { title, parent: task._id, assignee: continuation.current.assignee });
        continuation.current.nextChild++;
      }
      if (picked.length) {
        const fd = new FormData();
        picked.forEach((p) => fd.append('files', p));
        fd.append('task', task._id);
        await api.upload(`/projects/${pid}/documents/upload`, fd).catch((e) => toast(tr('Đã tạo {0}, nhưng tải tệp thất bại: {1}. Hãy mở công việc để tải lại tệp.', [task.key, e.message]), 'error'));
      }
      toast(tr("Đã tạo {0}", [task.key]));
      continuation.current = null;
      setPartial(false);
      onCreated?.(task);
      if (more) {
        setF(empty(f.status));
        setPicked([]);
      } else onClose();
    } catch (e) {
      if (continuation.current) setPartial(true);
      if (e.status == null || e.status === 0 || e.status >= 500) setUncertain(true);
      setErrors(e.fields || {});
      toast(e.message, 'error');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const members = info?.project?.members || [];
  return (
    <Modal
      open={open}
      onClose={close}
      width="max-w-5xl"
      bodyClass="p-0"
      title={
        <span className="flex items-center gap-2">{tr("Tạo công việc mới ")}<span className="rounded-md bg-blue-100 px-1.5 py-0.5 text-label-sm text-blue-700">{tr("Mới")}</span>
        </span>
      }
      subtitle={tr("{0} · cột {1}", [info?.project?.name || project?.name || '', STATUS[f.status].label])}
      footer={
        <>
          <label className="mr-auto flex items-center gap-2 text-body-sm text-slate-600">
            <input type="checkbox" className="form-checkbox rounded text-blue-600" checked={more} onChange={(e) => setMore(e.target.checked)} />{tr("Tạo tiếp công việc khác")}</label>
          <button className="btn-outline" onClick={close} disabled={busy}>{partial ? tr('Đóng') : tr("Hủy")}</button>
          <button className="btn-primary" onClick={uncertain ? close : submit} disabled={busy || !canCreate}>
            {busy ? <Spinner /> : <Icon name="add" size={16} />}{uncertain ? tr('Kiểm tra trước khi tạo lại') : partial ? tr('Thử lại phần còn lại') : tr("Tạo công việc")}</button>
        </>
      }
    >
      {partial && !uncertain && <p role="alert" className="m-5 rounded-lg bg-amber-50 p-3 text-body-sm text-amber-900">{tr('Công việc {0} đã được tạo. Một phần công việc con chưa hoàn tất; thử lại sẽ tiếp tục phần còn lại, không tạo lại công việc chính.', [continuation.current?.task.key])}</p>}
      {uncertain && <p role="alert" className="m-5 rounded-lg bg-amber-50 p-3 text-body-sm text-amber-900">{tr('Chưa xác nhận được kết quả lần gửi vừa rồi. Hãy kiểm tra bảng hoặc chi tiết công việc trước khi tạo lại để tránh trùng dữ liệu. Nội dung đang nhập được giữ trong biểu mẫu này.')}</p>}
      <fieldset disabled={busy || partial || uncertain} className="grid min-w-0 md:grid-cols-[1fr_320px]">
        <div className="space-y-5 p-5">
          {!info && <p role="status" className="text-body-sm text-slate-500">{tr("Đang tải quyền và thành viên dự án. Nếu không tải được, đóng rồi mở lại để thử lại.")}</p>}
          {info && !canCreate && <p role="alert" className="text-body-sm text-rose-600">{tr("Chỉ PM của dự án đang hoạt động được tạo công việc.")}</p>}
          <Field label={tr("Tên công việc")} required error={errors.title}>
            <input
              autoFocus
              className={`input ${errors.title ? 'input-error' : ''}`}
              value={f.title}
              onChange={set('title')}
              placeholder={tr("Ví dụ: Thiết kế màn hình Thông báo")}
              maxLength={200}
            />
          </Field>
          <Field label={tr("Mô tả")} error={errors.description}>
            <textarea
              className="textarea min-h-[110px]"
              value={f.description}
              maxLength={20000}
              onChange={set('description')}
              placeholder={tr("Nhập mô tả chi tiết yêu cầu, ngữ cảnh kỹ thuật hoặc mục tiêu công việc...")}
            />
          </Field>
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="label mb-0 flex items-center gap-1.5">
                <Icon name="verified" size={16} className="text-emerald-500" />{tr("Tiêu chí nghiệm thu")}</span>
            </div>
            <textarea
              aria-label={tr("Tiêu chí nghiệm thu")}
              className="textarea min-h-[100px]"
              maxLength={10000}
              value={f.acceptanceCriteria}
              onChange={set('acceptanceCriteria')}
              placeholder={tr("Nhập điều kiện cần đạt để nghiệm thu công việc...")}
            />
          </div>
          <div>
            <span className="label flex items-center gap-1.5">
              <Icon name="account_tree" size={16} className="text-blue-600" />{tr("Công việc con (tùy chọn)")}</span>
            <div className="space-y-1.5">
              {f.subtasks.map((s, i) => (
                <div key={i} className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-body-sm">
                  <span className="h-4 w-4 rounded border border-slate-300" />
                  <span className="flex-1">{s}</span>
                  <button className="text-slate-400 hover:text-rose-500" onClick={() => set('subtasks')(f.subtasks.filter((_, j) => j !== i))}>
                    <Icon name="delete" size={16} />
                  </button>
                </div>
              ))}
              <input
                className="input h-9"
                placeholder={tr("+ Thêm công việc con rồi nhấn Enter")}
                value={newSub}
                onChange={(e) => setNewSub(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newSub.trim()) {
                    set('subtasks')([...f.subtasks, newSub.trim()]);
                    setNewSub('');
                  }
                }}
              />
            </div>
          </div>
          <div>
            <span className="label flex items-center gap-1.5">
              <Icon name="attach_file" size={16} />{tr("Tệp đính kèm")}</span>
            <button
              type="button"
              onClick={() => files.current?.click()}
              className="flex w-full flex-col items-center rounded-xl border-2 border-dashed border-slate-200 px-4 py-5 text-body-sm text-slate-500 hover:border-blue-300 hover:bg-blue-50/40"
            >
              <Icon name="cloud_upload" size={26} className="text-slate-400" />
              <span>{tr("Kéo thả hoặc ")}<span className="font-semibold text-blue-600">{tr("duyệt tệp")}</span>{tr(" từ máy tính")}</span>
              <span className="text-label-md font-normal text-slate-400">{tr("PDF, TXT, PNG, JPG – tối đa 10MB")}</span>
            </button>
            <input ref={files} type="file" multiple hidden accept=".docx,.xlsx,.pptx,.zip,.pdf,.txt,.png,.jpg,.jpeg" onChange={(e) => setPicked([...e.target.files])} />
            {picked.map((p) => (
              <p key={p.name} className="mt-1 text-body-sm text-slate-600">
                <Icon name="description" size={14} /> {p.name}
              </p>
            ))}
          </div>
        </div>
        <div className="space-y-4 border-l border-slate-100 bg-slate-50/60 p-5">
          <p className="section-label">{tr("Chi tiết thuộc tính")}</p>
          <Field label={tr("Trạng thái")}>
            <Select className="input" value={f.status} onChange={set('status')}>
              {STATUS_ORDER.filter((s) => s !== 'done').map((s) => (
                <option key={s} value={s}>
                  {STATUS[s].label}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-label-md text-slate-500">{tr("Công việc cần được PM của dự án duyệt từ Đang kiểm duyệt trước khi hoàn thành.")}</p>
          </Field>
          <Field label={tr("Người nhận")} error={errors.assignee}>
            <MemberPicker members={members} value={f.assignee} onChange={set('assignee')} />
          </Field>
          {workers.length > 1 && (
            <fieldset>
              <legend className="label">{tr("Người cùng làm")}</legend>
              <div className="scroll-thin max-h-32 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2">
                {workers.filter((m) => m._id !== f.assignee).map((m) => (
                  <label key={m._id} className="flex items-center gap-2 text-body-sm text-slate-700">
                    <input type="checkbox" className="form-checkbox rounded text-blue-600" checked={f.collaborators.includes(m._id)} onChange={() => set('collaborators')(f.collaborators.includes(m._id) ? f.collaborators.filter((x) => x !== m._id) : [...f.collaborators, m._id])} />
                    <Avatar user={m} size={20} />
                    <span className="truncate">{m.name}</span>
                  </label>
                ))}
              </div>
              {collaborators.length > 0 && <p className="mt-1 text-label-md font-normal text-slate-500">{tr("Giờ ước lượng được chia đều cho {0} người; PM chỉnh lại ở mục Phân bổ effort.", [collaborators.length + 1])}</p>}
            </fieldset>
          )}
          <Field label={tr("Loại công việc")}><Select className="input" value={f.workType} onChange={set('workType')}>{Object.entries(WORK_TYPES).map(([key, label]) => <option key={key} value={key}>{tr(label)}</option>)}</Select></Field>
          <TaskDates value={f} onChange={(key, value) => set(key)(value)} errors={errors} />
          <div>
            <span className="label">{tr("Mức độ ưu tiên")}</span>
            <div className="grid grid-cols-3 rounded-lg bg-slate-100 p-0.5">
              {['low', 'medium', 'high'].map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => set('priority')(p)}
                  aria-pressed={f.priority === p}
                  className={`rounded-md py-1.5 text-label-md ${f.priority === p ? 'bg-white font-semibold text-slate-900 shadow-sm' : 'text-slate-500'}`}
                >
                  {PRIORITY[p].label}
                </button>
              ))}
            </div>
          </div>
          <Field label={tr("Giờ ước lượng")} error={errors.estimateHours}>
            <input type="number" min="0" max="1000" step="0.01" className="input" value={f.estimateHours} onChange={set('estimateHours')} placeholder="vd 8" />
          </Field>
          <div>
            <span className="label">{tr("Nhãn")}</span>
            <LabelPicker projectId={pid} value={f.labels} onChange={set('labels')} canCreate={canCreate} />
          </div>
          <Field label="Sprint">
            <Select className="input" value={f.sprint ?? info?.project?.sprint?.name ?? ''} onChange={set('sprint')}>
              <option value="">{tr("Backlog (chưa xếp Sprint)")}</option>
              {sprints.map((s) => <option key={s._id} value={s.name}>{s.name}</option>)}
            </Select>
          </Field>
          <div className="rounded-xl border border-purple-200 bg-purple-50 p-3">
            <p className="flex items-center gap-1.5 text-label-md font-semibold text-purple-700">
              <Icon name="auto_awesome" size={16} />{tr(" Gợi ý từ Trợ lý AI")}</p>
            <p className="mt-1 text-body-sm text-purple-800">{tr("Tạo nhanh nhiều công việc từ một mục tiêu.")}</p>
            <Link to="/ai" aria-disabled={busy || partial || uncertain} onClick={(e) => { if (busy || partial || uncertain) e.preventDefault(); else onClose(); }} className="mt-1 inline-block text-label-md font-semibold text-purple-700 underline">{tr("Mở Lập kế hoạch")}</Link>
          </div>
          {me && <p className="text-label-md font-normal text-slate-400">{tr("Người tạo: ")}{me.name}</p>}
        </div>
      </fieldset>
    </Modal>
  );
}
