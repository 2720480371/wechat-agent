// Every WeChat send and local executor is a test double. No external messages or Agent processes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { AiConfigStore, LocalAgents } from '@napcat-wechat/core';
import { OneBotServer, AdminAuth } from '@napcat-wechat/onebot';
import { LocalProtocol, listen, until, pause } from './product-support.mjs';

async function fixture(t, group = false) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wechat-agent-reply-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  const accountId = 'product_test_self', peerId = group ? 'agent_group@chatroom' : 'product_test_owner', senderId = group ? 'authorized_member' : peerId;
  const backend = new LocalProtocol(dir), baseStatus = backend.status.bind(backend);
  backend.currentAccount = accountId;
  backend.status = () => ({ ...baseStatus(), diagnostics: { ...baseStatus().diagnostics, account: { id: backend.currentAccount } } });
  const aiStore = new AiConfigStore(path.join(dir, 'ai.json'));
  aiStore.save(aiStore.draft({ enabled: true, model: 'local-fixture-only', baseUrl: 'http://127.0.0.1:1/v1', ownerWxid: 'product_test_owner', privateMode: 'all', groupMention: group,
    conversations: [{ accountId, peerId, mode: 'active' }] }));
  const probe = http.createServer(), port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const auth = new AdminAuth(path.join(dir, 'admin.json'));
  const server = new OneBotServer(backend, { host: '127.0.0.1', port, root: dir, stateDir: path.join(dir, 'state'), aiStore, adminAuth: auth });
  await server.start();
  t.after(() => server.close());
  const agents = server.agents;
  const binding = { id: randomUUID(), accountId, peerId, senderId: group ? senderId : '', agent: 'codex', cwd: dir, mode: 'read-only', enabled: true };
  agents.save({ ...agents.settings, bindings: [binding] });
  agents.discover = async () => [{ id: 'codex', installed: true, version: 'fixture', path: 'never-run.exe' }];
  agents.codex = async task => { task.threadId = randomUUID(); task.state = 'running'; agents.event(task, 'fixture-executor', 'local double only'); };
  const ai = server.ai, product = server.product;
  const emit = (id = randomUUID(), patch = {}) => backend.emitMessage(id, '/agent verify', {
    chatType: group ? 'group' : 'private', peerId, sender: { id: senderId },
    message: [{ type: 'text', data: { text: '/agent verify' } }, ...(group ? [{ type: 'at', data: { qq: accountId } }] : [])], ...patch,
  });
  const trigger = async () => { const count = agents.tasks.length; emit(); await until(() => agents.tasks.length === count + 1 && agents.tasks.at(-1).state === 'running'); return agents.tasks.at(-1); };
  const finish = (task, result = '**最终正文**', state = 'completed') => { task.result = result; agents.finish(task, state); };
  const settled = task => until(() => task.events.some(e => e.type === 'wechat-reply'));
  return { dir, backend, server, agents, ai, product, binding, auth, port, emit, trigger, finish, settled };
}

test('A successful WeChat task sends only its final text once; approvals, tools and duplicate events stay local', async t => {
  const f = await fixture(t), task = await f.trigger();
  task.result = '尚未完成的中间文字'; f.agents.event(task, 'output', task.result);
  task.state = 'approval'; task.approval = { id: 'fixture-approval', kind: '执行命令', detail: 'SECRET_TOOL_COMMAND' };
  f.agents.event(task, 'approval', task.approval);
  await pause(20); assert.equal(f.backend.sends.length, 0);
  task.state = 'running'; f.agents.event(task, 'tool-output', 'SECRET_TOOL_OUTPUT');
  f.finish(task); await f.settled(task);
  assert.equal(f.backend.sends.length, 1);
  assert.equal(f.backend.sends[0].peerId, f.binding.peerId);
  assert.deepEqual(f.backend.sends[0].message, [{ type: 'text', data: { text: '最终正文' } }]);
  assert.ok(!JSON.stringify(f.backend.sends).includes('SECRET_'));
  f.agents.finish(task, 'completed'); f.emit(task.wechat.messageId);
  await pause(20); assert.equal(f.backend.sends.length, 1); assert.equal(f.agents.tasks.length, 1);
  assert.equal(JSON.parse(task.events.find(e => e.type === 'wechat-reply').text).delivery, 'server-ack');
  const restarted = new LocalAgents(f.agents.directory);
  restarted.replyHandler = async () => { assert.fail('Completed tasks must not replay sends after restart'); };
  await pause(10); await restarted.close();
});

test('A group Agent result returns only to the original group after a real self mention from its authorized member', async t => {
  const f = await fixture(t, true);
  f.emit(randomUUID(), { message: [{ type: 'text', data: { text: '/agent @product_test_self' } }] });
  f.emit(randomUUID(), { sender: { id: 'other_member' } });
  await pause(20); assert.equal(f.agents.tasks.length, 0);
  const task = await f.trigger(); f.finish(task, '群内最终答案'); await f.settled(task);
  assert.equal(f.backend.sends.length, 1);
  assert.equal(f.backend.sends[0].chatType, 'group');
  assert.equal(f.backend.sends[0].peerId, f.binding.peerId);
});

