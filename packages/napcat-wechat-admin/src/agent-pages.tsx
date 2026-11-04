import { useEffect, useState, type CSSProperties } from 'react';
import { Link } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, CircleStop, RefreshCw, Terminal, BrainCircuit, SlidersHorizontal, QrCode, Radio, Database, Library, ContactRound, Wrench, MessagesSquare, LayoutDashboard, Globe, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, useAction, useResource, type PublicAi, type Runtime } from '@/lib/api';
import { toast } from 'sonner';
import { ErrorNotice } from '@/pages';

import { Directory, useAgents, type AgentSettings } from '@/agent-shared';

export { AgentWorkspace } from './agent-chat';

export function AgentConnections() {
  const data = useAgents(false), client = useQueryClient();
  const [settings, setSettings] = useState<AgentSettings>();
  const [checking, setChecking] = useState(false);
  const save = useAction('agents/settings', 'Agent 配置已保存');
  const ai = useResource<{ config: PublicAi }>('ai'), runtime = useResource<Runtime>('status');
  useEffect(() => { if (data.data && !settings) setSettings(structuredClone(data.data.settings)); }, [data.data, settings]);
  const [binding, setBinding] = useState({ peer: '', sender: '', cwd: '', agent: 'codex' as 'codex' | 'claude', mode: 'read-only' as 'read-only' | 'workspace-write' });
  const [desktopInfo, setDesktopInfo] = useState<{ dataDirectory: string; closeBehavior: string }>();
  useEffect(() => { void window.desktop?.info().then(setDesktopInfo); }, []);
  async function persist(next: AgentSettings) { try { await save.mutateAsync(next); await client.invalidateQueries({ queryKey: ['agents'] }); setSettings(next); } catch { /* useAction presents the error. */ } }
  return <div className="settings-workspace"><div className="work-heading"><h1>Agent 连接</h1><Button variant="outline" disabled={checking} onClick={async () => { setChecking(true); try { await api('agents/discover', {}); await client.invalidateQueries({ queryKey: ['agents'] }); } catch (e) { toast.error(String(e)); } finally { setChecking(false); } }}><RefreshCw size={15} className={checking ? 'animate-spin' : ''} />重新检查</Button></div>
    {data.error && <ErrorNotice error={data.error} />}
    <div className="agent-settings-section"><div><h2>本机执行器</h2></div><div className="setting-rows">{data.data?.connections.map(c => <section className="agent-connection" key={c.id}><div className="agent-connection-title"><Terminal size={18} /><h3>{c.name}</h3><span className="muted">{c.id === 'dsh' ? '未接入' : !c.installed ? '未安装' : c.auth === 'authenticated' ? '已登录' : '登录待处理'}</span></div>{c.id !== 'dsh' ? <><label htmlFor={'path-' + c.id}>执行器路径</label><Input id={'path-' + c.id} value={settings?.paths[c.id] || ''} placeholder={c.path || '自动发现，或填写 .exe 绝对路径'} onChange={e => { const id = c.id as 'codex' | 'claude'; setSettings(s => s && ({ ...s, paths: { ...s.paths, [id]: e.target.value } })); }} />{c.error && <p className="task-error" role="alert">{c.error}</p>}<details className="connection-details"><summary>连接详情</summary>{c.version && <p>{c.version}</p>}<p>{c.transport}</p><p>路径留空时自动发现。使用执行器自身的模型与登录配置；不接管其他终端。</p><p>{c.capabilities.join(' · ')}</p><p>登录命令：<code>{c.id === 'codex' ? 'codex login' : 'claude auth login'}</code>。完成后重新检查。</p></details></> : <details className="connection-details"><summary>未接入原因</summary><p>尚未确认 DSH 的具体产品与受支持接口。</p></details>}</section>)}{settings && <div className="setting-actions"><Button disabled={save.isPending} onClick={() => void persist(settings)}>保存连接设置</Button></div>}</div></div>
    {settings && <><div className="agent-settings-section"><div><h2>微信调用范围</h2><p>仅限已接管并明确授权的会话。群聊还需指定发言人并 @ 本账号。</p><p>审批与工具过程留在桌面；成功后的最终文本按回复策略回到原会话。工作目录不是读取隔离，请只授权可信联系人。</p></div><div className="setting-rows"><div className="binding-list">{settings.bindings.length ? settings.bindings.map(b => <div key={b.id}><strong>{b.peerId}</strong><p>{b.agent} · {b.cwd} · {b.mode === 'read-only' ? '只读分析' : '目录内编辑'}{b.senderId ? ` · 发言人 ${b.senderId}` : ''}</p><Button size="sm" variant="outline" onClick={() => void persist({ ...settings, bindings: settings.bindings.filter(x => x.id !== b.id) })}>撤销授权</Button></div>) : <p className="inline-empty">尚无授权会话</p>}</div>
      <form className="binding-form" onSubmit={e => { e.preventDefault(); const p = ai.data?.config.conversations.find(p => p.peerId === binding.peer && p.accountId === runtime.data?.diagnostics?.account?.id && p.mode === 'active'); if (!p) { toast.error('请先在微信会话中启用该账号的会话接管'); return; } const b = { id: crypto.randomUUID(), accountId: p.accountId, peerId: p.peerId, senderId: binding.sender, agent: binding.agent, cwd: binding.cwd, mode: binding.mode, enabled: true }; void persist({ ...settings, bindings: [...settings.bindings, b] }); }}><label htmlFor="binding-peer">已接管会话</label><select id="binding-peer" value={binding.peer} onChange={e => setBinding({ ...binding, peer: e.target.value })} required><option value="">选择会话</option>{ai.data?.config.conversations.filter(p => p.mode === 'active').map(p => <option key={p.accountId + p.peerId} value={p.peerId}>{p.peerId}</option>)}</select>{binding.peer.endsWith('@chatroom') && <><label htmlFor="binding-sender">群内授权发言人 wxid</label><Input id="binding-sender" value={binding.sender} required onChange={e => setBinding({ ...binding, sender: e.target.value })} /></>}<label htmlFor="binding-agent">执行器</label><select id="binding-agent" value={binding.agent} onChange={e => setBinding({ ...binding, agent: e.target.value as 'codex' | 'claude' })}><option value="codex">Codex</option><option value="claude">Claude Code</option></select><label htmlFor="binding-directory">固定工作目录</label><Directory id="binding-directory" value={binding.cwd} onChange={cwd => setBinding({ ...binding, cwd })} /><label htmlFor="binding-mode">操作权限</label><select id="binding-mode" value={binding.mode} onChange={e => setBinding({ ...binding, mode: e.target.value as typeof binding.mode })}><option value="read-only">只读分析</option><option value="workspace-write">工作目录内编辑</option></select><Button disabled={save.isPending} type="submit" variant="outline">授权该主体</Button></form></div></div>
      <div className="agent-settings-section"><div><h2>停止与退出</h2><p>停止会阻止新任务并取消正在执行的任务；已发生的操作不会撤销。</p></div><div className="setting-rows stop-setting"><Button variant={settings.stopped ? 'outline' : 'destructive'} disabled={save.isPending} onClick={() => void persist({ ...settings, stopped: !settings.stopped })}><CircleStop size={15} />{settings.stopped ? '解除 Agent 停止' : '紧急停止 Agent'}</Button><details className="connection-details"><summary>应用数据与退出行为</summary><p>{desktopInfo?.closeBehavior || '关闭桌面窗口会取消本应用任务并停止微信同步。'}</p>{desktopInfo && <p>数据目录：<code>{desktopInfo.dataDirectory}</code></p>}<p><Link to="/admin/capabilities" className="text-link">管理全局运行权限</Link></p></details></div></div></>}
  </div>;
}

