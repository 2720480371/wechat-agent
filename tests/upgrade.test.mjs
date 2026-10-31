import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import sharp from "sharp";
import {
  fixture,
  until,
  pause,
  listen,
  closeHttp,
} from "./product-support.mjs";
import { WebService } from "../packages/napcat-wechat-core/dist/product/web.js";
import { validateTool } from "../packages/napcat-wechat-core/dist/product/tools.js";
import { observedImage } from "../packages/napcat-wechat-core/dist/protocol/media.js";
import { fields } from "../packages/napcat-wechat-core/dist/protocol/wire.js";
import { migrateStorage } from "../packages/napcat-wechat-launcher/dist/storage.js";
const done = (f) =>
  until(
    () =>
      f.store.value.replies.length > 0 &&
      f.store.value.replies.at(-1).state !== "generating" &&
      f.runtime.status().pending === 0,
  );
const call = (name, args, id = name) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
async function vision(f) {
  await f.api("providers", {
    ...f.store.value.providers[0],
    vision: true,
    purposes: ["chat", "vision"],
  });
  await f.api("bots", { ...f.store.value.bots[0], vision: true });
  const file = path.join(
    f.backend.options.cacheDir,
    "media",
    "1",
    "test.image",
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    await sharp({
      create: { width: 80, height: 60, channels: 3, background: "red" },
    })
      .png()
      .toBuffer(),
  );
  return { type: "image", data: { file } };
}

