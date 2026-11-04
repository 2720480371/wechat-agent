import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactStatus, decodeFrame, encodeFrame, MAGIC, RESPONSE, WIRE } from '../packages/napcat-wechat-core/dist/protocol/wire.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const key = Buffer.from('0f1e2d3c4b5a69788796a5b4c3d2e1f0', 'hex');
const s08 = Buffer.from('10203040506070809000a0b0c0d0e0f00102030405', 'hex');
const plain = Buffer.from('dynamic codec body', 'utf8');
const token = '11'.repeat(15);

function python(body, input) {
  const result = spawnSync(process.env.NAPCAT_PYTHON || 'python', ['-c', body], {
    cwd: root,
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      PYTHONPATH: [path.join(root, 'runtime'), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
      CODEC_KEY: key.toString('hex'),
      CODEC_S08: s08.toString('hex'),
      CODEC_PLAIN: plain.toString('hex'),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

test('Python and Node encode/decode the same dynamic-key frame', () => {
  const nodeFrame = encodeFrame(138, plain, 42, token, 9, key, s08);
  const decoded = decodeFrame(nodeFrame, key, s08);
  assert.equal(decoded.innerCmd, 138);
  assert.equal(decoded.body.toString('utf8'), plain.toString('utf8'));
  assert.throws(() => decodeFrame(nodeFrame, Buffer.from('aa'.repeat(16), 'hex'), s08));
  assert.throws(() => decodeFrame(nodeFrame, key, Buffer.from('bb'.repeat(16), 'hex')));

  const fromPython = python(`
import json, os
from wechat39.proto import longlink as wire
frame, _ = wire.build_frame(138, bytes.fromhex(os.environ['CODEC_PLAIN']), 42, bytes.fromhex('${token}'), 9, key=bytes.fromhex(os.environ['CODEC_KEY']), s08=bytes.fromhex(os.environ['CODEC_S08']))
print(json.dumps({'frame': frame.hex()}))
`);
  const pythonDecoded = decodeFrame(Buffer.from(fromPython.frame, 'hex'), key, s08);
  assert.equal(pythonDecoded.body.toString('utf8'), plain.toString('utf8'));

  const toPython = python(`
import json, os, sys
from wechat39.proto import longlink as wire
info, body = wire.parse_frame(bytes.fromhex(sys.stdin.read().strip()), bytes.fromhex(os.environ['CODEC_KEY']), bytes.fromhex(os.environ['CODEC_S08']))
print(json.dumps({'body': body.hex(), 'inner': info['rcmd'], 'a_ok': info['a_ok']}))
`, nodeFrame.toString('hex'));
  assert.equal(toPython.inner, 138);
  assert.equal(toPython.a_ok, true);
  assert.equal(toPython.body, plain.toString('hex'));
});

test('A compact -13 longlink status is reported as an expired WeChat session', () => {
  const frame = Buffer.alloc(47);
  frame.writeUInt32BE(frame.length, 0); frame.writeUInt32BE(MAGIC, 4);
  frame.writeUInt32BE(RESPONSE | WIRE[138], 8); frame.writeUInt32BE(9, 12);
  frame.writeUInt8(0x7e, 16); frame.writeUInt8(0x0f, 17); frame.writeUInt8(0xff, 18);
  frame.writeInt32BE(-13, 19);
  assert.equal(compactStatus(frame), -13);
  assert.throws(() => decodeFrame(frame, key, s08), error => error.code === 'ERR_SESSION_EXPIRED' && error.message.includes('重新扫码'));
});
