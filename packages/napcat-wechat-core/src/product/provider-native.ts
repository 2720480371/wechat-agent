import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BridgeError } from "@napcat-wechat/protocol";
import type { ModelMessage, ModelOptions, ModelReply, ToolCall } from "../ai/model.js";
import type { Provider } from "./store.js";
import { providerFetch, providerJson, providerEvents } from "./provider-http.js";

const record = z.record(z.string(), z.unknown());
const FunctionCall = z.object({ name: z.string().min(1).max(256), args: record.optional(), id: z.string().max(256).optional() });
const GeminiPart = z.object({ text: z.string().optional(), thought: z.boolean().optional(), functionCall: FunctionCall.optional() }).passthrough();
const GeminiReply = z.object({
  candidates: z.array(z.object({
    content: z.object({ parts: z.array(GeminiPart) }).optional(),
    finishReason: z.string().optional(),
  })).optional(),
  error: z.unknown().optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
});
const ResponsesReply = z.object({ status: z.string(), output: z.array(record), error: z.unknown().optional() });
const ResponsesEvent = z.object({ type: z.string(), delta: z.string().optional(), response: z.unknown().optional() });

function parsed<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new BridgeError("ERR_PROVIDER_RESPONSE", "模型返回的原生协议格式无效，请核对协议与地址");
  return result.data;
}
function checkedReply(content: string, calls: ToolCall[], kind: "gemini" | "responses", blocks: Record<string, unknown>[]): ModelReply {
  if (Buffer.byteLength(content) > 65536) throw new BridgeError("ERR_AI_RESPONSE_TOO_LARGE", "模型正文超过 65536 字节，已停止生成");
  if (calls.length > 4 || calls.some(c => c.function.arguments.length > 4096)) throw new BridgeError("ERR_AI_RESPONSE", "单轮最多允许四个工具调用，且参数不得超过 4096 字符");
  if (!content.trim() && !calls.length) throw new BridgeError("ERR_AI_EMPTY_RESPONSE", "模型未返回正文或工具调用");
  return { role: "assistant", content: content.trim() || null, ...(calls.length ? { tool_calls: calls } : {}), providerContent: { kind, blocks } };
}

export async function geminiChat(p: Provider, messages: ModelMessage[], signal: AbortSignal, options: ModelOptions): Promise<ModelReply> {
  const contents: { role: "user" | "model"; parts: Record<string, unknown>[] }[] = [];
  const nativeCallIds = new Set(messages.flatMap(m => m.providerContent?.kind === "gemini" ? m.providerContent.blocks : [])
    .map(b => (b.functionCall as z.infer<typeof FunctionCall> | undefined)?.id).filter(Boolean));
  for (const m of messages.filter(m => m.role !== "system")) {
    if (m.role === "tool") {
      const call = messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === m.tool_call_id);
      if (!call) throw new BridgeError("ERR_AI_TOOL_CONTEXT", "工具结果缺少对应的模型调用");
      const part = { functionResponse: { name: call.function.name, ...(nativeCallIds.has(call.id) ? { id: call.id } : {}), response: { result: String(m.content ?? "") } } };
      const last = contents.at(-1);
      if (last?.role === "user" && last.parts.some(p => p.functionResponse)) last.parts.push(part);
      else contents.push({ role: "user", parts: [part] });
      continue;
    }
    if (m.providerContent?.kind === "gemini") {
      contents.push({ role: "model", parts: m.providerContent.blocks });
      continue;
    }
    const parts: Record<string, unknown>[] = [];
    if (typeof m.content === "string" && m.content) parts.push({ text: m.content });
    else if (Array.isArray(m.content)) for (const c of m.content) {
      if (c.type === "text") parts.push({ text: c.text });
      else {
        const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,(.*)$/.exec(c.image_url.url);
        if (!match) throw new BridgeError("ERR_VISION_FORMAT", "视觉只接收后端已校验的图片内容");
        parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
      }
    }
    for (const c of m.tool_calls ?? []) parts.push({ functionCall: { name: c.function.name, args: JSON.parse(c.function.arguments) } });
    contents.push({ role: m.role === "assistant" ? "model" : "user", parts });
  }
  const system = messages.filter(m => m.role === "system").map(m => String(m.content ?? "")).join("\n");
  const body = {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: { maxOutputTokens: p.maxTokens, temperature: p.temperature },
    ...(options.tools?.length ? { tools: [{ functionDeclarations: options.tools.map(t => ({ name: t.function.name, description: t.function.description, parametersJsonSchema: t.function.parameters })) }] } : {}),
  };
  const method = options.stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const response = await providerFetch(p, `/models/${encodeURIComponent(p.model.replace(/^models\//, ""))}:${method}`, AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs)]), body);
  const blocks: Record<string, unknown>[] = [];
  let content = "", finished = false, textBytes = 0, nativeBytes = 0;
  async function accept(raw: unknown) {
    const data = parsed(GeminiReply, raw), candidate = data.candidates?.[0];
    if (data.error || data.promptFeedback?.blockReason || (candidate?.finishReason && !["STOP", "MAX_TOKENS"].includes(candidate.finishReason)))
      throw new BridgeError("ERR_PROVIDER_GENERATION", "Gemini 拒绝或未能完成生成，请检查模型限制与请求内容");
    if (candidate?.finishReason) finished = true;
    for (const part of candidate?.content?.parts ?? []) {
      blocks.push(part);
      nativeBytes += Buffer.byteLength(JSON.stringify(part));
      if (typeof part.text === "string" && !part.thought) {
        content += part.text;
        textBytes += Buffer.byteLength(part.text);
        if (textBytes > 65536) throw new BridgeError("ERR_AI_RESPONSE_TOO_LARGE", "模型正文超过 65536 字节，已停止生成");
        if (options.stream) await options.onText?.(part.text);
      }
    }
    if (nativeBytes > 4 * 1024 * 1024) throw new BridgeError("ERR_PROVIDER_RESPONSE", "模型原生内容过长，已停止生成");
  }
  if (options.stream) for await (const data of providerEvents(response)) await accept(data);
  else await accept(await providerJson(response));
  if (!finished) throw new BridgeError("ERR_AI_STREAM_INTERRUPTED", "Gemini 未返回生成结束状态，未自动重试");
  const calls = blocks.filter(b => b.functionCall).map(b => {
    const f = b.functionCall as z.infer<typeof FunctionCall>;
    return { id: f.id || randomUUID(), type: "function" as const, function: { name: f.name, arguments: JSON.stringify(f.args ?? {}) } };
  });
  return checkedReply(content, calls, "gemini", blocks);
}

