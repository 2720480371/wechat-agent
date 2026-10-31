import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { LocalAgents, AiConfigStore } from '@napcat-wechat/core';
import { OneBotServer, AdminAuth } from '@napcat-wechat/onebot';
import { LocalProtocol, listen } from './product-support.mjs';
import http from 'node:http';
const make = () => { const dir = mkdtempSync(path.join(os.tmpdir(), 'wechat-agent-')); return { dir, service: new LocalAgents(dir) }; };
const binding = dir => ({ id: randomUUID(), accountId: 'self', peerId: 'owner', senderId: '', agent: 'codex', cwd: dir, mode: 'read-only', enabled: true });
const message = (id, patch = {}) => ({ id, peerId: 'owner', sender: { id: 'owner' }, direction: 'incoming', time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: '/agent verify' } }], ...patch });

test('Agent settings default deny; a restart never replays work or preserves a stale approval', async () => {
  const { dir, service } = make(); assert.deepEqual(service.settings.bindings, []);
  const id = randomUUID();
  writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([{ id, agent: 'codex', cwd: dir, mode: 'read-only', prompt: 'no replay', state: 'approval', createdAt: Date.now(), source: 'desktop', result: '', events: [], approval: { id: '1' } }]));
  const restarted = new LocalAgents(dir); assert.equal(restarted.get(id).state, 'interrupted'); assert.equal(restarted.get(id).approval, undefined); assert.match(restarted.get(id).error, /未自动重放/); await restarted.close(); await service.close();
});
test('Task boundary rejects arbitrary shell/arguments, missing directory, unknown Agent and stopped service', async () => {
  const { dir, service } = make();
  await assert.rejects(service.start({ agent: 'dsh', cwd: dir, prompt: 'x' }));
  await assert.rejects(service.start({ agent: 'codex', cwd: 'relative', prompt: 'x' }), /绝对路径/);
  await assert.rejects(service.start({ agent: 'codex', cwd: dir, prompt: 'x', command: 'cmd.exe' }));
  assert.throws(() => service.save({ paths: { codex: 'C:\\Windows\\System32\\cmd.exe /c echo bad' }, bindings: [] }));
  service.save({ ...service.settings, stopped: true }); await assert.rejects(service.start({ agent: 'codex', cwd: dir, prompt: 'x' }), /紧急停止/);
  assert.equal(service.tasks.length, 0); await service.close();
});
test('WeChat Agent dispatch requires both original authorization and exact account/peer/sender/group mention; no replay or auto-send', async () => {
  const { dir, service } = make(), calls = [];
  service.start = async (...args) => { calls.push(args); return {}; };
  service.save({ ...service.settings, bindings: [binding(dir)] });
  service.receive(message('denied'), 'self', false);
  service.receive(message('wrong-account'), 'other', true);
  service.receive(message('wrong-sender', { sender: { id: 'stranger' } }), 'self', true);
  service.receive(message('old', { time: Math.floor(Date.now() / 1000) - 120 }), 'self', true);
  service.receive(message('partial', { partial: true }), 'self', true);
  service.receive(message('outbound', { direction: 'outgoing' }), 'self', true);
  assert.equal(calls.length, 0);
  service.receive(message('authorized'), 'self', true); service.receive(message('authorized'), 'self', true);
  assert.equal(calls.length, 1); assert.equal(calls[0][0].cwd, dir); assert.equal(calls[0][0].prompt, 'verify');
  const group = { ...binding(dir), peerId: 'group@chatroom', senderId: 'member' };
  service.save({ ...service.settings, bindings: [group] });
  service.receive(message('no-at', { peerId: group.peerId, sender: { id: 'member' } }), 'self', true);
  service.receive(message('wrong-member', { peerId: group.peerId, sender: { id: 'other' }, message: [...message('x').message, { type: 'at', data: { qq: 'self' } }] }), 'self', true);
  assert.equal(calls.length, 1);
  service.receive(message('group-ok', { peerId: group.peerId, sender: { id: 'member' }, message: [...message('x').message, { type: 'at', data: { qq: 'self' } }] }), 'self', true);
  assert.equal(calls.length, 2);
  service.save({ ...service.settings, stopped: true }); service.receive(message('stop'), 'self', true); assert.equal(calls.length, 2); await service.close();
});
test('A stale approval ID cannot approve a different operation; global stop persists and cancels owned work', async () => {
  const { service } = make(); const id = randomUUID(); service.tasks.push({ id, state: 'approval', events: [], createdAt: Date.now(), result: '', source: 'desktop', approval: { id: 'current' } });
  assert.throws(() => service.approve(id, true, 'old'), /失效/);
  service.save({ ...service.settings, stopped: true }); assert.equal(service.get(id).state, 'cancelled'); await service.close();
});
test('Stopping during discovery cannot arm a late task; revoking a WeChat binding cancels its owned work', async () => {
  const { dir, service } = make(); let release;
  service.discover = async () => { await new Promise(r=>release=r); return [{id:'codex',installed:true,path:'never-executed.exe'}]; };
  const pending=service.start({agent:'codex',cwd:dir,prompt:'must not execute'});
  service.save({...service.settings,stopped:true}); release(); await assert.rejects(pending,/授权已失效/); assert.equal(service.tasks.length,0);
  const b=binding(dir); service.save({...service.settings,stopped:false,bindings:[b]});
  const id=randomUUID(); service.tasks.push({id,state:'running',source:'wechat:'+b.id,events:[],createdAt:Date.now(),result:''});
  service.save({...service.settings,bindings:[]}); assert.equal(service.get(id).state,'cancelled'); await service.close();
});
test('Agent HTTP routes keep administrator authentication and same-origin checks', async () => {
  const { dir } = make(); const temp = http.createServer(); const port = await listen(temp); await new Promise(r => temp.close(r));
  const backend = new LocalProtocol(dir), auth = new AdminAuth(path.join(dir, 'auth.json'));
  const server = new OneBotServer(backend, { host: '127.0.0.1', port, root: dir, stateDir: path.join(dir, 'state'), adminAuth: auth, aiStore: new AiConfigStore(path.join(dir, 'ai.json')) });
  await server.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(base + '/webui/api/agents')).status, 401);
    const login = await fetch(base + '/webui/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: auth.token }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(base + '/webui/api/agents/settings', { method: 'POST', headers: { cookie, Origin: 'https://attacker.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    const save = await fetch(base + '/webui/api/agents/settings', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: { codex: '', claude: '' }, bindings: [], stopped: true }) });
    assert.equal(save.status, 200); assert.equal(JSON.parse(readFileSync(path.join(dir, 'state/agents/settings.json'))).stopped, true);
    const request = (route, body) => fetch(base + '/webui/api/agents' + route, { method: body ? 'POST' : 'GET', headers: { cookie, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const conversation = await (await request('/conversations', {})).json();
    server.agents.discover = async () => [];
    const connectionOnly = await (await request('?history=off')).json();
    assert.deepEqual(connectionOnly.tasks, []); assert.deepEqual(connectionOnly.conversations, []);
    assert.equal((await request('/conversations/' + conversation.id, { title: '授权管理员重命名', archived: true })).status, 200);
    const page = await (await request('/conversations?archived=archived&search=' + encodeURIComponent('重命名'))).json();
    assert.equal(page.items[0].id, conversation.id);
    assert.match((await (await request('/conversations/' + conversation.id + '/export')).json()).markdown, /授权管理员重命名/);
    assert.equal((await fetch(base + '/webui/api/agents/conversations/' + conversation.id + '/export')).status, 401);
    assert.equal((await fetch(base + '/webui/api/agents/conversations/' + conversation.id, { method: 'POST', headers: { cookie, Origin: 'https://attacker.example', 'Content-Type': 'application/json' }, body: '{"archived":false}' })).status, 403);
    server.agents.save({ ...server.agents.settings, stopped: false });
    const history = server.agents.conversation(conversation.id), previous = { id: randomUUID(), conversationId: conversation.id, agent: 'codex', cwd: history.workspace.cwd, mode: 'read-only', prompt: 'HTTP fixture', result: '', state: 'completed', source: 'desktop', events: [], threadId: 'fixture', createdAt: Date.now() };
    server.agents.tasks.push(previous); server.agents.event(previous, 'fixture', 'isolated HTTP regression');
    let executions = 0;
    server.agents.discover = async () => [{ id: 'codex', installed: true, version: 'fixture', path: 'never-spawn.exe' }];
    server.agents.codex = async task => { executions++; task.threadId = 'fixture'; server.agents.finish(task, 'completed'); };
    const resume = { agent: 'codex', cwd: previous.cwd, prompt: 'resume fixture', resumeTaskId: previous.id, requestId: randomUUID() };
    const archivedResponse = await request('/tasks', resume);
    assert.equal(archivedResponse.status, 400); assert.match((await archivedResponse.json()).message, /归档/); assert.equal(executions, 0);
    await request('/conversations/' + conversation.id, { archived: false });
    const firstReceipt = await (await request('/tasks', resume)).json(), sameReceipt = await (await request('/tasks', resume)).json();
    assert(firstReceipt.id); assert.equal(firstReceipt.id, sameReceipt.id); assert.equal(executions, 1);
  } finally { await server.close(); }
});

test('A chat needs no project picker; context is persistent and historical resume chains migrate without replay', async () => {
  const { dir, service } = make();
  const managed = service.workspaces.find(w => w.managed); assert(existsSync(managed.cwd));
  const c = service.createConversation({}); assert.equal(service.conversation(c.id).workspace.id, managed.id);
  const first = randomUUID(), second = randomUUID(), thread = randomUUID();
  writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([
    { id: first, agent: 'codex', cwd: dir, mode: 'read-only', prompt: 'original', state: 'completed', createdAt: 1, source: 'desktop', threadId: thread, result: 'one', events: [] },
    { id: second, resumeTaskId: first, agent: 'codex', cwd: dir, mode: 'read-only', prompt: 'follow up', state: 'running', createdAt: 2, source: 'desktop', threadId: thread, result: 'partial', events: [] },
  ]));
  const migrated = new LocalAgents(dir); assert.equal(migrated.get(first).conversationId, migrated.get(second).conversationId); assert.equal(migrated.get(second).state, 'interrupted');
  const id = migrated.get(first).conversationId; assert.equal(migrated.conversation(id).turns.length, 2); assert.equal(migrated.conversationList().find(c => c.id === id).turnCount, 2);
  await migrated.close(); const reopened = new LocalAgents(dir); assert.equal(reopened.get(first).conversationId, id); assert.equal(reopened.get(second).result, 'partial'); await reopened.close();
  // Do not close the stale original instance over the migrated file.
});

