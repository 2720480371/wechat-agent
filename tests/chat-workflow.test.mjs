import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { LocalAgents } from '@napcat-wechat/core';
import { readChatDraft, saveChatDraft, readChatView, saveChatView, acknowledgeDraft } from '../packages/napcat-wechat-admin/src/lib/agent-drafts.ts';

function localStore() {
  const rows = new Map();
  return { rows, getItem: k => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, v), removeItem: k => rows.delete(k) };
}
function service(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wechat-workflow-')), agents = new LocalAgents(dir);
  t.after(() => agents.close());
  return { agents, dir };
}
function turn(agents, c, patch = {}) {
  const task = { id: randomUUID(), conversationId: c.id, agent: c.agent, cwd: agents.conversation(c.id).workspace.cwd, mode: c.mode, state: 'completed', createdAt: Date.now(), source: c.source, result: '隔离结果', prompt: '隔离请求', events: [], threadId: 'fixture-thread', ...patch };
  agents.tasks.push(task); agents.event(task, 'fixture', 'isolated stored turn'); return task;
}

test('drafts survive fresh reads separately by conversation and preserve the exact workspace/agent/permission selection', () => {
  const storage = localStore(), id = randomUUID(), workspaceId = randomUUID();
  const view = { selected: id, workspaceId, agent: 'claude', mode: 'workspace-write' };
  saveChatView(storage, view);
  saveChatDraft(storage, 'new', { text: '新对话草稿\n还没发送', skillPaths: [] });
  saveChatDraft(storage, id, { text: '当前对话草稿 "保持原样"', skillPaths: ['C:\\fixture\\SKILL.md'] });
  assert.deepEqual(readChatView(storage), view); assert.equal(readChatDraft(storage, id).text, '当前对话草稿 "保持原样"');
  assert.equal(readChatDraft(storage, 'new').text, '新对话草稿\n还没发送');
  saveChatDraft(storage, id, { text: '', skillPaths: [] });
  assert.deepEqual(readChatDraft(storage, id), { text: '', skillPaths: [] }); assert.equal(storage.rows.size, 2);
});

test('lost acknowledgements retain their idempotency key, while a later acknowledgement cannot erase newer typing or Skills', () => {
  const storage = localStore(), id = randomUUID(), requestId = randomUUID();
  const pending = { id: requestId, prompt: '原请求', skills: ['old'] };
  saveChatDraft(storage, id, { text: '下一条还没发', skillPaths: ['new'], pending });
  const restored = readChatDraft(storage, id); assert.equal(restored.pending.id, requestId);
  assert.deepEqual(acknowledgeDraft(restored), { text: '下一条还没发', skillPaths: ['new'] });
  assert.deepEqual(acknowledgeDraft({ text: '原请求', skillPaths: ['old'], pending }), { text: '', skillPaths: [] });
});

test('invalid or full local storage is reported instead of silently deleting old drafts', () => {
  const storage = localStore(); storage.setItem('workbench-chat-v1:draft:new', '{broken');
  assert.throws(() => readChatDraft(storage, 'new')); assert.equal(storage.getItem('workbench-chat-v1:draft:new'), '{broken');
  storage.setItem('workbench-chat-v1:draft:new', JSON.stringify({ text: 'x'.repeat(32001), skillPaths: [] }));
  assert.throws(() => readChatDraft(storage, 'new'));
  assert.throws(() => saveChatDraft({ ...storage, setItem() { throw new Error('quota'); } }, 'new', { text: '不能丢', skillPaths: [] }), /quota/);
  storage.setItem('workbench-chat-v1:view', JSON.stringify({ selected: randomUUID(), agent: 'unknown' }));
  assert.throws(() => readChatView(storage));
});

test('history searches all turns and answer bodies before pagination, including records older than the previous 200 cap', t => {
  const { agents } = service(t), base = agents.createConversation({});
  agents.conversations = Array.from({ length: 255 }, (_, i) => ({ ...base, id: randomUUID(), title: `隔离对话 ${i}`, updatedAt: 1000 + i }));
  const old = agents.conversations[0];
  turn(agents, old, { prompt: '早期输入', result: '只有这个旧答案包含 older-than-200-marker', events: [{ seq: 1, type: 'debug', text: 'DO_NOT_PROJECT_LOGS' }] });
  assert(!agents.conversationList().some(c => c.id === old.id));
  const result = agents.conversationPage({ search: 'older-than-200-marker' });
  assert.equal(result.total, 1); assert.equal(result.items[0].id, old.id);
  assert(!JSON.stringify(result).includes('DO_NOT_PROJECT_LOGS')); assert(!('result' in result.items[0]));
  const pages = [0, 100, 200].flatMap(offset => agents.conversationPage({ offset, limit: 100 }).items);
  assert.equal(pages.length, 255); assert.equal(new Set(pages.map(c => c.id)).size, 255);
  assert.equal(agents.conversationPage({ offset: 200, limit: 100 }).nextOffset, undefined);
  assert.throws(() => agents.conversationPage({ limit: 101 })); assert.throws(() => agents.conversationPage({ offset: -1 }));
});

