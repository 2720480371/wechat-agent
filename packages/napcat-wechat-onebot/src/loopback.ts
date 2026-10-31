import { EventEmitter } from 'node:events';
import { BridgeError, object, string, segments, validateParams, type Backend, type ActionName, type Params, type Result, type BridgeEvent, type Contact, type Group, type Member, type BridgeMessage } from '@napcat-wechat/protocol';

export interface ReplayFixture {
  simulation: true; self: Contact; friends: Contact[]; groups: Group[]; members: Member[];
  events: { delayMs: number; event: BridgeEvent }[];
}
function contact(raw: unknown): Contact {
  const p = object(raw); return { id: string(p.id, 'id'), nickname: string(p.nickname, 'nickname'), ...(typeof p.remark === 'string' ? { remark: p.remark } : {}) };
}
export function loadFixture(raw: unknown): ReplayFixture {
  const p = object(raw);
  if (p.simulation !== true || !Array.isArray(p.friends) || !Array.isArray(p.groups) || !Array.isArray(p.members) || !Array.isArray(p.events)) throw new BridgeError('ERR_FIXTURE', 'Replay must be explicitly marked simulation:true');
  const self = contact(p.self), friends = p.friends.map(contact);
  const groups = p.groups.map((raw): Group => { const g = object(raw); if (!Number.isSafeInteger(g.memberCount) || Number(g.memberCount) < 0) throw new BridgeError('ERR_FIXTURE', 'Invalid group size'); return { id: string(g.id, 'id'), name: string(g.name, 'name'), memberCount: Number(g.memberCount) }; });
  const members = p.members.map((raw): Member => { const m = object(raw); if (!['owner', 'admin', 'member'].includes(String(m.role))) throw new BridgeError('ERR_FIXTURE', 'Invalid member role'); return { ...contact(m), groupId: string(m.groupId, 'groupId'), role: m.role as Member['role'], ...(typeof m.card === 'string' ? { card: m.card } : {}) }; });
  const events = p.events.map((raw): ReplayFixture['events'][number] => {
    const row = object(raw), event = object(row.event), payload = object(event.payload);
    if (!Number.isSafeInteger(row.delayMs) || Number(row.delayMs) < 0 || Number(row.delayMs) > 86_400_000) throw new BridgeError('ERR_FIXTURE', 'Invalid replay delay');
    let normalized: BridgeEvent;
    if (event.type === 'event.message') {
      if (!['private', 'group'].includes(String(payload.chatType)) || !['incoming', 'outgoing'].includes(String(payload.direction))) throw new BridgeError('ERR_FIXTURE', 'Invalid replay chat');
      normalized = { type: 'event.message', payload: { id: string(payload.id, 'message.id'), time: typeof payload.time === 'number' && payload.time > 0 ? payload.time : Math.floor(Date.now() / 1000), chatType: payload.chatType as 'private' | 'group', peerId: string(payload.peerId, 'peerId'), sender: contact(payload.sender), message: segments(payload.message), direction: payload.direction as 'incoming' | 'outgoing' } };
    } else if (event.type === 'event.notice' && ['group_increase', 'group_decrease'].includes(String(payload.noticeType))) {
      normalized = { type: 'event.notice', payload: { noticeType: payload.noticeType as 'group_increase' | 'group_decrease', groupId: string(payload.groupId, 'groupId'), userId: string(payload.userId, 'userId'), operatorId: string(payload.operatorId, 'operatorId'), time: Math.floor(Date.now() / 1000) } };
    } else throw new BridgeError('ERR_FIXTURE', 'Unsupported replay event');
    return { delayMs: Number(row.delayMs), event: normalized };
  });
  const identities = [self.id, ...friends.map((f) => f.id), ...groups.map((g) => g.id), ...members.map((m) => m.id), ...events.flatMap(({ event }) => event.type === 'event.message' ? [event.payload.id, event.payload.peerId, event.payload.sender.id] : event.type === 'event.notice' ? [event.payload.groupId, event.payload.userId, event.payload.operatorId] : [])];
  if (identities.some((id) => !id.startsWith('loopback:'))) throw new BridgeError('ERR_FIXTURE', 'Simulation identifiers must use loopback: prefix');
  return { simulation: true, self, friends, groups, members, events };
}

export class LoopbackReplayBackend implements Backend {
  readonly mode = 'loopback' as const;
  private events = new EventEmitter();
  private messages = new Map<string, BridgeMessage>();
  private timers: NodeJS.Timeout[] = [];
  private online = false;
  private counter = 0;
  private replayed = false;
  constructor(readonly fixture: ReplayFixture) {}
  async start() { this.online = true; }
  replay(): void {
    if (this.replayed) return;
    this.replayed = true;
    for (const row of this.fixture.events) this.timers.push(setTimeout(() => {
      if (!this.online) return;
      if (row.event.type === 'event.message') this.messages.set(row.event.payload.id, structuredClone(row.event.payload));
      this.events.emit('event', structuredClone(row.event));
    }, row.delayMs));
  }
  status() { return { online: this.online, good: this.online, mode: this.mode, diagnostics: { simulation: true, delivery: 'in-memory-only; no WeChat connection or media transfer' } }; }
  assertReady(_action: ActionName): void { if (!this.online) throw new BridgeError('ERR_BACKEND_OFFLINE', 'Loopback is stopped'); }
  async call<A extends ActionName>(action: A, params: Params<A>): Promise<Result<A>> {
    if (!this.online) throw new BridgeError('ERR_BACKEND_OFFLINE', 'Loopback is stopped');
    const p = validateParams(action, params);
    let result: unknown;
    switch (action) {
      case 'action.get_login_info': result = this.fixture.self; break;
      case 'action.get_friend_list': result = this.fixture.friends; break;
      case 'action.get_group_list': result = this.fixture.groups; break;
      case 'action.get_group_member_list': {
        const groupId = (p as Params<'action.get_group_member_list'>).groupId;
        if (!this.fixture.groups.some((g) => g.id === groupId)) throw new BridgeError('ERR_NOT_FOUND', 'Unknown simulation group');
        result = this.fixture.members.filter((m) => m.groupId === groupId); break;
      }
      case 'action.get_msg': {
        result = this.messages.get((p as Params<'action.get_msg'>).id);
        if (!result) throw new BridgeError('ERR_NOT_FOUND', 'No message in this replay session'); break;
      }
      case 'action.send_msg': {
        const send = p as Params<'action.send_msg'>;
        const known = send.chatType === 'private' ? this.fixture.friends.some((f) => f.id === send.peerId) : this.fixture.groups.some((g) => g.id === send.peerId);
        if (!known) throw new BridgeError('ERR_NOT_FOUND', 'Unknown simulation destination');
        const message: BridgeMessage = { id: `loopback:sent:${++this.counter}`, time: Math.floor(Date.now() / 1000), chatType: send.chatType, peerId: send.peerId, sender: this.fixture.self, message: send.message, direction: 'outgoing' };
        this.messages.set(message.id, structuredClone(message)); result = message;
        queueMicrotask(() => { if (this.online) this.events.emit('event', { type: 'event.message', payload: structuredClone(message) } satisfies BridgeEvent); });
        break;
      }
    }
    return structuredClone(result) as Result<A>;
  }
  subscribe(listener: (event: BridgeEvent) => void): () => void { this.events.on('event', listener); return () => this.events.off('event', listener); }
  async close() { this.online = false; this.timers.forEach(clearTimeout); this.events.removeAllListeners(); }
}
