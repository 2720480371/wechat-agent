import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const migrate = createRequire(import.meta.url)('../desktop/migrate.cjs');
function fixture() { const root = mkdtempSync(path.join(os.tmpdir(), 'wechat-desktop-')), source = path.join(root, 'old'), target = path.join(root, 'new'); for (const name of ['state', 'private/protocol', 'media', 'knowledge']) mkdirSync(path.join(source, 'storage', name), { recursive: true }); writeFileSync(path.join(source, 'storage/state/network.json'), '{}'); return { source, target }; }
test('Desktop migration preserves credentials, cursor, authorization and original data; remaps copied paths only', () => {
  const { source, target } = fixture(), session = { token: 'test-only-not-a-real-key', sync_key: 'new-cursor', wxid: 'isolated-self' };
  writeFileSync(path.join(source, 'storage/private/protocol/session.json'), JSON.stringify(session));
  writeFileSync(path.join(source, 'storage/private/ai.json'), JSON.stringify({ conversations: [{ accountId: 'self', peerId: 'owner', mode: 'active' }] }));
  writeFileSync(path.join(source, 'storage/state/files.json'), JSON.stringify({ path: path.join(source, 'storage/knowledge/a.txt'), text: source + ' 是聊天正文，不应改写' }));
  const original = readFileSync(path.join(source, 'storage/state/files.json'), 'utf8');
  const report = migrate(source, target);
  assert.deepEqual(JSON.parse(readFileSync(path.join(target, 'storage/private/protocol/session.json'))), session);
  assert.deepEqual(readFileSync(path.join(target, 'storage/private/ai.json')), readFileSync(path.join(source, 'storage/private/ai.json')));
  assert.equal(JSON.parse(readFileSync(path.join(target, 'storage/state/files.json'))).path, path.join(target, 'storage/knowledge/a.txt'));
  assert.equal(JSON.parse(readFileSync(path.join(target, 'storage/state/files.json'))).text, source + ' 是聊天正文，不应改写');
  assert.equal(readFileSync(path.join(source, 'storage/state/files.json'), 'utf8'), original); assert.equal(report.originalRetained, true);
  assert.throws(() => migrate(source, target), /目标已有数据/);
});
test('Desktop refuses a live credential owner, active SQLite sidecar and import into original directory', () => {
  const { source, target } = fixture(); const lock = path.join(source, 'storage/private/protocol/session.json.lock'); writeFileSync(lock, String(process.pid));
  assert.throws(() => migrate(source, target), /旧服务仍在运行/); assert.equal(existsSync(path.join(target, 'storage')), false);
  assert.throws(() => migrate(source, source), /原目录/);
  const second = fixture(); writeFileSync(path.join(second.source, 'storage/knowledge/db.sqlite-wal'), 'uncommitted');
  assert.throws(() => migrate(second.source, second.target), /活动数据库/); assert.equal(existsSync(path.join(second.target, 'storage')), false);
});
test('Cross-volume imports are allowed and prior startup diagnostics never overwrite business data', () => {
  const { source, target } = fixture(); mkdirSync(path.join(target,'storage/logs'),{recursive:true}); writeFileSync(path.join(target,'storage/logs/error.log'),'prior diagnostic');
  assert.ok(migrate(source,target).files.length); assert.equal(existsSync(path.join(target,'storage/state/network.json')),true);
  const tmp=path.resolve('storage/tmp'); mkdirSync(tmp,{recursive:true}); const other=mkdtempSync(path.join(tmp,'desktop-cross-volume-'));
  if(path.parse(source).root!==path.parse(other).root) assert.ok(migrate(source,other).files.length);
});