test("multi-step SSE tools return real local search and contents results; speculative text is never sent", async (t) => {
  const webCalls = [];
  const web = http.createServer(async (req, res) => {
    let b = "";
    for await (const c of req) b += c;
    webCalls.push({ url: req.url, body: JSON.parse(b) });
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        results: [
          {
            url: "https://example.com/fact",
            title: "本地接口替身证据",
            text: req.url === "/search" ? "概要" : "核实后的正文",
          },
        ],
      }),
    );
  });
  const port = await listen(web);
  t.after(() => closeHttp(web));
  const f = await fixture(t, (b) => {
    const tools = b.messages.filter((m) => m.role === "tool");
    return tools.length === 0
      ? {
          content: "还没有查询就声称成功的文字不得外发",
          tool_calls: [call("exa_search", { query: "公开测试事实" })],
        }
      : tools.length === 1
        ? {
            tool_calls: [
              call("exa_contents", { url: "https://example.com/fact" }),
            ],
          }
        : { content: "核实后的正文。" };
  });
  f.runtime.web = new WebService(f.store, `http://127.0.0.1:${port}`);
  await f.api("providers", { ...f.store.value.providers[0], stream: true });
  await f.api("settings", {
    exa: { enabled: true, apiKey: "LOCAL_EXA" },
    agent: {
      enabled: true,
      maxRounds: 4,
      maxCalls: 12,
      timeoutMs: 30000,
      resultBytes: 12000,
    },
  });
  await f.api("bots", {
    ...f.store.value.bots[0],
    network: "auto",
    output: { ...f.store.value.bots[0].output, mode: "stream" },
  });
  f.backend.emitMessage("multi", "帮我核实一个公开事实");
  await done(f);
  assert.deepEqual(
    webCalls.map((x) => x.url),
    ["/search", "/contents"],
  );
  assert.equal(f.store.value.replies[0].tools.length, 2);
  assert.equal(f.backend.sends.length, 1);
  assert(!JSON.stringify(f.backend.sends).includes("不得外发"));
  assert.match(
    f.backend.sends[0].message[0].data.text,
    /https:\/\/example.com\/fact/,
  );
});
test("tool boundaries reject unknown target arguments; no side effect is executed", async (t) => {
  const f = await fixture(t, () => ({
    tool_calls: [
      call("future_task", {
        action: "create",
        name: "越界",
        prompt: "提醒",
        runAt: "2030-01-01T09:00:00+08:00",
        peerId: "stranger",
      }),
    ],
  }));
  await f.api("bots", {
    ...f.store.value.bots[0],
    createTasks: true,
    deliverTasks: true,
  });
  f.backend.emitMessage("bad-target", "提醒我");
  await done(f);
  assert.equal(f.store.value.tasks.length, 0);
  assert.equal(f.backend.sends.length, 0);
  assert.match(f.store.value.replies[0].error, /参数无效/);
  assert.throws(
    () => validateTool("message_search", { query: "x", peerId: "stranger" }),
    /参数无效/,
  );
});
test("repeated side-effect with different tool ids uses one task, not duplicate execution", async (t) => {
  const f = await fixture(t, (b) => {
    const n = b.messages.filter((m) => m.role === "tool").length;
    return n < 2
      ? {
          tool_calls: [
            call(
              "future_task",
              {
                action: "create",
                name: "提醒",
                prompt: "喝水",
                runAt: "2030-01-01T09:00:00+08:00",
              },
              "repeat-" + n,
            ),
          ],
        }
      : { content: "提醒已保存。" };
  });
  await f.api("bots", {
    ...f.store.value.bots[0],
    createTasks: true,
    deliverTasks: true,
  });
  f.backend.emitMessage("duplicate", "提醒我喝水");
  await done(f);
  assert.equal(f.store.value.tasks.length, 1);
  assert.equal(f.backend.sends.length, 1);
  await f.api("tasks/control", {
    id: f.store.value.tasks[0].id,
    action: "pause",
  });
});
test("brief follow-ups merge, correction cancels outdated result, short answer stays one bubble", async (t) => {
  let release;
  let slow = false;
  const gate = new Promise((r) => (release = r));
  const f = await fixture(t, async () => {
    if (slow) await gate;
    return { content: "好的，按补充信息处理。" };
  });
  await f.api("bots", {
    ...f.store.value.bots[0],
    output: { ...f.store.value.bots[0].output, mergeWindowMs: 80 },
  });
  f.backend.emitMessage("a", "第一句");
  f.backend.emitMessage("b", "补充第二句");
  await done(f);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].body.messages.at(-1).content, /第一句\n补充第二句/);
  assert.equal(f.backend.sends.length, 1);
  slow = true;
  f.backend.emitMessage("old", "旧问题");
  await until(() => f.runtime.status().pending && f.calls.length === 2);
  f.backend.emitMessage("stop", "不用了");
  release();
  await done(f);
  assert.equal(f.backend.sends.length, 1);
  assert.equal(f.store.value.replies.at(-1).state, "cancelled");
});
test("image acquisition forces actual decoding, avoids duplicate originals and scopes image follow-ups", async (t) => {
  const f = await fixture(t, (b) => {
    const last = b.messages.at(-1);
    if (last.role === "tool") return { content: "图片中有红色区域。" };
    if (
      Array.isArray(last.content) &&
      last.content.some((c) => c.type === "image_url")
    )
      return { content: "这是一张红色图片。" };
    if (b.tools?.some((t) => t.function.name === "image_understand"))
      return {
        tool_calls: [
          call("image_understand", { question: "图片的颜色是什么？" }),
        ],
      };
    return { content: "我没有当前会话的图片。" };
  });
  const image = await vision(f);
  f.backend.emitMessage("img", "", { messageType: 3, message: [image] });
  await done(f);
  const r = f.store.value.replies[0];
  assert.equal(r.media[0].width, 80);
  assert.equal(
    fs.readdirSync(f.runtime.media.dir).filter((n) => n.endsWith(".image"))
      .length,
    0,
  );
  assert(f.runtime.media.read(r.imageIds[0]).content.length > 0);
  f.backend.emitMessage("follow", "刚才图片什么颜色？");
  await done(f);
  assert.equal(f.store.value.replies.at(-1).tools[0].name, "image_understand");
  f.ai.configure({
    conversations: [
      ...f.config.value.conversations,
      { accountId: "product_test_self", peerId: "other", mode: "active" },
    ],
  });
  f.backend.emitMessage("other", "刚才图片是什么？", {
    peerId: "other",
    sender: { id: "other" },
  });
  await done(f);
  assert(
    !f.calls
      .at(-1)
      .body.tools?.some((t) => t.function.name === "image_understand"),
  );
  const corrupt = path.join(f.backend.options.cacheDir, "media", "bad.image");
  fs.writeFileSync(corrupt, Buffer.from("89504e470d0a1a0a", "hex"));
  await assert.rejects(
    f.runtime.media.acquire(
      {
        ...f.backend.records[0],
        message: [{ type: "image", data: { file: corrupt } }],
      },
      new AbortController().signal,
    ),
    /解码失败/,
  );
});
test("CDN opaque ids and AES are preserved privately, never turned into guessed download URLs", async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.dir, "observed");
  const image = observedImage(
    fields(Buffer.alloc(0)),
    '<msg><img aeskey="0123456789abcdef0123456789abcdef" cdnmidimgurl="opaque-fileid" cdnbigimgurl="original-fileid" length="1000" /></msg>',
    dir,
    "peer:123",
  );
  assert(image.data.resourceId);
  assert(!image.data.url);
  const descriptor = JSON.parse(
    fs.readFileSync(path.join(dir, image.data.resourceId + ".json")),
  );
  assert.equal(descriptor.resources.length, 2);
  assert.equal(descriptor.resources[0].quality, "original");
  assert.equal(descriptor.resources[1].aesKey.length, 32);
});
test("administrator media inspection is scoped, capability-checked, previews real bytes and never sends WeChat", async (t) => {
  const f = await fixture(t, () => ({
    content: "本地视觉替身结果，不是真实微信图片验收",
  }));
  const image = await vision(f);
  const m = f.backend.emitMessage("manual-image", "", {
    messageType: 3,
    message: [image],
  });
  f.runtime.reset();
  await assert.rejects(
    f.api("media/inspect", {
      messageId: m.id,
      providerId: f.store.value.providers[0].id,
    }),
    /尚未通过/,
  );
  f.store.value.checks[f.store.value.providers[0].id + ":vision"] = {
    at: Date.now(),
    ok: true,
    detail: "local HTTP double capability prerequisite",
  };
  const r = await f.api("media/inspect", {
    messageId: m.id,
    providerId: f.store.value.providers[0].id,
  });
  assert.equal(r.state, "complete");
  assert.equal(r.images[0].width, 80);
  assert.equal(r.sentToWechat, false);
  assert.equal(f.backend.sends.length, 0);
  assert.equal((await f.api("media", {}, "GET")).messages.length, 1);
  f.backend.emitMessage("stranger-image", "", {
    peerId: "stranger",
    sender: { id: "stranger" },
    messageType: 3,
    message: [image],
  });
  await assert.rejects(
    f.api("media/inspect", {
      messageId: "stranger-image",
      providerId: f.store.value.providers[0].id,
    }),
    /授权/,
  );
  await f.api("settings", { vision: false });
  const n = f.calls.length;
  await assert.rejects(
    f.api("media/inspect", {
      messageId: m.id,
      providerId: f.store.value.providers[0].id,
    }),
    /关闭/,
  );
  assert.equal(f.calls.length, n);
});
test("fragmented SSE tool arguments are assembled before the one side-effect execution", async (t) => {
  let finished = false;
  const f = await fixture(t, (body, calls, res) => {
    if (body.messages.some((m) => m.role === "tool"))
      return { content: "提醒已保存。" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const emit = (delta) =>
      res.write("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n");
    emit({ content: "工具尚未完成时的过程文字。" });
    emit({
      tool_calls: [
        {
          index: 0,
          id: "fragmented-task",
          type: "function",
          function: { name: "future_", arguments: "" },
        },
      ],
    });
    emit({
      tool_calls: [{ index: 0, function: { name: "task", arguments: "" } }],
    });
    for (const char of JSON.stringify({
      action: "create",
      name: "流式提醒",
      prompt: "喝水",
      runAt: "2030-01-01T09:00:00+08:00",
    }))
      emit({ tool_calls: [{ index: 0, function: { arguments: char } }] });
    finished = true;
    res.end(
      "data: " +
        JSON.stringify({
          choices: [{ delta: {}, finish_reason: "tool_calls" }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
    return null;
  });
  await f.api("providers", { ...f.store.value.providers[0], stream: true });
  await f.api("bots", {
    ...f.store.value.bots[0],
    createTasks: true,
    deliverTasks: true,
    output: { ...f.store.value.bots[0].output, mode: "stream" },
  });
  const actual = f.runtime.chatTask.bind(f.runtime);
  let executed = 0;
  f.runtime.chatTask = (...args) => {
    assert(finished);
    executed++;
    return actual(...args);
  };
  f.backend.emitMessage("fragmented", "请提醒我喝水");
  await done(f);
  assert.equal(executed, 1);
  assert.equal(f.store.value.tasks.length, 1);
  assert.equal(f.backend.sends.length, 1);
  assert(!JSON.stringify(f.backend.sends).includes("过程文字"));
  await f.api("tasks/control", {
    id: f.store.value.tasks[0].id,
    action: "pause",
  });
});
test("vault read-only snapshots support contacts, compressed history, favorites, moments; reject WAL and unauthorized subjects", async (t) => {
  const f = await fixture(t),
    directory = path.join(f.dir, "授权 快照");
  execFileSync("python", ["-X", "utf8", "tests/upgrade_fixture.py", directory]);
  const source = await f.api("vault/save", {
    name: "人工生成快照 · 非真实微信",
    directory,
    accountId: "product_test_self",
    enabled: true,
  });
  await f.api("vault/validate", { id: source.id });
  const contacts = await f.api("vault/query", {
    sourceId: source.id,
    kind: "contacts",
    query: "测试",
  });
  assert.equal(contacts.rows.length, 1);
  const history = await f.api("vault/query", {
    sourceId: source.id,
    kind: "history",
    contact: "product_test_owner",
    query: "含税",
  });
  assert.match(history.rows[0].text, /980/);
  assert.equal(history.source, "authorized-local-snapshot");
  assert.match(history.retrieval, /not vector/);
  for (const kind of ["favorites", "moments", "sessions"])
    assert(
      (await f.api("vault/query", { sourceId: source.id, kind })).rows.length >
        0,
    );
  await assert.rejects(
    f.runtime.vault.query(
      validateTool("vault_query", { sourceId: source.id, kind: "contacts" }),
      new AbortController().signal,
      {
        accountId: "product_test_self",
        peerId: "product_test_owner",
        senderId: "product_test_owner",
      },
    ),
    /授权/,
  );
  fs.writeFileSync(
    path.join(directory, "message/message_0.db-wal"),
    "not-a-valid-snapshot",
  );
  await assert.rejects(
    f.api("vault/query", {
      sourceId: source.id,
      kind: "history",
      contact: "product_test_owner",
    }),
    /WAL/,
  );
  fs.unlinkSync(path.join(directory,'message/message_0.db-wal'));
  execFileSync('python',['-c','import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("UPDATE fav_db_item SET content=?", (bytes([255,254,0]),)); c.commit(); c.close()',path.join(directory,'favorite/favorite.db')]);
  await f.api('vault/validate',{id:source.id});
  await assert.rejects(f.api('vault/query',{sourceId:source.id,kind:'favorites'}),/UTF-8|二进制/);
});
test("Agent global and robot switches stop backend tool calls; emergency stop and manual takeover prevent outward sends", async (t) => {
  const f = await fixture(t, (b) => ({ content: "普通聊天。" }));
  await f.api("settings", {
    agent: {
      enabled: false,
      maxRounds: 4,
      maxCalls: 12,
      timeoutMs: 30000,
      resultBytes: 12000,
    },
  });
  f.backend.emitMessage("off", "你好");
  await done(f);
  assert(!f.calls[0].body.tools);
  await f.api("settings", { emergencyStop: true });
  f.backend.emitMessage("stop", "你好吗");
  await pause(450);
  assert.equal(f.backend.sends.length, 1);
  await f.api("settings", { emergencyStop: false });
  f.ai.configure({
    conversations: [
      {
        accountId: "product_test_self",
        peerId: "product_test_owner",
        mode: "human",
      },
    ],
  });
  f.backend.emitMessage("human", "你好");
  await pause(450);
  assert.equal(f.backend.sends.length, 1);
});
test("storage cleanup only removes previewed disposable files, migration preserves source bytes and cursor", async (t) => {
  const f = await fixture(t);
  const root = path.join(f.dir, "迁移 测试");
  fs.mkdirSync(path.join(root, ".cache/assistant"), { recursive: true });
  fs.mkdirSync(path.join(root, ".cache/protocol/accounts"), {
    recursive: true,
  });
  fs.writeFileSync(path.join(root, ".cache/assistant/product.json"), "{}");
  fs.writeFileSync(
    path.join(root, ".cache/protocol/session.json"),
    JSON.stringify({ sync_key: "current-cursor" }),
  );
  migrateStorage(root);
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(root, "storage/private/protocol/session.json")),
    ).sync_key,
    "current-cursor",
  );
  assert(fs.existsSync(path.join(root, ".cache/protocol/session.json")));
  assert(fs.existsSync(path.join(root, "storage/state/migration-v1.json")));
  const { StorageService } = await import(
    "../packages/napcat-wechat-core/dist/product/storage.js"
  );
  const storage = new StorageService(root),
    temp = path.join(storage.paths.tmp, "expired.bin");
  fs.writeFileSync(temp, "disposable");
  fs.utimesSync(temp, new Date(0), new Date(0));
  const plan = storage.plan();
  assert.equal(plan.files.length, 1);
  assert.throws(() => storage.clean("wrong-token"), /改变/);
  storage.clean(plan.token);
  assert(!fs.existsSync(temp));
  assert(
    fs.existsSync(path.join(root, "storage/private/protocol/session.json")),
  );
});
