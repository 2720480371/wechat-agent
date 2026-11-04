import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { QrLoginManager, SessionStore, ProtocolBackend, validateCredential } from '@napcat-wechat/core';

const credential = { uin: 2, token: '11'.repeat(15), wxid: 'native_test_self', nickname: '本地登录替身', host: '127.0.0.1', port: 1, sync_key: '080212020800', edges: [] };

test('QR credentials require 16-byte body_key plus non-empty s08; legacy host edges keep the primary port', () => {
  const base = { ...credential, body_key: 'aa'.repeat(16), s08: 'bb'.repeat(21) };
  const parsed = validateCredential({ ...base, edges: ['alt.example', { host: 'second.example', port: 80 }] });
  assert.deepEqual(parsed.edges, [{ host: 'alt.example', port: 1 }, { host: 'second.example', port: 80 }]);
  assert.throws(() => validateCredential({ ...credential, body_key: 'aa'.repeat(16) }), /body_key and s08/);
  assert.throws(() => validateCredential({ ...credential, s08: 'bb'.repeat(16) }), /body_key and s08/);
});

test('Native handoff seeds account-specific friends and groups before Node starts and rejects malformed contacts', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wechat-native-contacts-'));
  class NativeImport extends ProtocolBackend {
    starts = 0;
    async start() { this.starts++; }
  }
  const backend = new NativeImport({ sessionFile: path.join(root, 'session.json'), cacheDir: path.join(root, 'cache'), syncIntervalMs: 3000, heartbeatIntervalMs: 30000, requestTimeoutMs: 1000, reconnectMs: 3000, sendIntervalMs: 300, sendJitterMs: 0, segmentBytes: 1800 });
  t.after(async () => { await backend.close(); assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('wechat-native-contacts-')); rmSync(root, { recursive: true, force: true }); });
  await backend.importSession({ ...credential, contacts: [{ id: 'friend', nickname: '好友', remark: '授权候选' }, { id: 'group@chatroom', nickname: '群聊', remark: '' }] });
  assert.equal(backend.starts, 1);
  assert.deepEqual((await backend.call('action.get_friend_list', {})).map(c => c.id), ['friend']);
  assert.deepEqual((await backend.call('action.get_group_list', {})).map(g => [g.id, g.name]), [['group@chatroom', '群聊']]);
  await assert.rejects(backend.importSession({ ...credential, contacts: [{ id: 'bad/path', nickname: 'bad', remark: '' }] }), /Invalid native contact/);
  assert.equal(backend.starts, 1);
  assert.equal(backend.session.value.wxid, credential.wxid);
  await backend.importSession({ ...credential, uin: 3, wxid: 'second_self', contacts: [] });
  assert.equal((await backend.call('action.get_friend_list', {})).length, 0);
  assert.equal((await backend.call('action.get_group_list', {})).length, 0);
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 500; i++) { if (check()) return; await pause(10); }
  throw new Error('Native login test condition timed out');
}
function fixture(t, script) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wechat-managed-native-'));
  const previous = { python: process.env.NAPCAT_PYTHON, resources: process.env.NAPCAT_RESOURCE_ROOT };
  process.env.NAPCAT_PYTHON = process.execPath;
  process.env.NAPCAT_RESOURCE_ROOT = root;
  mkdirSync(path.join(root, 'runtime'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  // Node runs this stdlib-only fixture; no native client, Python dependency or network is used.
  writeFileSync(path.join(root, 'runtime/native_login_worker.py'), `
const fs = require('node:fs'), path = require('node:path');
const args = Object.fromEntries(Array.from({length:(process.argv.length-2)/2}, (_,i) => [process.argv[2+i*2],process.argv[3+i*2]]));
const directory = args['--directory'];
fs.writeFileSync(path.join(process.cwd(), 'launched.json'), JSON.stringify(args));
const emit = event => process.stdout.write(JSON.stringify(event)+'\\n');
${script}
`);
  const session = new SessionStore(path.join(root, 'session.json'));
  const imported = [];
  const backend = {
    session, online: true, state: 'online',
    status() { return { online: this.online, diagnostics: { state: this.state } }; },
    async disconnect() { this.online = false; this.state = 'stopped'; },
    async importSession(value) {
      assert.ok(existsSync(path.join(root, 'native-cleaned')), 'Native cleanup must precede Node import');
      imported.push(value); session.save(value); this.state = 'connecting';
    },
  };
  const manager = new QrLoginManager(root, backend, () => {});
  t.after(async () => {
    await manager.close();
    if (previous.python === undefined) delete process.env.NAPCAT_PYTHON; else process.env.NAPCAT_PYTHON = previous.python;
    if (previous.resources === undefined) delete process.env.NAPCAT_RESOURCE_ROOT; else process.env.NAPCAT_RESOURCE_ROOT = previous.resources;
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('wechat-managed-native-'));
    rmSync(resolved, { recursive: true, force: true });
  });
  return { root, backend, manager, imported };
}
const cancellable = `
emit({state:'waiting'});
let input='';
process.stdin.on('data', chunk => {
  input+=chunk;
  if(input.includes('\\n')) {
    fs.writeFileSync(path.join(process.cwd(),'cancel.json'),JSON.stringify(JSON.parse(input.trim())));
    setTimeout(() => {fs.writeFileSync(path.join(process.cwd(),'native-cleaned'),'yes');process.exit(0);},30);
  }
});`;

