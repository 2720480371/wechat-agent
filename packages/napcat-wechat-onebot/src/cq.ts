import { BridgeError, segments, type Segment } from '@napcat-wechat/protocol';

const escape = (text: string, param = false) => text.replaceAll('&', '&amp;').replaceAll('[', '&#91;').replaceAll(']', '&#93;').replaceAll(',', param ? '&#44;' : ',');
const unescape = (text: string, param = false) => (param ? text.replaceAll('&#44;', ',') : text).replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');

export function parseCq(input: string): Segment[] {
  const out: Segment[] = [];
  const pattern = /\[CQ:([a-z_]+)((?:,[^\]]*)?)\]/g;
  let last = 0;
  for (const m of input.matchAll(pattern)) {
    if (m.index > last) out.push({ type: 'text', data: { text: unescape(input.slice(last, m.index)) } });
    const data: Record<string, string> = {};
    for (const pair of m[2].slice(1).split(',')) {
      if (!pair) continue;
      const at = pair.indexOf('=');
      if (at < 1) throw new BridgeError('ERR_INVALID_PARAMS', 'Malformed CQ parameter');
      const key = pair.slice(0, at);
      if (Object.hasOwn(data, key)) throw new BridgeError('ERR_INVALID_PARAMS', 'Duplicate CQ parameter');
      data[key] = unescape(pair.slice(at + 1), true);
    }
    out.push(...segments([{ type: m[1], data }]));
    last = m.index + m[0].length;
  }
  if (last < input.length) out.push({ type: 'text', data: { text: unescape(input.slice(last)) } });
  return out;
}
export function toCq(message: Segment[]): string {
  return segments(message).map((s) => s.type === 'text' ? escape(s.data.text) : `[CQ:${s.type},${Object.entries(s.data).map(([key, value]) => `${key}=${escape(String(value), true)}`).join(',')}]`).join('');
}
export function parseMessage(value: unknown, autoEscape = false): Segment[] {
  if (typeof value === 'string') return autoEscape ? [{ type: 'text', data: { text: value } }] : parseCq(value);
  return segments(value);
}
