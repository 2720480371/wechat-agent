// All transports/models in this suite are local test doubles, never WeChat.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AiConfigStore, AiEngine, ProtocolBackend, DraftStore, modelRequest, QrLoginManager, validateAi, AI_DEFAULTS } from '@napcat-wechat/core';
import { OneBotServer, AdminAuth, ConfigStore, OneBotRouter, IdentityRegistry, validateConfig } from '@napcat-wechat/onebot';
import { BridgeError } from '@napcat-wechat/protocol';
import { fields, fv, ld } from '../packages/napcat-wechat-core/dist/protocol/wire.js';

const root = path.resolve('.');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { for (let i = 0; i < 400; i++) { if (fn()) return; await sleep(10); } throw new Error('Test condition timed out'); }
async function listen(server) { await new Promise(r => server.listen(0, '127.0.0.1', r)); return server.address().port; }
async function close(server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
const protocolOptions = dir => ({ sessionFile: path.join(dir, 'session.json'), cacheDir: path.join(dir, 'accounts'), syncIntervalMs: 3000, heartbeatIntervalMs: 30000, requestTimeoutMs: 1000, reconnectMs: 3000, sendIntervalMs: 300, sendJitterMs: 0, segmentBytes: 1800 });
class TestProtocol extends ProtocolBackend {
  bus = new EventEmitter(); sends = []; records = []; online = true; sendFailure;
  constructor(dir) { super(protocolOptions(dir)); this.session.save({ uin: 1, token: '00'.repeat(15), wxid: 'test_self', nickname: '本地替身', sync_key: '0800', host: '127.0.0.1', port: 1, edges: [] }); }
  status() { return { mode: 'protocol', online: this.online, good: this.online, diagnostics: { account: { id: this.session.value.wxid, nickname: '本地替身' }, state: this.online ? 'online' : 'stopped' } }; }
  async start() {} async close() {} async disconnect() { this.online = false; }
  subscribe(fn) { this.bus.on('event', fn); return () => this.bus.off('event', fn); }
  emitMessage(id, text = 'hello', options = {}) {
    const m = { id, time: Math.floor(Date.now() / 1000), chatType: 'private', peerId: 'test_owner', sender: { id: 'test_owner', nickname: '授权替身' }, message: [{ type: 'text', data: { text } }], direction: 'incoming', messageType: 1, ...options };
    this.records.push(m); this.bus.emit('event', { type: 'event.message', payload: m }); return m;
  }
  recentMessages(peerId, limit = 100) { return this.records.filter(m => !peerId || m.peerId === peerId).slice(-limit); }
  async sendMessage(p, signal) { if (signal?.aborted) throw new Error('cancelled'); if (this.sendFailure) throw this.sendFailure; this.sends.push(p); return { id: 'test_sent_' + this.sends.length, delivery: 'server-ack', serverMessageIds: [String(this.sends.length)] }; }
  async importSession(raw) { this.session.save(raw); return this.session.publicStatus(); }
  async call(action, params) {
    if (action === 'action.send_msg') { const result = await this.sendMessage(params); return { ...result, time: Math.floor(Date.now() / 1000), chatType: 'private', peerId: params.peerId, sender: { id: 'test_self', nickname: '替身' }, message: params.message, direction: 'outgoing', serverMessageId: '1' }; }
    if (action === 'action.get_msg') return this.records.find(m => m.id === params.id);
    if (action === 'action.get_login_info') return { id: this.session.value.wxid, nickname: '替身' };
    return [];
  }
}
async function fixture(t, responder = () => ({ content: '本地替身回复' })) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'napcat-integration-')), calls = [];
  const model = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); calls.push(body);
    const answer = await responder(body, calls.length, res);
    if (!res.writableEnded) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: answer }] })); }
  });
  const port = await listen(model), backend = new TestProtocol(dir), store = new AiConfigStore(path.join(dir, 'config/ai.json'));
  const ai = new AiEngine(backend, store, () => {}, path.join(dir, 'activity.json'));
  ai.configure({ enabled: true, privateMode: 'all', ownerWxid: 'test_owner', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'local-test-double', apiKey: 'TEST_ONLY_SECRET', timeoutMs: 1000, conversations: [{ accountId: 'test_self', peerId: 'test_owner', mode: 'active' }] });
  ai.start();
  t.after(async () => { await ai.close(); await close(model); rmSync(dir, { recursive: true, force: true }); });
  return { dir, backend, store, ai, calls, model };
}

