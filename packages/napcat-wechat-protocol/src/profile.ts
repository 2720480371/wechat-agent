import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { BridgeError, type ActionName, object } from './types.js';

export interface PatternEntry {
  id: string; module: string; rva: string; pattern: string;
  functionEvidenceId: string; bytesEvidenceId?: string;
  callable?: boolean; productionCallable?: boolean; status?: string; runtimeState?: string;
  [key: string]: unknown;
}
export interface Profile {
  schemaVersion: number; clientVersion: string; productionReady: boolean;
  modules: Record<string, { source: string; sha256: string }>;
  probes: PatternEntry[]; analysisFunctions: PatternEntry[];
  actions?: Record<string, { patternIds: string[]; status: string; callable: boolean }>;
}
export interface PatternCheck { id: string; module: string; expectedRva: string; matches: string[]; valid: boolean }
export interface ProfileInspection {
  clientVersion: string; productionReady: boolean; valid: boolean;
  modules: { name: string; source: string; expected: string; actual: string | null; valid: boolean; error?: string }[];
  patterns: PatternCheck[];
}
export const entries = (p: Profile): PatternEntry[] => [...p.probes, ...p.analysisFunctions];
export function loadProfile(file: string): Profile {
  const raw = object(JSON.parse(readFileSync(file, 'utf8')));
  if (raw.schemaVersion !== 1 || typeof raw.clientVersion !== 'string' || typeof raw.productionReady !== 'boolean') throw new BridgeError('ERR_PROFILE_INVALID', 'Invalid profile header');
  const modules = object(raw.modules);
  for (const [name, value] of Object.entries(modules)) {
    const m = object(value);
    if (path.basename(name) !== name || !/^[\w.-]+\.dll$/i.test(name) || typeof m.source !== 'string' || !/^[a-f0-9]{64}$/.test(String(m.sha256))) throw new BridgeError('ERR_PROFILE_INVALID', 'Invalid module identity');
  }
  if (!Array.isArray(raw.probes) || !Array.isArray(raw.analysisFunctions)) throw new BridgeError('ERR_PROFILE_INVALID', 'Missing entries');
  const p = raw as unknown as Profile, ids = new Set<string>();
  for (const e of entries(p)) {
    if (!e || typeof e.id !== 'string' || ids.has(e.id) || !modules[e.module] || !/^0x[0-9a-f]+$/i.test(e.rva) || !/^(?:ev_[a-f0-9]{64}|local:.+)$/.test(e.functionEvidenceId)) throw new BridgeError('ERR_PROFILE_INVALID', 'Invalid or duplicate pattern');
    patternBytes(e.pattern); ids.add(e.id);
  }
  if (p.actions) for (const [action, binding] of Object.entries(p.actions)) {
    if (!binding || typeof binding.callable !== 'boolean' || typeof binding.status !== 'string' || !Array.isArray(binding.patternIds) || !binding.patternIds.every((id) => typeof id === 'string' && ids.has(id))) throw new BridgeError('ERR_PROFILE_INVALID', `Invalid action binding ${action}`);
  }
  return p;
}
function patternBytes(pattern: string): (number | null)[] {
  if (typeof pattern !== 'string') throw new BridgeError('ERR_PROFILE_INVALID', 'Invalid signature');
  const tokens = pattern.trim().split(/\s+/);
  if (tokens.length !== 64 || !tokens.every((t) => /^(?:[0-9a-f]{2}|\?\?)$/i.test(t)) || tokens.filter((t) => t !== '??').length < 16) throw new BridgeError('ERR_PROFILE_INVALID', 'Expected a specific 64-byte signature');
  return tokens.map((t) => t === '??' ? null : parseInt(t, 16));
}
export function scanExecutable(bytes: Buffer, pattern: string): string[] {
  const pe = bytes.readUInt32LE(0x3c);
  if (bytes.toString('ascii', 0, 2) !== 'MZ' || bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664 || bytes.readUInt16LE(pe + 24) !== 0x20b) throw new BridgeError('ERR_BINARY_INVALID', 'Expected AMD64 PE32+');
  const mask = patternBytes(pattern);
  let bestStart = 0, bestLength = 0, start = 0;
  for (let i = 0; i <= mask.length; i++) if (i === mask.length || mask[i] === null) { if (i - start > bestLength) { bestStart = start; bestLength = i - start; } start = i + 1; }
  const needle = Buffer.from(mask.slice(bestStart, bestStart + bestLength) as number[]), matches: string[] = [];
  const table = pe + 24 + bytes.readUInt16LE(pe + 20);
  for (let i = 0; i < bytes.readUInt16LE(pe + 6); i++) {
    const s = table + i * 40;
    if (!(bytes.readUInt32LE(s + 36) & 0x20000000)) continue;
    const rva = bytes.readUInt32LE(s + 12), size = bytes.readUInt32LE(s + 16), raw = bytes.readUInt32LE(s + 20), end = raw + size;
    if (end > bytes.length) throw new BridgeError('ERR_BINARY_INVALID', 'Truncated PE section');
    let pos = raw;
    while ((pos = bytes.indexOf(needle, pos)) >= 0 && pos < end) {
      const at = pos - bestStart;
      if (at >= raw && at + 64 <= end && mask.every((b, j) => b === null || bytes[at + j] === b)) matches.push(`0x${(rva + at - raw).toString(16)}`);
      pos++;
    }
  }
  return matches;
}
export function inspectProfile(p: Profile, moduleDir?: string): ProfileInspection {
  const modules: ProfileInspection['modules'] = [], patterns: PatternCheck[] = [];
  for (const [name, identity] of Object.entries(p.modules)) {
    const source = moduleDir ? path.join(moduleDir, name) : identity.source;
    const result: ProfileInspection['modules'][number] = { name, source, expected: identity.sha256, actual: null, valid: false };
    modules.push(result);
    try {
      const bytes = readFileSync(source), actual = createHash('sha256').update(bytes).digest('hex');
      result.actual = actual; result.valid = actual === identity.sha256;
      for (const e of entries(p).filter((e) => e.module === name)) {
        const matches = scanExecutable(bytes, e.pattern);
        patterns.push({ id: e.id, module: name, expectedRva: e.rva, matches, valid: actual === identity.sha256 && matches.length === 1 && Number(matches[0]) === Number(e.rva) });
      }
    } catch (error) { result.valid = false; result.error = String(error); }
  }
  return { clientVersion: p.clientVersion, productionReady: p.productionReady, valid: modules.every((m) => m.valid) && patterns.length === entries(p).length && patterns.every((s) => s.valid), modules, patterns };
}
export function assertCallable(p: Profile, action: ActionName | 'event.message'): void {
  const binding = p.actions?.[action];
  if (binding?.callable !== true) throw new BridgeError('ERR_CAPABILITY_UNAVAILABLE', `No verified implementation for ${action}`, { action, status: binding?.status ?? 'not-implemented' });
}
