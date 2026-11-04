import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

test('Login diagnostic retains rejected autoauth and evidence errors without private response data', { skip: process.platform !== 'win32' }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wechat-login-diagnostic-'));
  const directory = path.join(root, 'storage/private/qrcode/offline-run');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'trace.json'), JSON.stringify({
    events: [
      { stage: 'CheckLoginQRCode', state: 'confirmed', ret: 0 },
      { stage: 'SecAutoAuth', state: 'evidence_write_failed', detail: { error_type: 'PermissionError', path: 'SECRET_PATH' } },
      { stage: 'SecAutoAuth', state: 'aborted', ret: -100, detail: { message: 'SECRET_SERVER_MESSAGE', token: 'SECRET_TOKEN' } },
    ],
  }));
  const output = path.join(root, 'diagnostic.json');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    fileURLToPath(new URL('../scripts/collect-login-diagnostic.ps1', import.meta.url)),
    '-DataDirectory', root, '-OutputFile', output], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const text = readFileSync(output, 'utf8').replace(/^\uFEFF/, '');
  assert.deepEqual(JSON.parse(text).events, [
    { stage: 'CheckLoginQRCode', state: 'confirmed', ret: 0, error_type: null },
    { stage: 'SecAutoAuth', state: 'evidence_write_failed', ret: null, error_type: 'PermissionError' },
    { stage: 'SecAutoAuth', state: 'aborted', ret: -100, error_type: null },
  ]);
  assert.ok(!text.includes('SECRET_'));
  assert.ok(!text.includes(root));
});