test('A native group text that retains the display @ still runs /agent and replies in the same group', async t => {
  const f = await fixture(t, true), count = f.agents.tasks.length;
  f.backend.emitMessage(randomUUID(), '@mention display fixture', {
    chatType: 'group', peerId: 'agent_group@chatroom', sender: { id: 'authorized_member' },
    message: [
      { type: 'text', data: { text: '@product_test_self\u2005/agent verify' } },
      { type: 'at', data: { qq: 'product_test_self' } },
    ],
  });
  await until(() => f.agents.tasks.length === count + 1 && f.agents.tasks.at(-1).state === 'running');
  const task = f.agents.tasks.at(-1);
  assert.equal(task.prompt, 'verify');
  f.finish(task, '群内明确 @ 已触发本地执行'); await f.settled(task);
  assert.equal(f.backend.sends.length, 1);
  assert.equal(f.backend.sends[0].chatType, 'group');
  assert.equal(f.backend.sends[0].peerId, 'agent_group@chatroom');
});

test('Failed, cancelled, empty and desktop tasks never send their output to WeChat', async t => {
  const f = await fixture(t);
  for (const [state, result] of [['failed', '失败前正文'], ['cancelled', '取消前正文'], ['completed', '  ']]) {
    const task = await f.trigger(); f.finish(task, result, state);
  }
  const desktop = await f.agents.start({ agent: 'codex', cwd: f.dir, prompt: 'local desktop double' });
  f.finish(desktop, '桌面结果');
  await pause(20); assert.equal(f.backend.sends.length, 0);
});

test('Revoking the binding after task completion but before sending cancels the reply permanently', async t => {
  const f = await fixture(t), task = await f.trigger();
  f.finish(task);
  f.agents.save({ ...f.agents.settings, bindings: [] });
  await f.settled(task); assert.equal(f.backend.sends.length, 0);
  f.agents.save({ ...f.agents.settings, bindings: [f.binding] });
  f.agents.finish(task, 'completed'); await pause(10);
  assert.equal(f.backend.sends.length, 0);
});

test('A task completed while replies are disabled cannot send after immediate re-enabling', async t => {
  const f = await fixture(t), task = await f.trigger();
  f.ai.configure({ enabled: false });
  f.finish(task);
  f.ai.configure({ enabled: true });
  await f.settled(task); await pause(10);
  assert.equal(f.backend.sends.length, 0);
  assert.equal(JSON.parse(task.events.find(e => e.type === 'wechat-reply').text).delivery, 'cancelled');
});

test('Current permission, account and emergency changes abort an in-flight Agent reply', async t => {
  const changes = {
    'binding revoked': f => f.agents.save({ ...f.agents.settings, bindings: [] }),
    'binding disabled': f => f.agents.save({ ...f.agents.settings, bindings: [{ ...f.binding, enabled: false }] }),
    'binding changed': f => f.agents.save({ ...f.agents.settings, bindings: [{ ...f.binding, senderId: 'changed' }] }),
    'Agent stopped': f => f.agents.save({ ...f.agents.settings, stopped: true }),
    'replies disabled': f => f.ai.configure({ enabled: false }),
    'private replies off': f => f.ai.configure({ privateMode: 'off' }),
    'conversation handed to human': f => f.ai.configure({ conversations: [{ accountId: f.binding.accountId, peerId: f.binding.peerId, mode: 'human' }] }),
    'emergency stop': f => f.product.api('settings', 'POST', { emergencyStop: true }),
    'reply bot disabled': f => f.product.api('bots', 'POST', { ...f.product.store.value.bots[0], enabled: false }),
    'account switched': f => { f.backend.currentAccount = 'another_self'; f.backend.bus.emit('event', { type: 'event.runtime', payload: { state: 'online' } }); },
    'group mentions disabled': f => f.ai.configure({ groupMention: false }),
  };
  for (const [name, change] of Object.entries(changes)) await t.test(name, async sub => {
    const f = await fixture(sub, name === 'group mentions disabled');
    let pendingSignal;
    f.backend.waitSend = async () => {};
    f.backend.sendMessage = async (params, signal) => {
      pendingSignal = signal;
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      assert.fail('Revoked replies must never reach the send double');
    };
    const task = await f.trigger(); f.finish(task);
    await until(() => !!pendingSignal);
    await change(f);
    await f.settled(task);
    assert.equal(pendingSignal.aborted, true);
    assert.equal(f.backend.sends.length, 0);
    assert.equal(task.state, 'completed'); // Execution and message delivery retain separate outcomes.
  });
});

test('Agent output obeys the existing segment limit and send failures never retry', async t => {
  const f = await fixture(t);
  const bot = f.product.store.value.bots[0];
  bot.output.segmentBytes = 300; bot.output.maxSegments = 1;
  const tooLong = await f.trigger(); f.finish(tooLong, '字'.repeat(150)); await f.settled(tooLong);
  assert.equal(f.backend.sends.length, 0);
  let attempts = 0;
  f.backend.sendMessage = async () => { attempts++; throw new Error('local unknown-delivery fixture'); };
  const failed = await f.trigger(); f.finish(failed); await f.settled(failed);
  f.agents.finish(failed, 'completed'); await pause(10);
  assert.equal(attempts, 1);
  assert.equal(JSON.parse(failed.events.find(e => e.type === 'wechat-reply').text).delivery, 'unknown');
});

