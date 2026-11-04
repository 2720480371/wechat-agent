import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, realpathSync, mkdirSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import { atomicJson } from './protocol/session.js';

const Agent = z.enum(['codex', 'claude']);
const Mode = z.enum(['read-only', 'workspace-write']);
const Prompt = z.string().trim().min(1).max(32000);
const TaskInput = z.object({ agent: Agent, cwd: z.string().min(1).max(4096), prompt: Prompt, mode: Mode.default('read-only'), resumeTaskId: z.string().uuid().optional(), conversationId: z.string().uuid().optional(), requestId: z.string().uuid().optional(), skillPaths: z.array(z.string().max(4096)).max(8).optional() }).strict();
const ChatInput = z.object({ prompt: Prompt, requestId: z.string().uuid(), skillPaths: z.array(z.string().max(4096)).max(8).default([]) }).strict();
const WorkspaceInput = z.object({ name: z.string().trim().min(1).max(80).optional(), cwd: z.string().min(1).max(4096) }).strict();
const ConversationInput = z.object({ workspaceId: z.string().uuid().optional(), agent: Agent.default('codex'), mode: Mode.default('read-only') }).strict();
const ConversationEdit = z.object({ title: z.string().trim().min(1).max(80).regex(/^[^\r\n\x00-\x1f]+$/, '名称不能包含换行或控制字符').optional(), archived: z.boolean().optional() }).strict().refine(v => v.title !== undefined || v.archived !== undefined, '请选择要修改的内容');
const HistoryQuery = z.object({ search: z.string().trim().max(200).default(''), workspaceId: z.string().uuid().optional(), archived: z.enum(['active', 'archived']).default('active'), offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict();
const Questions = z.array(z.object({ id: z.string(), header: z.string(), question: z.string(), isSecret: z.boolean().optional(), isOther: z.boolean().optional(), options: z.array(z.object({ label: z.string(), description: z.string() })).nullable().optional() })).min(1).max(10);
const Binding = z.object({ id: z.string().uuid(), accountId: z.string().min(1).max(256), peerId: z.string().min(1).max(256), senderId: z.string().max(256).default(''), agent: Agent, cwd: z.string().min(1).max(4096), mode: Mode.default('read-only'), enabled: z.boolean() }).strict();
export interface AgentWechatRequest { binding: z.infer<typeof Binding>; senderId: string; messageId: string; mentioned: boolean }
const Settings = z.object({ paths: z.object({ codex: z.string().max(4096).default(''), claude: z.string().max(4096).default('') }).default({ codex: '', claude: '' }), bindings: z.array(Binding).max(128).default([]), stopped: z.boolean().default(false) });
type AgentId = z.infer<typeof Agent>;
type State = 'starting' | 'running' | 'approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export interface AgentEvent { seq: number; time: number; type: string; text: string }
export interface AgentWorkItem { id: string; type: string; title: string; state: 'running' | 'completed' | 'failed'; detail: string; output: string }
export interface AgentWorkspace { id: string; name: string; cwd: string; managed: boolean }
export interface AgentConversation { id: string; workspaceId: string; title: string; agent: AgentId; mode: z.infer<typeof Mode>; source: string; createdAt: number; updatedAt: number; customTitle?: boolean; archivedAt?: number }
export interface AgentSkill { name: string; description: string; path: string; scope: string; enabled: boolean }
export interface AgentTask { id: string; agent: AgentId; cwd: string; prompt: string; mode: z.infer<typeof Mode>; state: State; createdAt: number; endedAt?: number; threadId?: string; error?: string; result: string; source: string; events: AgentEvent[]; conversationId?: string; resumeTaskId?: string; requestId?: string; skillPaths?: string[]; items?: AgentWorkItem[]; plan?: { step: string; status: string }[]; question?: { id: string; questions: z.infer<typeof Questions> }; approval?: { id: string; kind: string; detail: string }; wechat?: AgentWechatRequest }
export interface AgentConnection { id: AgentId | 'dsh'; name: string; path: string; installed: boolean; version?: string; auth: 'unknown' | 'authenticated' | 'required'; error?: string; checkedAt?: number; transport: string; capabilities: string[] }
const active = (t: AgentTask) => ['starting', 'running', 'approval'].includes(t.state);
const text = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? '';
function checkDirectory(directory: string) { if (!path.isAbsolute(directory)) throw new Error('工作目录必须是绝对路径'); const result = realpathSync(directory); if (!statSync(result).isDirectory()) throw new Error('工作目录不存在'); return result; }
function executable(file: string, id?: AgentId) { if (!path.isAbsolute(file) || !existsSync(file) || !statSync(file).isFile() || (process.platform === 'win32' && !file.endsWith('.exe')) || id && path.basename(file).toLowerCase() !== id + (process.platform === 'win32' ? '.exe' : '')) throw new Error('请选择对应的 codex.exe 或 claude.exe，不运行 Shell、任意程序或 .cmd 包装'); return realpathSync(file); }
function discover(id: AgentId) {
  const home = os.homedir(), local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData/Local');
  const candidates = (process.env.PATH ?? '').split(path.delimiter).map(p => path.join(p, id + (process.platform === 'win32' ? '.exe' : '')));
  candidates.push(path.join(home, '.local/bin', id + '.exe'));
  if (id === 'codex') {
    const dir = path.join(local, 'OpenAI/Codex/bin');
    if (existsSync(dir)) candidates.push(...readdirSync(dir).map(n => path.join(dir, n, 'codex.exe')).filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs));
  }
  return candidates.find(f => existsSync(f) && statSync(f).isFile()) ?? '';
}
function run(file: string, args: string[]) { return new Promise<{ code: number; output: string }>(resolve => execFile(file, args, { windowsHide: true, timeout: 15000, maxBuffer: 128 * 1024 }, (e, out, err) => resolve({ code: e ? 1 : 0, output: (out + err).trim().slice(0, 2000) }))); }

/** An owned stdio server only. Never attaches to another terminal or process. */
class CodexRpc {
  child: ChildProcess;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  constructor(file: string, cwd: string, onMessage: (m: any) => void, onExit: (error: string) => void) {
    this.child = spawn(file, ['app-server'], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    this.child.stderr!.on('data', b => { stderr = (stderr + b).slice(-4000); });
    createInterface({ input: this.child.stdout! }).on('line', line => {
      let m: any; try { m = JSON.parse(line); } catch { onExit('Agent 返回非 JSON 协议数据'); this.stop(); return; }
      const p = m.method ? undefined : this.pending.get(m.id);
      if (p) { clearTimeout(p.timer); this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
      else onMessage(m);
    });
    this.child.once('error', e => onExit(e.message));
    this.child.once('exit', code => { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Agent 连接已关闭')); } this.pending.clear(); onExit(`Agent 进程退出 (${code}) ${stderr}`); });
  }
  send(m: unknown) { if (!this.child.stdin?.writable) throw new Error('Agent 已断开'); this.child.stdin.write(JSON.stringify(m) + '\n'); }
  request(method: string, params: unknown) { const id = ++this.seq; return new Promise<any>((resolve, reject) => { const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 响应超时`)); }, 30000); this.pending.set(id, { resolve, reject, timer }); this.send({ id, method, params }); }); }
  async initialize() { await this.request('initialize', { clientInfo: { name: 'wechat_workbench', title: 'Wechat Agent', version: '0.3.5' }, capabilities: { experimentalApi: true } }); this.send({ method: 'initialized', params: {} }); }
  stop() { if (this.child.exitCode === null && this.child.pid) { if (process.platform === 'win32') execFile('taskkill.exe', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true }, () => {}); else this.child.kill('SIGTERM'); } }
}

export class LocalAgents {
  replyHandler?: (task: AgentTask, signal: AbortSignal, valid: () => boolean) => Promise<{ serverMessageIds?: string[] }>;
  settings: z.infer<typeof Settings>;
  tasks: AgentTask[];
  workspaces: AgentWorkspace[];
  conversations: AgentConversation[];
  private contextFile: string;
  private contextDirty = true;
  private skillCatalog = new Map<string, AgentSkill[]>();
  private file: string;
  private snapshots: string;
  private dirty = new Set<AgentTask>();
  private timer?: NodeJS.Timeout;
  private queued = new Map<string, AgentEvent[]>();
  private owners = new Map<string, { stop: () => void; approve?: (accept: boolean) => void; answer?: (answers: Record<string, { answers: string[] }>) => void }>();
  private connections?: AgentConnection[];
  private seen = new Set<string>();
  private replies = new Map<string, { controller: AbortController; finished: Promise<void> }>();
  constructor(readonly directory: string, private changed: (task: AgentTask) => void = () => {}, private canRun: (source: string) => boolean = () => true) {
    mkdirSync(directory, { recursive: true }); this.file = path.join(directory, 'settings.json');
    this.settings = Settings.parse(existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {});
    // Keep the legacy file intact. Atomic per-task snapshots overlay it without rewriting history.
    const records = path.join(directory, 'tasks.json');
    if (!existsSync(records)) atomicJson(records, []);
    const legacy: AgentTask[] = JSON.parse(readFileSync(records, 'utf8'));
    const rows = new Map(legacy.map((task, index) => [task.id, { index, task }]));
    this.snapshots = path.join(directory, 'task-snapshots'); mkdirSync(this.snapshots, { recursive: true });
    for (const file of readdirSync(this.snapshots).filter(f => /^[\da-f-]{36}\.json$/i.test(f))) {
      const row: { index: number; task: AgentTask } = JSON.parse(readFileSync(path.join(this.snapshots, file), 'utf8'));
      if (!Number.isSafeInteger(row.index) || row.index < 0 || row.task?.id + '.json' !== file) throw new Error('任务快照无效：' + file);
      rows.set(row.task.id, row);
    }
    this.tasks = [...rows.values()].sort((a, b) => a.index - b.index).map(row => row.task);
    this.contextFile = path.join(directory, 'conversations.json');
    const context = existsSync(this.contextFile) ? JSON.parse(readFileSync(this.contextFile, 'utf8')) : { workspaces: [], conversations: [] };
    this.workspaces = context.workspaces; this.conversations = context.conversations;
    if (!this.workspaces.some(w => w.managed)) { const cwd = path.join(directory, 'workspace'); mkdirSync(cwd, { recursive: true }); this.workspaces.unshift({ id: randomUUID(), name: '独立对话', cwd, managed: true }); }
    for (const task of this.tasks) {
      if (!task.conversationId) {
        const previous = this.tasks.find(t => t.id === task.resumeTaskId && t.source === task.source && t.cwd === task.cwd && t.agent === task.agent && t.mode === task.mode);
        const workspace = this.workspaces.find(w => w.cwd === task.cwd) ?? this.addWorkspace(task.cwd, path.basename(task.cwd) || task.cwd);
        const conversation = previous?.conversationId ? this.conversations.find(c => c.id === previous.conversationId)! : { id: randomUUID(), workspaceId: workspace.id, title: task.prompt.slice(0, 60), agent: task.agent, mode: task.mode, source: task.source, createdAt: task.createdAt, updatedAt: task.createdAt };
        if (!this.conversations.includes(conversation)) this.conversations.push(conversation);
        task.conversationId = conversation.id; conversation.updatedAt = Math.max(conversation.updatedAt, task.createdAt); this.dirty.add(task);
      }
      if (active(task)) { task.state = 'interrupted'; task.error = '上次服务退出，未自动重放；请检查可能已产生的副作用'; task.endedAt = Date.now(); delete task.approval; delete task.question; this.dirty.add(task); }
    }
    this.flush();
  }
  private flush() {
    clearTimeout(this.timer); this.timer = undefined;
    for (const [id, rows] of this.queued) { appendFileSync(path.join(this.directory, id + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 }); this.queued.delete(id); }
    if (this.contextDirty) { atomicJson(this.contextFile, { workspaces: this.workspaces, conversations: this.conversations }); this.contextDirty = false; }
    for (const task of this.dirty) { atomicJson(path.join(this.snapshots, task.id + '.json'), { index: this.tasks.indexOf(task), task }); this.dirty.delete(task); }
  }
  private addWorkspace(cwd: string, name: string) { const w = { id: randomUUID(), cwd, name, managed: false }; this.workspaces.push(w); this.contextDirty = true; return w; }
  createWorkspace(raw: unknown) { const input = WorkspaceInput.parse(raw), cwd = checkDirectory(input.cwd); const w = this.workspaces.find(w => w.cwd === cwd) ?? this.addWorkspace(cwd, input.name ?? (path.basename(cwd) || cwd)); this.flush(); return w; }
  createConversation(raw: unknown, source = 'desktop') { const input = ConversationInput.parse(raw), workspace = this.workspace(input.workspaceId); const c: AgentConversation = { id: randomUUID(), workspaceId: workspace.id, title: '新对话', agent: input.agent, mode: input.mode, source, createdAt: Date.now(), updatedAt: Date.now() }; this.conversations.push(c); this.contextDirty = true; this.flush(); return c; }
  private workspace(id?: string) { const w = id ? this.workspaces.find(w => w.id === id) : this.workspaces.find(w => w.managed); if (!w) throw new Error('项目不存在'); return w; }
  conversation(id: string) { const c = this.conversations.find(c => c.id === id); if (!c) throw new Error('对话不存在'); return { ...c, workspace: this.workspace(c.workspaceId), turns: this.tasks.filter(t => t.conversationId === id) }; }
  private conversationRows() { const summaries = new Map<string, { count: number; last: AgentTask }>(); for (const t of this.tasks) if (t.conversationId) summaries.set(t.conversationId, { count: (summaries.get(t.conversationId)?.count ?? 0) + 1, last: t }); return this.conversations.map(c => { const summary = summaries.get(c.id), last = summary?.last; return { ...c, turnCount: summary?.count ?? 0, state: last?.state, preview: last?.prompt.slice(0, 90) ?? '', canContinue: !last || !!last.threadId, activeTaskId: last && active(last) ? last.id : undefined }; }).sort((a,b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id)); }
  conversationList() { return this.conversationRows().filter(c => !c.archivedAt).slice(0, 200); }
  conversationPage(raw: unknown) {
    const q = HistoryQuery.parse(raw), needle = q.search.toLocaleLowerCase(), matches = new Set<string>();
    if (needle) for (const t of this.tasks) if (t.conversationId && (t.prompt.toLocaleLowerCase().includes(needle) || t.result.toLocaleLowerCase().includes(needle))) matches.add(t.conversationId);
    const rows = this.conversationRows().filter(c => (!!c.archivedAt === (q.archived === 'archived')) && (!q.workspaceId || c.workspaceId === q.workspaceId) && (!needle || c.title.toLocaleLowerCase().includes(needle) || matches.has(c.id)));
    return { items: rows.slice(q.offset, q.offset + q.limit), total: rows.length, nextOffset: q.offset + q.limit < rows.length ? q.offset + q.limit : undefined };
  }
  updateConversation(id: string, raw: unknown) {
    const edit = ConversationEdit.parse(raw), current = this.conversation(id), c = this.conversations.find(c => c.id === id)!;
    if (edit.archived === true && current.turns.some(active)) throw new Error('执行中的对话不能归档，请先停止或等待完成');
    if (edit.title !== undefined) { c.title = edit.title; c.customTitle = true; }
    if (edit.archived === true) c.archivedAt = Date.now(); else if (edit.archived === false) delete c.archivedAt;
    c.updatedAt = Date.now(); this.contextDirty = true; this.flush(); return c;
  }
  exportConversation(id: string) {
    const c = this.conversation(id), states = { starting: '正在连接', running: '执行中', approval: '等待回应', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断' };
    const parts = [`# ${c.title}`, `执行器：${c.agent === 'codex' ? 'Codex' : 'Claude Code'}\n\n工作目录：${c.workspace.cwd}\n\n权限：${c.mode === 'read-only' ? '只读' : '目录内编辑'}`, '本文件是导出时的正文快照，不包含原始工具日志、审批详情或未发送草稿。'];
    for (const [i, t] of c.turns.entries()) {
      parts.push(`## 第 ${i + 1} 轮 · 用户`, t.prompt, `## 第 ${i + 1} 轮 · ${states[t.state]}`, t.result || '（暂无正文）');
      if (t.error) parts.push(`状态说明：${t.error}`);
    }
    const title = c.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80).replace(/[. ]+$/, '');
    return { filename: `对话-${title || c.id.slice(0, 8)}.md`, markdown: parts.join('\n\n') + '\n' };
  }
  async sendMessage(id: string, raw: unknown, source = 'desktop') {
    const input = ChatInput.parse(raw), c = this.conversation(id);
    if (c.source !== source) throw new Error('不能从其他来源续接该对话');
    const previous = c.turns.at(-1), duplicate = c.turns.find(t => t.requestId === input.requestId);
    if (duplicate) { if (duplicate.prompt !== input.prompt || JSON.stringify(duplicate.skillPaths ?? []) !== JSON.stringify(input.skillPaths)) throw new Error('同一提交标识不能对应不同内容'); return duplicate; }
    if (c.archivedAt) throw new Error('对话已归档，请先恢复后再继续');
    if (previous && active(previous)) throw new Error('当前对话仍在执行，请等待或先停止');
    if (previous && !previous.threadId) throw new Error('上一轮没有建立可续接的执行器会话，请新建对话；历史仍保留');
    return this.launch({ agent: c.agent, mode: c.mode, cwd: c.workspace.cwd, prompt: input.prompt, conversationId: id, requestId: input.requestId, skillPaths: input.skillPaths, resumeTaskId: previous?.id }, source);
  }
  async capabilities(workspaceId?: string, refresh = false) {
    const w = this.workspace(workspaceId), cwd = checkDirectory(w.cwd), cached = this.skillCatalog.get(cwd);
    if (cached && !refresh) return { skills: cached };
    const connection = (await this.discover()).find(c => c.id === 'codex');
    if (!connection?.installed || !connection.version) throw new Error('请先配置可用的 Codex 执行器，Claude 暂不提供此 Skills 目录');
    const rpc = new CodexRpc(connection.path, cwd, () => {}, () => {});
    try { await rpc.initialize(); const response = await rpc.request('skills/list', { cwds: [cwd], forceReload: refresh });
      const catalog = z.object({ data: z.array(z.object({ skills: z.array(z.object({ name: z.string(), description: z.string(), path: z.string(), scope: z.string(), enabled: z.boolean() })), errors: z.array(z.object({ message: z.string(), path: z.string() })) })) }).parse(response);
      const skills = catalog.data.flatMap(e => e.skills); this.skillCatalog.set(cwd, skills); return { skills, errors: catalog.data.flatMap(e => e.errors) };
    } finally { rpc.stop(); }
  }
  private event(t: AgentTask, type: string, value: unknown) {
    const row = { seq: (t.events.at(-1)?.seq ?? 0) + 1, time: Date.now(), type, text: text(value).slice(0, 16000) };
    t.events.push(row); if (t.events.length > 500) t.events.shift();
    this.dirty.add(t);
    this.queued.set(t.id, [...(this.queued.get(t.id) ?? []), row]);
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 300);
    this.changed(t);
  }
  private finish(t: AgentTask, state: State, error?: string) {
    if (!active(t)) return;
    t.state = state; t.endedAt = Date.now(); t.error = error; delete t.approval; delete t.question;
    this.event(t, 'state', error ?? state); this.owners.get(t.id)?.stop(); this.owners.delete(t.id); this.flush();
    if (state !== 'completed' || !t.wechat || !t.result.trim() || !this.replyHandler) return;
    if (!this.replyAllowed(t)) { this.event(t, 'wechat-reply', { delivery: 'cancelled', detail: '任务完成时回复授权已失效，结果保留在桌面' }); this.flush(); return; }
    const controller = new AbortController(), valid = () => this.replyAllowed(t);
    const finished = Promise.resolve().then(async () => {
      if (!valid()) controller.abort();
      controller.signal.throwIfAborted();
      const result = await this.replyHandler!(t, controller.signal, valid);
      this.event(t, 'wechat-reply', { delivery: 'server-ack', ids: result.serverMessageIds });
    }).catch(error => {
      this.event(t, 'wechat-reply', { delivery: controller.signal.aborted || !valid() || error?.name === 'AbortError' ? 'cancelled' : 'unknown', detail: '微信回复未完成，未自动重发；执行结果保留在桌面' });
    }).finally(() => { this.replies.delete(t.id); this.flush(); });
    this.replies.set(t.id, { controller, finished });
  }
  private replyAllowed(t: AgentTask) {
    const request = t.wechat, b = request?.binding;
    if (!b || t.source !== 'wechat:' + b.id || this.settings.stopped || !this.canRun(t.source)) return false;
    const current = this.settings.bindings.find(x => x.id === b.id);
    return !!current?.enabled && JSON.stringify(current) === JSON.stringify(b) && t.agent === b.agent && t.cwd === b.cwd && t.mode === b.mode &&
      (b.peerId.endsWith('@chatroom') ? request.mentioned && b.senderId === request.senderId : request.senderId === b.peerId);
  }
  cancelInvalidReplies() { for (const [id, reply] of this.replies) if (!this.replyAllowed(this.get(id))) reply.controller.abort(); }
  save(raw: unknown) {
    const next = Settings.parse(raw), previous = this.settings;
    for (const [id,p] of Object.entries(next.paths)) if (p) executable(p, id as AgentId);
    for (const b of next.bindings) b.cwd = checkDirectory(b.cwd);
    if (new Set(next.bindings.map(b => [b.accountId, b.peerId, b.senderId].join(':'))).size !== next.bindings.length) throw new Error('同一微信主体不能有重复 Agent 绑定');
    atomicJson(this.file, next); this.settings = next; this.connections = undefined; this.skillCatalog.clear();
    for (const t of this.tasks) if (active(t)) {
      const channel = next.bindings.find(b => 'wechat:'+b.id === t.source);
      const old = previous.bindings.find(b => 'wechat:'+b.id === t.source);
      if (next.stopped || t.source.startsWith('wechat:') && (!channel?.enabled || JSON.stringify(channel) !== JSON.stringify(old))) this.cancel(t.id);
    }
    this.cancelInvalidReplies();
    return next;
  }
  async discover(refresh = false) {
    if (this.connections && !refresh) return this.connections;
    this.connections = await Promise.all((['codex', 'claude'] as const).map(async id => {
      const file = this.settings.paths[id] || discover(id);
      const result: AgentConnection = { id, name: id === 'codex' ? 'Codex' : 'Claude Code', path: file, installed: !!file, auth: 'unknown', transport: id === 'codex' ? 'app-server · stdio JSON-RPC' : 'Claude Agent SDK · 本机执行器', capabilities: ['提交', '事件流', '审批', '取消', '本应用会话续接'] };
      if (file) {
        let resolved: string;
        try { resolved = executable(file, id); } catch (e) { result.installed = false; result.error = String(e); return result; }
        const v = await run(resolved, ['--version']);
        if (v.code || !(id === 'codex' ? /codex(?:-cli)?\s+\d/i : /Claude Code/i).test(v.output)) result.error = v.output || '执行器产品身份检查失败';
        else {
          result.version = v.output; const auth = await run(file, id === 'codex' ? ['login', 'status'] : ['auth', 'status', '--json']);
          result.auth = auth.code === 0 && id === 'codex' ? 'authenticated' : auth.code ? 'required' : 'unknown';
          if (id === 'claude' && !auth.code) { let state; try { state = JSON.parse(auth.output); } catch { result.error = 'Claude 登录状态不是受支持的 JSON，未判定已登录'; } if (typeof state?.loggedIn === 'boolean') result.auth = state.loggedIn ? 'authenticated' : 'required'; }
          if (auth.code) result.error = auth.output;
        }
        result.checkedAt = Date.now();
      }
      return result;
    }));
    this.connections.push({ id: 'dsh', name: 'DSH', path: '', installed: false, auth: 'unknown', transport: '产品身份待确认，未实现适配', capabilities: [] }); return this.connections;
  }
  list() { return this.tasks.slice(-200).reverse().map(({ events, result, items, plan, question, ...t }) => ({ ...t, prompt: t.prompt.slice(0, 200), eventCount: events.at(-1)?.seq ?? 0 })); }
  get(id: string) { const t = this.tasks.find(t => t.id === id); if (!t) throw new Error('任务不存在'); return t; }
  async start(raw: unknown, source = 'desktop', wechat?: AgentWechatRequest) {
    return this.launch(TaskInput.parse(raw), source, wechat);
  }
  private async launch(input: z.infer<typeof TaskInput>, source: string, wechat?: AgentWechatRequest) {
    input.cwd = checkDirectory(input.cwd);
    const previous = input.resumeTaskId ? this.get(input.resumeTaskId) : undefined;
    if (previous) {
      if (input.conversationId && input.conversationId !== previous.conversationId) throw new Error('续接任务不属于该对话');
      input.conversationId ??= previous.conversationId;
    }
    const receipt = () => {
      const task = input.requestId ? this.tasks.find(t => t.requestId === input.requestId && t.source === source) : undefined;
      if (task && (task.agent !== input.agent || task.cwd !== input.cwd || task.mode !== input.mode || task.prompt !== input.prompt || task.resumeTaskId !== input.resumeTaskId || input.conversationId && task.conversationId !== input.conversationId || JSON.stringify(task.skillPaths ?? []) !== JSON.stringify(input.skillPaths ?? []))) throw new Error('同一提交标识不能对应不同内容或执行范围');
      return task;
    };
    const accepted = receipt(); if (accepted) return accepted;
    if (this.settings.stopped) throw new Error('Agent 紧急停止中，请先在权限设置解除');
    if (this.tasks.filter(active).length >= 2) throw new Error('已有两个本地任务在执行，请完成或取消后再提交');
    const channel = this.settings.bindings.find(b=>'wechat:'+b.id===source);
    const connection = (await this.discover()).find(c => c.id === input.agent)!;
    if (input.skillPaths?.length) { if (input.agent !== 'codex') throw new Error('该执行器不支持显式 Skills 选择'); const workspace = this.workspaces.find(w => w.cwd === input.cwd) ?? this.addWorkspace(input.cwd, path.basename(input.cwd) || input.cwd); const skills = (await this.capabilities(workspace.id)).skills; if (input.skillPaths.some(p => !skills.some(s => s.path === p && s.enabled))) throw new Error('Skill 不在执行器可用目录中，请刷新后重选'); }
    const concurrentReceipt = receipt(); if (concurrentReceipt) return concurrentReceipt;
    if (this.settings.stopped || !this.canRun(source)) throw new Error('停止或授权已失效，未启动任务');
    if (source.startsWith('wechat:') && (!channel?.enabled || JSON.stringify(channel) !== JSON.stringify(this.settings.bindings.find(b=>'wechat:'+b.id===source)))) throw new Error('微信调用授权已改变，未启动任务');
    if (this.tasks.filter(active).length >= 2) throw new Error('已有两个本地任务在执行');
    if (!connection.installed || connection.error && !connection.version) throw new Error(connection.error ?? '未安装该 Agent，请在连接设置中配置');
    if (input.conversationId) { const c = this.conversation(input.conversationId); if (c.source !== source || c.agent !== input.agent || c.mode !== input.mode || c.workspace.cwd !== input.cwd) throw new Error('对话项目、执行器、权限或来源不匹配'); if (c.archivedAt) throw new Error('对话已归档，请先恢复后再继续'); if (c.turns.some(active)) throw new Error('当前对话仍在执行'); if (c.turns.length && !previous) throw new Error('已有对话请通过消息接口续接，不能重新启动独立上下文'); }
    if (previous && (active(previous) || !previous.threadId || previous.agent !== input.agent || previous.cwd !== input.cwd || previous.mode !== input.mode || previous.source !== source)) throw new Error('只能续接本应用同目录、同权限、同来源的已结束会话');
    if (!input.conversationId) { const workspace = this.workspaces.find(w => w.cwd === input.cwd) ?? this.addWorkspace(input.cwd, path.basename(input.cwd) || input.cwd); input.conversationId = this.createConversation({ workspaceId: workspace.id, agent: input.agent, mode: input.mode }, source).id; }
    const conversation = this.conversations.find(c => c.id === input.conversationId)!; conversation.updatedAt = Date.now(); this.contextDirty = true; if (!conversation.customTitle && !this.tasks.some(t => t.conversationId === conversation.id)) conversation.title = input.prompt.slice(0, 60);
    const task: AgentTask = { id: randomUUID(), ...input, state: 'starting', createdAt: Date.now(), result: '', source, events: [], items: [], ...(wechat ? { wechat } : {}) };
    this.tasks.push(task); this.event(task, 'submitted', { agent: input.agent, cwd: input.cwd, mode: input.mode, source }); this.flush();
    void (input.agent === 'codex' ? this.codex(task, connection.path, previous?.threadId) : this.claude(task, connection.path, previous?.threadId)).catch(e => this.finish(task, 'failed', String(e)));
    return task;
  }
  private async codex(t: AgentTask, file: string, resume?: string) {
    const approvals: { id: string | number; method: string; params: unknown }[] = [];
    let finalText = '';
    const presentApproval = () => {
      const next = approvals[0]; if (!next || !active(t)) return;
      const params = next.params as Record<string, unknown>;
      t.state = 'approval';
      if (next.method === 'item/tool/requestUserInput') {
        const questions = Questions.safeParse(params.questions);
        if (!questions.success) { rpc.send({ id: next.id, error: { code: -32602, message: '不支持的问题格式' } }); approvals.shift(); t.state = 'running'; this.event(t, 'unsupported-request', '执行器问题格式无效，未自动作答'); presentApproval(); return; }
        t.question = { id: String(next.id), questions: questions.data }; this.event(t, 'question', { id: t.question.id, questions: questions.data });
        this.owners.get(t.id)!.answer = answers => { rpc.send({ id: next.id, result: { answers } }); approvals.shift(); delete t.question; t.state = 'running'; this.event(t, 'answer', `已回答 ${questions.data.length} 个问题，答案未写入应用事件日志`); presentApproval(); }; return;
      }
      t.approval = { id: String(next.id), kind: next.method.includes('commandExecution') ? '执行命令' : '修改文件', detail: params.command ? [params.reason, params.command, params.cwd ? '工作目录：'+params.cwd : ''].filter(Boolean).join('\n\n') : JSON.stringify(params,null,2) }; this.event(t, 'approval', next.params);
      this.owners.get(t.id)!.approve = accept => {
        const available = params.availableDecisions as unknown[] | undefined;
        rpc.send({ id: next.id, result: { decision: accept ? 'accept' : !available || available.includes('decline') ? 'decline' : 'cancel' } }); approvals.shift(); delete t.approval; t.state = 'running'; this.event(t, 'decision', accept ? '允许本次操作' : '拒绝本次操作'); presentApproval();
      };
    };
    const rpc = new CodexRpc(file, t.cwd, m => {
      if (!active(t)) return;
      const p = m.params ?? {}, method = m.method ?? '';
      if (m.id !== undefined && method) {
        if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput'].includes(method)) {
          approvals.push({ id: m.id, method, params: p }); if (approvals.length === 1) presentApproval();
        } else { rpc.send({ id: m.id, error: { code: -32601, message: '此交互尚未支持，请在原 Agent 客户端处理；本应用未自动授权' } }); this.event(t, 'unsupported-request', { method, params: p }); }
        return;
      }
      if (method === 'item/agentMessage/delta') { t.result = (t.result + (p.delta ?? '')).slice(-512000); this.event(t, 'output', p.delta); }
      else if (method === 'turn/completed') { const status = p.turn?.status; if (t.wechat && status === 'completed') t.result = finalText; this.finish(t, status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed', p.turn?.error?.message); }
      else if (method === 'item/completed' && p.item?.type === 'agentMessage') { t.result = p.item.text ?? t.result; if (p.item.phase !== 'commentary') finalText = p.item.text ?? ''; this.event(t, 'message', p.item.text); }
      else if ((method === 'item/started' || method === 'item/completed') && p.item && !['agentMessage', 'reasoning', 'userMessage'].includes(p.item.type)) { this.workItem(t, p.item, method === 'item/completed'); this.event(t, method, p); }
      else if (method === 'turn/plan/updated') { const plan = z.array(z.object({ step: z.string(), status: z.string() })).safeParse(p.plan); if (plan.success) t.plan = plan.data; this.event(t, method, p); }
      else if (method === 'item/commandExecution/outputDelta') { const item = t.items?.find(i => i.id === p.itemId); if (item) item.output = (item.output + text(p.delta)).slice(-16000); this.event(t, 'tool-output', p.delta); }
      else if (method && !method.includes('delta')) this.event(t, method, p);
    }, e => this.finish(t, 'failed', e));
    this.owners.set(t.id, { stop: () => rpc.stop() });
    this.event(t, 'executor', { ownedPid: rpc.child.pid, transport: 'stdio' });
    await rpc.initialize(); if (!active(t)) return;
    const configuration = await rpc.request('config/read', { includeLayers: false });
    // A local executor's model/login is reused, not this development client's MCP credentials or tools.
    const overrides: Record<string, unknown> = { 'windows.sandbox': 'unelevated', 'features.apps': false, 'features.plugins': false, 'features.codex_hooks': false };
    for (const name of Object.keys(configuration.config?.mcp_servers ?? {})) overrides[`mcp_servers.${name}.enabled`] = false;
    const params = { cwd: t.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: t.mode, config: overrides };
    const thread = await rpc.request(resume ? 'thread/resume' : 'thread/start', { ...params, ...(resume ? { threadId: resume } : {}) });
    t.threadId = thread.thread.id; if (!active(t)) return;
    t.state = 'running'; this.event(t, 'connected', { threadId: t.threadId, model: thread.model, sandbox: thread.sandbox });
    const skills = this.skillCatalog.get(t.cwd) ?? [];
    await rpc.request('turn/start', { threadId: t.threadId, input: [{ type: 'text', text: t.prompt }, ...(t.skillPaths ?? []).map(p => ({ type: 'skill', path: p, name: skills.find(s => s.path === p)!.name }))] });
  }
  private workItem(t: AgentTask, item: any, done: boolean) {
    const type = text(item.type ?? item.name ?? 'tool'), id = text(item.id), previous = t.items?.find(i => i.id === id);
    const title = type === 'commandExecution' ? '执行命令' : type === 'fileChange' ? '修改文件' : type === 'webSearch' ? '搜索网页' : type === 'mcpToolCall' ? `${item.server} / ${item.tool}` : type;
    const row: AgentWorkItem = { id, type, title, state: item.status === 'failed' || item.exitCode && item.exitCode !== 0 ? 'failed' : done ? 'completed' : 'running', detail: text(item.command ?? item.changes ?? item.query ?? item.arguments ?? item.input ?? '').slice(0, 16000), output: text(item.aggregatedOutput ?? item.result ?? previous?.output ?? '').slice(-16000) };
    t.items ??= []; if (previous) Object.assign(previous, row); else { t.items.push(row); if (t.items.length > 200) t.items.shift(); }
  }
  private async claude(t: AgentTask, file: string, resume?: string) {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    if (!active(t)) return;
    const controller = new AbortController();
    const q = query({ prompt: t.prompt, options: { pathToClaudeCodeExecutable: file, cwd: t.cwd, resume, abortController: controller, permissionMode: 'default', settingSources: [], strictMcpConfig: true, mcpServers: {}, tools: t.mode === 'read-only' ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'], includePartialMessages: true,
      canUseTool: async (tool, input, options) => {
        if (['Read', 'Glob', 'Grep'].includes(tool)) return { behavior: 'allow', updatedInput: input };
        const accepted = await new Promise<boolean>(resolve => { t.state = 'approval'; t.approval = { id: options.toolUseID, kind: tool, detail: text(input) }; this.event(t, 'approval', { tool, input }); this.owners.get(t.id)!.approve = resolve; options.signal.addEventListener('abort', () => resolve(false), { once: true }); });
        delete t.approval; if (active(t)) t.state = 'running'; return accepted ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: '管理员拒绝本次操作' };
      } } });
    this.owners.set(t.id, { stop: () => { controller.abort(); q.close(); } }); t.state = 'running'; this.event(t, 'connected', 'Claude Agent SDK');
    for await (const m of q) {
      if (!active(t)) break;
      if ('session_id' in m) t.threadId = m.session_id;
      if (m.type === 'stream_event' && m.event.type === 'content_block_delta' && m.event.delta.type === 'text_delta') { t.result = (t.result + m.event.delta.text).slice(-512000); this.event(t, 'output', m.event.delta.text); }
      else if (m.type === 'result') { if (m.subtype === 'success') { t.result = m.result; this.finish(t, 'completed'); } else this.finish(t, 'failed', text(m)); }
      else { if (m.type === 'assistant') for (const part of m.message.content) if (part.type === 'tool_use') this.workItem(t, { ...part, type: part.name }, false); this.event(t, m.type, m); }
    }
    if (active(t)) this.finish(t, 'failed', 'Agent 未返回完成事件便关闭');
  }
  approve(id: string, accept: boolean, approvalId?: string) { const t = this.get(id), owner = this.owners.get(id); if (t.state !== 'approval' || !owner?.approve || t.approval?.id !== approvalId) throw new Error('此审批已失效'); const decide = owner.approve; delete owner.approve; decide(accept); return t; }
  answer(id: string, raw: unknown) { const input = z.object({ questionId: z.string(), answers: z.record(z.string(), z.array(z.string().trim().min(1).max(4096)).min(1).max(1)) }).strict().parse(raw), t = this.get(id), owner = this.owners.get(id); if (t.state !== 'approval' || !t.question || t.question.id !== input.questionId || !owner?.answer) throw new Error('此问题已失效'); if (Object.keys(input.answers).length !== t.question.questions.length || t.question.questions.some(q => !input.answers[q.id])) throw new Error('请回答所有问题'); if (t.question.questions.some(q => q.options?.length && !q.isOther && !q.options.some(o => o.label === input.answers[q.id][0]))) throw new Error('请选择问题提供的有效选项'); const answer = owner.answer; delete owner.answer; answer(Object.fromEntries(Object.entries(input.answers).map(([key, answers]) => [key, { answers }]))); return t; }
  cancel(id: string) { const t = this.get(id); this.finish(t, 'cancelled', '管理员取消；已发生的文件修改或外部操作不会回滚'); return t; }
  receive(m: { id: string; peerId: string; sender: { id: string }; direction: string; partial?: boolean; time: number; message: any[] }, accountId: string, authorized: boolean) {
    const group = m.peerId.endsWith('@chatroom'),
      mentioned = group && m.message.some(s => s.type === 'at' && s.data.qq === accountId);
    let content = m.message.filter(s => s.type === 'text').map(s => s.data.text).join('').trim();
    // Native 3.9 AddMsg keeps the display mention in the text segment even
    // though the mention is also present as a structured at-segment.
    if (group) content = content.replace(/^@[^\s\u2005]+\s*/u, '').trim();
    if (!content.startsWith('/agent ')) return false;
    const key = accountId + ':' + m.id;
    if (this.seen.has(key)) return true;
    this.seen.add(key); if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value!);
    if (!authorized || this.settings.stopped || m.direction !== 'incoming' || m.partial || m.sender.id === accountId || Date.now() - m.time * 1000 > 60000 || m.time * 1000 < this.startedAt - 1000) return true;
    if (group && !mentioned) return true;
    const b = this.settings.bindings.find(b => b.enabled && b.accountId === accountId && b.peerId === m.peerId && (group ? b.senderId === m.sender.id : m.sender.id === m.peerId));
    if (b) void this.start({ agent: b.agent, cwd: b.cwd, mode: b.mode, prompt: content.slice(7) }, 'wechat:' + b.id, { binding: structuredClone(b), senderId: m.sender.id, messageId: m.id, mentioned: group && m.message.some(s => s.type === 'at' && s.data.qq === accountId) }).catch(e => { const t: AgentTask = { id: randomUUID(), agent: b.agent, cwd: b.cwd, mode: b.mode, prompt: content.slice(7), source: 'wechat:' + b.id, state: 'failed', createdAt: Date.now(), endedAt: Date.now(), result: '', error: String(e), events: [] }; this.tasks.push(t); this.event(t, 'rejected', String(e)); });
    return true;
  }
  private startedAt = Date.now();
  async close() { for (const t of this.tasks) if (active(t)) this.cancel(t.id); for (const reply of this.replies.values()) reply.controller.abort(); await Promise.allSettled([...this.replies.values()].map(r => r.finished)); this.flush(); }
}
