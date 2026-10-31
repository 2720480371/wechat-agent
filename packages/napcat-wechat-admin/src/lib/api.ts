import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { AiConfig } from "../../../napcat-wechat-core/src/ai/config";
import type { BridgeMessage } from "@napcat-wechat/protocol";
import type { Draft } from "../../../napcat-wechat-core/src/ai/drafts";
import type { Activity } from "../../../napcat-wechat-core/src/ai/activity";
export type { BridgeMessage, Draft, Activity };
export type PublicAi = Omit<AiConfig, "apiKey"> & { apiKeyConfigured: boolean };
export type AiData = {
  config: PublicAi;
  status: {
    enabled: boolean;
    pending: number;
    completed: number;
    failed: number;
    contexts: number;
    lastError?: string;
  };
};
export type Runtime = {
  online: boolean;
  good: boolean;
  mode: string;
  verificationMode: boolean;
  startedAt: number;
  ai?: AiData["status"];
  diagnostics?: {
    state: string;
    account?: { id: string; nickname: string };
    lastError?: string;
    connection?: { connected: boolean; host?: string; latencyMs?: number };
    sync?: { lastSyncAt?: number; intervalMs: number };
    cache?: { messages: number };
    credentials?: { present: boolean };
  };
  network: {
    host: string;
    port: number;
    forwardConnected: number;
    reverseConnected: number;
    reverseTotal: number;
  };
};
export type Login = {
  state: string;
  running: boolean;
  online: boolean;
  image?: string;
  error?: string;
  expiresAt?: number;
  scanBefore?: number;
  pollInterval?: number;
  refresh?: number;
  pid?: number;
};
export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch("/webui/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    signal,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 401 && path !== "auth")
      window.dispatchEvent(new Event("admin-auth-lost"));
    throw new Error(data.message || "请求失败");
  }
  return data as T;
}
export function useResource<T>(path: string, poll = false, enabled = true) {
  return useQuery({
    queryKey: [path],
    queryFn: () => api<T>(path),
    enabled,
    ...(poll ? { refetchInterval: 3000 } : {}),
  });
}
export function useAction<T = unknown>(path: string, success = "已完成") {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: unknown) => api<T>(path, body),
    onSuccess: () => {
      toast.success(success, { id: path });
      void client.invalidateQueries();
    },
    onError: (error: Error) => toast.error(error.message),
  });
}
export const localTime = (time?: number) =>
  time ? new Date(time).toLocaleString("zh-CN", { hour12: false }) : "尚无记录";
export const textOf = (m: BridgeMessage) =>
  m.message
    .filter((s) => s.type === "text")
    .map((s) => s.data.text)
    .join("");
