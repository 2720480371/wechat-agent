import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, copyFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { BridgeError, object, type Backend, type BridgeEvent } from '@napcat-wechat/protocol';
import { OneBotRouter } from './router.js';
import { IdentityRegistry } from './identity.js';
import { LoopbackReplayBackend } from './loopback.js';
import { ConfigStore, validateConfig, type NetworkConfig } from './config.js';
import { AiEngine, AiConfigStore, ProtocolBackend, QrLoginManager, DraftStore, ProductStore, ProductRuntime, ProductService, LocalAgents } from '@napcat-wechat/core';
import { AdminAuth } from './admin-auth.js';

export interface ServerOptions {
  host: '127.0.0.1' | '::1'; port: number; accessToken?: string; heartbeatMs?: number; forwardWs?: boolean;
  reverse?: NetworkConfig['reverse']; httpPost?: NetworkConfig['httpPost'];
  identityFile?: string; messageFormat?: 'array' | 'string'; onDiagnostic?: (text: string) => void; configStore?: ConfigStore; aiStore?: AiConfigStore;
  root?: string; adminAuth?: AdminAuth;
  assetsRoot?: string;
  onShutdown?: () => void;
  stateDir?: string;
  verificationMode?: boolean;
}
type Channel = 'Universal' | 'API' | 'Event' | 'WebUI';
export class OneBotServer {
  readonly router: OneBotRouter;
  private http?: http.Server;
  private ws = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private channels = new Map<WebSocket, Channel>();
  private reverse = new Set<WebSocket>();
  private timers = new Set<NodeJS.Timeout>();
  private heartbeat?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private stopped = false;
  private generation = 0;
  private accountRefresh?: Promise<void>;
  private logs: Record<string, unknown>[] = [];
  private postQueues = new Map<string, { promise: Promise<void>; pending: number }>();
  private controllers = new Set<AbortController>();
  private startedAt = Date.now();
  private reconfiguring = false;
  private ai?: AiEngine;
  private login?: QrLoginManager;
  private drafts?: DraftStore;
  private product?: ProductService;
  readonly agents?: LocalAgents;
  constructor(readonly backend: Backend, private options: ServerOptions) {
    validateConfig({ ...options, backend: backend.mode });
    this.router = new OneBotRouter(backend, new IdentityRegistry(options.identityFile), options.messageFormat);
    if (options.stateDir) this.agents = new LocalAgents(path.join(options.stateDir, 'agents'), task => this.uiBroadcast({ type: 'agent-task', data: { id: task.id, conversationId: task.conversationId, state: task.state, seq: task.events.at(-1)?.seq } }), source => {
      if (this.stopped || this.product?.store.value.settings.emergencyStop) return false;
      if (!source.startsWith('wechat:')) return true;
      const binding = this.agents?.settings.bindings.find(b=>'wechat:'+b.id===source), ai = this.ai?.store.value;
      return !!binding?.enabled && !!ai?.enabled && this.backend.status().online && binding.accountId === this.ai?.accountId() && ai.conversations.some(p=>p.accountId===binding.accountId && p.peerId===binding.peerId && p.mode==='active') && (binding.peerId.endsWith('@chatroom') ? ai.groupMention : ai.privateMode!=='off');
    });
    if (options.aiStore && backend.mode === 'protocol') this.ai = new AiEngine(backend, options.aiStore, (level, message) => this.log(message, level), options.stateDir ? path.join(options.stateDir, 'activity.json') : undefined);
    if (options.root && backend instanceof ProtocolBackend) {
      this.login = new QrLoginManager(options.root, backend, () => this.uiBroadcast({ type: 'login', data: this.login?.status() }));
      if (this.ai) this.drafts = new DraftStore(path.join(options.stateDir ?? path.join(options.root, '.cache/assistant'), 'drafts.json'), this.ai, backend);
      if (this.ai) {
        const store = new ProductStore(path.join(options.stateDir ?? path.join(options.root, '.cache/assistant'), 'product.json'), this.ai.store.value);
        const runtime = new ProductRuntime(store, this.ai, backend, options.root, r => this.uiBroadcast({ type: 'generation', data: r }));
        this.ai.product = runtime; this.product = new ProductService(store, runtime);
        if (this.agents) this.agents.replyHandler = (task, signal, valid) => {
          const request = task.wechat!;
          return runtime.sendAgentReply({ accountId: request.binding.accountId, peerId: request.binding.peerId, senderId: request.senderId, messageId: request.messageId, mentioned: request.mentioned }, task.result, signal, valid);
        };
        this.ai.localAgentHandler = event => {
          if (event.type !== 'event.message') return false;
          const c = this.ai!.store.value, account = this.ai!.accountId(), m = event.payload;
          const policy = c.conversations.find(p => p.accountId === account && p.peerId === m.peerId);
          const allowed = this.backend.status().online && c.enabled && !store.value.settings.emergencyStop && policy?.mode === 'active' && (m.peerId.endsWith('@chatroom') ? c.groupMention : c.privateMode !== 'off');
          return this.agents?.receive(m, account, allowed) ?? false;
        };
      }
    }
    this.ws.on('headers', headers => { if (this.router.selfId !== undefined) headers.push(`X-Self-ID: ${this.router.selfId}`); });
  }
  private log(message: string, level = 'info') {
    this.options.onDiagnostic?.(message);
    const row = { type: 'log', time: Date.now(), level, message }; this.logs.push(row);
    if (this.logs.length > 300) this.logs.shift();
    this.uiBroadcast(row);
  }
  private uiBroadcast(value: unknown) { for (const [socket, channel] of this.channels) if (channel === 'WebUI') this.safeSend(socket, value); }
  private runtimeStatus() { return { ...this.backend.status(), verificationMode: this.options.verificationMode === true, selfId: this.router.selfId ?? null, startedAt: this.startedAt, ai: this.ai?.status(), network: { host: this.options.host, port: this.options.port, forwardWs: this.options.forwardWs !== false, forwardConnected: [...this.channels].filter(([s, role]) => role !== 'WebUI' && !this.reverse.has(s) && s.readyState === WebSocket.OPEN).length, reverseConnected: [...this.reverse].filter(s => s.readyState === WebSocket.OPEN).length, reverseTotal: this.options.reverse?.length ?? 0, httpPostTotal: this.options.httpPost?.length ?? 0 } }; }
  private refreshAccount() {
    if (this.accountRefresh || this.router.selfId !== undefined || !this.backend.status().online) return;
    this.accountRefresh = this.router.initialize().then(() => {
      if (!this.backend.status().online) this.router.selfId = undefined;
      if (this.router.selfId !== undefined && !this.stopped) this.reconnectReverse();
    }).catch(e => this.log(String(e), 'warn')).finally(() => { this.accountRefresh = undefined; });
  }
  private onEvent(event: BridgeEvent) {
    if (event.type === 'event.runtime') {
      this.agents?.cancelInvalidReplies();
      if (!this.backend.status().online) { this.router.selfId = undefined; if (this.reverse.size) this.reconnectReverse(); }
      else this.refreshAccount();
      this.uiBroadcast({ type: 'status', data: this.runtimeStatus() }); return;
    }
    if (event.type === 'event.log') { this.log(event.payload.message, event.payload.level); return; }
    if (event.type === 'event.message' && this.router.selfId === undefined && this.backend instanceof ProtocolBackend) {
      const id = this.backend.session.value?.wxid;
      if (id) this.router.selfId = this.router.ids.encode('peers', id);
    }
    const result = this.router.event(event);
    if (result) this.broadcast(result);
  }
  async start(): Promise<void> {
    this.stopped = false; this.unsubscribe = this.backend.subscribe(e => this.onEvent(e));
    try {
      this.ai?.start();
      await this.backend.start(); await this.router.initialize();
      this.http = await this.listen(this.options.host, this.options.port);
      this.product?.runtime.start();
      this.reconnectReverse(); this.resetHeartbeat();
      if (this.backend instanceof LoopbackReplayBackend) this.backend.replay();
      this.log(`NapCatWechat ${this.backend.mode}: http://${this.options.host === '::1' ? '[::1]' : this.options.host}:${this.options.port}`);
    } catch (e) { await this.close(); throw e; }
  }
  private async listen(host: string, port: number): Promise<http.Server> {
    const server = http.createServer((req, res) => { void this.handleHttp(req, res); });
    server.requestTimeout = 35000; server.headersTimeout = 10000;
    server.on('upgrade', (req, socket, head) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const roles: Record<string, Channel> = { '/ws': 'Universal', '/api': 'API', '/event': 'Event', '/webui/ws': 'WebUI' };
        const role = roles[url.pathname];
        if (!role || (role !== 'WebUI' && this.options.forwardWs === false)) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
        if (!(role === 'WebUI' ? this.options.adminAuth?.authorized(req) : this.authorized(req, url)) || !this.validOrigin(req) || !this.validHost(req)) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
        this.ws.handleUpgrade(req, socket, head, ws => this.attach(ws, role));
      } catch { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); }
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
    server.on('error', e => this.log(`HTTP: ${e.message}`, 'error'));
    return server;
  }
  private resetHeartbeat() {
    clearInterval(this.heartbeat);
    const interval = this.options.heartbeatMs ?? 15000;
    this.heartbeat = setInterval(() => {
      this.refreshAccount(); const event = this.router.meta('heartbeat', interval); if (event) this.broadcast(event);
      this.uiBroadcast({ type: 'status', data: this.runtimeStatus() });
    }, interval);
  }
  private validOrigin(req: http.IncomingMessage): boolean {
    if (!req.headers.origin) return true;
    try { const origin = new URL(req.headers.origin); return ['http:', 'https:'].includes(origin.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) && origin.host === req.headers.host; } catch { return false; }
  }
  private validHost(req: http.IncomingMessage) { try { const host = new URL('http://' + req.headers.host); return ['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname) && Number(host.port || 80) === this.options.port; } catch { return false; } }
  private authorized(req: http.IncomingMessage, url: URL) {
    const expected = this.options.accessToken;
    if (!expected) return true;
    const actual = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? url.searchParams.get('access_token') ?? '';
    const a = Buffer.from(actual), b = Buffer.from(expected); return a.length === b.length && timingSafeEqual(a, b);
  }
  private async readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []; let size = 0;
    const limit = req.url?.startsWith('/webui/api/product/knowledge/upload') ? 14 * 1024 * 1024 : 1024 * 1024;
    for await (const chunk of req) { const b = Buffer.from(chunk); size += b.length; if (size > limit) throw new BridgeError('ERR_REQUEST_SIZE', `请求超过 ${limit / 1024 / 1024} MiB`); chunks.push(b); }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return {};
    return (req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(text)) : object(JSON.parse(text));
  }
  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (code: number, value: unknown) => { if (!res.destroyed) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)); } };
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (!this.validHost(req) || !this.validOrigin(req)) { send(403, { message: '仅允许本机同源访问' }); return; }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname.startsWith('/admin/') || url.pathname === '/webui' || url.pathname === '/webui/' || url.pathname.startsWith('/assets/'))) {
        const base = path.resolve(this.options.assetsRoot ?? this.options.root ?? '.', 'packages/napcat-wechat-admin/dist');
        const file = url.pathname.startsWith('/assets/') ? path.resolve(base, '.' + url.pathname) : path.join(base, 'index.html');
        if (!file.startsWith(base + path.sep) || !existsSync(file)) { send(404, { message: '后台未构建，请运行 npm run build' }); return; }
        const mime = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.woff2') ? 'font/woff2' : 'text/html';
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" }); res.end(readFileSync(file)); return;
      }
      if (url.pathname === '/webui/api/auth' && this.options.adminAuth) {
        if (req.method === 'GET') { send(200, { authenticated: this.options.adminAuth.authorized(req) }); return; }
        if (req.method !== 'POST') { send(405, { message: '只支持 GET / POST' }); return; }
        const body = await this.readBody(req);
        if (typeof body.token !== 'string' || !this.options.adminAuth.matches(body.token)) { send(401, { message: '管理口令不正确' }); return; }
        res.setHeader('Set-Cookie', this.options.adminAuth.cookie()); send(200, { ok: true }); return;
      }
      const assets: Record<string, [string, string]> = { '/': ['index.html', 'text/html'], '/webui': ['index.html', 'text/html'], '/webui/': ['index.html', 'text/html'], '/webui/app.js': ['app.js', 'text/javascript'], '/webui/style.css': ['style.css', 'text/css'] };
      if (req.method === 'GET' && assets[url.pathname]) {
        const [file, mime] = assets[url.pathname];
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws:; img-src 'self' https: data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
        res.end(readFileSync(new URL('../webui/' + file, import.meta.url))); return;
      }
      if (!(url.pathname.startsWith('/webui/') ? this.options.adminAuth?.authorized(req) : this.authorized(req, url))) { send(401, { status: 'failed', retcode: 1401, data: null, message: '需要本机管理员登录' }); return; }
      if (!['GET', 'POST'].includes(req.method ?? '')) { send(405, { status: 'failed', retcode: 1405, data: null }); return; }
      if (url.pathname.startsWith('/webui/api/agents')) {
        if (!this.agents) throw new Error('Agent 服务未加载');
        const route = url.pathname.slice('/webui/api/agents'.length), body = req.method === 'POST' ? await this.readBody(req) : {};
        if (!route && req.method === 'GET') { const history = url.searchParams.get('history') !== 'off'; send(200, { connections: await this.agents.discover(), settings: this.agents.settings, tasks: history ? this.agents.list() : [], workspaces: this.agents.workspaces, conversations: history ? this.agents.conversationList() : [] }); return; }
        if (route === '/workspaces' && req.method === 'POST') { send(200, this.agents.createWorkspace(body)); return; }
        if (route === '/capabilities' && req.method === 'GET') { send(200, await this.agents.capabilities(url.searchParams.get('workspaceId') ?? undefined, url.searchParams.get('refresh') === 'true')); return; }
        if (route === '/conversations' && req.method === 'POST') { send(200, this.agents.createConversation(body)); return; }
        if (route === '/conversations' && req.method === 'GET') { send(200, this.agents.conversationPage(Object.fromEntries(url.searchParams))); return; }
        const conversation = /^\/conversations\/([\w-]+)(?:\/(messages|export))?$/.exec(route);
        if (conversation && !conversation[2] && req.method === 'GET') { send(200, this.agents.conversation(conversation[1])); return; }
        if (conversation && !conversation[2] && req.method === 'POST') { send(200, this.agents.updateConversation(conversation[1], body)); return; }
        if (conversation?.[2] === 'export' && req.method === 'GET') { send(200, this.agents.exportConversation(conversation[1])); return; }
        if (conversation?.[2] === 'messages' && req.method === 'POST') { if (this.product?.store.value.settings.emergencyStop) throw new Error('全局紧急停止中'); const source = this.agents.conversation(conversation[1]).source; send(200, await this.agents.sendMessage(conversation[1], body, source)); return; }
        if (route === '/discover' && req.method === 'POST') { send(200, await this.agents.discover(true)); return; }
        if (route === '/settings' && req.method === 'POST') { send(200, this.agents.save(body)); return; }
        if (route === '/tasks' && req.method === 'POST') {
          if (this.product?.store.value.settings.emergencyStop) throw new Error('全局紧急停止中');
          const source = typeof body.resumeTaskId === 'string' ? this.agents.get(body.resumeTaskId).source : 'desktop';
          send(200, await this.agents.start(body, source)); return;
        }
        const match = /^\/tasks\/([\w-]+)(?:\/(cancel|approve|answer))?$/.exec(route);
        if (match && !match[2] && req.method === 'GET') { send(200, this.agents.get(match[1])); return; }
        if (match?.[2] && req.method === 'POST') { if (match[2] === 'approve' && (typeof body.accept !== 'boolean' || typeof body.approvalId !== 'string')) throw new Error('审批决定或审批标识无效'); send(200, match[2] === 'cancel' ? this.agents.cancel(match[1]) : match[2] === 'answer' ? this.agents.answer(match[1], body) : this.agents.approve(match[1], body.accept as boolean, body.approvalId as string)); return; }
        send(404, { message: 'Agent 接口不存在' }); return;
      }
      if (url.pathname.startsWith('/webui/api/product')) {
        if (!this.product) throw new BridgeError('ERR_BACKEND', '产品功能需要协议后端');
        const route = url.pathname.replace(/^\/webui\/api\/product\/?/, '');
        if (route === 'image' && req.method === 'GET') { const image = this.product.runtime.media.read(url.searchParams.get('id') ?? ''); res.writeHead(200, { 'Content-Type': image.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(image.content); return; }
        const result = await this.product.api(route, req.method!, req.method === 'POST' ? await this.readBody(req) : {}, url.searchParams);
        if (this.product.store.value.settings.emergencyStop && this.agents) for (const t of this.agents.tasks) if (['starting', 'running', 'approval'].includes(t.state)) this.agents.cancel(t.id);
        send(200, result); return;
      }
      if (url.pathname === '/webui/api/status') { send(200, this.runtimeStatus()); return; }
      if (url.pathname === '/webui/api/login') {
        if (!this.login) throw new BridgeError('ERR_BACKEND', '此后端不支持扫码');
        if (req.method === 'POST') { const body = await this.readBody(req), status = await this.login.start(body.replace === true); this.ai?.configure({ enabled: false }); send(200, status); }
        else send(200, this.login.status()); return;
      }
      if (url.pathname === '/webui/api/login/cancel' && req.method === 'POST') { await this.login?.cancel(); send(200, this.login?.status()); return; }
      if (url.pathname === '/webui/api/messages' && req.method === 'GET') { send(200, { scope: 'protocol-observed-only', messages: this.backend instanceof ProtocolBackend ? this.backend.recentMessages(url.searchParams.get('peerId') || undefined, 200).map(m => ({ ...m, message: m.message.map(s => s.type === 'image' ? { type: 'image', data: { file: s.data.file === 'unavailable' ? 'unavailable' : 'observed-image' } } : s) })) : [] }); return; }
      if (url.pathname === '/webui/api/contacts' && req.method === 'GET') { send(200, await this.backend.call('action.get_friend_list', {})); return; }
      if (url.pathname === '/webui/api/groups' && req.method === 'GET') { send(200, { scope: 'protocol-observed-only', groups: await this.backend.call('action.get_group_list', {}) }); return; }
      if (url.pathname === '/webui/api/activity' && req.method === 'GET') { send(200, this.ai?.activity.rows.slice(-300) ?? []); return; }
      if (url.pathname === '/webui/api/context/reset' && req.method === 'POST') { const p = await this.readBody(req); if (p.peerId !== undefined && typeof p.peerId !== 'string') throw new BridgeError('ERR_PARAMS', '会话 ID 无效'); this.ai?.reset(p.peerId as string | undefined); send(200, { ok: true }); return; }
      if (url.pathname === '/webui/api/tool' && req.method === 'POST') {
        if (!this.ai) throw new BridgeError('ERR_BACKEND', 'AI 未加载'); const p = await this.readBody(req);
        const result = this.ai.readonlyTool(String(p.name), this.ai.accountId(), String(p.peerId), '{}');
        this.ai.activity.add({ stage: 'tool', accountId: this.ai.accountId(), peerId: String(p.peerId), detail: String(p.name), result }); send(200, result); return;
      }
      if (url.pathname === '/webui/api/drafts') {
        if (!this.drafts) throw new BridgeError('ERR_BACKEND', '草稿服务未加载');
        send(200, req.method === 'GET' ? this.drafts.rows.filter(d => d.accountId === this.ai?.accountId()) : await this.drafts.create(await this.readBody(req))); return;
      }
      if (url.pathname === '/webui/api/drafts/confirm' && req.method === 'POST') { if (!this.drafts) throw new BridgeError('ERR_BACKEND', '草稿服务未加载'); send(200, await this.drafts.confirm(await this.readBody(req))); return; }
      if (url.pathname === '/webui/api/runtime' && req.method === 'POST') {
        if (!(this.backend instanceof ProtocolBackend)) throw new BridgeError('ERR_BACKEND', '非协议后端'); const p = await this.readBody(req);
        if (p.action === 'stop') { this.ai?.configure({ enabled: false }); await this.login?.cancel(); await this.backend.disconnect(); }
        else if (p.action === 'start') {
          if (this.login?.status().running) throw new BridgeError('ERR_LOGIN_BUSY', '扫码登录尚未完成，请先完成或取消扫码');
          await this.backend.start();
        } else throw new BridgeError('ERR_PARAMS', '未知运行操作');
        send(200, this.runtimeStatus()); return;
      }
      if (url.pathname === '/webui/api/session') {
        if (!(this.backend instanceof ProtocolBackend)) throw new BridgeError('ERR_BACKEND', 'Credential import requires the protocol backend');
        if (req.method === 'GET') { send(200, this.backend.session.publicStatus()); return; }
        if (this.login?.status().running) throw new BridgeError('ERR_LOGIN_BUSY', '请先取消扫码登录');
        const p = await this.readBody(req);
        if (this.backend.session.value && p.replace !== true) throw new BridgeError('ERR_SESSION_EXISTS', '替换现有凭据需要明确确认');
        if (existsSync(this.backend.session.file)) copyFileSync(this.backend.session.file, this.backend.session.file + `.before-import-${Date.now()}.json`);
        this.ai?.configure({ enabled: false }); this.router.selfId = undefined;
        send(200, await this.backend.importSession(p)); return;
      }
      if (url.pathname === '/webui/api/ai') {
        if (!this.ai) throw new BridgeError('ERR_BACKEND', 'AI requires the protocol backend');
        send(200, req.method === 'GET' ? { config: this.ai.publicConfig(), status: this.ai.status() } : { config: this.ai.configure(await this.readBody(req)), status: this.ai.status() }); return;
      }
      if (url.pathname === '/webui/api/ai/test' && req.method === 'POST') {
        if (!this.ai) throw new BridgeError('ERR_BACKEND', 'AI requires the protocol backend');
        send(200, await this.ai.test(await this.readBody(req))); return;
      }
      if (url.pathname === '/webui/api/shutdown' && req.method === 'POST') {
        send(200, { ok: true });
        setTimeout(() => { if (this.options.onShutdown) this.options.onShutdown(); else void this.close().catch(e => this.log(String(e), 'error')); }, 100); return;
      }
      if (url.pathname === '/webui/api/logs') { send(200, this.logs); return; }
      if (url.pathname === '/webui/api/config') {
        if (req.method === 'GET') { send(200, this.options.configStore?.value ?? validateConfig({ ...this.options, backend: this.backend.mode })); return; }
        const next = validateConfig(await this.readBody(req)); await this.reconfigure(next);
        send(200, { ok: true, url: `http://${next.host === '::1' ? '[::1]' : next.host}:${next.port}/`, config: next }); return;
      }
      const body = req.method === 'POST' ? await this.readBody(req) : {};
      const query = Object.fromEntries(url.searchParams); delete query.access_token;
      const action = decodeURIComponent(url.pathname.slice(1));
      const request = action ? { action, params: { ...query, ...body } } : body;
      if (request.params && typeof request.params === 'object') {
        const p = request.params as Record<string, unknown>;
        if (p.auto_escape === 'true' || p.auto_escape === 'false') p.auto_escape = p.auto_escape === 'true';
        if (typeof p.message === 'string' && p.message.startsWith('[') && p.auto_escape !== true && (req.method === 'GET' || (req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded'))) { try { const parsed = JSON.parse(p.message); if (Array.isArray(parsed)) p.message = parsed; } catch { /* CQ is not necessarily JSON. */ } }
      }
      const result = await this.router.handle(request); send(200, result);
      this.uiBroadcast({ type: 'api', time: Date.now(), action: request.action, status: result.status, retcode: result.retcode });
    } catch (e) { send(e instanceof BridgeError && e.code === 'ERR_REQUEST_SIZE' ? 413 : 400, { status: 'failed', retcode: 1400, data: null, code: e instanceof BridgeError ? e.code : 'ERR_REQUEST', message: this.product ? this.product.store.safeError(e) : e instanceof Error ? e.message : 'Invalid HTTP request' }); }
  }
  private attach(socket: WebSocket, role: Channel): void {
    this.channels.set(socket, role);
    socket.on('close', () => this.channels.delete(socket));
    socket.on('error', e => this.log(`WebSocket: ${e.message}`, 'warn'));
    if (role === 'WebUI') { this.safeSend(socket, { type: 'status', data: this.runtimeStatus() }); this.safeSend(socket, { type: 'logs', data: this.logs }); return; }
    if (role !== 'Event') socket.on('message', (raw, binary) => {
      if (binary) { this.safeSend(socket, { status: 'failed', retcode: 1400, data: null, message: 'Text JSON required' }); return; }
      void (async () => { try { this.safeSend(socket, await this.router.handle(JSON.parse(raw.toString()))); } catch { this.safeSend(socket, { status: 'failed', retcode: 1400, data: null, message: 'Invalid JSON' }); } })();
    });
    if (role !== 'API') { const event = this.router.meta('lifecycle', this.options.heartbeatMs ?? 15000); if (event) this.safeSend(socket, event); }
  }
  private safeSend(socket: WebSocket, value: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.close(1013, 'Client is too slow'); return; }
    socket.send(JSON.stringify(value), e => { if (e) this.log(`WebSocket send: ${e.message}`, 'warn'); });
  }
  private broadcast(event: Record<string, unknown>) {
    for (const [socket, role] of this.channels) if (role === 'Universal' || role === 'Event') this.safeSend(socket, event);
    this.uiBroadcast({ type: 'event', time: Date.now(), data: event });
    for (const target of this.options.httpPost ?? []) this.enqueuePost(target, event);
  }
  private enqueuePost(target: NetworkConfig['httpPost'][number], event: Record<string, unknown>) {
    let queue = this.postQueues.get(target.url);
    if (!queue) { queue = { promise: Promise.resolve(), pending: 0 }; this.postQueues.set(target.url, queue); }
    if (queue.pending >= 128) { this.log('HTTP event queue full; dropped event', 'warn'); return; }
    const body = JSON.stringify(event), generation = this.generation; queue.pending++;
    queue.promise = queue.promise.then(async () => {
      if (this.stopped || generation !== this.generation) return;
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Self-ID': String(event.self_id), 'User-Agent': 'NapCatWechat/0.1.0' };
      if (target.secret) headers['X-Signature'] = 'sha1=' + createHmac('sha1', target.secret).update(body).digest('hex');
      if (target.accessToken) headers.Authorization = `Bearer ${target.accessToken}`;
      const controller = new AbortController(); this.controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), target.timeoutMs ?? 10000);
      try {
        const response = await fetch(target.url, { method: 'POST', body, headers, signal: controller.signal, redirect: 'error' });
        await response.body?.cancel(); if (!response.ok) throw new Error(`HTTP ${response.status}`);
      } finally { clearTimeout(timer); this.controllers.delete(controller); }
    }).catch(e => this.log(`HTTP event post: ${String(e)}`, 'warn')).finally(() => { queue!.pending--; });
  }
  private reconnectReverse() {
    this.generation++;
    for (const timer of this.timers) clearTimeout(timer); this.timers.clear();
    for (const socket of this.reverse) socket.terminate(); this.reverse.clear();
    for (const controller of this.controllers) controller.abort();
    this.postQueues.clear();
    if (this.router.selfId !== undefined && !this.stopped) for (const config of this.options.reverse ?? []) this.connectReverse(config, this.generation);
  }
  private connectReverse(config: NetworkConfig['reverse'][number], generation: number) {
    if (this.stopped || generation !== this.generation || this.router.selfId === undefined) return;
    const role = config.role ?? 'Universal';
    const headers: Record<string, string> = { 'X-Self-ID': String(this.router.selfId), 'X-Client-Role': role, 'User-Agent': 'NapCatWechat/0.1.0' };
    if (config.accessToken) headers.Authorization = `Bearer ${config.accessToken}`;
    const socket = new WebSocket(config.url, { headers, maxPayload: 1024 * 1024, handshakeTimeout: 10000 }); this.reverse.add(socket);
    socket.on('open', () => { this.attach(socket, role); this.log('Reverse WebSocket connected'); });
    socket.on('error', e => this.log(`Reverse WebSocket: ${e.message}`, 'warn'));
    socket.on('close', () => {
      this.reverse.delete(socket);
      if (!this.stopped && generation === this.generation) { const timer = setTimeout(() => { this.timers.delete(timer); this.connectReverse(config, generation); }, config.reconnectMs ?? 3000); this.timers.add(timer); }
    });
  }
  private async reconfigure(next: NetworkConfig) {
    if (!this.options.configStore) throw new BridgeError('ERR_CONFIG_READ_ONLY', 'No writable configuration store');
    if (this.reconfiguring) throw new BridgeError('ERR_CONFIG_BUSY', 'Configuration update in progress');
    if (next.backend !== this.backend.mode) throw new BridgeError('ERR_CONFIG_RESTART', 'Changing the backend requires a restart');
    if (JSON.stringify(next.protocol) !== JSON.stringify(this.options.configStore.value.protocol)) throw new BridgeError('ERR_CONFIG_RESTART', 'Changing protocol timing or storage requires a restart');
    if (next.messageFormat !== (this.options.messageFormat ?? 'array')) throw new BridgeError('ERR_CONFIG_RESTART', 'Changing message format requires a restart');
    this.reconfiguring = true;
    let replacement: http.Server | undefined;
    try {
      if (next.port !== this.options.port || next.host !== this.options.host) replacement = await this.listen(next.host, next.port);
      try {
        this.options.configStore.save(next);
      } catch (e) {
        replacement?.close();
        throw e;
      }
      const old = this.http;
      const rotateToken = next.accessToken !== (this.options.accessToken ?? '');
      const disableForward = !next.forwardWs && this.options.forwardWs !== false;
      this.options = { ...this.options, ...next };
      if (replacement) {
        this.http = replacement;
        setTimeout(() => { for (const socket of this.ws.clients) socket.close(1012, 'Listener moved'); old?.closeAllConnections(); old?.close(); }, 250);
      }
      if (!replacement && (rotateToken || disableForward)) {
        setTimeout(() => { for (const socket of this.ws.clients) if (rotateToken || this.channels.get(socket) !== 'WebUI') socket.close(1008, 'Connection policy changed'); }, 100);
      }
      this.reconnectReverse(); this.resetHeartbeat(); this.log('Network configuration saved and reloaded');
    } finally { this.reconfiguring = false; }
  }
  async close(): Promise<void> {
    this.stopped = true; clearInterval(this.heartbeat); this.generation++;
    for (const timer of this.timers) clearTimeout(timer);
    for (const controller of this.controllers) controller.abort();
    this.unsubscribe?.();
    await this.agents?.close();
    const aiClosed = this.ai?.close(); this.drafts?.close(); await this.login?.close();
    for (const socket of new Set([...this.ws.clients, ...this.reverse])) socket.terminate();
    this.ws.close();
    if (this.http?.listening) { this.http.closeAllConnections(); await new Promise<void>(resolve => this.http!.close(() => resolve())); }
    await this.backend.close();
    await aiClosed;
  }
}
