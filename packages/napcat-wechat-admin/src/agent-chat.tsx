import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, Check, ChevronDown, CircleStop, Copy, Download, FolderOpen, Loader2, MessageCircle, MoreHorizontal, Pencil, Plus, RefreshCw, Search, ShieldCheck, Sparkles, Terminal, X } from 'lucide-react';
import type { AgentConversation, AgentTask, AgentSkill, LocalAgents } from '@napcat-wechat/core';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api, localTime, useResource } from '@/lib/api';
import { ErrorNotice } from '@/pages';
import { Directory, useAgents } from '@/agent-shared';
import { toast } from 'sonner';
import { acknowledgeDraft, readChatDraft, readChatView, saveChatDraft, saveChatView, type ChatDraft, type ChatView } from '@/lib/agent-drafts';
import '@/styles/agent-chat.css';

type Conversation = ReturnType<LocalAgents['conversation']>;
const active = (t?: AgentTask) => !!t && ['starting', 'running', 'approval'].includes(t.state);
const states: Record<string, string> = { starting: '正在连接', running: '执行中', approval: '等待回应', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断' };
const name = (agent: string) => agent === 'codex' ? 'Codex' : 'Claude Code';
type Action = (task: AgentTask, action: 'cancel' | 'approve' | 'answer', body?: Record<string, unknown>) => Promise<void>;
function openReference(href?: string) { if (!href) return; if (/^https?:\/\//i.test(href)) { if (window.desktop) void window.desktop.openExternal(href).catch(e => toast.error(String(e))); else window.open(href, '_blank', 'noopener,noreferrer'); } else void navigator.clipboard.writeText(href).then(() => toast.success('路径已复制')).catch(() => toast.error('复制路径失败，请手动复制')); }

function Questions({ task, act }: { task: AgentTask; act: Action }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  return <form className="question-panel" onSubmit={async e => { e.preventDefault(); setPending(true); try { await act(task, 'answer', { questionId: task.question!.id, answers: Object.fromEntries(Object.entries(answers).map(([id, value]) => [id, [value]])) }); } finally { setPending(false); } }}>
    <h3>需要你的回应</h3>{task.question!.questions.map(q => <fieldset key={q.id}><legend>{q.question}</legend>{q.options?.map(o => <label className="question-option" key={o.label}><input type="radio" name={q.id} value={o.label} checked={answers[q.id] === o.label} onChange={() => setAnswers(s => ({ ...s, [q.id]: o.label }))} /><span><strong>{o.label}</strong><small>{o.description}</small></span></label>)}{(!q.options?.length || q.isOther) && <Input aria-label={q.header + '：自定义回答'} type={q.isSecret ? 'password' : 'text'} value={answers[q.id] ?? ''} onChange={e => setAnswers(s => ({ ...s, [q.id]: e.target.value }))} placeholder={q.isSecret ? '敏感回答不会写入应用事件日志' : '也可以直接填写你的回答'} required />}</fieldset>)}<div><Button type="submit" disabled={pending || task.question!.questions.some(q => !answers[q.id]?.trim())}>提交回应</Button><Button type="button" variant="ghost" onClick={() => void act(task, 'cancel')}>停止本轮</Button></div>
  </form>;
}

const Turn = memo(function Turn({ task, act, redraft }: { task: AgentTask; act: Action; redraft(task: AgentTask): void }) {
  return <article className="conversation-turn" data-task-id={task.id}>
    <div className="user-message" title={localTime(task.createdAt)}><div>{task.prompt}</div></div>
    <div className="assistant-message"><div className="assistant-identity"><span><Terminal size={15} /></span><strong>{name(task.agent)}</strong><span className={'chat-state state-' + task.state} title={states[task.state]}>{active(task) ? <Loader2 size={12} className="animate-spin" /> : task.state === 'completed' ? <Check size={14} /> : null}<span className={task.state === 'completed' ? 'sr-only' : undefined}>{states[task.state]}</span></span></div>
      {!!task.plan?.length && <ol className="agent-plan" aria-label="执行计划">{task.plan.map((p, i) => <li key={i} data-state={p.status}>{p.status === 'completed' ? <Check size={14} /> : active(task) && (p.status === 'inProgress' || p.status === 'in_progress') ? <Loader2 size={14} className="animate-spin" /> : <span className="plan-dot" />}<span>{p.step}</span></li>)}</ol>}
      {!!task.items?.length && <div className="tool-activity" aria-label="工具执行">{task.items.map(item => <details className="tool-call" key={item.id}><summary>{item.state === 'running' && active(task) ? <Loader2 size={14} className="animate-spin" /> : item.state === 'completed' ? <Check size={14} /> : <Terminal size={14} />}<strong>{item.title}</strong><span className={item.state === 'completed' ? 'sr-only' : undefined}>{item.state === 'running' && !active(task) ? '已结束' : item.state === 'running' ? '执行中' : item.state === 'failed' ? '失败' : '完成'}</span><ChevronDown size={13} /></summary>{item.detail && <pre>{item.detail}</pre>}{item.output && <pre className="tool-output">{item.output}</pre>}</details>)}</div>}
      {task.approval && <div className="approval-panel" role="alert"><h3>{task.approval.kind}需要确认</h3><pre>{task.approval.detail}</pre><div><Button size="sm" onClick={() => void act(task, 'approve', { accept: true, approvalId: task.approval!.id })}>允许本次</Button><Button size="sm" variant="outline" onClick={() => void act(task, 'approve', { accept: false, approvalId: task.approval!.id })}>拒绝</Button></div></div>}
      {task.question && <Questions key={task.question.id} task={task} act={act} />}
      {task.result ? <div className="agent-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children }) => <a href={href} onClick={e => { e.preventDefault(); openReference(href); }} title={href && /^https?:/i.test(href) ? '在浏览器打开' : '复制路径'}>{children}</a>, img: ({ src, alt }) => <a href={src} onClick={e => { e.preventDefault(); openReference(src); }} title="不会自动加载远程图片，点击在浏览器查看">{alt || '查看图片'} ↗</a> }}>{task.result}</ReactMarkdown></div> : active(task) && !task.approval && !task.question ? <p className="chat-waiting" role="status">{task.state === 'starting' ? '正在连接执行器…' : '正在处理…'}</p> : null}
      {task.error && <p className={task.state === 'cancelled' || task.state === 'interrupted' ? 'task-notice' : 'task-error'} role="status">{task.error}</p>}
      {!active(task) && <div className="turn-actions">{task.result && <Button variant="ghost" size="sm" onClick={() => void navigator.clipboard.writeText(task.result).then(() => toast.success('已复制')).catch(() => toast.error('复制失败，请手动选择正文复制'))}><Copy size={13} />复制</Button>}<>{['failed', 'cancelled', 'interrupted'].includes(task.state) && <Button variant="ghost" size="sm" title="只填回新对话，不会执行；请先检查上次操作结果" onClick={() => redraft(task)}><Pencil size={13} />重新编辑</Button>}</><details className="turn-events"><summary>详情</summary><div className="turn-metadata"><time>{localTime(task.createdAt)}</time>{!!task.skillPaths?.length && <span>已指定 {task.skillPaths.length} 项 Skill</span>}<span>{task.events.at(-1)?.seq ?? 0} 条执行事件</span></div><ol aria-label="执行事件">{task.events.filter(e => e.type !== 'output' && e.type !== 'tool-output').map(e => <li key={e.seq}><strong>{e.type}</strong><pre>{e.text}</pre></li>)}</ol></details></div>}
    </div>
  </article>;
}, (a, b) => a.task.id === b.task.id && a.task.state === b.task.state && a.task.events.at(-1)?.seq === b.task.events.at(-1)?.seq && a.act === b.act && a.redraft === b.redraft);

export function AgentWorkspace() {
  const data = useAgents(false), client = useQueryClient();
  const product = useResource<{ settings: { emergencyStop: boolean } }>('product');
  const stopped = data.data?.settings.stopped || product.data?.settings.emergencyStop;
  const [initial] = useState(() => {
    let view: ChatView = { selected: null, workspaceId: '', agent: 'codex', mode: 'read-only' };
    try { view = readChatView(localStorage); return { view, draft: readChatDraft(localStorage, view.selected ?? 'new'), warning: '' }; }
    catch { return { view, draft: { text: '', skillPaths: [] } as ChatDraft, warning: '本机草稿读取失败，旧记录未删除。请先复制重要输入，再检查应用存储。' }; }
  });
  const [view, setView] = useState(initial.view), viewRef = useRef(view);
  const { selected, workspaceId, agent, mode } = view;
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({ [selected ?? 'new']: initial.draft }), draftsRef = useRef(drafts);
  const [draftWarning, setDraftWarning] = useState(initial.warning), [sending, setSending] = useState(false);
  const draftFailures = useRef(new Set<string>(initial.warning ? [initial.view.selected ?? 'new'] : []));
  const [filter, setFilter] = useState(''), [search, setSearch] = useState(''), [debouncedSearch, setDebouncedSearch] = useState(''), [archived, setArchived] = useState(false);
  const [projectOpen, setProjectOpen] = useState(false), [projectPath, setProjectPath] = useState(''), [projectName, setProjectName] = useState(''), [projectBusy, setProjectBusy] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false), [skillSearch, setSkillSearch] = useState('');
  const [renaming, setRenaming] = useState(false), [title, setTitle] = useState(''), [managing, setManaging] = useState(false), [managementError, setManagementError] = useState<Error | null>(null), [exporting, setExporting] = useState(false);
  const [away, setAway] = useState(false);
  const scroll = useRef<HTMLDivElement>(null), follow = useRef(true), form = useRef<HTMLFormElement>(null);
  const key = selected ?? 'new', draft = drafts[key] ?? { text: '', skillPaths: [] }, prompt = draft.text, skillPaths = draft.skillPaths;
  const conversation = useQuery({ queryKey: ['agent-task', 'conversation', selected], queryFn: ({ signal }) => api<Conversation>('agents/conversations/' + selected, undefined, signal), enabled: !!selected, refetchInterval: data.connected ? false : 5000 });
  const recorded = selected ? conversation.data : undefined, recordedLast = recorded?.turns.at(-1);
  const live = useQuery({
    queryKey: ['agent-task', recordedLast?.id],
    queryFn: ({ signal }) => api<AgentTask>('agents/tasks/' + recordedLast!.id, undefined, signal),
    initialData: recordedLast, initialDataUpdatedAt: conversation.dataUpdatedAt,
    enabled: !!selected && active(recordedLast),
    refetchInterval: query => !data.connected && active(query.state.data) ? 5000 : false,
  });
  const current = useMemo(() => {
    const task = live.data;
    if (!recorded || !task || task.id !== recordedLast?.id || (task.events.at(-1)?.seq ?? 0) < (recordedLast.events.at(-1)?.seq ?? 0)) return recorded;
    return { ...recorded, turns: [...recorded.turns.slice(0, -1), task] };
  }, [recorded, recordedLast, live.data]);
  const workspace = current?.workspace ?? (workspaceId ? data.data?.workspaces.find(w => w.id === workspaceId) : data.data?.workspaces.find(w => w.managed));
  const selectedAgent = current?.agent ?? agent, selectedMode = current?.mode ?? mode;
  const last = current?.turns.at(-1), busy = active(last);
  const connection = data.data?.connections.find(c => c.id === selectedAgent), installed = connection?.installed;
  useEffect(() => { const timer = setTimeout(() => setDebouncedSearch(search), 250); return () => clearTimeout(timer); }, [search]);
  const history = useInfiniteQuery({
    queryKey: ['agents', 'history', debouncedSearch, filter, archived], initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ search: debouncedSearch, archived: archived ? 'archived' : 'active', offset: String(pageParam), limit: '50' });
      if (filter) params.set('workspaceId', filter);
      return api<ReturnType<LocalAgents['conversationPage']>>('agents/conversations?' + params, undefined, signal);
    },
    getNextPageParam: page => page.nextOffset, refetchInterval: data.connected ? false : 5000,
  });
  const conversations = history.data?.pages.flatMap(p => p.items) ?? [];
  const skills = useQuery({ queryKey: ['agent-skills', workspace?.id], queryFn: () => api<{ skills: AgentSkill[]; errors?: { message: string; path: string }[] }>('agents/capabilities?workspaceId=' + workspace!.id + '&refresh=true'), enabled: skillsOpen && !!workspace && selectedAgent === 'codex', staleTime: 60000 });
  const matchingSkills = skills.data?.skills.filter(s => s.enabled && (s.name + s.description).toLowerCase().includes(skillSearch.toLowerCase())) ?? [];
  function storeDraft(target: string, value: ChatDraft) {
    draftsRef.current = { ...draftsRef.current, [target]: value }; setDrafts(draftsRef.current);
    try { saveChatDraft(localStorage, target, value); draftFailures.current.delete(target); if (!draftFailures.current.size) setDraftWarning(''); }
    catch { draftFailures.current.add(target); setDraftWarning('草稿未能保存到本机。当前输入仍在，请先复制备份后再离开页面。'); }
  }
  function changeView(patch: Partial<ChatView>) {
    const next = { ...viewRef.current, ...patch }, target = next.selected ?? 'new';
    if (!draftsRef.current[target]) {
      try { storeDraft(target, readChatDraft(localStorage, target)); }
      catch { draftFailures.current.add(target); setDraftWarning('这段对话的草稿读取失败，旧记录未删除。'); }
    }
    viewRef.current = next; setView(next);
    try { saveChatView(localStorage, next); draftFailures.current.delete('$view'); if (!draftFailures.current.size) setDraftWarning(''); }
    catch { draftFailures.current.add('$view'); setDraftWarning('无法保存当前工作位置，请先复制重要输入。'); }
  }
  function write(value: string) { storeDraft(key, { ...draftsRef.current[key], text: value, skillPaths: draftsRef.current[key]?.skillPaths ?? [] }); }
  function setSkillPaths(value: string[] | ((paths: string[]) => string[])) {
    const entry = draftsRef.current[key] ?? { text: '', skillPaths: [] };
    storeDraft(key, { ...entry, skillPaths: typeof value === 'function' ? value(entry.skillPaths) : value });
  }
  function choose(id: string | null) { changeView({ selected: id }); follow.current = true; setAway(false); setSkillsOpen(false); setRenaming(false); setManagementError(null); }
  useEffect(() => {
    if (follow.current && scroll.current) scroll.current.scrollTop = current?.turns.length ? scroll.current.scrollHeight : 0;
  }, [current?.turns.length, current?.turns.at(-1)?.events.at(-1)?.seq, selected]);
  useEffect(() => {
    if (!current) return;
    const entry = draftsRef.current[current.id];
    if (entry?.pending && current.turns.some(t => t.requestId === entry.pending!.id)) storeDraft(current.id, acknowledgeDraft(entry));
  }, [current]);
  const act = useCallback<Action>(async (task, action, body = {}) => {
    try { await api('agents/tasks/' + task.id + '/' + action, body); await client.invalidateQueries({ queryKey: ['agent-task'] }); await client.invalidateQueries({ queryKey: ['agents'] }); }
    catch (e) { toast.error((e as Error).message); }
  }, [client]);
  const redraft = useCallback((task: AgentTask) => {
    let next: ChatDraft;
    try { next = draftsRef.current.new ?? readChatDraft(localStorage, 'new'); }
    catch { toast.error('无法读取新对话草稿，请先检查存储；没有覆盖旧内容'); return; }
    if (next.text || next.pending || next.skillPaths.length) { toast.error('新对话中已有草稿，请先处理；没有覆盖原内容'); return; }
    storeDraft('new', { text: task.prompt, skillPaths: task.skillPaths ?? [] });
    changeView({ selected: null, agent: task.agent, mode: task.mode, workspaceId: current!.workspaceId });
    follow.current = true; setAway(false); setSkillsOpen(false); document.getElementById('agent-prompt')?.focus();
  }, [current?.workspaceId]);
  async function submit() {
    if (!prompt.trim() || sending || busy || stopped || !workspace || !installed || current?.archivedAt || connection?.auth === 'required' || selected && (!current || last && !last.threadId)) return;
    setSending(true);
    let id = selected;
    const entry = draftsRef.current[key], pending = entry.pending;
    const request = pending && pending.prompt === prompt && JSON.stringify(pending.skills) === JSON.stringify(skillPaths) ? pending : { prompt, skills: skillPaths, id: crypto.randomUUID() };
    storeDraft(key, { ...entry, pending: request });
    try {
      if (!id) {
        const c = await api<AgentConversation>('agents/conversations', { workspaceId: workspace.id, agent, mode }); id = c.id;
        storeDraft(c.id, draftsRef.current[key]); changeView({ selected: c.id }); storeDraft(key, { text: '', skillPaths: [] });
      }
      await api<AgentTask>('agents/conversations/' + id + '/messages', { prompt, requestId: request.id, skillPaths });
      const latest = draftsRef.current[id];
      storeDraft(id, latest.pending?.id === request.id ? acknowledgeDraft(latest) : latest);
      follow.current = true;
      await client.invalidateQueries({ queryKey: ['agent-task'] }); await client.invalidateQueries({ queryKey: ['agents'] });
    } catch (e) { toast.error((e as Error).message); await client.invalidateQueries({ queryKey: ['agents'] }); }
    finally { setSending(false); }
  }
  async function updateConversation(patch: { title?: string; archived?: boolean }) {
    if (!current) return;
    setManaging(true); setManagementError(null);
    try {
      await api('agents/conversations/' + current.id, patch); setRenaming(false); document.getElementById('conversation-menu-button')?.focus();
      await client.invalidateQueries({ queryKey: ['agent-task'] }); await client.invalidateQueries({ queryKey: ['agents'] });
    } catch (e) { setManagementError(e as Error); }
    finally { setManaging(false); }
  }
  async function exportConversation() {
    if (!current) return;
    setExporting(true);
    try {
      if (window.desktop) { const result = await window.desktop.exportConversation(current.id); if (result.saved) toast.success('对话已导出'); }
      else {
        const snapshot = await api<{ filename: string; markdown: string }>('agents/conversations/' + current.id + '/export');
        const url = URL.createObjectURL(new Blob(['\uFEFF' + snapshot.markdown], { type: 'text/markdown;charset=utf-8' })), link = document.createElement('a');
        link.href = url; link.download = snapshot.filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); toast.info('已交给浏览器下载');
      }
    } catch (e) { toast.error((e as Error).message); }
    finally { setExporting(false); }
  }
  function closeMenu() { document.getElementById('conversation-actions')?.hidePopover(); }
  return <div className="agent-chat agent-workspace">
    <div className="work-heading"><h1>Agent 对话</h1><Button className="new-task-button" variant="outline" disabled={sending} onClick={() => choose(null)}><Plus size={16} />新对话</Button></div>
    {data.error && <ErrorNotice error={data.error} />}
    {selected && live.error && <ErrorNotice error={live.error} />}
    {draftWarning && <p className="task-error" role="alert">{draftWarning}</p>}
    {stopped && <div className="task-notice" role="status">本地执行已停止。<Link to={product.data?.settings.emergencyStop ? '/admin/capabilities' : '/admin/agents'} className="underline underline-offset-4">前往设置解除</Link></div>}
    <div className="chat-workbench">
      <section className="chat-document task-document" aria-label="Agent 聊天">
        <header className="chat-context">
          <div><h2 title={current?.title ?? workspace?.cwd}>{current?.title ?? workspace?.name ?? '正在载入…'}</h2>{current && <span title={workspace?.cwd}><FolderOpen size={13} />{workspace?.name}</span>}</div>
          <Button className="context-permission" variant="ghost" popoverTarget="execution-scope" aria-label="执行范围与隐私" title="执行范围与隐私"><ShieldCheck size={15} />{selected ? selectedMode === 'read-only' ? '只读' : '目录内编辑' : '执行范围'}</Button>
          <div id="execution-scope" popover="auto" className="execution-scope-panel"><div><strong>执行范围</strong><Button size="icon" variant="ghost" popoverTarget="execution-scope" popoverTargetAction="hide" aria-label="关闭执行范围"><X size={15} /></Button></div><p>{name(selectedAgent)} · {selectedMode === 'read-only' ? '只读' : '目录内编辑'}</p><code>{workspace?.cwd}</code><p>任务和必要文件内容会发送给执行器配置的模型服务。本机执行不等于离线推理。</p><p>工作目录不是读取隔离。额外权限须审批；已发生的操作不会因停止而撤销。</p><p>未发送草稿只保存在当前应用的本机存储，不自动提交。</p><p className="scope-shortcut">Enter 发送 · Shift+Enter 换行</p></div>
          <Button size="icon" variant="ghost" aria-label="关联工作文件夹" title="关联工作文件夹" disabled={sending} onClick={() => setProjectOpen(!projectOpen)}><FolderOpen size={17} /></Button>
          {current && <><Button id="conversation-menu-button" className="conversation-menu-button" size="icon" variant="ghost" popoverTarget="conversation-actions" aria-label="对话操作" title="对话操作"><MoreHorizontal size={18} /></Button><div id="conversation-actions" popover="auto" className="conversation-menu">
            <button type="button" onClick={() => { closeMenu(); setTitle(current.title); setRenaming(true); }}><Pencil size={15} />重命名</button>
            <button type="button" disabled={exporting} title="导出正文、状态与工作目录，不含原始工具日志" onClick={() => { closeMenu(); void exportConversation(); }}><Download size={15} />导出 Markdown</button>
            <button type="button" disabled={busy || managing || sending} onClick={() => { closeMenu(); void updateConversation({ archived: !current.archivedAt }); }}>{current.archivedAt ? <ArchiveRestore size={15} /> : <Archive size={15} />}{current.archivedAt ? '恢复对话' : '归档对话'}</button>
          </div></>}
        </header>
        {renaming && <form className="conversation-rename" onSubmit={e => { e.preventDefault(); void updateConversation({ title }); }} onKeyDown={e => { if (e.key === 'Escape') { setRenaming(false); document.getElementById('conversation-menu-button')?.focus(); } }}><Input autoFocus aria-label="对话名称" value={title} maxLength={80} required onChange={e => setTitle(e.target.value)} /><Button size="sm" disabled={managing || !title.trim()}>保存</Button><Button type="button" variant="ghost" size="sm" onClick={() => setRenaming(false)}>取消</Button></form>}
        {managementError && <ErrorNotice error={managementError} />}
        {current?.archivedAt && <div className="archived-notice" role="status"><Archive size={15} /><span>已归档</span><Button size="sm" variant="ghost" disabled={managing} onClick={() => void updateConversation({ archived: false })}>恢复对话</Button></div>}
        {projectOpen && <form className="project-link-panel" onSubmit={async e => { e.preventDefault(); setProjectBusy(true); try { const w = await api<{ id: string }>('agents/workspaces', { cwd: projectPath, ...(projectName.trim() ? { name: projectName.trim() } : {}) }); changeView({ workspaceId: w.id }); choose(null); await client.invalidateQueries({ queryKey: ['agents'] }); setProjectOpen(false); } catch (error) { toast.error((error as Error).message); } finally { setProjectBusy(false); } }}><div><strong>关联工作文件夹</strong><Button type="button" variant="ghost" size="icon" aria-label="关闭关联文件夹" onClick={() => setProjectOpen(false)}><X size={15} /></Button></div><label htmlFor="project-directory" className="sr-only">工作文件夹</label><Directory id="project-directory" value={projectPath} onChange={setProjectPath} /><Input aria-label="项目名称，可选" placeholder="项目名称（可选）" value={projectName} onChange={e => setProjectName(e.target.value)} maxLength={80} /><Button disabled={projectBusy || !projectPath || sending} type="submit">关联并新建对话</Button></form>}
        <div className="chat-timeline">
          <div className="chat-scroll" ref={scroll} onScroll={e => { const el = e.currentTarget, near = el.scrollHeight - el.scrollTop - el.clientHeight < 80; follow.current = near; setAway(!near); }}>
            {selected && conversation.isPending ? <p className="inline-empty" role="status">正在恢复对话…</p> : conversation.error && selected ? <ErrorNotice error={conversation.error} /> : current?.turns.length ? <div className="conversation-messages">{current.turns.map(t => <Turn task={t} act={act} redraft={redraft} key={t.id} />)}</div> : <div className="chat-welcome"><span className="welcome-symbol"><MessageCircle size={27} strokeWidth={1.6} /></span><h2>从一句话开始。</h2><div className="chat-starters"><button onClick={() => write('帮我梳理一个想法，并先问我最需要澄清的问题。')}><MessageCircle size={15} />梳理想法</button><button onClick={() => setProjectOpen(true)}><FolderOpen size={15} />处理文件</button></div>{!installed && !data.isPending && <Link className="connection-setup" to="/admin/agents">连接 {name(selectedAgent)} →</Link>}</div>}
          </div>
          {away && !!current?.turns.length && <Button className="jump-latest" type="button" variant="outline" onClick={() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; follow.current = true; setAway(false); }}><ArrowDown size={14} />回到最新</Button>}
        </div>
        <form ref={form} className="chat-composer agent-composer" onSubmit={e => { e.preventDefault(); void submit(); }}>
          {!!skillPaths.length && <div className="selected-skills">{skillPaths.map(p => <button type="button" key={p} onClick={() => setSkillPaths(s => s.filter(x => x !== p))}><Sparkles size={12} />{skills.data?.skills.find(s => s.path === p)?.name ?? p.split(/[\\/]/).at(-2)}<X size={12} /></button>)}</div>}
          <label htmlFor="agent-prompt" className="sr-only">消息</label><Textarea id="agent-prompt" value={prompt} aria-description="Enter 发送，Shift+Enter 换行" placeholder={busy ? '先写下一条消息…' : '发送消息…'} rows={2} maxLength={32000} onChange={e => write(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); form.current?.requestSubmit(); } }} />
          <div className="chat-composer-toolbar"><div className="composer-context-controls">
            {!selected ? <><select aria-label="执行器" disabled={sending} value={agent} onChange={e => { changeView({ agent: e.target.value as typeof agent }); setSkillPaths([]); }}><option value="codex">Codex</option><option value="claude">Claude Code</option></select><select aria-label="工作上下文" disabled={sending} value={workspace?.id ?? workspaceId} onChange={e => { changeView({ workspaceId: e.target.value }); setSkillPaths([]); }}>{workspaceId && !workspace && <option value={workspaceId}>已失效的工作目录</option>}{data.data?.workspaces.map(w => <option value={w.id} key={w.id}>{w.name}</option>)}</select><select aria-label="新对话权限" disabled={sending} value={mode} onChange={e => changeView({ mode: e.target.value as typeof mode })}><option value="read-only">只读</option><option value="workspace-write">目录内编辑</option></select></> : <span className="composer-agent">{name(selectedAgent)}</span>}
            {selectedAgent === 'codex' && <details className="skills-picker" open={skillsOpen} onToggle={e => setSkillsOpen(e.currentTarget.open)}><summary aria-label="选择 Skills"><Sparkles size={15} /><span>Skills</span></summary><div className="skill-menu"><div className="skill-menu-heading"><strong>Skills</strong><Button type="button" size="icon" variant="ghost" aria-label="刷新 Skills" disabled={skills.isFetching} onClick={() => void skills.refetch()}><RefreshCw size={14} className={skills.isFetching ? 'animate-spin' : ''} /></Button><Button size="icon" variant="ghost" type="button" aria-label="关闭 Skills" onClick={() => setSkillsOpen(false)}><X size={14} /></Button></div><Input aria-label="搜索 Skills" value={skillSearch} onChange={e => setSkillSearch(e.target.value)} placeholder="搜索 Skills…" />{skills.isPending ? <p role="status">正在读取…</p> : skills.error ? <ErrorNotice error={skills.error} /> : <div className="skill-options">{matchingSkills.map(s => <label key={s.path}><input type="checkbox" checked={skillPaths.includes(s.path)} disabled={!skillPaths.includes(s.path) && skillPaths.length >= 8} onChange={e => setSkillPaths(paths => e.target.checked ? [...paths, s.path] : paths.filter(p => p !== s.path))} /><span><strong>{s.name}</strong><small>{s.description}</small></span></label>)}{!matchingSkills.length && <p className="skill-empty">{skillSearch ? '没有匹配的 Skill' : '未发现启用的 Skill'}</p>}</div>}<details className="skill-source"><summary>来源与权限</summary><p>由本机 Codex 提供。所需外部服务须另行配置，不会自动导入插件或凭据。</p></details>{skills.data?.errors?.map(e => <p role="alert" key={e.path}>{e.message}</p>)}</div></details>}
          </div>{busy ? <Button type="button" className="stop-chat" variant="outline" onClick={() => void act(last!, 'cancel')}><CircleStop size={16} />停止</Button> : <Button className="execute-button" type="submit" disabled={sending || stopped || !installed || connection?.auth === 'required' || !workspace || !!current?.archivedAt || !prompt.trim() || !!selected && (!current || !!last && !last.threadId)} aria-label="发送消息" title="发送 · Enter（Shift+Enter 换行）">{sending ? <Loader2 size={17} className="animate-spin" /> : <ArrowUp size={17} />}</Button>}</div>
          {connection?.auth === 'required' && <p className="composer-error"><Link to="/admin/agents">请先登录 {name(selectedAgent)}，然后重新检查连接。</Link></p>}
          {!selected && workspaceId && !workspace && data.data && <p className="composer-error">之前选择的工作目录不可用，请重新选择。</p>}
          {last && !last.threadId && !busy && <p className="composer-error">这轮未建立可续接上下文，请新建对话。历史不会删除。</p>}
        </form>
      </section>
      <aside className="chat-index task-index">
        <div className="task-index-heading"><strong>对话</strong><span className={'connection-dot ' + (data.connected ? 'connected' : '')} title={data.connected ? '实时连接' : '连接中断，定时刷新'} role="img" aria-label={data.connected ? '实时连接' : '连接中断，定时刷新'} /></div>
        <div className="history-view-switch" role="group" aria-label="对话范围"><button type="button" aria-pressed={!archived} onClick={() => setArchived(false)}>最近</button><button type="button" aria-pressed={archived} onClick={() => setArchived(true)}>已归档</button></div>
        <div className="chat-history-filter"><label className="chat-history-search"><Search size={14} /><Input aria-label="搜索对话" placeholder="搜索全部正文" maxLength={200} value={search} onChange={e => setSearch(e.target.value)} /></label><select aria-label="按项目筛选对话" value={filter} onChange={e => setFilter(e.target.value)}><option value="">全部对话</option>{data.data?.workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select></div>
        {history.error && <ErrorNotice error={history.error} />}
        <div className="chat-history-rows">{history.isPending || search !== debouncedSearch ? <p className="inline-empty" role="status">正在查找…</p> : conversations.length ? conversations.map(c => <button className={'chat-history-row task-row ' + (selected === c.id ? 'selected' : '')} key={c.id} disabled={sending} aria-pressed={selected === c.id} onClick={() => choose(c.id)}><span className="task-row-title">{c.title}</span><span className="chat-history-meta"><span>{name(c.agent)}</span><span className={'state-' + c.state} title={c.state ? states[c.state] : '未开始'}>{c.state === 'completed' ? <><Check size={13} /><span className="sr-only">已完成</span></> : c.state ? states[c.state] : '未开始'}</span></span></button>) : !history.error && <p className="inline-empty">{search || filter ? '没有匹配的对话' : archived ? '暂无归档' : '暂无对话'}</p>}{history.hasNextPage && <Button className="history-load-more" variant="ghost" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>{history.isFetchingNextPage ? '正在读取…' : '加载更多'}</Button>}</div>
        {!data.connected && !data.isPending && <div className="task-index-foot" role="status">连接中断，正在定时刷新</div>}
      </aside>
    </div>
  </div>;
}