test('safe defaults and legacy config migration never arm broad auto-replies', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'napcat-defaults-'));
  try { const file = path.join(dir, 'ai.json'); assert.equal(new AiConfigStore(file).value.enabled, false); writeFileSync(file, JSON.stringify({ enabled: true, model: 'legacy', privateMode: 'all' })); const c = new AiConfigStore(file); assert.equal(c.value.enabled, false); assert.equal(JSON.parse(readFileSync(file)).enabled, true); assert.equal(c.value.groupMention, false); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});
test('large configured output is allowed only with sufficient context, with actionable Chinese errors', () => {
  for (const [maxTokens, contextTokens] of [[128000, 131072], [393216, 1048576]]) {
    const config = validateAi({ maxTokens, contextTokens });
    assert.equal(config.maxTokens, maxTokens);
    assert.equal(config.contextTokens, contextTokens);
  }
  for (const output of [32768, 128000, 393216]) assert.throws(() => validateAi({ maxTokens: output, contextTokens: 8192 }), e => e.code === 'ERR_AI_CONFIG' && e.message.includes('上下文总预算') && e.message.includes('降低最大输出') && e.details.minimumContextTokens > output);
  const minimum = 393216 + Buffer.byteLength(AI_DEFAULTS.systemPrompt) + 65;
  assert.throws(() => validateAi({ maxTokens: 393216, contextTokens: minimum - 1 }), /总预算/);
  assert.equal(validateAi({ maxTokens: 393216, contextTokens: minimum }).contextTokens, minimum);
  for (const output of [63, 393217, 393216.5, NaN]) assert.throws(() => validateAi({ maxTokens: output, contextTokens: 1048576 }), /最大输出/);
  for (const context of [255, 1048577, 1048576.5, NaN]) assert.throws(() => validateAi({ contextTokens: context }), /上下文总预算/);
});
test('384K output and 1M context persist and reach the runtime without a hidden 256K cap', async t => {
  const f = await fixture(t);
  f.ai.configure({ maxTokens: 393216, contextTokens: 1048576 });
  const saved = new AiConfigStore(f.store.file);
  assert.equal(saved.value.maxTokens, 393216);
  assert.equal(saved.value.contextTokens, 1048576);
  const input = 'a'.repeat(300000);
  f.backend.emitMessage('large-context', input);
  await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].max_tokens, 393216);
  assert.equal(f.calls[0].messages.at(-1).content, input);
  assert.equal(f.backend.sends.length, 1);
});
test('connection test uses a small output allowance without changing saved reply settings', async t => {
  const f = await fixture(t);
  f.ai.configure({ maxTokens: 393216, contextTokens: 1048576 });
  const before = readFileSync(f.store.file, 'utf8');
  const result = await f.ai.test({});
  assert.equal(result.testMaxTokens, 64);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].max_tokens, 64);
  assert.equal(f.store.value.maxTokens, 393216);
  assert.equal(f.store.value.contextTokens, 1048576);
  assert.equal(readFileSync(f.store.file, 'utf8'), before);
  assert.equal(f.backend.sends.length, 0);
});
test('invalid budget blocks connection tests locally rather than contacting a provider', async t => {
  const f = await fixture(t);
  await assert.rejects(() => f.ai.test({ maxTokens: 32768, contextTokens: 8192 }), e => e.code === 'ERR_AI_CONFIG' && e.message.includes('上下文总预算'));
  await assert.rejects(() => f.ai.test({ maxTokens: 393217, contextTokens: 1048576 }), e => e.code === 'ERR_AI_CONFIG' && e.message.includes('393216'));
  await assert.rejects(() => f.ai.test({ maxTokens: 393216, contextTokens: 1048577 }), e => e.code === 'ERR_AI_CONFIG' && e.message.includes('1048576'));
  assert.equal(f.calls.length, 0);
});
test('two ordered context rounds, reset, duplicate/self/group/unauthorized filtering', async t => {
  const f = await fixture(t);
  f.backend.emitMessage('one', '请记住本地代号'); f.backend.emitMessage('one', '重复事件');
  f.backend.emitMessage('self', '自身', { sender: { id: 'test_self', nickname: '自己' } });
  f.backend.emitMessage('echo', '回显', { direction: 'outgoing' });
  f.backend.emitMessage('stranger', '陌生人', { peerId: 'stranger', sender: { id: 'stranger', nickname: '未授权' } });
  f.backend.emitMessage('group', '群', { chatType: 'group', peerId: 'room@chatroom' });
  f.backend.emitMessage('two', '继续上一轮');
  await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 2); assert.equal(f.backend.sends.length, 2);
  assert(f.calls[1].messages.some(m => m.content === '请记住本地代号'));
  assert(f.calls[1].messages.some(m => m.role === 'assistant' && m.content === '本地替身回复'));
  f.ai.reset('test_owner'); f.backend.emitMessage('three', '全新对话'); await until(() => f.ai.status().pending === 0);
  assert(!f.calls[2].messages.some(m => m.content === '请记住本地代号'));
  assert.equal(f.ai.status().contexts, 1);
  assert(!JSON.stringify(f.store.publicConfig()).includes('TEST_ONLY_SECRET'));
  const reloaded = new AiConfigStore(f.store.file); assert.equal(reloaded.value.model, 'local-test-double'); assert.equal(reloaded.value.apiKey, 'TEST_ONLY_SECRET');
});
test('native group mentions come from AddMsg metadata, never from text that resembles an @', async t => {
  const f = await fixture(t);
  const decode = (content, source) => f.backend.decodeMessage(fields(Buffer.concat([
    ld(2, 'group_a@chatroom'), ld(3, 'test_self'), fv(4, 1),
    ld(5, `test_owner:\n${content}`), ld(10, source),
    fv(9, Math.floor(Date.now() / 1000)), fv(12, 123),
  ])));
  const real = decode('@本账号 你好', '<msgsource><atuserlist><![CDATA[test_self,test_other]]></atuserlist></msgsource>');
  assert.equal(real.chatType, 'group'); assert.equal(real.peerId, 'group_a@chatroom'); assert.equal(real.sender.id, 'test_owner');
  assert.deepEqual(real.message.filter(s => s.type === 'at').map(s => s.data.qq), ['test_self', 'test_other']);
  const fake = decode('@本账号 <atuserlist>test_self</atuserlist>', '<msgsource/>');
  assert.equal(fake.message.filter(s => s.type === 'at').length, 0);
  const missingSender = f.backend.decodeMessage(fields(Buffer.concat([ld(2, 'group_a@chatroom'), ld(3, 'test_self'), fv(4, 1), ld(5, '缺少发送者'), ld(10, '<atuserlist>test_self</atuserlist>'), fv(9, Math.floor(Date.now() / 1000)), fv(12, 124)])));
  f.ai.configure({ groupMention: true, conversations: [...f.store.value.conversations, { accountId: 'test_self', peerId: 'group_a@chatroom', mode: 'active' }] });
  f.backend.emitMessage('missing-group-sender', '', missingSender);
  await sleep(15); assert.equal(f.calls.length, 0);
});
test('only an authorized group with an explicit self mention replies, once and to that same group', async t => {
  const f = await fixture(t);
  const privatePolicy = { accountId: 'test_self', peerId: 'test_owner', mode: 'active' };
  const groupPolicy = { accountId: 'test_self', peerId: 'group_a@chatroom', mode: 'active' };
  const group = (peerId = 'group_a@chatroom', at = 'test_self') => ({ chatType: 'group', peerId, sender: { id: 'test_member', nickname: '群成员替身' }, message: [...(at ? [{ type: 'at', data: { qq: at } }] : []), { type: 'text', data: { text: '群聊测试输入' } }] });
  f.ai.configure({ groupMention: true, conversations: [privatePolicy, groupPolicy] });
  f.backend.emitMessage('plain', '', { ...group(), message: [{ type: 'text', data: { text: '@本账号 伪造文字艾特' } }] });
  f.backend.emitMessage('at-other', '', group('group_a@chatroom', 'other_member'));
  f.backend.emitMessage('at-all', '', group('group_a@chatroom', 'all'));
  f.backend.emitMessage('at-notify-all', '', group('group_a@chatroom', 'notify@all'));
  f.backend.emitMessage('not-authorized-group', '', group('other_group@chatroom'));
  f.backend.emitMessage('self-group', '', { ...group(), sender: { id: 'test_self', nickname: '自己' } });
  f.backend.emitMessage('echo-group', '', { ...group(), direction: 'outgoing' });
  f.backend.emitMessage('allowed-group', '', group());
  f.backend.emitMessage('allowed-group', '', group());
  await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 1); assert.equal(f.backend.sends.length, 1);
  assert.equal(f.backend.sends[0].chatType, 'group'); assert.equal(f.backend.sends[0].peerId, 'group_a@chatroom');
  assert(f.calls[0].messages.at(-1).content.includes('test_member'));
  f.ai.configure({ groupMention: false }); f.backend.emitMessage('group-disabled', '', group());
  for (const mode of ['paused', 'human']) {
    f.ai.configure({ groupMention: true, conversations: [privatePolicy, { ...groupPolicy, mode }] });
    f.backend.emitMessage('group-' + mode, '', group());
  }
  f.ai.configure({ enabled: false, conversations: [privatePolicy, groupPolicy] }); f.backend.emitMessage('group-global-stop', '', group());
  await sleep(15); assert.equal(f.calls.length, 1); assert.equal(f.backend.sends.length, 1);
  const persisted = new AiConfigStore(f.store.file); assert.equal(persisted.value.conversations[1].peerId, 'group_a@chatroom');
  assert.throws(() => validateAi({ conversations: [{ ...groupPolicy, peerId: 'other@domain' }] }), /会话策略/);
});
test('two groups and private chat have isolated ordered contexts, and group reset clears only that group', async t => {
  const f = await fixture(t);
  f.ai.configure({ groupMention: true, conversations: [...f.store.value.conversations, ...['group_a@chatroom', 'group_b@chatroom'].map(peerId => ({ accountId: 'test_self', peerId, mode: 'active' }))] });
  const emitGroup = (id, peerId, text) => f.backend.emitMessage(id, '', { chatType: 'group', peerId, message: [{ type: 'at', data: { qq: 'test_self' } }, { type: 'text', data: { text } }] });
  f.backend.emitMessage('private-context', 'private-marker'); await until(() => f.ai.status().pending === 0);
  emitGroup('group-a-context', 'group_a@chatroom', 'group-a-marker'); await until(() => f.ai.status().pending === 0);
  emitGroup('group-b-context', 'group_b@chatroom', 'group-b-marker'); await until(() => f.ai.status().pending === 0);
  emitGroup('group-a-followup', 'group_a@chatroom', '群一继续'); await until(() => f.ai.status().pending === 0);
  const contains = (call, marker) => call.messages.some(m => m.content?.includes(marker));
  assert(!contains(f.calls[1], 'private-marker')); assert(!contains(f.calls[2], 'group-a-marker'));
  assert(contains(f.calls[3], 'group-a-marker')); assert(!contains(f.calls[3], 'group-b-marker')); assert(!contains(f.calls[3], 'private-marker'));
  assert.equal(f.ai.status().contexts, 3); f.ai.reset('group_a@chatroom'); assert.equal(f.ai.status().contexts, 2);
  emitGroup('group-a-reset', 'group_a@chatroom', '群一新对话'); await until(() => f.ai.status().pending === 0);
  assert(!contains(f.calls[4], 'group-a-marker'));
  f.backend.emitMessage('private-followup', '私聊继续'); await until(() => f.ai.status().pending === 0);
  assert(contains(f.calls[5], 'private-marker')); assert(!contains(f.calls[5], 'group-a-marker'));
});
test('group read-only tools are scoped to authorized mentions and never authorize proactive group drafts', async t => {
  const f = await fixture(t, body => body.tools ? { content: null, tool_calls: [{ id: 'group_tool', type: 'function', function: { name: 'recent_messages', arguments: '{}' } }] } : { content: '群内只读结果' });
  f.ai.configure({ groupMention: true, conversations: [...f.store.value.conversations, { accountId: 'test_self', peerId: 'group_a@chatroom', mode: 'active' }] });
  f.backend.emitMessage('unmentioned', '未艾特内容不应进入模型', { chatType: 'group', peerId: 'group_a@chatroom' });
  f.backend.emitMessage('unrelated-private', '其它私聊内容不应进入模型', { peerId: 'other_private', sender: { id: 'other_private', nickname: '其它私聊' } });
  f.backend.emitMessage('other-group-data', '其它群内容不应进入模型', { chatType: 'group', peerId: 'group_b@chatroom' });
  f.backend.emitMessage('group-tool-request', '', { chatType: 'group', peerId: 'group_a@chatroom', message: [{ type: 'at', data: { qq: 'test_self' } }, { type: 'text', data: { text: '请查询当前群近期消息' } }] });
  await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 2); const result = JSON.parse(f.calls[1].messages.find(m => m.role === 'tool').content);
  assert.equal(result.messages.length, 1); assert.equal(result.messages[0].text, '请查询当前群近期消息');
  assert.equal(f.backend.sends[0].chatType, 'group');
  assert.throws(() => f.ai.readonlyTool('recent_messages', 'test_self', 'group_b@chatroom', '{}'), /未获/);
  assert.throws(() => f.ai.readonlyTool('recent_messages', 'test_self', 'group_a@chatroom', '{"peerId":"group_b@chatroom"}'), /不接收/);
  const drafts = new DraftStore(path.join(f.dir, 'group-drafts.json'), f.ai, f.backend);
  await assert.rejects(() => drafts.create({ peerId: 'group_a@chatroom', text: '不得主动群发' }), /授权/);
});
test('pausing a group while its model call is pending cancels that group reply', async t => {
  let release;
  const f = await fixture(t, () => new Promise(r => { release = () => r({ content: '不得发送到群' }); }));
  const privatePolicy = f.store.value.conversations[0], groupPolicy = { accountId: 'test_self', peerId: 'group_a@chatroom', mode: 'active' };
  f.ai.configure({ groupMention: true, conversations: [privatePolicy, groupPolicy] });
  f.backend.emitMessage('pending-group', '', { chatType: 'group', peerId: 'group_a@chatroom', message: [{ type: 'at', data: { qq: 'test_self' } }, { type: 'text', data: { text: '等待模型结果' } }] });
  await until(() => !!release);
  f.ai.configure({ conversations: [privatePolicy, { ...groupPolicy, mode: 'paused' }] }); release();
  await until(() => f.ai.status().pending === 0);
  assert.equal(f.backend.sends.length, 0); assert(f.ai.activity.rows.some(a => a.stage === 'cancelled'));
});
test('read-only tool executes, traces result, and rejects model-chosen targets/actions', async t => {
  const f = await fixture(t, body => body.tools ? { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'recent_messages', arguments: '{}' } }] } : { content: '根据工具结果生成的回复' });
  f.backend.emitMessage('tool'); await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 2); assert(f.calls[1].messages.some(m => m.role === 'tool' && JSON.parse(m.content).scope === 'current-authorized-local-conversation'));
  assert(f.ai.activity.rows.some(a => a.stage === 'tool' && a.result.messages.length === 1));
  assert.throws(() => f.ai.readonlyTool('recent_messages', 'test_self', 'test_owner', '{"peerId":"stranger"}'), /不接收/);
  assert.throws(() => f.ai.readonlyTool('send_private_msg', 'test_self', 'test_owner', '{}'), /未接入/);
  assert.throws(() => f.ai.readonlyTool('wechat_status', 'other_account', 'test_owner', '{}'), /未获/);
});
test('tool failure is distinct and never sends a reply', async t => {
  const f = await fixture(t, () => ({ content: null, tool_calls: [{ id: 'forbidden', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }] }));
  f.backend.emitMessage('bad-tool'); await until(() => f.ai.status().pending === 0);
  assert.equal(f.backend.sends.length, 0); assert(f.ai.activity.rows.some(a => a.stage === 'tool_failed'));
});
test('pause, human takeover, global stop and pending model cancellation prevent sends', async t => {
  let release;
  const f = await fixture(t, () => new Promise(r => { release = () => r({ content: '不得发送' }); }));
  f.backend.emitMessage('pending'); await until(() => !!release);
  f.ai.configure({ enabled: false }); release(); await until(() => f.ai.status().pending === 0);
  assert.equal(f.backend.sends.length, 0);
  for (const mode of ['paused', 'human']) {
    f.ai.configure({ enabled: true, conversations: [{ accountId: 'test_self', peerId: 'test_owner', mode: 'active' }] });
    f.ai.configure({ conversations: [{ accountId: 'test_self', peerId: 'test_owner', mode }] });
    f.backend.emitMessage(mode); await sleep(15); assert.equal(f.ai.status().pending, 0);
  }
  assert.equal(f.calls.length, 1);
});
test('same account change invalidates pending context and old policies do not leak', async t => {
  const f = await fixture(t); f.backend.emitMessage('a'); await until(() => f.ai.status().pending === 0);
  f.backend.session.value.wxid = 'different_self'; f.backend.emitMessage('b'); await sleep(30);
  assert.equal(f.calls.length, 1);
  assert.throws(() => f.ai.readonlyTool('wechat_status', 'test_self', 'test_owner', '{}'));
});
test('model errors and send-unknown errors are separate; neither retries', async t => {
  const f = await fixture(t, (_body, _n, res) => { res.writeHead(401); res.end('{}'); });
  f.backend.emitMessage('bad-model'); await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 1); assert.equal(f.backend.sends.length, 0);
  assert(f.ai.activity.rows.some(a => a.stage === 'model_failed' && a.result.code === 'ERR_AI_AUTH'));
  const g = await fixture(t); g.backend.sendFailure = new BridgeError('ERR_TIMEOUT', '测试：发送确认超时', { delivery: 'unknown' });
  g.backend.emitMessage('send-unknown'); await until(() => g.ai.status().pending === 0);
  assert.equal(g.calls.length, 1); assert(g.ai.activity.rows.some(a => a.stage === 'send_failed' && a.result.delivery === 'unknown'));
});
test('draft generation does not send; confirmation is required and one-shot, even after restart', async t => {
  const f = await fixture(t), file = path.join(f.dir, 'drafts.json'), drafts = new DraftStore(file, f.ai, f.backend);
  const draft = await drafts.create({ peerId: 'test_owner', instruction: '本地测试草稿' }); assert.equal(f.backend.sends.length, 0);
  await assert.rejects(() => drafts.confirm({ id: draft.id }), /确认/);
  await assert.rejects(() => drafts.create({ peerId: 'stranger', text: '禁止' }), /授权/);
  await drafts.confirm({ id: draft.id, confirmation: 'SEND' }); assert.equal(f.backend.sends.length, 1);
  await assert.rejects(() => drafts.confirm({ id: draft.id, confirmation: 'SEND' }), /不能再次/);
  const second = await drafts.create({ peerId: 'test_owner', text: '发送未知' });
  f.backend.sendFailure = new BridgeError('ERR_TIMEOUT', '测试超时', { delivery: 'unknown' });
  await assert.rejects(() => drafts.confirm({ id: second.id, confirmation: 'SEND' }));
  const reloaded = new DraftStore(file, f.ai, f.backend);
  await assert.rejects(() => reloaded.confirm({ id: second.id, confirmation: 'SEND' }), /不能再次/);
  assert.equal(reloaded.rows.find(r => r.id === second.id).state, 'unknown');
});
test('management auth, real persisted configuration, static template and OneBot baselines', async t => {
  const f = await fixture(t), reserved = http.createServer(); const port = await listen(reserved); await close(reserved);
  const auth = new AdminAuth(path.join(f.dir, 'admin.json')), store = new ConfigStore(path.join(f.dir, 'network.json'));
  const server = new OneBotServer(f.backend, { host: '127.0.0.1', port, root, adminAuth: auth, aiStore: f.store, stateDir: path.join(f.dir, 'server-state'), configStore: store, identityFile: path.join(f.dir, 'ids.json') });
  await server.start(); t.after(() => server.close());
  const base = `http://127.0.0.1:${port}`, req = (p, body, headers = {}) => fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal((await req('/webui/api/login')).status, 401);
  assert.equal((await req('/webui/api/messages')).status, 401);
  assert.equal((await req('/webui/api/groups')).status, 401);
  assert.equal((await req('/webui/api/auth', { token: 'incorrect' })).status, 401);
  const login = await req('/webui/api/auth', { token: auth.token }); assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0]; assert(login.headers.get('set-cookie').includes('HttpOnly'));
  assert.equal((await req('/webui/api/status', undefined, { Cookie: cookie })).status, 200);
  assert.equal((await req('/webui/api/status', undefined, { Cookie: cookie, Origin: 'http://untrusted.example' })).status, 403);
  const protectedReq = (p, body) => req('/webui/api/' + p, body, { Cookie: cookie });
  const saved = await protectedReq('ai', { enabled: false, assistantName: '测试持久助手', maxTokens: 393216, contextTokens: 1048576 }); assert.equal(saved.status, 200); assert(!(await saved.text()).includes('TEST_ONLY_SECRET'));
  const reloaded = new AiConfigStore(f.store.file);
  assert.equal(reloaded.value.assistantName, '测试持久助手');
  assert.equal(reloaded.value.maxTokens, 393216); assert.equal(reloaded.value.contextTokens, 1048576);
  const html = await (await req('/')).text(); assert(html.includes('Wechat Agent · 本地 Agent 工作台')); assert(html.includes('/assets/'));
  const action = await (await req('/get_status')).json(); assert.equal(action.status, 'ok'); assert.equal(action.data.online, true);
  const send = await (await req('/send_private_msg', { user_id: 'test_owner', message: '测试替身' })).json(); assert.equal(send.status, 'ok');
  const m = f.backend.emitMessage('cached');
  const get = await (await req('/get_msg', { message_id: m.id })).json(); assert.equal(get.status, 'ok');
  const messages = await (await protectedReq('messages')).json(); assert.equal(messages.scope, 'protocol-observed-only');
  const groups = await (await protectedReq('groups')).json(); assert.equal(groups.scope, 'protocol-observed-only'); assert.deepEqual(groups.groups, []);
});
test('managed native QR lifecycle consumes only structured output, imports dynamic session material and preserves backup', async t => {
  const f = await fixture(t), dir = path.join(f.dir, 'qr-root'); mkdirSync(path.join(dir, 'runtime'), { recursive: true });
  writeFileSync(path.join(dir, 'runtime/native_login_worker.py'), `import json,sys,pathlib,time\nd=pathlib.Path(sys.argv[sys.argv.index('--directory')+1]);d.mkdir(parents=True,exist_ok=True)\np=d/'session.json';p.write_text(json.dumps(dict(uin=2,token='11'*15,wxid='new_self',nickname='替身',host='127.0.0.1',port=1,body_key='22'*16,s08='33'*16,sync_key='080212020800')))\nprint(json.dumps(dict(state='scanned')),flush=True)\nprint(json.dumps(dict(state='session-ready',sessionFile=str(p))),flush=True)\n`);
  const manager = new QrLoginManager(dir, f.backend, () => {}); t.after(() => manager.close());
  await assert.rejects(manager.start(), /明确确认/); await manager.start(true);
  await until(() => f.backend.session.value.wxid === 'new_self' && !manager.status().running);
  assert.equal(f.backend.session.value.body_key, '22'.repeat(16)); assert.equal(f.backend.session.value.s08, '33'.repeat(16)); assert.equal(f.backend.session.value.sync_key, '080212020800');
  assert(!JSON.stringify(manager.status()).includes('2222222222222222'));
  assert(!JSON.stringify(manager.status()).includes('3333333333333333'));
  f.backend.online = false; assert.equal(manager.status().state, 'offline');
  f.backend.online = true;
  const error = '微信登录失败：扫码后认证（ManualAuth，ret=-13，AuthError）。未自动重试认证；请提供此错误信息排查。';
  writeFileSync(path.join(dir, 'runtime/native_login_worker.py'), `import json,sys\nprint(json.dumps(dict(state='failed',error=${JSON.stringify(error)})),flush=True)\nsys.exit(1)\n`);
  await manager.start(true); await until(() => !manager.status().running);
  assert.equal(manager.status().state, 'failed');
  assert.equal(manager.status().error, error);
  assert.equal(manager.status().online, false); // Native login starts only after the previous sync is stopped.
});
test('connection test distinguishes auth/model/HTTP/address/timeout/network without exposing provider body', async t => {
  let status = 401, code = 'invalid_api_key', delay = 0;
  const f = await fixture(t, async (_body, _n, res) => { if (delay) await sleep(delay); res.writeHead(status); res.end(JSON.stringify({ error: { code, message: 'PRIVATE_PROVIDER_BODY' } })); });
  for (const [httpStatus, providerCode, expected] of [[401, 'invalid_api_key', 'ERR_AI_AUTH'], [404, 'model_not_found', 'ERR_AI_MODEL'], [404, '', 'ERR_AI_ADDRESS_OR_MODEL'], [400, '', 'ERR_AI_MODEL_OR_PARAMETERS'], [429, '', 'ERR_AI_RATE_LIMIT'], [500, '', 'ERR_AI_HTTP']]) {
    status = httpStatus; code = providerCode;
    await assert.rejects(() => f.ai.test({}), e => e.code === expected && !e.message.includes('PRIVATE_PROVIDER_BODY'));
  }
  delay = 1200;
  await assert.rejects(() => f.ai.test({ timeoutMs: 1000 }), e => e.code === 'ERR_AI_TIMEOUT');
  await assert.rejects(() => f.ai.test({ baseUrl: 'http://127.0.0.1:0/v1' }), e => e.code === 'ERR_AI_NETWORK');
  f.backend.bus.emit('event', { type: 'event.log', payload: { level: 'warn', message: 'NewSync failed (offline test)', time: Date.now() } });
  assert(f.ai.activity.rows.some(a => a.stage === 'receive_failed'));
});
test('empty model replies expose only safe finish metadata, do not send, and do not stop later processing', async t => {
  const f = await fixture(t, (_body, n, res) => {
    if (n !== 1) return { content: '下一条仍可正常处理' };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '', reasoning_content: 'PRIVATE_MODEL_REASONING' } }] }));
  });
  f.backend.emitMessage('empty-model-response'); await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 1); assert.equal(f.backend.sends.length, 0);
  const failed = f.ai.activity.rows.find(a => a.stage === 'model_failed');
  assert.equal(failed.result.code, 'ERR_AI_EMPTY_RESPONSE'); assert.equal(failed.result.finishReason, 'length'); assert.equal(failed.result.contentBytes, 0);
  assert(failed.detail.includes('空回复')); assert(!JSON.stringify(failed).includes('PRIVATE_MODEL_REASONING'));
  f.backend.emitMessage('after-empty-response'); await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 2); assert.equal(f.backend.sends.length, 1);
  assert.equal(f.ai.status().completed, 1); assert.equal(f.ai.status().failed, 1);
});
test('oversized model content has a distinct error and byte count without logging the content', async t => {
  const f = await fixture(t, (_body, _n, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'PRIVATE_BODY_' + 'x'.repeat(65536) } }] }));
  });
  f.backend.emitMessage('large-model-response'); await until(() => f.ai.status().pending === 0);
  assert.equal(f.calls.length, 1); assert.equal(f.backend.sends.length, 0);
  const failed = f.ai.activity.rows.find(a => a.stage === 'model_failed');
  assert.equal(failed.result.code, 'ERR_AI_RESPONSE_TOO_LARGE'); assert.equal(failed.result.contentBytes, 65549); assert.equal(failed.result.limitBytes, 65536);
  assert.equal(failed.result.finishReason, 'stop'); assert(!JSON.stringify(failed).includes('PRIVATE_BODY_'));
});