test('Chat submits exactly once, automatically resumes, and freezes source / directory / permission', async () => {
  const { dir, service } = make(), seen = [];
  service.discover = async () => [{ id: 'codex', installed: true, version: 'test', path: 'fixture-only' }];
  service.codex = async (task, _file, resume) => { seen.push(resume); task.threadId = resume ?? randomUUID(); service.finish(task, 'completed'); };
  const workspace = service.createWorkspace({ cwd: dir, name: 'Test' }); assert.equal(service.createWorkspace({ cwd: dir }).id, workspace.id);
  const c = service.createConversation({ workspaceId: workspace.id });
  const input = { prompt: 'first', requestId: randomUUID() };
  const [a, duplicate] = await Promise.all([service.sendMessage(c.id, input), service.sendMessage(c.id, input)]); assert.equal(a.id, duplicate.id); assert.equal(service.tasks.length, 1);
  await assert.rejects(service.sendMessage(c.id, { ...input, prompt: 'different' }), /标识/);
  const b = await service.sendMessage(c.id, { prompt: 'second', requestId: randomUUID() }); assert.equal(b.resumeTaskId, a.id); assert.equal(seen[1], a.threadId); assert.equal(b.conversationId, c.id); assert.equal(b.cwd, workspace.cwd);
  await assert.rejects(service.sendMessage(c.id, { prompt: 'bad', requestId: randomUUID() }, 'wechat:other'), /来源/);
  await assert.rejects(service.start({ agent: 'codex', cwd: dir, prompt: 'bad', mode: 'workspace-write', conversationId: c.id }), /权限/);
  await assert.rejects(service.sendMessage(c.id, { prompt: 'bad', requestId: randomUUID(), command: 'cmd.exe' }));
  service.save({ ...service.settings, stopped: true }); await assert.rejects(service.sendMessage(c.id, { prompt: 'stop', requestId: randomUUID() }), /紧急停止/); await service.close();
});

