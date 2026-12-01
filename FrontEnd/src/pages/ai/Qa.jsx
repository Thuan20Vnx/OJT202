import { t as tr, useI18n } from '../../lib/i18n.js';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Avatar, ErrorBox, Icon, Notice, Spinner } from '../../components/ui.jsx';
import { api } from '../../lib/api.js';
import { useApp, useLoad } from '../../lib/app.jsx';
import { fmtDateTime, fmtTime, timeAgo } from '../../lib/format.js';
import { useLatestRequest, useProjectInfo, useSocketEvent } from '../../lib/hooks.js';
import { AGENT_LABELS, AgentBar, AgentRunStatus, AgentSplitButton, Info, useAgentRun, useCodeSource } from './AgentRun.jsx';

export default function Qa({ project, disabled, teamEnabled = true, onUsage }) {
  useI18n();
  const { me } = useApp();
  const info = useProjectInfo(project._id);
  // Viewer/Giảng viên cũng hỏi được: câu trả lời chỉ lưu trong lịch sử của chính họ.
  disabled = disabled || !info?.access?.canAsk;
  const navigate = useNavigate();
  const [conv, setConv] = useState(null);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Câu hỏi đã giao cho agent, hiện ngay trong khung chat trong lúc chờ.
  const [pending, setPending] = useState(null);
  const sending = useRef(false);
  const end = useRef(null);
  const beginRequest = useLatestRequest();
  const list = useLoad(() => api.get(`/projects/${project._id}/ai/conversations`), [project._id, conv?._id, conv?.messages?.length]);
  const scope = useLoad(() => api.get(`/projects/${project._id}/ai/sources`), [project._id]);
  useSocketEvent('documents:changed', () => { scope.reload(); list.reload(); }, [scope.reload, list.reload]);
  useSocketEvent('board:refresh', scope.reload, [scope.reload]);

  useEffect(() => {
    end.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [conv?.messages?.length, busy, pending]);

  const open = async (id) => {
    const current = beginRequest();
    setBusy(true);
    setError(null);
    try {
      const d = await api.get(`/ai/conversations/${id}`);
      if (current()) { setConv(d.conversation); setQ(''); }
    } catch (e) {
      if (current()) setError(e);
    } finally {
      if (current()) setBusy(false);
    }
  };
  const openSource = (c) => {
    if (c.kind === 'document') navigate(`/documents?document=${encodeURIComponent(c.refId)}`);
    else navigate({ search: `?task=${c.refId}` });
  };

  // Agent trên máy và AI của nhóm dùng cùng lịch sử nhưng có quyền và hạn mức khác nhau.
  const agentRun = useAgentRun({ project, onDone: (job) => { setPending(null); open(job.resultId); } });
  const code = useCodeSource(project);
  const ready = !!agentRun.runner?.online && agentRun.runner.agents.includes(agentRun.agent);
  const teamAllowed = teamEnabled && !!info?.access?.canWrite;
  const canSend = !disabled && !busy && !agentRun.active && !pending;
  const ask = async (question = q, useTeam = !ready) => {
    const value = question.trim();
    if (!canSend || sending.current || (useTeam ? !teamAllowed : !ready) || value.length < 3 || value.length > 1000) return;
    sending.current = true;
    setError(null);
    setQ('');
    setPending(value);
    try {
      if (useTeam) {
        const current = beginRequest();
        setBusy(true);
        try {
          const data = await api.post(`/projects/${project._id}/ai/ask`, { question: value, conversation: conv?._id || undefined });
          if (current()) setConv(data.conversation);
        } catch (e) {
          if (current()) { setError(e); setQ(value); }
        } finally {
          if (current()) { setBusy(false); setPending(null); onUsage?.(); }
        }
      } else {
        const job = await agentRun.start('qa', { question: value, conversation: conv?._id || null, source: code.source });
        if (!job) { setPending(null); setQ(value); }
      }
    } finally {
      sending.current = false;
    }
  };
  // Agent báo lỗi hoặc bị hủy: trả câu hỏi về ô nhập để sửa và hỏi lại.
  useEffect(() => {
    if (pending && agentRun.job && ['failed', 'cancelled'].includes(agentRun.job.status)) {
      setQ(pending);
      setPending(null);
    }
  }, [agentRun.job?.status]);
  const messages = pending ? [...(conv?.messages || []), { role: 'user', content: pending, createdAt: agentRun.job?.createdAt || new Date(), pending: true }] : conv?.messages;

  const taskCount = scope.data?.tasks;
  const docCount = scope.data?.documents;

  return (
    <div className="space-y-4">
      <AgentBar run={agentRun} code={code} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[280px_1fr]">
      <div className="min-w-0 space-y-4">
        <button className="btn-primary h-10 w-full" disabled={!!pending} onClick={() => { beginRequest(); setConv(null); setQ(''); setError(null); setBusy(false); }}>
          <Icon name="add" size={18} />{tr(" Cuộc hỏi mới")}</button>
        <div className="card p-4">
          <p className="section-label mb-2">{tr("Lịch sử hỏi đáp")}</p>
          <ErrorBox error={list.error} onRetry={list.reload} />
          {list.loading && !list.data && <Spinner />}
          <div className="space-y-1">
            {(list.data?.conversations || []).map((c) => (
              <button key={c._id} disabled={!!pending} onClick={() => open(c._id)} className={`w-full rounded-lg px-2.5 py-2 text-left hover:bg-slate-50 ${conv?._id === c._id ? 'bg-blue-50' : ''}`}>
                <p className="truncate text-body-sm font-medium text-slate-800">{c.title}</p>
                <p className="text-label-md font-normal text-slate-400">
                  {Math.ceil(c.count / 2)}{tr(" câu hỏi · ")}{timeAgo(c.updatedAt)}
                  {c.agent && tr(" · từ {0}", [c.agent])}
                </p>
              </button>
            ))}
            {!list.loading && !list.error && !list.data?.conversations?.length && <p className="text-body-sm text-slate-400">{tr("Chưa có cuộc hỏi đáp")}</p>}
          </div>
        </div>
      </div>

      <div className="card flex min-h-[560px] flex-col">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-100 px-4 py-3 text-body-sm">
          <Icon name="folder" size={16} className="text-blue-600" />
          <span className="font-medium text-slate-800">{project.name}</span>
          <span className="text-label-md font-normal text-slate-500">{tr("· {0} công việc · {1} tài liệu", [taskCount ?? '…', docCount ?? '…'])}</span>
          <Info>
            {tr("Nguồn được đọc trực tiếp khi hỏi; chưa có chỉ mục tìm kiếm nền.")}
            {scope.data?.latestTaskAt && <>{' '}{tr("Cập nhật công việc:")} {fmtDateTime(scope.data.latestTaskAt)}.</>}
            {scope.data?.latestDocumentAt && <>{' '}{tr("Cập nhật tài liệu:")} {fmtDateTime(scope.data.latestDocumentAt)}.</>}
            {' '}{tr("Chỉ tìm trong dữ liệu bạn có quyền xem. Ảnh scan không được đọc.")}
          </Info>
          {scope.error && <div className="basis-full"><ErrorBox error={scope.error} onRetry={scope.reload} /></div>}
        </div>
        <div className="scroll-thin flex-1 space-y-5 overflow-y-auto p-5">
          {!messages?.length && (
            <div className="flex h-full flex-col items-center justify-center py-12 text-center">
              <span className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-purple-50 text-purple-500">
                <Icon name="forum" size={30} />
              </span>
              <p className="text-headline-sm text-slate-900">{tr("Hỏi bằng tiếng Việt về công việc & tài liệu của dự án")}</p>
              <p className="mt-1 max-w-md text-body-sm text-slate-500">{tr("Mọi câu trả lời đều có trích dẫn nguồn bấm được. Thiếu chứng cứ, trợ lý sẽ từ chối trả lời thay vì đoán.")}</p>
            </div>
          )}
          {messages?.map((m, i) =>
            m.role === 'user' ? (
              <div key={i} className="flex justify-end gap-2">
                <div className="max-w-[75%]">
                  <div className="rounded-2xl rounded-tr-md bg-blue-600 px-4 py-2.5 text-body-md text-white">{m.content}</div>
                  <p className="mt-1 text-right text-label-md font-normal text-slate-400">{fmtTime(m.createdAt)}</p>
                </div>
                <Avatar user={me} size={28} />
              </div>
            ) : (
              <div key={i} className="flex gap-2">
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${m.agent ? 'bg-slate-100 text-slate-600' : 'bg-purple-100 text-purple-600'}`}>
                  <Icon name={m.agent ? 'robot_2' : 'auto_awesome'} size={16} />
                </span>
                <div className="min-w-0 max-w-[85%] flex-1">
                  {m.agent && (
                    <p className="mb-1 flex flex-wrap items-center gap-1.5 text-label-md font-normal text-slate-500">
                      <span className="chip border-slate-200 bg-slate-50 text-slate-600">{tr("Từ {0} trên máy", [m.agent])}</span>
                      {tr("Agent tự viết câu trả lời; TaskFlow chỉ kiểm nguồn trích dẫn có thật.")}
                    </p>
                  )}
                  {m.sourceState && m.sourceState !== 'current' && (
                    <Notice tone="warn" className="mb-2">
                      {m.sourceState === 'changed'
                        ? tr("Nguồn dự án đã thay đổi từ lúc trả lời. Hãy hỏi lại để có dữ liệu mới nhất.")
                        : tr("Câu trả lời cũ chưa có thông tin phiên bản nguồn. Hãy hỏi lại trước khi sử dụng.")}
                    </Notice>
                  )}
                  {m.refused ? (
                    <div className="rounded-2xl rounded-tl-md border border-amber-200 bg-amber-50 px-4 py-3 text-body-md text-amber-900">
                      <p className="flex items-start gap-2">
                        <Icon name="info" size={18} className="mt-0.5" />
                        {m.content}
                      </p>
                      <p className="mt-1.5 pl-6 text-body-sm text-amber-700">{tr("Thử hỏi về tiến độ, người phụ trách hoặc tài liệu của dự án.")}</p>
                    </div>
                  ) : (
                    <div className="rounded-2xl rounded-tl-md border border-slate-200 bg-white px-4 py-3">
                      <p className="whitespace-pre-wrap text-body-md text-slate-800">
                        {m.content.split(/(\[\d+\])/).map((part, j) =>
                          /^\[\d+\]$/.test(part) ? (
                            <sup key={j} className="mx-0.5 rounded bg-blue-100 px-1 text-[10px] font-bold text-blue-700">
                              {part.slice(1, -1)}
                            </sup>
                          ) : (
                            part
                          ),
                        )}
                      </p>
                      {m.citations?.length > 0 && (
                        <div className="mt-3 border-t border-slate-100 pt-3">
                          <p className="section-label mb-2 flex items-center gap-1">
                            <Icon name="format_quote" size={14} />{tr(" Nguồn trích dẫn (")}{m.citations.length})
                          </p>
                          <div className="grid gap-2 sm:grid-cols-3">
                            {m.citations.map((c) => (
                              <button
                                key={c.n}
                                disabled={c.available === false}
                                onClick={() => openSource(c)}
                                className="rounded-lg border border-slate-200 p-2.5 text-left transition-colors hover:border-blue-300 hover:bg-blue-50/40 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                <p className="flex items-center gap-1.5 text-label-md text-blue-700">
                                  <span className="rounded bg-blue-100 px-1 text-[10px] font-bold">{c.n}</span>
                                  <span className="truncate">
                                    {c.label}
                                    {c.available === false ? tr(" · Nguồn không còn") : ''}
                                  </span>
                                  <Icon name="open_in_new" size={12} className="ml-auto shrink-0" />
                                </p>
                                <p className="mt-1 line-clamp-2 text-label-md font-normal italic text-slate-500">“{c.excerpt}”</p>
                                {c.currentUpdatedAt && <p className="mt-1 text-label-md text-slate-600">{tr("Nguồn hiện tại:")} {fmtDateTime(c.currentUpdatedAt)}{c.currentVersion != null ? ` · v${c.currentVersion}` : ''}</p>}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  <p className="mt-1 text-label-md font-normal text-slate-400">{fmtTime(m.createdAt)}</p>
                </div>
              </div>
            ),
          )}
          {busy && (
            <div className="flex items-center gap-2 text-body-sm text-slate-500">
              <Spinner className="text-purple-500" />{pending ? tr('Đang tìm trong dữ liệu dự án…') : tr(" Đang mở cuộc hỏi đáp…")}</div>
          )}
          {pending && agentRun.active && (
            <div className="flex items-center gap-2 text-body-sm text-slate-500">
              <Spinner className="text-purple-500" />{tr(" {0} đang tìm câu trả lời trên máy bạn…", [AGENT_LABELS[agentRun.job.agent]])}</div>
          )}
          {error && <Notice tone={error.status === 429 ? 'warn' : 'danger'}>{error.message}</Notice>}
          <div ref={end} />
        </div>
        <div className="border-t border-slate-100 p-4">
          {info && !info.access?.canAsk && <Notice tone="warn" className="mb-2">{tr("Dự án chỉ đọc: bạn có thể xem lịch sử nhưng không gửi câu hỏi AI.")}</Notice>}
          <div className="mb-2 flex flex-wrap gap-1.5">
            <span className="text-label-md font-normal text-slate-400">{tr("Gợi ý:")}</span>
            {(scope.data?.suggestions || []).map((s) => (
              <button
                key={s}
                onClick={() => ask(s)}
                disabled={!canSend || (!ready && !teamAllowed)}
                className="rounded-full border border-slate-200 px-2.5 py-0.5 text-label-md text-slate-600 hover:border-blue-300 hover:text-blue-700"
              >
                {s}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <textarea
              aria-label={tr("Câu hỏi về dự án")}
              rows={2}
              className="textarea min-w-48 flex-1 resize-none"
              placeholder={tr('Việc nào đang trễ hạn?')}
              maxLength={1000}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing && (e.preventDefault(), ask())}
            />
            {teamAllowed && <button type="button" className={`${ready ? 'btn-outline' : 'btn-primary'} h-10 shrink-0`} onClick={() => ask(q, true)} disabled={!canSend || q.trim().length < 3}>
              <Icon name="send" size={18} />{tr('Gửi qua AI của nhóm')}
            </button>}
            {(agentRun.runner?.online || !teamAllowed) && <AgentSplitButton run={agentRun} primary height="h-10" icon="send" label={tr('Gửi qua agent')} className="shrink-0" onRun={() => ask(q, false)} disabled={!canSend || q.trim().length < 3} />}
          </div>
          {teamAllowed && <p className="mt-1.5 text-label-md font-normal text-slate-500">{tr('Bằng AI của nhóm · tính 1 lượt')}</p>}
          <AgentRunStatus run={agentRun} className="mt-2" hideOffline />
        </div>
      </div>
      </div>
    </div>
  );
}
