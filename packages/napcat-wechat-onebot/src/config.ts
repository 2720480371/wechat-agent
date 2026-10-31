import { existsSync, readFileSync } from 'node:fs';
import { BridgeError, object } from '@napcat-wechat/protocol';
import { atomicJson, type ProtocolOptions } from '@napcat-wechat/core';

export interface NetworkConfig {
  backend: 'protocol' | 'loopback'; host: '127.0.0.1' | '::1'; port: number; accessToken: string;
  heartbeatMs: number; messageFormat: 'array' | 'string'; forwardWs: boolean;
  reverse: { url: string; accessToken?: string; reconnectMs?: number; role?: 'Universal' | 'API' | 'Event' }[];
  httpPost: { url: string; secret?: string; accessToken?: string; timeoutMs?: number }[];
  fixture: string; protocol: ProtocolOptions;
}
export function validateConfig(raw: unknown): NetworkConfig {
  const c = object(raw);
  const integer = (v: unknown, fallback: number, min: number, max: number, name: string) => {
    const n = v === undefined ? fallback : v;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new BridgeError('ERR_INVALID_PARAMS', `Invalid ${name}`); return n;
  };
  const text = (v: unknown, fallback = '') => { if (v === undefined) return fallback; if (typeof v !== 'string' || v.length > 4096) throw new BridgeError('ERR_INVALID_PARAMS', 'Invalid configuration string'); return v; };
  const endpoint = (v: unknown, protocols: string[]) => { const s = text(v); let u: URL; try { u = new URL(s); } catch { throw new BridgeError('ERR_INVALID_PARAMS', 'Invalid endpoint URL'); } if (!protocols.includes(u.protocol) || u.username || u.password) throw new BridgeError('ERR_INVALID_PARAMS', 'Invalid endpoint URL'); return s; };
  const array = (v: unknown) => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > 32) throw new BridgeError('ERR_INVALID_PARAMS', 'Expected at most 32 endpoints'); return v; };
  const backend = c.backend ?? 'protocol', host = c.host ?? '127.0.0.1', format = c.messageFormat ?? 'array';
  if (!['protocol', 'loopback'].includes(String(backend))) throw new BridgeError('ERR_CONFIG_BACKEND', 'Only protocol and offline loopback backends are supported; client-dependent backends were removed');
  if (!['127.0.0.1', '::1'].includes(String(host)) || !['array', 'string'].includes(String(format))) throw new BridgeError('ERR_INVALID_PARAMS', 'Invalid host or message format');
  if (c.forwardWs !== undefined && typeof c.forwardWs !== 'boolean') throw new BridgeError('ERR_INVALID_PARAMS', 'forwardWs must be boolean');
  const p = c.protocol === undefined ? {} : object(c.protocol);
  return {
    backend: backend as NetworkConfig['backend'], host: host as NetworkConfig['host'], port: integer(c.port, 6100, 1, 65535, 'port'), accessToken: text(c.accessToken),
    heartbeatMs: integer(c.heartbeatMs, 15000, 1000, 3600000, 'heartbeatMs'), messageFormat: format as NetworkConfig['messageFormat'], forwardWs: c.forwardWs !== false,
    reverse: array(c.reverse).map(v => { const r = object(v), role = r.role ?? 'Universal'; if (!['Universal', 'API', 'Event'].includes(String(role))) throw new BridgeError('ERR_INVALID_PARAMS', 'Invalid reverse role'); return { url: endpoint(r.url, ['ws:', 'wss:']), accessToken: text(r.accessToken), reconnectMs: integer(r.reconnectMs, 3000, 1000, 60000, 'reconnectMs'), role: role as 'Universal' | 'API' | 'Event' }; }),
    httpPost: array(c.httpPost).map(v => { const r = object(v); return { url: endpoint(r.url, ['http:', 'https:']), secret: text(r.secret), accessToken: text(r.accessToken), timeoutMs: integer(r.timeoutMs, 10000, 1000, 60000, 'timeoutMs') }; }),
    fixture: text(c.fixture, 'fixtures/loopback.json'),
    protocol: { sessionFile: text(p.sessionFile, 'storage/private/protocol/session.json'), cacheDir: text(p.cacheDir, 'storage/private/protocol/accounts'),
      syncIntervalMs: integer(p.syncIntervalMs, 3000, 1000, 60000, 'syncIntervalMs'), heartbeatIntervalMs: integer(p.heartbeatIntervalMs, 30000, 5000, 300000, 'heartbeatIntervalMs'),
      requestTimeoutMs: integer(p.requestTimeoutMs, 10000, 1000, 60000, 'requestTimeoutMs'), reconnectMs: integer(p.reconnectMs, 3000, 1000, 60000, 'reconnectMs'),
      sendIntervalMs: integer(p.sendIntervalMs, 1200, 300, 60000, 'sendIntervalMs'), sendJitterMs: integer(p.sendJitterMs, 600, 0, 10000, 'sendJitterMs'), segmentBytes: integer(p.segmentBytes, 1800, 128, 8192, 'segmentBytes') },
  };
}
export class ConfigStore {
  value: NetworkConfig;
  constructor(readonly file: string) { this.value = validateConfig(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}); }
  save(config: NetworkConfig) { const next = validateConfig(config); atomicJson(this.file, next); this.value = next; }
}