test('Missing project history stays readable, a busy chat rejects new work, and unsigned skills cannot become arbitrary file input', async () => {
  const { service } = make(), temp = mkdtempSync(path.join(os.tmpdir(), 'wechat-missing-'));
  const w = service.createWorkspace({ cwd: temp }), c = service.createConversation({ workspaceId: w.id });
  // The explicitly named disposable directory is empty and is removed without recursion.
  rmdirSync(temp); assert.equal(service.conversation(c.id).workspace.cwd, temp);
  await assert.rejects(service.sendMessage(c.id, { prompt: 'must not execute', requestId: randomUUID() }));
  const local = service.createConversation({});
  service.tasks.push({ id: randomUUID(), conversationId: local.id, agent: 'codex', cwd: service.conversation(local.id).workspace.cwd, mode: 'read-only', source: 'desktop', state: 'running', createdAt: Date.now(), events: [], result: '', prompt: 'active' });
  await assert.rejects(service.sendMessage(local.id, { prompt: 'overlap', requestId: randomUUID() }), /仍在执行/);
  const skills = service.createConversation({}); service.discover = async () => [{ id: 'codex', installed: true, version: 'fixture', path: 'never-run' }]; service.capabilities = async () => ({ skills: [] });
  await assert.rejects(service.sendMessage(skills.id, { prompt: 'bad skill', requestId: randomUUID(), skillPaths: ['C:/untrusted/arbitrary.md'] }), /Skill 不在/);
  await service.close();
});

