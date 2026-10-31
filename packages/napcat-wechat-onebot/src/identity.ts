import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BridgeError, object } from '@napcat-wechat/protocol';

type Kind = 'peers' | 'messages';
/** Stable local mapping: an ilink uin or a truncated hash is never treated as a wxid. */
export class IdentityRegistry {
  private maps: Record<Kind, Map<string, number>> = { peers: new Map(), messages: new Map() };
  private inverse: Record<Kind, Map<number, string>> = { peers: new Map(), messages: new Map() };
  private next = { peers: 10000, messages: 1 };
  constructor(private file?: string) {
    if (file && existsSync(file)) {
      const state = object(JSON.parse(readFileSync(file, 'utf8')));
      for (const kind of ['peers', 'messages'] as const) for (const [id, value] of Object.entries(object(state[kind]))) {
        if (!Number.isSafeInteger(value) || Number(value) < 1 || this.inverse[kind].has(Number(value))) throw new BridgeError('ERR_ID_MAP', 'Invalid or colliding saved identity');
        this.maps[kind].set(id, Number(value)); this.inverse[kind].set(Number(value), id);
        this.next[kind] = Math.max(this.next[kind], Number(value) + 1);
      }
    }
  }
  encode(kind: Kind, id: string): number {
    let value = this.maps[kind].get(id);
    if (value === undefined) {
      value = this.next[kind]++;
      if (!Number.isSafeInteger(value)) throw new BridgeError('ERR_ID_MAP', 'Identity range exhausted');
      this.maps[kind].set(id, value); this.inverse[kind].set(value, id); this.save();
    }
    return value;
  }
  decode(kind: Kind, value: unknown): string {
    if (!/^[1-9][0-9]*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new BridgeError('ERR_INVALID_PARAMS', `Invalid ${kind} ID`);
    const raw = this.inverse[kind].get(Number(value));
    if (raw === undefined) throw new BridgeError('ERR_UNKNOWN_ID', `Unknown ${kind} ID; enumerate/replay it first`, { id: value });
    return raw;
  }
  resolve(kind: Kind, value: unknown): string {
    if (typeof value === 'string' && !/^[0-9]+$/.test(value) && value.length <= 256 && /^[\w@.:-]+$/.test(value)) return value;
    return this.decode(kind, value);
  }
  private save() {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const data = { peers: Object.fromEntries(this.maps.peers), messages: Object.fromEntries(this.maps.messages) };
    writeFileSync(this.file + '.tmp', JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
  }
}
