import { z } from "zod";
import { BridgeError } from "@napcat-wechat/protocol";
import { ProductStore, type Source } from "./store.js";

const resultUrl = z.string().url().refine(value => ["http:", "https:"].includes(new URL(value).protocol));
const ExaResponse = z.object({ results: z.array(z.object({ url: resultUrl, title: z.string().nullish(), text: z.string().nullish(), publishedDate: z.string().nullish() })) });
const TavilyResponse = z.object({ results: z.array(z.object({ url: resultUrl, title: z.string().nullish(), content: z.string().nullish(), raw_content: z.string().nullish(), published_date: z.string().nullish() })) });
const DeepseekResponse = z.object({ results: z.array(z.object({ url: resultUrl, title: z.string(), content: z.string(), summary: z.string(), snippet: z.string(), date: z.string().nullable(), rerank_score: z.number().min(0).max(3) })) });
const DeepseekPage = z.object({ title: z.string(), content: z.string() });

export class WebService {
  constructor(
    readonly store: ProductStore,
    private apiBaseUrl?: string,
  ) {}
  async request(
    kind: "search" | "contents",
    input: string,
    signal: AbortSignal,
    diagnostic = false,
  ): Promise<Source[]> {
    const v = this.store.value,
      c = v.settings.exa,
      provider = c.provider,
      label = provider === "deepseek" ? "DeepSeek" : provider === "tavily" ? "Tavily" : "Exa",
      key = provider === "deepseek" ? c.deepseekApiKey || process.env.DEEPSEEK_API_KEY : provider === "tavily" ? c.tavilyApiKey || process.env.TAVILY_API_KEY : c.apiKey || process.env.EXA_API_KEY;
    if (!diagnostic && (!v.settings.network || !c.enabled))
      throw new BridgeError("ERR_EXA_DISABLED", "联网搜索已关闭");
    if (!key)
      throw new BridgeError(
        "ERR_EXA_UNCONFIGURED",
        `尚未配置 ${label} API Key，请在联网搜索设置中保存`,
      );
    const query = input.trim();
    const maxQuery = provider === "deepseek" ? 128 : 500;
    if (!query || (kind === "search" ? Array.from(query).length > maxQuery : query.length > 8192))
      throw new BridgeError(
        "ERR_EXA_QUERY",
        kind === "search" ? `检索词须为 1～${maxQuery} 个 Unicode 字符，只提交必要公开关键词` : "网页地址须为 1～8192 字符",
      );
    if (kind === "contents") {
      const u = new URL(query);
      if (
        u.protocol !== "https:" ||
        u.username ||
        u.password ||
        /^(localhost|127\.|10\.|192\.168\.|\[|169\.254\.)/.test(u.hostname)
      )
        throw new BridgeError("ERR_EXA_URL", "网页获取仅接受公开 HTTPS 地址");
    }
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Singapore",
    }).format(new Date());
    if (v.exaUsage.day !== day) v.exaUsage = { day, calls: 0 };
    if (v.exaUsage.calls >= c.dailyLimit)
      throw new BridgeError(
        "ERR_EXA_LIMIT",
        `今日搜索调用已达到上限 ${c.dailyLimit}，请明日再试或调整上限`,
      );
    signal.throwIfAborted();
    v.exaUsage.calls++;
    this.store.persist();
    try {
      const base = this.apiBaseUrl || ({exa: "https://api.exa.ai", tavily: "https://api.tavily.com", deepseek: "https://api.deepseek.com"})[provider];
      let route: string, body: Record<string, unknown>;
      if (provider === "deepseek") {
        route = kind === "search" ? "/v1/tools/search" : "/v1/tools/fetch";
        body = kind === "search" ? {query, count: c.numResults, need_content: true} : {url: query};
      } else if (provider === "tavily") {
        route = kind === "search" ? "/search" : "/extract";
        body = kind === "search" ? {query, search_depth: "basic", max_results: c.numResults, include_answer: false, include_raw_content: false} : {urls: [query], extract_depth: "basic", format: "text"};
      } else {
        route = kind === "search" ? "/search" : "/contents";
        body = kind === "search" ? {query, type: "auto", numResults: c.numResults, contents: {text: {maxCharacters: 5000}}} : {ids: [query], text: {maxCharacters: 12000}};
      }
      const response = await fetch(base + route, {
        method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", ...(provider === "exa" ? { "x-api-key": key } : { Authorization: "Bearer " + key }) },
        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(c.timeoutMs)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new BridgeError("ERR_EXA_" + response.status,
          provider === "deepseek" && kind === "contents" && response.status === 403 ? "DeepSeek 安全策略拒绝抓取该网页"
          : provider === "deepseek" && kind === "contents" && response.status === 404 ? "DeepSeek 未能抓取网页正文，页面可能不可用或禁止抓取"
          : response.status === 401 || response.status === 403 ? label + " 密钥无效或没有权限"
          : [402, 432, 433].includes(response.status) ? label + " 额度不足"
          : response.status === 429 ? label + " 请求过于频繁或额度受限"
          : label + " HTTP " + response.status + "，网页可能无法获取");
      }
      const raw: unknown = await response.json();
      let results: Source[];
      if (provider === "deepseek" && kind === "contents") {
        const page = DeepseekPage.parse(raw);
        results = [{title: page.title || query, url: query, text: page.content.slice(0, 12000), retrievedAt: Date.now()}];
      } else if (provider === "deepseek") {
        results = DeepseekResponse.parse(raw).results.map(r => ({title: r.title || r.url, url: r.url, text: (r.content || r.summary || r.snippet).slice(0, 12000), publishedAt: r.date || undefined, score: r.rerank_score, retrievedAt: Date.now()}));
      } else if (provider === "tavily") {
        results = TavilyResponse.parse(raw).results.map(r => ({ title: r.title || r.url, url: r.url, text: (r.raw_content || r.content || "").slice(0, 12000), publishedAt: r.published_date || undefined, retrievedAt: Date.now() }));
      } else {
        results = ExaResponse.parse(raw).results.map(r => ({ title: r.title || r.url, url: r.url, text: (r.text || "").slice(0, 12000), publishedAt: r.publishedDate || undefined, retrievedAt: Date.now() }));
      }
      if (!results.length || kind === "contents" && !results.some(r => r.text.trim()))
        throw new BridgeError(kind === "search" ? "ERR_EXA_EMPTY" : "ERR_EXA_CONTENT",
          kind === "search" ? label + " 未找到结果，请调整关键词" : label + " 未取得网页正文");
      return results.slice(0, c.numResults);
    } catch (e) {
      if (e instanceof BridgeError) throw e;
      throw new BridgeError(signal.aborted ? "ERR_CANCELLED" : "ERR_EXA_NETWORK",
        signal.aborted ? label + " 调用已取消；已发生的调用无法撤回"
        : e instanceof z.ZodError ? label + " 返回了不符合协议的数据"
        : label + " 网络、超时或响应解析错误；未自动重试");
    }
  }
}
