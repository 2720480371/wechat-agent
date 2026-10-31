import Anthropic from "@anthropic-ai/sdk";
import { BridgeError } from "@napcat-wechat/protocol";
import { AI_DEFAULTS } from "../ai/config.js";
import {
  modelRequest,
  type ModelMessage,
  type ModelReply,
  type ModelOptions,
} from "../ai/model.js";
import type { Provider } from "./store.js";
import { providerBase } from "./provider-http.js";
import { geminiChat, responsesChat } from "./provider-native.js";

export async function chat(
  p: Provider,
  messages: ModelMessage[],
  signal: AbortSignal,
  options: ModelOptions = {},
): Promise<ModelReply> {
  if (options.stream && !p.stream)
    throw new BridgeError(
      "ERR_PROVIDER_CAPABILITY",
      "此模型未声明支持流式，请先验证并开启流式能力",
    );
  if (options.tools?.length && !p.tools)
    throw new BridgeError(
      "ERR_PROVIDER_CAPABILITY",
      "此模型未开启工具调用能力",
    );
  if (
    messages.some(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((c) => c.type === "image_url"),
    ) &&
    !p.vision
  )
    throw new BridgeError(
      "ERR_VISION_MODEL",
      "模型未声明视觉能力，未把图片伪装成已识别",
    );
  if (p.kind === "openai")
    return modelRequest(
      { ...AI_DEFAULTS, ...p, baseUrl: providerBase(p) },
      messages,
      signal,
      false,
      options,
    );
  if (p.kind === "gemini") return geminiChat(p, messages, signal, options);
  if (p.kind === "responses") return responsesChat(p, messages, signal, options);
  const client = new Anthropic({
    apiKey: p.apiKey,
    baseURL: providerBase(p),
    maxRetries: 0,
    timeout: p.timeoutMs,
  });
  const turns: Anthropic.MessageParam[] = [];
  for (const m of messages.filter((m) => m.role !== "system")) {
    if (m.role === "tool") {
      const block: Anthropic.ToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: m.tool_call_id!,
        content: String(m.content ?? ""),
      };
      const last = turns.at(-1);
      if (last?.role === "user" && Array.isArray(last.content))
        last.content.push(block);
      else turns.push({ role: "user", content: [block] });
      continue;
    }
    const content: Anthropic.ContentBlockParam[] =
      typeof m.content === "string"
        ? [{ type: "text", text: m.content || " " }]
        : Array.isArray(m.content)
          ? m.content.map((c) => {
              if (c.type === "text")
                return { type: "text" as const, text: c.text };
              const match =
                /^data:(image\/(?:jpeg|png|gif|webp));base64,(.*)$/.exec(
                  c.image_url.url,
                );
              if (!match)
                throw new BridgeError(
                  "ERR_VISION_FORMAT",
                  "视觉只接收后端已校验的图片内容",
                );
              return {
                type: "image" as const,
                source: {
                  type: "base64" as const,
                  media_type: match[1] as "image/png",
                  data: match[2],
                },
              };
            })
          : [];
    for (const t of m.tool_calls ?? [])
      content.push({
        type: "tool_use",
        id: t.id,
        name: t.function.name,
        input: JSON.parse(t.function.arguments),
      });
    turns.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content,
    });
  }
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: p.model,
    max_tokens: p.maxTokens,
    system: messages
      .filter((m) => m.role === "system")
      .map((m) => String(m.content))
      .join("\n"),
    messages: turns,
    ...(options.tools?.length
      ? {
          tools: options.tools.map((t) => ({
            name: t.function.name,
            description: t.function.description,
            input_schema: t.function.parameters as Anthropic.Tool.InputSchema,
          })),
        }
      : {}),
  };
  let result: Anthropic.Message;
  if (options.stream) {
    const stream = client.messages.stream(params, { signal });
    let size = 0;
    try {
      for await (const event of stream) {
        if (
          event.type !== "content_block_delta" ||
          event.delta.type !== "text_delta"
        )
          continue;
        size += Buffer.byteLength(event.delta.text);
        if (size > 65536)
          throw new BridgeError(
            "ERR_AI_RESPONSE_TOO_LARGE",
            "模型正文超过 65536 字节，已停止生成",
          );
        await options.onText?.(event.delta.text);
      }
      result = await stream.finalMessage();
    } catch (e) {
      stream.abort();
      throw e;
    }
  } else result = await client.messages.create(params, { signal });
  const content = result.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  if (Buffer.byteLength(content) > 65536)
    throw new BridgeError(
      "ERR_AI_RESPONSE_TOO_LARGE",
      "模型正文超过 65536 字节，未发送微信消息",
    );
  const calls = result.content
    .filter((b) => b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function" as const,
      function: { name: b.name, arguments: JSON.stringify(b.input) },
    }));
  if (!content && !calls.length)
    throw new BridgeError("ERR_AI_EMPTY_RESPONSE", "模型未返回正文或工具调用");
  return {
    role: "assistant",
    content: content || null,
    ...(calls.length ? { tool_calls: calls } : {}),
  };
}

async function jsonRequest(
  p: Provider,
  route: string,
  body: unknown,
  signal: AbortSignal,
) {
  const r = await fetch(providerBase(p) + route, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs)]),
    redirect: "error",
  });
  if (!r.ok) {
    await r.body?.cancel();
    throw new BridgeError(
      "ERR_PROVIDER_HTTP",
      `模型服务 HTTP ${r.status}：${r.status === 401 || r.status === 403 ? "密钥或权限无效" : r.status === 429 ? "频率或额度限制" : "核对地址、模型用途及请求参数"}`,
    );
  }
  const data = await r.json();
  return data as Record<string, any>;
}
export async function embed(
  p: Provider,
  texts: string[],
  signal: AbortSignal,
): Promise<number[][]> {
  const data = await jsonRequest(
    p,
    "/embeddings",
    { model: p.model, input: texts },
    signal,
  );
  const rows = data.data?.sort((a: any, b: any) => a.index - b.index);
  if (
    !Array.isArray(rows) ||
    rows.length !== texts.length ||
    !rows.every(
      (r: any, i: number) =>
        r.index === i &&
        Array.isArray(r.embedding) &&
        r.embedding.length > 0 &&
        r.embedding.length <= 32768 &&
        r.embedding.every(
          (n: any) => typeof n === "number" && Number.isFinite(n),
        ) &&
        r.embedding.length === rows[0].embedding.length &&
        r.embedding.some((n: number) => n !== 0),
    )
  )
    throw new BridgeError(
      "ERR_EMBEDDING_RESPONSE",
      "嵌入向量数量、顺序或维度无效；请使用真实 Embedding 模型",
    );
  return rows.map((r: any) => r.embedding);
}
export async function rerank(
  p: Provider,
  query: string,
  documents: string[],
  signal: AbortSignal,
): Promise<{ index: number; relevance_score: number }[]> {
  const data = await jsonRequest(
    p,
    "/rerank",
    { model: p.model, query, documents, top_n: documents.length },
    signal,
  );
  if (
    !Array.isArray(data.results) ||
    !data.results.every(
      (r: any) =>
        Number.isInteger(r.index) &&
        r.index >= 0 &&
        r.index < documents.length &&
        typeof r.relevance_score === "number" &&
        Number.isFinite(r.relevance_score),
    )
  )
    throw new BridgeError(
      "ERR_RERANK_RESPONSE",
      "Rerank 接口未返回有效的 results/index/relevance_score",
    );
  return data.results;
}
export const embeddingFingerprint = (p: Provider) =>
  `${p.id}|${p.kind}|${p.baseUrl.replace(/\/+$/, "")}|${p.model}`;
