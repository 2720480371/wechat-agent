import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { LocalAgents, ProviderSchema } from '@napcat-wechat/core';
import { chat } from '../packages/napcat-wechat-core/dist/product/provider.js';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wechat-five-fixes-')), agents = new LocalAgents(dir);
  t.after(() => agents.close());
  agents.discover = async () => [{ id: 'codex', installed: true, version: 'fixture', path: 'never-spawn.exe' }];
  let executions = 0;
  agents.codex = async task => { executions++; task.threadId = 'fixture-thread'; };
  return { dir, agents, executions: () => executions };
}
const request = c => ({ agent: c.agent, mode: c.mode, cwd: c.workspace.cwd, prompt: 'isolated request', requestId: randomUUID() });

test('legacy resume obeys archive and same-conversation exclusion, including concurrent discovery', async t => {
  const f = fixture(t), c = f.agents.createConversation({});
  const first = await f.agents.sendMessage(c.id, { prompt: 'first', requestId: randomUUID() });
  f.agents.finish(first, 'completed'); f.agents.updateConversation(c.id, { archived: true });
  const input = { ...request(f.agents.conversation(c.id)), resumeTaskId: first.id };
  await assert.rejects(f.agents.start(input), /归档/);
  f.agents.updateConversation(c.id, { archived: false });
  const results = await Promise.allSettled([f.agents.start(input), f.agents.start({ ...input, requestId: randomUUID() })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /仍在执行/);
  assert.equal(f.executions(), 2);
});

test('raw requests return the original receipt across concurrent admission, archive, stop and restart', async t => {
  const f = fixture(t), input = request(f.agents.conversation(f.agents.createConversation({}).id));
  const [a, b] = await Promise.all([f.agents.start(input), f.agents.start(input)]);
  assert.equal(a.id, b.id); assert.equal(f.executions(), 1);
  await assert.rejects(f.agents.start({ ...input, prompt: 'changed' }), /标识/);
  f.agents.finish(a, 'completed'); f.agents.updateConversation(a.conversationId, { archived: true });
  f.agents.save({ ...f.agents.settings, stopped: true });
  assert.equal((await f.agents.start(input)).id, a.id);
  const restarted = new LocalAgents(f.dir);
  try { assert.equal((await restarted.start(input)).id, a.id); assert.equal(restarted.tasks.length, 1); }
  finally { await restarted.close(); }
});

test('a resume cannot import a different conversation or silently restart a populated conversation', async t => {
  const f = fixture(t), a = f.agents.createConversation({}), b = f.agents.createConversation({});
  const first = await f.agents.sendMessage(a.id, { prompt: 'first', requestId: randomUUID() }); f.agents.finish(first, 'completed');
  await assert.rejects(f.agents.start({ ...request(f.agents.conversation(b.id)), conversationId: b.id, resumeTaskId: first.id }), /对话/);
  await assert.rejects(f.agents.start({ ...request(f.agents.conversation(a.id)), conversationId: a.id }), /续接/);
  assert.equal(f.executions(), 1);
});

test('stream checkpoints only change the active task and preserve partial results across an unclean restart', async t => {
  const f = fixture(t), c = f.agents.createConversation({});
  const old = Array.from({ length: 200 }, (_, i) => ({ id: randomUUID(), conversationId: c.id, agent: 'codex', cwd: f.agents.conversation(c.id).workspace.cwd, mode: 'read-only', prompt: `old-${i}`, result: 'R'.repeat(8192), state: 'completed', createdAt: i, source: 'desktop', events: [], threadId: 'fixture' }));
  writeFileSync(path.join(f.dir, 'tasks.json'), JSON.stringify(old));
  const agents = new LocalAgents(f.dir); agents.discover = f.agents.discover; agents.codex = f.agents.codex;
  const task = await agents.sendMessage(c.id, { prompt: 'new', requestId: randomUUID() });
  const baseline = readFileSync(path.join(f.dir, 'tasks.json'));
  task.result = 'partial answer'; task.plan = [{ step: 'keep', status: 'inProgress' }];
  agents.event(task, 'output', 'partial answer'); agents.flush();
  assert.deepEqual(readFileSync(path.join(f.dir, 'tasks.json')), baseline);
  const files = readdirSync(path.join(f.dir, 'task-snapshots')).filter(f => f.endsWith('.json'));
  assert.deepEqual(files, [task.id + '.json']);
  assert(statSync(path.join(f.dir, 'task-snapshots', files[0])).size < 10000);
  agents.tasks = []; // Simulate the first process disappearing, without replay or stale cleanup writes.
  const restarted = new LocalAgents(f.dir);
  try {
    assert.equal(restarted.tasks.length, 201); assert.equal(restarted.tasks.at(-1).id, task.id);
    assert.equal(restarted.get(task.id).state, 'interrupted'); assert.equal(restarted.get(task.id).result, 'partial answer');
    assert.deepEqual(restarted.get(task.id).plan, task.plan); assert.equal(restarted.get(task.id).threadId, 'fixture-thread');
    assert.equal(restarted.tasks[0].result, old[0].result);
  } finally { await restarted.close(); await agents.close(); }
});

test('task snapshots preserve admission order even when creation timestamps are equal', async t => {
  const f = fixture(t), c = f.agents.createConversation({});
  const a = await f.agents.sendMessage(c.id, { prompt: 'a', requestId: randomUUID() }); f.agents.finish(a, 'completed');
  const b = await f.agents.sendMessage(c.id, { prompt: 'b', requestId: randomUUID() }); b.createdAt = a.createdAt; f.agents.finish(b, 'completed');
  const restarted = new LocalAgents(f.dir);
  try { assert.deepEqual(restarted.conversation(c.id).turns.map(t => t.id), [a.id, b.id]); }
  finally { await restarted.close(); }
});

test('cancellation during Claude SDK loading remains terminal and never creates an executor owner', async t => {
  const f = fixture(t), c = f.agents.createConversation({ agent: 'claude' }), states = [];
  const task = { ...request(f.agents.conversation(c.id)), id: randomUUID(), conversationId: c.id, state: 'starting', createdAt: Date.now(), source: 'desktop', result: '', events: [] };
  f.agents.tasks.push(task); f.agents.changed = task => states.push(task.state);
  const pending = f.agents.claude(task, process.execPath).catch(e => f.agents.finish(task, 'failed', String(e)));
  f.agents.cancel(task.id); await pending;
  assert.equal(task.state, 'cancelled'); assert.deepEqual(states, ['cancelled']); assert.equal(f.agents.owners.has(task.id), false);
});

test('OpenAI Chat Completions accepts CRLF and UTF-8 split across actual HTTP chunks', async t => {
  let requests = 0;
  const server = http.createServer(async (_req, res) => {
    requests++; res.setHeader('Content-Type', 'text/event-stream'); res.flushHeaders();
    const data = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好，分片正常' } }] })}\r\n\r\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\r\n\r\ndata: [DONE]\r\n\r\n`);
    for (let i = 0; i < data.length; i++) { res.write(data.subarray(i, i + 1)); await new Promise(r => setTimeout(r, 1)); }
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  const p = ProviderSchema.parse({ name: 'HTTP fixture', kind: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture', stream: true }), deltas = [];
  const result = await chat(p, [{ role: 'user', content: 'fixture' }], new AbortController().signal, { stream: true, onText: d => deltas.push(d) });
  assert.equal(result.content, '你好，分片正常'); assert.equal(deltas.join(''), result.content); assert.equal(requests, 1);
});
