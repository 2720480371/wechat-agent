import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import type { AgentTask, AgentConnection, AgentWorkspace as Workspace, LocalAgents } from '@napcat-wechat/core';
import { toast } from 'sonner';

declare global { interface Window { desktop?: { selectDirectory(): Promise<string | null>; info(): Promise<{ dataDirectory: string; version: string; closeBehavior: string; packaged: boolean }>; openExternal(url: string): Promise<void>; exportConversation(id: string): Promise<{ saved: boolean; path?: string }> } } }

export type AgentSettings = LocalAgents['settings'];
type TaskRow = Omit<AgentTask, 'events' | 'result'> & { eventCount: number };
type AgentData = { connections: AgentConnection[]; settings: AgentSettings; tasks: TaskRow[]; workspaces: Workspace[]; conversations: ReturnType<LocalAgents['conversationList']> };
export function useAgents(includeHistory = true) {
  const client = useQueryClient();
  const [connected, setConnected] = useState(false);
  const query = useQuery({ queryKey: ['agents', { includeHistory }], queryFn: () => api<AgentData>('agents' + (includeHistory ? '' : '?history=off')), refetchInterval: connected ? false : 5000 });
  useEffect(() => {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/webui/ws`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const states = new Map<string, string>();
    const updates = new Map<string, string | undefined>();
    let refreshIndex = false;
    ws.onopen = () => { setConnected(true); void client.invalidateQueries({ queryKey: ['agents'] }); };
    ws.onclose = () => setConnected(false);
    ws.onmessage = e => {
      const event = JSON.parse(e.data); if (event.type !== 'agent-task') return;
      const task = event.data;
      updates.set(task.id, task.conversationId);
      if (states.get(task.id) !== task.state) { states.set(task.id, task.state); refreshIndex = true; }
      if (!timer) timer = setTimeout(() => {
        timer = undefined;
        if (refreshIndex) { refreshIndex = false; void client.invalidateQueries({ queryKey: ['agents'] }); }
        for (const [id, conversationId] of updates) {
          void client.invalidateQueries({ queryKey: ['agent-task', id], exact: true });
          if (conversationId) {
            const key = ['agent-task', 'conversation', conversationId];
            const cached = client.getQueryData<ReturnType<LocalAgents['conversation']>>(key);
            if (cached && !cached.turns.some(t => t.id === id)) void client.invalidateQueries({ queryKey: key, exact: true });
          }
        }
        updates.clear();
      }, 180);
    };
    return () => { clearTimeout(timer); ws.onclose = null; ws.close(); };
  }, [client]);
  return { ...query, connected };
}
export function Directory({ value, onChange, id = 'working-directory' }: { value: string; onChange(v: string): void; id?: string }) { return <div className="directory-field"><Input id={id} value={value} onChange={e => onChange(e.target.value)} placeholder="选择本机工作目录" required /><Button type="button" variant="outline" aria-label="选择工作目录" onClick={async () => { if (!window.desktop) { document.getElementById(id)?.focus(); toast.info('Web 模式请填写目录绝对路径；桌面版支持系统目录选择器'); return; } const directory = await window.desktop.selectDirectory(); if (directory) onChange(directory); }}><FolderOpen size={16} /></Button></div>; }