test('Native question replies use the exact pending ID and answer set, without granting command approval', async () => {
  const { service } = make(); const id = randomUUID(); let result;
  const task = { id, state: 'approval', source: 'desktop', createdAt: Date.now(), events: [], result: '', question: { id: 'native-42', questions: [{ id: 'choice', header: 'Choose', question: 'Which?', options: [{ label: 'A', description: 'a' }] }] } };
  service.tasks.push(task); service.owners.set(id, { stop() {}, answer(value) { result = value; delete task.question; task.state = 'running'; } });
  assert.throws(() => service.answer(id, { questionId: 'stale', answers: { choice: ['A'] } }), /失效/);
  assert.throws(() => service.answer(id, { questionId: 'native-42', answers: { other: ['A'] } }), /所有问题/);
  assert.throws(() => service.approve(id, true, 'native-42'), /失效/);
  service.answer(id, { questionId: 'native-42', answers: { choice: ['A'] } }); assert.deepEqual(result, { choice: { answers: ['A'] } });
  assert.throws(() => service.answer(id, { questionId: 'native-42', answers: { choice: ['A'] } }), /失效/); await service.close();
});

test('Native execution items and plans have typed snapshots; conversation index never includes tool output', async () => {
  const { service } = make(), c = service.createConversation({});
  const task = { id: randomUUID(), conversationId: c.id, state: 'completed', createdAt: Date.now(), result: 'body', source: 'desktop', prompt: 'tools', events: [] }; service.tasks.push(task);
  service.workItem(task, { id: 'cmd', type: 'commandExecution', command: 'read file' }, false);
  service.workItem(task, { id: 'cmd', type: 'commandExecution', command: 'read file', exitCode: 1, aggregatedOutput: 'actual failure' }, true);
  assert.equal(task.items.length, 1); assert.equal(task.items[0].state, 'failed'); assert.equal(task.items[0].output, 'actual failure');
  assert.equal('items' in service.list()[0], false); assert.equal('result' in service.conversationList()[0], false); assert.equal(service.conversation(c.id).turns[0].items[0].detail, 'read file'); await service.close();
});

test('Codex command outputDelta updates the running tool before completion, not only the raw log', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wechat-stream-')), updates = [];
  writeFileSync(path.join(dir, 'app-server'), `
    import { createInterface } from 'node:readline';
    const send = m => process.stdout.write(JSON.stringify(m)+'\\n');
    createInterface({input:process.stdin}).on('line', line => {
      const m = JSON.parse(line); if (!m.id) return;
      const result = m.method === 'config/read' ? {config:{}} : m.method === 'thread/start' ? {thread:{id:'test-thread'}} : {};
      send({id:m.id,result});
      if (m.method === 'turn/start') {
        send({method:'item/started',params:{item:{id:'cmd',type:'commandExecution',command:'fixture only'}}});
        send({method:'item/commandExecution/outputDelta',params:{itemId:'cmd',delta:'streamed-before-finish'}});
        setTimeout(() => {
          send({method:'item/completed',params:{item:{id:'cmd',type:'commandExecution',exitCode:0,aggregatedOutput:'streamed-before-finish'}}});
          send({method:'turn/completed',params:{turn:{status:'completed'}}});
        },50);
      }
    });
  `);
  const service = new LocalAgents(dir, task => updates.push({state:task.state,output:task.items?.[0]?.output,type:task.events.at(-1)?.type}));
  const task = {id:randomUUID(),agent:'codex',cwd:dir,mode:'read-only',prompt:'protocol fixture',state:'starting',createdAt:Date.now(),source:'desktop',result:'',events:[],items:[]};
  service.tasks.push(task);
  try {
    await service.codex(task,process.execPath);
    for (let i=0;i<200 && task.state!=='completed';i++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(task.state,'completed');
    assert(updates.some(u=>u.state==='running' && u.output==='streamed-before-finish' && u.type==='tool-output'));
  } finally { await service.close(); }
});
