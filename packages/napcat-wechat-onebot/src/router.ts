import { BridgeError, object, type Backend, type BridgeMessage, type BridgeEvent, type Segment, type Contact } from '@napcat-wechat/protocol';
import { parseMessage, toCq } from './cq.js';
import { IdentityRegistry } from './identity.js';

export interface OneBotResponse { status: 'ok' | 'failed'; retcode: number; data: unknown; echo?: unknown; message?: string; wording?: string; error?: unknown }
export class OneBotRouter {
  selfId?: number;
  constructor(readonly backend: Backend, readonly ids: IdentityRegistry, readonly messageFormat: 'array' | 'string' = 'array') {}
  async initialize(): Promise<void> {
    try { this.selfId = this.ids.encode('peers', (await this.backend.call('action.get_login_info', {})).id); }
    catch (error) { if (this.backend.mode === 'loopback') throw error; }
  }
  private contact(c: Contact) { return { user_id: this.ids.encode('peers', c.id), nickname: c.nickname, remark: c.remark ?? '', wxid: c.id, x_wechat_id: c.id, x_alias: c.alias ?? '', ...(c.avatar ? { x_avatar: c.avatar } : {}) }; }
  private mapSegments(message: Segment[], direction: 'out' | 'in'): Segment[] {
    return message.map((s): Segment => {
      if (s.type === 'at' && s.data.qq !== 'all') return { type: 'at', data: { qq: direction === 'out' ? this.ids.resolve('peers', s.data.qq) : String(this.ids.encode('peers', s.data.qq)) } };
      if (s.type === 'reply') return s.data.id ? { type: 'reply', data: { id: direction === 'out' ? this.ids.resolve('messages', s.data.id) : String(this.ids.encode('messages', s.data.id)) } } : { type: 'text', data: { text: '[引用未提供原消息 ID]' } };
      return s;
    });
  }
  private messageData(m: BridgeMessage) {
    const segments = this.mapSegments(m.message, 'in');
    return { message_id: this.ids.encode('messages', m.id), real_id: this.ids.encode('messages', m.id), message_type: m.chatType, time: m.time,
      sender: { user_id: this.ids.encode('peers', m.sender.id), nickname: m.sender.nickname, sex: 'unknown', age: 0, x_wechat_id: m.sender.id },
      message: this.messageFormat === 'array' ? segments : toCq(segments), raw_message: toCq(segments),
      ...(m.chatType === 'group' ? { group_id: this.ids.encode('peers', m.peerId) } : {}),
      x_wechat: { peer_id: m.peerId, message_id: m.id, server_message_id: m.serverMessageId, message_type: m.messageType, direction: m.direction, source: m.source, partial: m.partial ?? false, observed_at: m.observedAt, delivery: m.delivery, backend: this.backend.mode, simulation: this.backend.mode === 'loopback' } };
  }
  event(event: BridgeEvent): Record<string, unknown> | null {
    if (this.selfId === undefined) return null;
    const common = { self_id: this.selfId, time: Math.floor(Date.now() / 1000) };
    if (event.type === 'event.message') {
      const m = event.payload;
      return { ...common, ...this.messageData(m), post_type: m.direction === 'outgoing' ? 'message_sent' : 'message', sub_type: m.chatType === 'group' ? 'normal' : 'friend', user_id: this.ids.encode('peers', m.chatType === 'private' && m.direction === 'outgoing' ? m.peerId : m.sender.id), font: 0 };
    }
    if (event.type === 'event.notice') {
      const p = event.payload;
      return { ...common, time: p.time, post_type: 'notice', notice_type: p.noticeType, sub_type: p.noticeType === 'group_increase' ? 'approve' : 'leave', group_id: this.ids.encode('peers', p.groupId), user_id: this.ids.encode('peers', p.userId), operator_id: this.ids.encode('peers', p.operatorId), x_backend: this.backend.mode };
    }
    return null;
  }
  meta(type: 'lifecycle' | 'heartbeat', interval: number, subtype = 'connect'): Record<string, unknown> | null {
    if (this.selfId === undefined) return null;
    return { time: Math.floor(Date.now() / 1000), self_id: this.selfId, post_type: 'meta_event', meta_event_type: type,
      ...(type === 'lifecycle' ? { sub_type: subtype } : { status: this.backend.status(), interval }),
      x_backend: { mode: this.backend.mode, simulation: this.backend.mode === 'loopback' } };
  }
  async handle(input: unknown): Promise<OneBotResponse> {
    let echo: unknown, hasEcho = false;
    try {
      const request = object(input); hasEcho = Object.hasOwn(request, 'echo'); echo = request.echo;
      if (typeof request.action !== 'string') throw new BridgeError('ERR_INVALID_PARAMS', 'An action is required');
      const params = request.params === undefined ? {} : object(request.params);
      const data = await this.dispatch(request.action, params);
      return { status: 'ok', retcode: 0, data, ...(hasEcho ? { echo } : {}) };
    } catch (error) {
      const e = error instanceof BridgeError ? error : new BridgeError('ERR_INTERNAL', 'Internal action failure');
      const retcode = e.code === 'ERR_UNSUPPORTED_ACTION' ? 1404 : ['ERR_INVALID_PARAMS', 'ERR_UNKNOWN_ID'].includes(e.code) ? 1400 : 1500;
      return { status: 'failed', retcode, data: null, message: e.message, wording: e.message, error: e.toJSON(), ...(hasEcho ? { echo } : {}) };
    }
  }
  private async dispatch(action: string, p: Record<string, unknown>): Promise<unknown> {
    switch (action) {
      case 'get_login_info': {
        const self = await this.backend.call('action.get_login_info', {}); this.selfId = this.ids.encode('peers', self.id);
        return { user_id: this.selfId, nickname: self.nickname, wxid: self.id, x_wechat_id: self.id, ...(self.avatar ? { x_avatar: self.avatar } : {}), x_backend: this.backend.mode };
      }
      case 'get_status': return this.backend.status();
      case 'get_version_info': return { app_name: 'NapCatWechat', app_version: '0.1.0', protocol_version: 'v11', x_backend: this.backend.mode };
      case 'get_friend_list': return (await this.backend.call('action.get_friend_list', {})).map((c) => this.contact(c));
      case 'get_group_list': return (await this.backend.call('action.get_group_list', {})).map((g) => ({ group_id: this.ids.encode('peers', g.id), group_name: g.name, member_count: g.memberCount, max_member_count: g.maxMemberCount ?? 0, x_wechat_id: g.id, x_member_count_known: (g as unknown as Record<string, unknown>).memberCountKnown !== false }));
      case 'get_group_member_list': return (await this.backend.call('action.get_group_member_list', { groupId: this.ids.resolve('peers', p.group_id) })).map((m) => ({ ...this.contact(m), group_id: this.ids.encode('peers', m.groupId), card: m.card ?? '', role: m.role, x_role_known: this.backend.mode === 'protocol' ? m.roleKnown === true : true, x_membership_scope: this.backend.mode === 'protocol' ? 'observed-only' : 'fixture', sex: 'unknown', age: 0, area: '', join_time: 0, last_sent_time: 0, level: '', unfriendly: false, title: '', title_expire_time: 0, card_changeable: false }));
      case 'get_msg': return this.messageData(await this.backend.call('action.get_msg', { id: this.ids.resolve('messages', p.message_id) }));
      case 'send_private_msg': case 'send_group_msg': case 'send_msg': {
        const type = action === 'send_private_msg' ? 'private' : action === 'send_group_msg' ? 'group' : p.message_type ?? (p.group_id !== undefined ? 'group' : 'private');
        if (type !== 'private' && type !== 'group') throw new BridgeError('ERR_INVALID_PARAMS', 'message_type must be private or group');
        if (p.auto_escape !== undefined && typeof p.auto_escape !== 'boolean') throw new BridgeError('ERR_INVALID_PARAMS', 'auto_escape must be a boolean');
        const message = this.mapSegments(parseMessage(p.message, p.auto_escape === true), 'out');
        if (!message.length || message.every((s) => s.type === 'text' && !s.data.text.length)) throw new BridgeError('ERR_INVALID_PARAMS', 'Message cannot be empty');
        const result = await this.backend.call('action.send_msg', { chatType: type, peerId: this.ids.resolve('peers', type === 'private' ? p.user_id : p.group_id), message });
        return { message_id: this.ids.encode('messages', result.id), x_wechat_message_id: result.id, x_server_message_id: result.serverMessageId, x_server_message_ids: result.serverMessageIds, x_backend: { mode: this.backend.mode, simulation: this.backend.mode === 'loopback', delivery: this.backend.mode === 'loopback' ? 'in-memory-only' : result.delivery ?? 'unknown' } };
      }
      default: throw new BridgeError('ERR_UNSUPPORTED_ACTION', `Unsupported OneBot action: ${action}`);
    }
  }
}
