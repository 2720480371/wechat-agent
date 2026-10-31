#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { atomicJson, validateCredential } from '../packages/napcat-wechat-core/dist/index.js';
import { decodeFrame, fields, bytes, fv, ld } from '../packages/napcat-wechat-core/dist/protocol/wire.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs({ options: { source: { type: 'string' }, wxid: { type: 'string' }, nickname: { type: 'string' } } }).values;
if (!args.source) throw new Error('请通过 --source 显式选择已有协议会话导出目录；不会自动寻找个人工程');
const source = path.resolve(args.source);
const output = path.join(root, 'storage', 'private', 'protocol', 'session.json');
if (existsSync(path.join(root,'.cache/protocol/session.json'))) throw new Error('A legacy session exists. Start the product to migrate it; do not overwrite the current account or cursor.');
if (existsSync(output)) throw new Error('Local session already exists. Use the WebUI to explicitly replace it.');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const session = json(path.join(source, 'wechat39', 'proto', 'session.json'));
const cursor = json(path.join(source, 'wechat39', 'proto', 'sync_state.json'));
let account = {};
const evidenceFile = path.join(source, 'analysis', 'wechat39', 'evidence', 'integration_onebot.json');
if (existsSync(evidenceFile)) {
  const evidence = json(evidenceFile);
  if (Number(evidence.proto_status?.uin) === session.uin) account = evidence.login?.data ?? {};
}
const entries = cursor.entries.map(([k, v]) => ld(2, Buffer.concat([fv(1, BigInt(k)), fv(2, BigInt(v))])));
const inner = Buffer.concat([fv(1, entries.length), ...entries]);
const syncKey = Buffer.concat([fv(1, cursor.head ?? inner.length), ld(2, inner)]).toString('hex');
let base;
const capture = path.join(source, 'analysis', 'wechat39', 'evidence', 'frames_capture.json');
if (existsSync(capture)) for (const row of json(capture).recs ?? []) {
  if (row.k !== 'send' || !row.hex) continue;
  const frame = Buffer.from(row.hex, 'hex');
  if (frame.length < 43 || frame.readUInt32BE(4) !== 0x00100001 || frame.readUInt32BE(8) !== 0xee) continue;
  const decoded = decodeFrame(frame);
  if (decoded.uin === session.uin) { base = bytes(fields(decoded.body), 1).toString('hex'); break; }
}
const nickname = args.nickname ?? session.nickname ?? account.nickname;
const credential = validateCredential({ ...session, wxid: args.wxid ?? session.wxid ?? account.wxid, nickname: nickname?.includes('[emoji]') ? undefined : nickname, sync_key: syncKey, heartbeat_base_request: base });
atomicJson(output, credential);
console.log('Imported local session and SyncKey. Credentials were not printed. No client or network was accessed.');
console.log(`Heartbeat material: ${base ? 'verified capture imported' : 'not available; NewSync liveness only'}`);