const settingsLinks: [string, string, LucideIcon, string?][] = [
  ['/admin/agents', 'Agent 连接', Terminal], ['/admin/models', '模型提供商', BrainCircuit, '微信回复与知识库'], ['/admin/capabilities', '运行权限', SlidersHorizontal], ['/admin/account', '微信账号', QrCode], ['/admin/settings', 'OneBot 连接', Radio, '消息协议与事件推送'], ['/admin/storage', '存储与维护', Database], ['/admin/search', '联网搜索', Globe],
];
const resourceLinks: [string, string, LucideIcon, string?][] = [
  ['/admin/knowledge', '知识库', Library], ['/admin/personas', '人格', ContactRound, '回复风格与提示词'], ['/admin/data', '本地资料库', Database, '只读微信资料'], ['/admin/tools', '工具与草稿', Wrench, '发送前需审核'], ['/admin/messages', '协议消息', MessagesSquare], ['/admin/overview', '微信运行概览', LayoutDashboard],
];
export function SettingsHub({ resources = false }: { resources?: boolean }) {
  const links = resources ? resourceLinks : settingsLinks;
  const groups = resources ? [['知识与资料', [0, 1, 2]], ['消息与工具', [3, 4, 5]]] as const : [['连接', [0, 1, 6, 3]], ['控制与维护', [2, 4, 5]]] as const;
  return <div className="settings-workspace"><div className="work-heading"><h1>{resources ? '资料与工具' : '设置'}</h1></div><div className="settings-hub-layout">{groups.map(([name, indexes]) => <section key={name} className="directory-group" aria-label={name}><div className="settings-directory">{indexes.map(index => { const [url, title, Icon, description] = links[index]; const color = ['#007aff','#9061db','#e48628','#20a976','#6f7e99','#60758e','#007aff'][index]; return <Link to={url} key={url}><span className="setting-icon" style={{ '--setting-color': color } as CSSProperties}><Icon size={21} strokeWidth={1.7} /></span><div><h3>{title}</h3>{description && <p>{description}</p>}</div><ChevronRight size={17} /></Link>; })}</div></section>)}</div></div>;
}