test('Native launch waits for disconnect, rejects concurrent starts and uses application-owned paths', async t => {
  const f = fixture(t, cancellable);
  let release;
  f.backend.disconnect = async () => { await new Promise(resolve => { release = resolve; }); f.backend.online = false; };
  const starting = f.manager.start();
  assert.equal(f.manager.status().running, true);
  assert.equal(existsSync(path.join(f.root, 'launched.json')), false);
  await assert.rejects(f.manager.start(), error => error.code === 'ERR_LOGIN_BUSY');
  release(); await starting;
  await until(() => existsSync(path.join(f.root, 'launched.json')));
  const args = JSON.parse(readFileSync(path.join(f.root, 'launched.json')));
  assert.equal(args['--engine'], path.join(f.root, 'runtime/wechat39-engine'));
  assert.equal(args['--profile'], path.join(f.root, 'storage/private/wechat39-engine'));
  assert.equal(path.dirname(args['--directory']), path.join(f.root, 'storage/private/qrcode'));
  assert.equal(f.manager.status().authentication, 'managed-native-qrcode');
  await f.manager.cancel();
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.root, 'cancel.json'))), { command: 'cancel' });
  assert.ok(existsSync(path.join(f.root, 'native-cleaned')));
  assert.equal(f.manager.status().running, false);
  assert.equal(f.manager.status().state, 'cancelled');
});

test('Cancel during disconnect prevents a late native launch', async t => {
  const f = fixture(t, cancellable);
  let release;
  f.backend.disconnect = () => new Promise(resolve => { release = resolve; });
  const starting = f.manager.start();
  const cancelling = f.manager.cancel();
  release(); await Promise.all([starting, cancelling]);
  assert.equal(existsSync(path.join(f.root, 'launched.json')), false);
  assert.equal(f.manager.status().state, 'cancelled');
  assert.equal(f.manager.status().running, false);
});

test('A failed disconnect leaves the native engine unstarted', async t => {
  const f = fixture(t, cancellable);
  f.backend.disconnect = async () => { throw new Error('test disconnect failure'); };
  await assert.rejects(f.manager.start(), /disconnect failure/);
  assert.equal(existsSync(path.join(f.root, 'launched.json')), false);
  assert.equal(f.manager.status().state, 'failed');
  assert.equal(f.manager.status().running, false);
});

