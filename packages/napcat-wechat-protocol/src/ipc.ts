import { timingSafeEqual } from 'node:crypto';
import { ACTIONS, BridgeError, object, string, validateParams, type ActionName, type Params, type BridgeEvent } from './types.js';

export const IPC_VERSION = 1;
export const MAX_FRAME = 1024 * 1024;
export interface Hello {
  jsonrpc: '2.0'; method: 'hello'; id: string;
  params: { protocol: 1; agentVersion: string; clientVersion: string; modules: Record<string, string>; token: string; mode: 'native' | 'loopback' };
}
export type RpcRequest = { [A in ActionName]: { jsonrpc: '2.0'; id: string; method: A; params: Params<A> } }[ActionName];
export type RpcReply = { jsonrpc: '2.0'; id: string; result: unknown } | { jsonrpc: '2.0'; id: string; error: { code: string; message: string; details: Record<string, unknown> } };
export type RpcNotification = { [T in BridgeEvent['type']]: { jsonrpc: '2.0'; method: T; params: Extract<BridgeEvent, { type: T }>['payload'] } }[BridgeEvent['type']];
export const encodeFrame = (value: unknown): string => {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_FRAME) throw new BridgeError('ERR_IPC_FRAME_TOO_LARGE', 'IPC frame exceeds limit');
  return text + '\n';
};
export class FrameDecoder {
  private buffer = Buffer.alloc(0);
  push(chunk: Buffer): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    let at: number;
    while ((at = this.buffer.indexOf(10)) >= 0) {
      if (at > MAX_FRAME) throw new BridgeError('ERR_IPC_FRAME_TOO_LARGE', 'IPC frame exceeds limit');
      const line = this.buffer.subarray(0, at).toString('utf8'); this.buffer = this.buffer.subarray(at + 1);
      if (line.trim()) messages.push(JSON.parse(line));
    }
    if (this.buffer.length > MAX_FRAME) throw new BridgeError('ERR_IPC_FRAME_TOO_LARGE', 'Unterminated IPC frame');
    return messages;
  }
}
export function decodeRequest(raw: unknown): RpcRequest {
  const x = object(raw);
  if (x.jsonrpc !== '2.0' || !ACTIONS.includes(x.method as ActionName)) throw new BridgeError('ERR_IPC_METHOD', 'Unknown IPC method');
  const method = x.method as ActionName;
  return { jsonrpc: '2.0', id: string(x.id, 'id'), method, params: validateParams(method, x.params) } as RpcRequest;
}
export function verifyHello(raw: unknown, expected: { token: string; clientVersion: string; modules: Record<string, { sha256: string }> }): Hello {
  const x = object(raw), p = object(x.params);
  const got = Buffer.from(typeof p.token === 'string' ? p.token : ''), want = Buffer.from(expected.token);
  if (!want.length || got.length !== want.length || !timingSafeEqual(got, want)) throw new BridgeError('ERR_IPC_AUTH', 'IPC authentication failed');
  if (x.method !== 'hello' || x.jsonrpc !== '2.0' || p.protocol !== IPC_VERSION || p.clientVersion !== expected.clientVersion || p.mode !== 'native') throw new BridgeError('ERR_IPC_VERSION', 'Native hello/version mismatch');
  string(x.id, 'id'); string(p.agentVersion, 'agentVersion');
  const modules = object(p.modules);
  for (const [name, m] of Object.entries(expected.modules)) if (modules[name] !== m.sha256) throw new BridgeError('ERR_BINARY_HASH_MISMATCH', `Agent module mismatch: ${name}`);
  return raw as Hello;
}
