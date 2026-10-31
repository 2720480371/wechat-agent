import { BridgeError } from "@napcat-wechat/protocol";
import { z } from "zod";
import type { ProviderConnectionSchema } from "./store.js";

type Connection = z.infer<typeof ProviderConnectionSchema>;
export function providerBase(p: Pick<Connection, "kind" | "baseUrl">) {
  let base = p.baseUrl.trim().replace(/\/+$/, "");
  if (p.kind === "openai" || p.kind === "responses")
    base = base.replace(/\/(?:chat\/completions|responses|embeddings|rerank|models)$/, "");
  if (p.kind === "anthropic") base = base.replace(/\/(?:messages|models)$/, "").replace(/\/v1$/, "");
  if (p.kind === "gemini") {
    base = base.replace(/\/models(?:\/[^/]+:(?:streamGenerateContent|generateContent))?$/, "");
    if (new URL(base).pathname === "/") base += "/v1beta";
  }
  if ((p.kind === "openai" || p.kind === "responses") && base === "https://api.openai.com") base += "/v1";
  return base;
}

export async function providerFetch(p: Connection, route: string, signal: AbortSignal, body?: unknown) {
  let response: Response;
  try {
    response = await fetch(providerBase(p) + route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(p.kind === "gemini" ? (p.apiKey ? { "x-goog-api-key": p.apiKey } : {})
          : p.kind === "anthropic" ? { "x-api-key": p.apiKey, "anthropic-version": "2023-06-01" }
          : p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
      redirect: "error",
    });
  } catch {
    throw new BridgeError(signal.aborted ? "ERR_PROVIDER_ABORTED" : "ERR_PROVIDER_NETWORK",
      signal.aborted ? "请求已取消或超时，未自动重试" : "无法连接模型服务，请检查请求地址和网络");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new BridgeError("ERR_PROVIDER_HTTP", `模型服务 HTTP ${response.status}：${
      response.status === 401 || response.status === 403 ? "密钥或访问权限无效"
      : response.status === 404 ? "接口不存在，请核对协议与请求地址；也可手动填写模型 ID"
      : response.status === 429 ? "额度或请求频率受限" : "请核对模型和请求参数"}`);
  }
  return response;
}

export async function providerJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new BridgeError("ERR_PROVIDER_RESPONSE", "模型服务没有返回内容");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 4 * 1024 * 1024) throw new BridgeError("ERR_PROVIDER_RESPONSE", "接口响应超过 4 MiB");
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new BridgeError("ERR_PROVIDER_RESPONSE", "服务未返回 JSON，请检查协议与请求地址"); }
}

export async function* providerEvents(response: Response) {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    await response.body?.cancel();
    throw new BridgeError("ERR_PROVIDER_STREAM", "服务未返回 SSE 流，请关闭流式或核对协议");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new BridgeError("ERR_PROVIDER_RESPONSE", "模型服务没有返回内容");
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      buffer = buffer.replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        if (boundary > 4 * 1024 * 1024) throw new BridgeError("ERR_PROVIDER_RESPONSE", "流式事件过长");
        const event = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const data = event.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
        if (!data || data === "[DONE]") continue;
        let json: unknown;
        try { json = JSON.parse(data); }
        catch { throw new BridgeError("ERR_PROVIDER_STREAM", "流式事件不是有效 JSON，已停止"); }
        yield json;
      }
      if (buffer.length > 4 * 1024 * 1024) throw new BridgeError("ERR_PROVIDER_RESPONSE", "流式事件过长");
      if (done) break;
    }
    if (buffer.trim()) throw new BridgeError("ERR_PROVIDER_STREAM", "流式事件未完整结束，未自动重试");
  } finally { await reader.cancel(); }
}

const ModelList = z.object({
  data: z.array(z.object({ id: z.string().trim().min(1).max(256), display_name: z.string().optional() })).max(5000),
  has_more: z.boolean().optional(), last_id: z.string().nullable().optional(),
});
const GeminiList = z.object({
  models: z.array(z.object({ name: z.string().min(1).max(263), displayName: z.string().optional(), supportedGenerationMethods: z.array(z.string()).optional() })).max(5000).default([]),
  nextPageToken: z.string().max(4096).optional(),
});
export async function discoverModels(p: Connection) {
  const models = new Map<string, { id: string; name: string }>();
  const signal = AbortSignal.timeout(Math.min(p.timeoutMs, 30000));
  let next = "", truncated = false;
  for (let page = 0; page < 20; page++) {
    const suffix = p.kind === "gemini" ? `?pageSize=1000${next ? "&pageToken=" + encodeURIComponent(next) : ""}`
      : p.kind === "anthropic" ? `?limit=1000${next ? "&after_id=" + encodeURIComponent(next) : ""}` : "";
    const raw = await providerJson(await providerFetch(p, (p.kind === "anthropic" ? "/v1/models" : "/models") + suffix, signal));
    if (p.kind === "gemini") {
      const data = GeminiList.safeParse(raw);
      if (!data.success) throw new BridgeError("ERR_PROVIDER_MODELS", "服务未返回 Gemini 模型列表，可手动填写模型 ID");
      for (const m of data.data.models)
        if (!m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent")) {
          const id = m.name.replace(/^models\//, "");
          models.set(id, { id, name: m.displayName || id });
        }
      const token = data.data.nextPageToken || "";
      if (token && token === next) throw new BridgeError("ERR_PROVIDER_MODELS", "模型列表分页未推进，请手动填写模型 ID");
      next = token;
    } else {
      const data = ModelList.safeParse(raw);
      if (!data.success) throw new BridgeError("ERR_PROVIDER_MODELS", "服务未返回有效的模型列表，可手动填写模型 ID");
      for (const m of data.data.data) models.set(m.id, { id: m.id, name: m.display_name || m.id });
      const token = data.data.has_more ? data.data.last_id : "";
      if (data.data.has_more && (!token || token === next)) throw new BridgeError("ERR_PROVIDER_MODELS", "模型列表分页未推进，请手动填写模型 ID");
      next = token || "";
    }
    if (!next) break;
    if (page === 19 || models.size >= 5000) { truncated = true; break; }
  }
  return { models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)), truncated };
}