test('Stopping between output segments preserves the first acknowledgement and cancels later text', async t => {
  const f = await fixture(t), bot = f.product.store.value.bots[0];
  bot.output.segmentBytes = 300; bot.output.maxSegments = 2; bot.output.intervalMs = 300;
  const task = await f.trigger(); f.finish(task, 'A'.repeat(350));
  await until(() => f.backend.sends.length === 1);
  f.agents.save({ ...f.agents.settings, stopped: true });
  await f.settled(task);
  assert.equal(f.backend.sends.length, 1);
  assert.equal(f.backend.sends[0].message[0].data.text.length, 300);
  assert.equal(JSON.parse(task.events.find(e => e.type === 'wechat-reply').text).delivery, 'cancelled');
});

test('Codex commentary and unfinished deltas never become a final WeChat answer', async t => {
  for (const [name, finalItem] of [
    ['commentary only', null],
    ['completed final answer', { phase: 'final_answer', text: '已完成的最终回复' }],
    ['completed older protocol without phase', { text: '旧协议完整最终回复' }],
  ]) await t.test(name, async sub => {
    const f = await fixture(sub);
    writeFileSync(path.join(f.dir, 'app-server'), `
const {createInterface}=require('node:readline');
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);if(!m.id)return;
  send({id:m.id,result:m.method==='config/read'?{config:{}}:m.method==='thread/start'?{thread:{id:'fixture-thread'}}:{}});
  if(m.method==='turn/start'){
    send({method:'item/agentMessage/delta',params:{delta:'SECRET_UNFINISHED_TEXT'}});
    send({method:'item/completed',params:{item:{id:'commentary',type:'agentMessage',phase:'commentary',text:'SECRET_APPROVAL_COMMENTARY'}}});
    const final=${JSON.stringify(finalItem)};
    if(final)send({method:'item/completed',params:{item:{id:'final',type:'agentMessage',...final}}});
    send({method:'turn/completed',params:{turn:{status:'completed'}}});
  }
});`);
    f.agents.codex = LocalAgents.prototype.codex;
    f.agents.discover = async () => [{ id: 'codex', installed: true, version: 'fixture', path: process.execPath }];
    f.emit();
    await until(() => f.agents.tasks.at(-1)?.state === 'completed');
    const task = f.agents.tasks.at(-1);
    if (finalItem) {
      await f.settled(task);
      assert.equal(f.backend.sends.length, 1);
      assert.equal(f.backend.sends[0].message[0].data.text, finalItem.text);
    } else {
      await pause(10);
      assert.equal(f.backend.sends.length, 0);
      assert.equal(task.result, '');
    }
    assert.ok(!JSON.stringify(f.backend.sends).includes('SECRET_'));
  });
});

test('The runtime start API cannot add a Node sync consumer during any native login lifecycle stage', async t => {
  const f = await fixture(t);
  let starts = 0;
  f.backend.start = async () => { starts++; };
  const start = () => fetch(`http://127.0.0.1:${f.port}/webui/api/runtime`, { method: 'POST', headers: { Authorization: 'Bearer ' + f.auth.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start' }) });
  for (const field of ['child', 'starting', 'accepting', 'stopping']) {
    f.server.login[field] = field === 'child' ? {} : new Promise(() => {});
    try {
      const response = await start(), result = await response.json();
      assert.equal(response.status, 400);
      assert.equal(result.code, 'ERR_LOGIN_BUSY', field);
      assert.equal(starts, 0);
    } finally { delete f.server.login[field]; }
  }
  assert.equal((await start()).status, 200);
  assert.equal(starts, 1);
});

test('QR login disables replies only after login.start accepts the request', async t => {
  const f = await fixture(t);
  const login = () => fetch(`http://127.0.0.1:${f.port}/webui/api/login`, { method: 'POST', headers: { Authorization: 'Bearer ' + f.auth.token, 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(f.ai.store.value.enabled, true);
  // A session already exists and replace is not confirmed: the real manager rejects before touching the backend.
  let response = await login(), result = await response.json();
  assert.equal(response.status, 400);
  assert.equal(result.code, 'ERR_SESSION_EXISTS');
  assert.equal(f.ai.store.value.enabled, true);
  // A login task is already running.
  f.server.login.child = {};
  try {
    response = await login(); result = await response.json();
    assert.equal(response.status, 400);
    assert.equal(result.code, 'ERR_LOGIN_BUSY');
    assert.equal(f.ai.store.value.enabled, true);
  } finally { delete f.server.login.child; }
  // An accepted request keeps the original policy: replies are disabled, but only after start returned.
  let enabledDuringStart;
  f.server.login.start = async () => { enabledDuringStart = f.ai.store.value.enabled; return { state: 'requesting' }; };
  response = await login();
  assert.equal(response.status, 200);
  assert.equal(enabledDuringStart, true);
  assert.equal(f.ai.store.value.enabled, false);
});