export async function responsesChat(p: Provider, messages: ModelMessage[], signal: AbortSignal, options: ModelOptions): Promise<ModelReply> {
  const input: Record<string, unknown>[] = [];
  for (const m of messages.filter(m => m.role !== "system")) {
    if (m.role === "tool") { input.push({ type: "function_call_output", call_id: m.tool_call_id, output: String(m.content ?? "") }); continue; }
    if (m.providerContent?.kind === "responses") { input.push(...m.providerContent.blocks); continue; }
    if (m.content) {
      const content = typeof m.content === "string" ? [{ type: m.role === "assistant" ? "output_text" : "input_text", text: m.content }]
        : m.content.map(c => c.type === "text" ? { type: "input_text", text: c.text } : { type: "input_image", image_url: c.image_url.url });
      input.push({ role: m.role, content });
    }
    for (const c of m.tool_calls ?? []) input.push({ type: "function_call", call_id: c.id, name: c.function.name, arguments: c.function.arguments });
  }
  const response = await providerFetch(p, "/responses", AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs)]), {
    model: p.model, input,
    instructions: messages.filter(m => m.role === "system").map(m => String(m.content ?? "")).join("\n"),
    max_output_tokens: p.maxTokens, store: false, stream: options.stream === true,
    include: ["reasoning.encrypted_content"],
    ...(options.tools?.length ? { tools: options.tools.map(t => ({ type: "function", ...t.function, strict: false })) } : {}),
  });
  let result: z.infer<typeof ResponsesReply> | undefined, streamed = "";
  if (options.stream) {
    for await (const raw of providerEvents(response)) {
      const event = parsed(ResponsesEvent, raw);
      if (["error", "response.failed", "response.incomplete"].includes(event.type)) throw new BridgeError("ERR_PROVIDER_GENERATION", "Responses 生成失败或不完整，未自动重试");
      if (event.type === "response.output_text.delta" && event.delta) {
        streamed += event.delta;
        if (Buffer.byteLength(streamed) > 65536) throw new BridgeError("ERR_AI_RESPONSE_TOO_LARGE", "模型正文超过 65536 字节，已停止生成");
        await options.onText?.(event.delta);
      }
      if (event.type === "response.completed") result = parsed(ResponsesReply, event.response);
    }
  } else result = parsed(ResponsesReply, await providerJson(response));
  if (result?.status === "incomplete") throw new BridgeError("ERR_PROVIDER_GENERATION", "Responses 输出未完成，请增加最大输出 Token 或检查模型限制；未自动重试");
  if (!result || result.status !== "completed" || result.error) throw new BridgeError("ERR_AI_STREAM_INTERRUPTED", "Responses 未完整完成生成，未自动重试");
  const TextBlock = z.object({ type: z.string(), text: z.string().optional() });
  const Message = z.object({ content: z.array(TextBlock) });
  const Call = z.object({ call_id: z.string().min(1).max(256), name: z.string().min(1).max(256), arguments: z.string().max(4096) });
  let content = "";
  const calls: ToolCall[] = [];
  for (const item of result.output) {
    if (item.type === "message") content += parsed(Message, item).content.filter(c => c.type === "output_text").map(c => c.text || "").join("");
    if (item.type === "function_call") {
      const call = parsed(Call, item);
      calls.push({ id: call.call_id, type: "function", function: { name: call.name, arguments: call.arguments } });
    }
  }
  if (options.stream && streamed !== content) throw new BridgeError("ERR_PROVIDER_STREAM", "流式正文与最终结果不一致，未自动重试");
  return checkedReply(content, calls, "responses", result.output);
}