test('A native token keeps the default body key and is imported only after worker cleanup and exit', async t => {
  const f = fixture(t, `
const image=path.join(directory,'qr.png');fs.writeFileSync(image,Buffer.from('89504e470d0a1a0a','hex'));
emit({state:'waiting',imageFile:image});
const sessionFile=path.join(directory,'session.json');fs.writeFileSync(sessionFile,JSON.stringify(${JSON.stringify(credential)}));
emit({state:'session-ready',sessionFile});
setTimeout(()=>{fs.writeFileSync(path.join(process.cwd(),'native-cleaned'),'yes');process.exit(0)},100);
`);
  f.backend.session.save({ ...credential, wxid: 'previous_self', uin: 1 });
  await assert.rejects(f.manager.start(), error => error.code === 'ERR_SESSION_EXISTS');
  await f.manager.start(true);
  await until(() => f.manager.status().state === 'connecting');
  assert.equal(f.imported.length, 1);
  assert.equal(f.imported[0].wxid, credential.wxid);
  assert.equal('body_key' in f.imported[0], false);
  assert.ok(readdirSync(f.root).some(name => name.startsWith('session.json.before-qr-')));
  assert.equal(f.manager.status().online, false);
  assert.ok(!JSON.stringify(f.manager.status()).includes(credential.token));
  f.backend.online = true;
  assert.equal(f.manager.status().state, 'online');
});

test('Dynamic QR session material is handed off byte-for-byte and never exposed in status', async t => {
  const dynamic = { ...credential, body_key: 'ab'.repeat(16), s08: 'cd'.repeat(21) };
  const f = fixture(t, `
const sessionFile=path.join(directory,'session.json');fs.writeFileSync(sessionFile,JSON.stringify(${JSON.stringify(dynamic)}));
emit({state:'session-ready',sessionFile});
setTimeout(()=>{fs.writeFileSync(path.join(process.cwd(),'native-cleaned'),'yes');process.exit(0)},100);
`);
  await f.manager.start();
  await until(() => f.manager.status().state === 'connecting');
  assert.equal(f.imported.length, 1);
  assert.equal(f.imported[0].body_key, dynamic.body_key);
  assert.equal(f.imported[0].s08, dynamic.s08);
  assert.equal(Buffer.from(f.imported[0].s08, 'hex').length, 21);
  const status = JSON.stringify(f.manager.status());
  assert(!status.includes(dynamic.body_key) && !status.includes(dynamic.s08));
});

test('A failed native cleanup never hands its session to Node', async t => {
  const f = fixture(t, `
const sessionFile=path.join(directory,'session.json');fs.writeFileSync(sessionFile,JSON.stringify(${JSON.stringify(credential)}));
emit({state:'session-ready',sessionFile});process.exitCode=1;
`);
  await f.manager.start();
  await until(() => f.manager.status().state === 'failed' && !f.manager.status().running);
  assert.equal(f.imported.length, 0);
  assert.equal(f.backend.session.value, undefined);
});

test('Malformed worker output triggers graceful native cleanup instead of accepting credentials', async t => {
  const f = fixture(t, cancellable + `\nprocess.stdout.write('not-json\\n');`);
  await f.manager.start();
  await until(() => !f.manager.status().running);
  assert.equal(f.manager.status().state, 'failed');
  assert.ok(existsSync(path.join(f.root, 'native-cleaned')));
  assert.equal(f.imported.length, 0);
});

test('Closing the application waits for cancellation cleanup and leaves no login worker', async t => {
  const f = fixture(t, cancellable);
  await f.manager.start();
  await until(() => f.manager.status().state === 'waiting');
  await f.manager.close();
  assert.ok(existsSync(path.join(f.root, 'native-cleaned')));
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.root, 'cancel.json'))), { command: 'cancel' });
  assert.equal(f.manager.status().running, false);
});

test('Out-of-directory session paths are rejected and the native worker is still cleaned', async t => {
  const f = fixture(t, cancellable + `\nemit({state:'session-ready',sessionFile:path.join(process.cwd(),'outside.json')});`);
  await f.manager.start();
  await until(() => !f.manager.status().running);
  assert.equal(f.manager.status().state, 'failed');
  assert.equal(f.imported.length, 0);
  assert.ok(existsSync(path.join(f.root, 'native-cleaned')));
});
