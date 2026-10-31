import path from "node:path";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BridgeError } from "@napcat-wechat/protocol";
import { atomicJson, readJson } from "../protocol/session.js";
import type { AiConfig } from "../ai/config.js";

const id = z.string().min(1).max(128);
const name = z.string().trim().min(1).max(100);
const endpoint = z
  .string()
  .trim()
  .url()
  .refine((s) => {
    const u = new URL(s);
    return (
      ["https:", "http:"].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  }, "服务地址须为 HTTP(S)，不能包含密钥、查询参数或片段");
export const ProviderConnectionSchema = z.object({
    kind: z.enum(["openai", "responses", "anthropic", "gemini"]).default("openai"),
    baseUrl: endpoint,
    apiKey: z.string().trim().max(8192).default(""),
    timeoutMs: z.number().int().min(1000).max(300000).default(60000),
});
export const ProviderSchema = ProviderConnectionSchema
  .extend({
    id: id.default(() => randomUUID()),
    name,
    enabled: z.boolean().default(true),
    model: z.string().trim().min(1).max(256),
    purposes: z
      .array(z.enum(["chat", "vision", "embedding", "rerank"]))
      .min(1)
      .default(["chat"]),
    stream: z.boolean().default(false),
    vision: z.boolean().default(false),
    tools: z.boolean().default(false),
    temperature: z.number().min(0).max(2).default(0.7),
    maxTokens: z.number().int().min(64).max(393216).default(1024),
  })
  .refine(
    (p) =>
      !p.purposes.includes("embedding") ||
      p.purposes.every((v) => v === "embedding"),
    "Embedding 必须使用独立的嵌入模型配置，不能兼作聊天模型",
  )
  .refine(
    (p) =>
      p.kind === "openai" ||
      p.purposes.every((v) => v === "chat" || v === "vision"),
    "此原生协议仅支持对话与视觉用途；Embedding / Rerank 请使用 OpenAI 兼容接口",
  )
  .refine(
    (p) => !p.purposes.includes("rerank") || p.purposes.every((v) => v === "rerank"),
    "Rerank 必须使用独立用途，不能兼作聊天模型",
  );
export const PersonaSchema = z.object({
  id: id.default(() => randomUUID()),
  name,
  prompt: z.string().trim().min(1).max(16000),
  style: z.enum(["natural", "concise", "detailed"]).default("natural"),
});
export const OutputSchema = z.object({
  mode: z.enum(["complete", "stream"]).default("complete"),
  segmentBytes: z.number().int().min(300).max(1800).default(1500),
  maxSegments: z.number().int().min(1).max(64).default(16),
  intervalMs: z.number().int().min(300).max(10000).default(1000),
  firstFlushChars: z.number().int().min(80).max(2000).default(220),
  mergeWindowMs: z.number().int().min(0).max(1500).default(400),
});
export const BotSchema = z.object({
  id: id.default(() => randomUUID()),
  name,
  accountId: z.string().max(256),
  enabled: z.boolean().default(false),
  providerId: id,
  personaId: id,
  visionProviderId: z.string().max(128).default(""),
  knowledgeIds: z.array(id).max(32).default([]),
  knowledge: z.boolean().default(true),
  vision: z.boolean().default(false),
  network: z.enum(["off", "auto", "always"]).default("off"),
  createTasks: z.boolean().default(false),
  deliverTasks: z.boolean().default(false),
  groupTasks: z.boolean().default(false),
  agent: z.boolean().default(true),
  vault: z.boolean().default(false),
  output: OutputSchema.default(() => OutputSchema.parse({})),
});
export const KnowledgeSchema = z
  .object({
    id: id.default(() => randomUUID()),
    name,
    description: z.string().max(1000).default(""),
    embeddingId: id,
    rerankId: z.string().max(128).default(""),
    chunkSize: z.number().int().min(100).max(4000).default(600),
    overlap: z.number().int().min(0).max(500).default(80),
    topK: z.number().int().min(1).max(10).default(4),
  })
  .refine((k) => k.overlap < k.chunkSize, "重叠长度须小于分块长度");
export const SettingsSchema = z.object({
  emergencyStop: z.boolean().default(false),
  knowledge: z.boolean().default(true),
  vision: z.boolean().default(true),
  network: z.boolean().default(true),
  taskCreation: z.boolean().default(true),
  taskDelivery: z.boolean().default(true),
  testMode: z.boolean().default(false),
  defaultBotId: z.string().default(""),
  agent: z
    .object({
      enabled: z.boolean().default(true),
      maxRounds: z.number().int().min(1).max(8).default(4),
      maxCalls: z.number().int().min(1).max(24).default(12),
      timeoutMs: z.number().int().min(5000).max(300000).default(180000),
      resultBytes: z.number().int().min(2048).max(32768).default(12000),
    })
    .default(() => ({
      enabled: true,
      maxRounds: 4,
      maxCalls: 12,
      timeoutMs: 180000,
      resultBytes: 12000,
    })),
  exa: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.enum(["exa", "tavily", "deepseek"]).default("exa"),
      apiKey: z.string().trim().max(8192).default(""),
      tavilyApiKey: z.string().trim().max(8192).default(""),
      deepseekApiKey: z.string().trim().max(8192).default(""),
      numResults: z.number().int().min(1).max(10).default(3),
      timeoutMs: z.number().int().min(1000).max(90000).default(20000),
      dailyLimit: z.number().int().min(1).max(10000).default(100),
      maxCallsPerReply: z.number().int().min(1).max(5).default(2),
    })
    .default(() => ({
      enabled: false,
      provider: "exa" as const,
      apiKey: "",
      tavilyApiKey: "",
      deepseekApiKey: "",
      numResults: 3,
      timeoutMs: 20000,
      dailyLimit: 100,
      maxCallsPerReply: 2,
    })),
});
export type Provider = z.infer<typeof ProviderSchema>;
export type Persona = z.infer<typeof PersonaSchema>;
export type Bot = z.infer<typeof BotSchema>;
export type Knowledge = z.infer<typeof KnowledgeSchema>;
export type Settings = z.infer<typeof SettingsSchema>;
export interface Source {
  title: string;
  url?: string;
  publishedAt?: string;
  retrievedAt: number;
  text: string;
  documentId?: string;
  chunkId?: string;
  score?: number;
}
export interface DocumentRecord {
  id: string;
  kbId: string;
  name: string;
  file: string;
  status: "parsing" | "indexing" | "ready" | "error" | "rebuild";
  error?: string;
  chunkCount: number;
  createdAt: number;
  fingerprint?: string;
  dimensions?: number;
}
export interface Chunk {
  id: string;
  documentId: string;
  text: string;
  vector: number[];
}
export interface TaskRecord {
  id: string;
  name: string;
  accountId: string;
  peerId: string;
  botId: string;
  creatorId: string;
  prompt: string;
  cron: string;
  runAt?: number;
  timezone: string;
  enabled: boolean;
  nextRunAt?: number;
  createdAt: number;
  lastRunId?: string;
  mode: "live" | "test";
}
export interface TaskRun {
  id: string;
  taskId: string;
  at: number;
  finishedAt?: number;
  trigger: "schedule" | "manual";
  execution:
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "missed"
    | "interrupted";
  delivery:
    | "not_attempted"
    | "sending"
    | "acknowledged"
    | "partial"
    | "unknown"
    | "failed"
    | "cancelled"
    | "simulated";
  error?: string;
  replyId?: string;
  modelFinishedAt?: number;
}
export interface ReplyRecord {
  id: string;
  accountId: string;
  peerId: string;
  botId: string;
  personaId: string;
  providerId: string;
  messageId?: string;
  taskId?: string;
  mode: "live" | "test";
  at: number;
  input: string;
  text: string;
  state: "generating" | "complete" | "failed" | "cancelled";
  delivery: TaskRun["delivery"];
  segments: {
    text: string;
    state: "sending" | "acknowledged" | "unknown" | "failed";
    ids?: string[];
  }[];
  sources: Source[];
  error?: string;
  imageIds?: string[];
  tools?: {
    id: string;
    name: string;
    round: number;
    at: number;
    durationMs: number;
    state: "complete" | "failed";
    result: string;
  }[];
  media?: {
    stage: "acquire" | "decode" | "ready" | "vision" | "failed";
    code?: string;
    quality?: string;
    width?: number;
    height?: number;
    bytes?: number;
  }[];
  timings?: {
    localMs: number;
    modelMs: number;
    toolMs: number;
    totalMs: number;
    mediaDownloadMs?: number;
  };
}
interface ProductData {
  version: 1;
  revision: number;
  settings: Settings;
  providers: Provider[];
  personas: Persona[];
  bots: Bot[];
  knowledge: Knowledge[];
  documents: DocumentRecord[];
  tasks: TaskRecord[];
  runs: TaskRun[];
  replies: ReplyRecord[];
  exaUsage: { day: string; calls: number };
  checks: Record<string, { at: number; ok: boolean; detail: string }>;
}
export function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success)
    throw new BridgeError(
      "ERR_PRODUCT_CONFIG",
      r.error.issues
        .map((i) => `${i.path.join(".") || "配置"}：${i.message}`)
        .join("；"),
    );
  return r.data;
}
export class ProductStore {
  value: ProductData;
  readonly dir: string;
  constructor(
    readonly file: string,
    legacy: AiConfig,
  ) {
    this.dir = path.dirname(file);
    if (existsSync(file)) this.value = readJson(file) as ProductData;
    else {
      const provider = legacy.model
        ? parse(ProviderSchema, {
            id: "migrated-model",
            name: "现有对话模型",
            kind: "openai",
            enabled: true,
            baseUrl: legacy.baseUrl,
            apiKey: legacy.apiKey,
            model: legacy.model,
            purposes: ["chat"],
            tools: legacy.readOnlyTools,
            temperature: legacy.temperature,
            maxTokens: legacy.maxTokens,
            timeoutMs: legacy.timeoutMs,
          })
        : undefined;
      const persona = parse(PersonaSchema, {
        id: "default-persona",
        name: legacy.assistantName,
        prompt: legacy.systemPrompt,
      });
      const bot = provider
        ? parse(BotSchema, {
            id: "default-bot",
            name: legacy.assistantName,
            accountId: legacy.conversations[0]?.accountId ?? "",
            enabled: true,
            providerId: provider.id,
            personaId: persona.id,
          })
        : undefined;
      this.value = {
        version: 1,
        revision: 0,
        settings: parse(SettingsSchema, { defaultBotId: bot?.id ?? "" }),
        providers: provider ? [provider] : [],
        personas: [persona],
        bots: bot ? [bot] : [],
        knowledge: [],
        documents: [],
        tasks: [],
        runs: [],
        replies: [],
        exaUsage: { day: "", calls: 0 },
        checks: {},
      };
      this.persist();
    }
    if (this.value.version !== 1)
      throw new BridgeError(
        "ERR_PRODUCT_VERSION",
        "产品数据版本不受支持，请先回退至匹配版本，不能自动重建数据",
      );
    this.value.settings = parse(SettingsSchema, this.value.settings);
    this.value.bots = this.value.bots.map((b) => parse(BotSchema, b));
    let recovered = false;
    for (const d of this.value.documents)
      if (["parsing", "indexing"].includes(d.status)) {
        d.status = "error";
        d.error = "上次索引被中断，请重新索引";
        recovered = true;
      }
    for (const r of this.value.runs)
      if (r.execution === "running") {
        r.execution = "interrupted";
        r.delivery = r.delivery === "sending" ? "unknown" : r.delivery;
        r.error = "进程中断；不会自动重新投递";
        recovered = true;
      }
    for (const r of this.value.replies)
      if (r.state === "generating") {
        r.state = "failed";
        r.delivery = r.delivery === "sending" ? "unknown" : r.delivery;
        r.error = "进程中断，投递状态不能确认时不重发";
        recovered = true;
      }
    if (recovered) this.persist();
  }
  persist() {
    atomicJson(this.file, this.value);
  }
  changed() {
    this.value.revision++;
    this.persist();
  }
  public() {
    const v = this.value;
    return {
      ...v,
      providers: v.providers.map(({ apiKey, ...p }) => ({
        ...p,
        apiKeyConfigured: !!apiKey,
      })),
      settings: {
        ...v.settings,
        exa: {
          ...v.settings.exa,
          apiKey: undefined,
          tavilyApiKey: undefined,
          deepseekApiKey: undefined,
          exaApiKeyConfigured: !!(v.settings.exa.apiKey || process.env.EXA_API_KEY),
          tavilyApiKeyConfigured: !!(v.settings.exa.tavilyApiKey || process.env.TAVILY_API_KEY),
          deepseekApiKeyConfigured: !!(v.settings.exa.deepseekApiKey || process.env.DEEPSEEK_API_KEY),
          apiKeyConfigured: v.settings.exa.provider === "deepseek"
            ? !!(v.settings.exa.deepseekApiKey || process.env.DEEPSEEK_API_KEY)
            : v.settings.exa.provider === "tavily"
            ? !!(v.settings.exa.tavilyApiKey || process.env.TAVILY_API_KEY)
            : !!(v.settings.exa.apiKey || process.env.EXA_API_KEY),
        },
      },
      // Configuration polling must not repeatedly ship full chats and sources.
      // Paginated reply content is served by /product/replies instead.
      replies: v.replies.slice(-20).map((r) => ({
        id: r.id,
        at: r.at,
        peerId: r.peerId,
        state: r.state,
        delivery: r.delivery,
      })),
      runs: v.runs.slice(-100),
      documents: v.documents.map(({ file, ...d }) => d),
    };
  }
  provider(id: string, purpose: Provider["purposes"][number]) {
    const p = this.value.providers.find((p) => p.id === id);
    if (!p || !p.enabled || !p.purposes.includes(purpose))
      throw new BridgeError(
        "ERR_PROVIDER_UNAVAILABLE",
        `模型配置 ${id || "未选择"} 不可用：需要启用的 ${purpose} 用途模型`,
      );
    return p;
  }
  safeError(error: unknown) {
    let s = error instanceof Error ? error.message : "处理失败";
    for (const secret of [
      this.value.settings.exa.apiKey,
      this.value.settings.exa.tavilyApiKey,
      this.value.settings.exa.deepseekApiKey,
      process.env.EXA_API_KEY,
      process.env.TAVILY_API_KEY,
      process.env.DEEPSEEK_API_KEY,
      ...this.value.providers.map((p) => p.apiKey),
    ].filter(Boolean) as string[])
      s = s.split(secret).join("[已隐藏]");
    return s.slice(0, 1000);
  }
}
