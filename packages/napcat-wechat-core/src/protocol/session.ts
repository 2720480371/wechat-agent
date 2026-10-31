import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BridgeError, object } from '@napcat-wechat/protocol';
import { fields, num } from './wire.js';

export interface Credential {
  uin: number; token: string; wxid: string; nickname: string; sync_key: string;
  host: string; port: number; edges: string[]; heartbeat_base_request?: string;
  // A QR login (ManualAuth -> SecAutoAuth) encrypts longlink bodies with its
  // SessionKey (key = IV); client-taken sessions keep the fixed S50 key.
  body_key?: string;
}
export function atomicJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
export function readJson(file: string): unknown { return JSON.parse(readFileSync(file, 'utf8')); }
export function validateCredential(raw: unknown): Credential {
  const c = object(raw);
  const hex = (v: unknown, name: string, max: number) => {
    if (typeof v !== 'string' || !v.length || v.length % 2 || v.length > max || !/^[a-f\d]+$/i.test(v)) throw new BridgeError('ERR_CREDENTIAL', `Invalid ${name} hex`);
    return v.toLowerCase();
  };
  if (!Number.isInteger(c.uin) || Number(c.uin) < 1 || Number(c.uin) > 0xffffffff) throw new BridgeError('ERR_CREDENTIAL', 'uin must be uint32');
  const token = hex(c.token, 'token', 30); if (token.length !== 30) throw new BridgeError('ERR_CREDENTIAL', 'token must be 15 bytes');
  if (typeof c.wxid !== 'string' || !/^[\w@.:-]{1,256}$/.test(c.wxid) || c.wxid.endsWith('@chatroom')) throw new BridgeError('ERR_CREDENTIAL', 'A verified account wxid is required; it cannot be inferred from uin');
  const sync_key = hex(c.sync_key, 'sync_key', 262144); fields(Buffer.from(sync_key, 'hex'));
  const host = c.host ?? '112.53.55.225', port = c.port ?? 8080;
  const validHost = (s: unknown): s is string => typeof s === 'string' && s.length < 254 && /^[a-z\d.:-]+$/i.test(s);
  if (!validHost(host) || !Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535) throw new BridgeError('ERR_CREDENTIAL', 'Invalid protocol edge');
  if (c.edges !== undefined && (!Array.isArray(c.edges) || c.edges.length > 16 || !c.edges.every(validHost))) throw new BridgeError('ERR_CREDENTIAL', 'Invalid edge list');
  const base = c.heartbeat_base_request === undefined ? undefined : hex(c.heartbeat_base_request, 'heartbeat_base_request', 8192);
  if (base && num(fields(Buffer.from(base, 'hex')), 2) !== BigInt(Number(c.uin))) throw new BridgeError('ERR_CREDENTIAL', 'Heartbeat BaseRequest belongs to a different uin');
  const body_key = c.body_key === undefined ? undefined : hex(c.body_key, 'body_key', 32);
  if (body_key && body_key.length !== 32) throw new BridgeError('ERR_CREDENTIAL', 'body_key must be 16 bytes');
  return { uin: Number(c.uin), token, wxid: c.wxid, nickname: typeof c.nickname === 'string' && c.nickname.length <= 256 ? c.nickname : c.wxid, sync_key, host, port: Number(port), edges: (c.edges as string[] | undefined) ?? [], ...(base ? { heartbeat_base_request: base } : {}), ...(body_key ? { body_key } : {}) };
}
export class SessionStore {
  value?: Credential;
  error?: string;
  constructor(readonly file: string) {
    if (existsSync(file)) {
      try { this.value = validateCredential(readJson(file)); }
      catch (error) { this.error = error instanceof Error ? error.message : String(error); }
    }
  }
  save(value: Credential) { const next = validateCredential(value); atomicJson(this.file, next); this.value = next; this.error = undefined; }
  publicStatus() {
    const c = this.value;
    return { present: !!c, error: this.error, account: c ? { id: c.wxid, nickname: c.nickname, uin: c.uin } : null, cursorBytes: c ? c.sync_key.length / 2 : 0, heartbeatAvailable: !!c?.heartbeat_base_request, authentication: 'qrcode-or-import', credentialMode: c ? c.body_key ? 'qrcode-session' : 'attached-token' : null, restoreVerified: false, storage: 'local-plaintext' };
  }
}
