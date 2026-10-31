// Local doubles only. Never contact WeChat or a paid model/Exa service.
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import {
  ProtocolBackend,
  AiConfigStore,
  AiEngine,
  ProductStore,
  ProductRuntime,
  ProductService,
} from "@napcat-wechat/core";

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn) {
  for (let i = 0; i < 600; i++) {
    if (fn()) return;
    await pause(10);
  }
  throw new Error("Product test timeout");
}
export async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server.address().port;
}
export async function closeHttp(server) {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
export class LocalProtocol extends ProtocolBackend {
  bus = new EventEmitter();
  sends = [];
  records = [];
  failure;
  waitSend;
  constructor(dir) {
    super({
      sessionFile: path.join(dir, "session.json"),
      cacheDir: path.join(dir, "accounts"),
      syncIntervalMs: 3000,
      heartbeatIntervalMs: 30000,
      requestTimeoutMs: 1000,
      reconnectMs: 3000,
      sendIntervalMs: 300,
      sendJitterMs: 0,
      segmentBytes: 1800,
    });
    this.session.save({
      uin: 1,
      token: "00".repeat(15),
      wxid: "product_test_self",
      nickname: "本地验证替身 · 非真实微信",
      sync_key: "0800",
      host: "127.0.0.1",
      port: 1,
      edges: [],
    });
  }
  status() {
    return {
      online: true,
      good: true,
      mode: "protocol",
      diagnostics: {
        account: {
          id: "product_test_self",
          nickname: "本地验证替身 · 非真实微信",
        },
        state: "online",
      },
    };
  }
  async start() {}
  async close() {}
  subscribe(fn) {
    this.bus.on("event", fn);
    return () => this.bus.off("event", fn);
  }
  emitMessage(id, text = "问题", patch = {}) {
    const m = {
      id,
      time: Math.floor(Date.now() / 1000),
      chatType: "private",
      peerId: "product_test_owner",
      sender: { id: "product_test_owner", nickname: "授权替身" },
      message: [{ type: "text", data: { text } }],
      direction: "incoming",
      messageType: 1,
      ...patch,
    };
    this.records.push(m);
    this.bus.emit("event", { type: "event.message", payload: m });
    return m;
  }
  recentMessages(peerId, limit = 100) {
    return this.records
      .filter((m) => !peerId || m.peerId === peerId)
      .slice(-limit);
  }
  async sendMessage(p, signal) {
    await this.waitSend?.();
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    this.sends.push(p);
    return {
      id: "local_ack_" + this.sends.length,
      serverMessageIds: [String(this.sends.length)],
      delivery: "server-ack",
    };
  }
  async call(action, p) {
    if (action === "action.get_login_info")
      return { id: "product_test_self", nickname: "本地验证替身 · 非真实微信" };
    if (action === "action.get_friend_list")
      return [{ id: "product_test_owner", nickname: "授权本地替身" }];
    if (action === "action.get_group_list") return [];
    if (action === "action.get_msg")
      return this.records.find((m) => m.id === p.id);
    return [];
  }
}
export function localModel(responder, calls = []) {
  return http.createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const body = JSON.parse(text);
    calls.push({ route: req.url, body });
    if (req.url.endsWith("/embeddings")) {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: body.input.map((t, index) => ({
            index,
            embedding: [
              /青岚/.test(t) ? 1 : 0.01,
              /发货/.test(t) ? 1 : 0.01,
              1,
            ],
          })),
        }),
      );
      return;
    }
    if (req.url.endsWith("/rerank")) {
      res.end(
        JSON.stringify({
          results: body.documents.map((_, index) => ({
            index,
            relevance_score: 1 / (index + 1),
          })),
        }),
      );
      return;
    }
    const answer = await (responder?.(body, calls, res) ?? {
      content: "这是本地模型替身的回复，不是真实模型验证。",
    });
    if (res.writableEnded || answer === null) return;
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const char of answer.content || "")
        res.write(
          "data: " +
            JSON.stringify({
              choices: [
                {
                  delta: {
                    content: char,
                    reasoning_content: "NEVER_SEND_PRIVATE_REASONING",
                  },
                },
              ],
            }) +
            "\n\n",
        );
      if (answer.tool_calls)
        for (const [index, t] of answer.tool_calls.entries())
          res.write(
            "data: " +
              JSON.stringify({
                choices: [{ delta: { tool_calls: [{ index, ...t }] } }],
              }) +
              "\n\n",
          );
      res.end(
        "data: " +
          JSON.stringify({
            choices: [
              {
                delta: {},
                finish_reason: answer.tool_calls ? "tool_calls" : "stop",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    } else {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", ...answer },
              finish_reason: "stop",
            },
          ],
        }),
      );
    }
  });
}
export async function fixture(t, responder) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wechat-product-")),
    calls = [],
    model = localModel(responder, calls),
    port = await listen(model),
    backend = new LocalProtocol(dir),
    config = new AiConfigStore(path.join(dir, "ai.json"));
  config.save(
    config.draft({
      enabled: true,
      privateMode: "all",
      ownerWxid: "product_test_owner",
      model: "local-product-test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "LOCAL_ONLY_SECRET",
      contextTokens: 32768,
      conversations: [
        {
          accountId: "product_test_self",
          peerId: "product_test_owner",
          mode: "active",
        },
      ],
    }),
  );
  const ai = new AiEngine(
      backend,
      config,
      () => {},
      path.join(dir, "activity.json"),
    ),
    store = new ProductStore(path.join(dir, "product.json"), config.value),
    runtime = new ProductRuntime(
      store,
      ai,
      backend,
      path.resolve("."),
      () => {},
    ),
    service = new ProductService(store, runtime);
  ai.product = runtime;
  ai.start();
  t.after(async () => {
    await ai.close();
    await closeHttp(model);
    const { rmSync } = await import("node:fs");
    const relative=path.relative(path.resolve(os.tmpdir()),path.resolve(dir));
    if(!relative||relative.startsWith('..')||path.isAbsolute(relative)||!path.basename(dir).startsWith('wechat-product-'))throw new Error('测试临时目录越界，拒绝清理');
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    model,
    port,
    backend,
    config,
    ai,
    store,
    runtime,
    service,
    calls,
    api: (route, body = {}, method = "POST", query = new URLSearchParams()) =>
      service.api(route, method, body, query),
  };
}