test('rename/archive/restore persist without deleting tasks or changing frozen execution boundaries', async t => {
  const { agents, dir } = service(t), c = agents.createConversation({}); turn(agents, c);
  const before = agents.conversation(c.id), taskFile = path.join(dir, 'task-snapshots', before.turns[0].id + '.json');
  agents.updateConversation(c.id, { title: '整理后的对话', archived: true });
  const savedTasks = readFileSync(taskFile, 'utf8');
  assert.equal(agents.conversationList().length, 0); assert.equal(agents.conversationPage({ archived: 'archived' }).items[0].title, '整理后的对话');
  await assert.rejects(agents.sendMessage(c.id, { prompt: '不得执行', requestId: randomUUID() }), /归档/);
  assert.throws(() => agents.updateConversation(c.id, { mode: 'workspace-write' })); assert.throws(() => agents.updateConversation(c.id, { title: ' \n ' }));
  agents.updateConversation(c.id, { archived: false });
  assert.equal(readFileSync(taskFile, 'utf8'), savedTasks);
  const after = agents.conversation(c.id); assert.equal(after.mode, before.mode); assert.equal(after.workspaceId, before.workspaceId); assert.equal(after.turns.length, 1);
  await agents.close(); const restarted = new LocalAgents(dir);
  assert.equal(restarted.conversation(c.id).title, '整理后的对话'); assert.equal(restarted.conversation(c.id).customTitle, true); assert.equal(restarted.tasks.length, 1); await restarted.close();
});

test('active chats cannot be archived, and an archive during executor discovery prevents late launch', async t => {
  const { agents } = service(t), busy = agents.createConversation({}); turn(agents, busy, { state: 'running' });
  assert.throws(() => agents.updateConversation(busy.id, { archived: true }), /执行中/);
  agents.get(agents.tasks[0].id).state = 'completed';
  const c = agents.createConversation({}); let release;
  agents.discover = () => new Promise(resolve => { release = () => resolve([{ id: 'codex', installed: true, version: 'fixture', path: 'never-run' }]); });
  const pending = agents.sendMessage(c.id, { prompt: '不得启动', requestId: randomUUID() });
  agents.updateConversation(c.id, { archived: true }); release();
  await assert.rejects(pending, /归档/); assert.equal(agents.conversation(c.id).turns.length, 0);
});

test('a custom title survives the first real task admission and duplicate receipts still cannot rerun archived tasks', async t => {
  const { agents } = service(t), c = agents.createConversation({}); agents.updateConversation(c.id, { title: '用户的标题' });
  let executions = 0;
  agents.discover = async () => [{ id: 'codex', installed: true, version: 'fixture', path: 'fixture-only' }];
  agents.codex = async task => { executions++; task.threadId = 'fixture-thread'; agents.finish(task, 'completed'); };
  const input = { prompt: '第一条请求', requestId: randomUUID() }, first = await agents.sendMessage(c.id, input);
  assert.equal(agents.conversation(c.id).title, '用户的标题');
  agents.updateConversation(c.id, { archived: true });
  assert.equal((await agents.sendMessage(c.id, input)).id, first.id); assert.equal(executions, 1);
});

test('Markdown export is an honest snapshot and excludes raw tool logs, approvals, and unsafe filename characters', t => {
  const { agents } = service(t), c = agents.createConversation({}); agents.updateConversation(c.id, { title: 'CON: 项目 / 复盘?' });
  turn(agents, c, { state: 'interrupted', result: '保留的半段结果', error: '已中断，未自动重放', events: [{ seq: 1, type: 'debug', text: 'PRIVATE_RAW_LOG' }], approval: { id: 'private', detail: 'PRIVATE_APPROVAL' } });
  const snapshot = agents.exportConversation(c.id);
  assert.match(snapshot.markdown, /已中断/); assert.match(snapshot.markdown, /保留的半段结果/); assert.match(snapshot.markdown, /工作目录/);
  assert(!snapshot.markdown.includes('PRIVATE_RAW_LOG')); assert(!snapshot.markdown.includes('PRIVATE_APPROVAL')); assert(!/[<>:"/\\|?*]/.test(snapshot.filename));
  assert(snapshot.filename.startsWith('对话-')); assert(snapshot.filename.endsWith('.md'));
});
