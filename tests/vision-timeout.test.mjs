// Fast local failure-path checks. No real WeChat/model requests or deliveries.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { fixture, until, pause } from "./product-support.mjs";

async function setup(t, responder) {
  const f = await fixture(t, responder);
  await f.api("providers", { ...f.store.value.providers[0], vision: true,
    purposes: ["chat", "vision"], timeoutMs: 1000 });
  await f.api("bots", { ...f.store.value.bots[0], vision: true,
    output: { ...f.store.value.bots[0].output, mergeWindowMs: 0 } });
  const file = path.join(f.backend.options.cacheDir, "media", "1", "timeout.image");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await sharp({ create: {
    width: 40, height: 30, channels: 3, background: "red",
  } }).png().toBuffer());
  f.backend.emitMessage("vision-failure", "", {
    messageType: 3, message: [{ type: "image", data: { file } }],
  });
  return f;
}
const done = (f) => until(() => f.store.value.replies.length &&
  f.runtime.status().pending === 0 && f.store.value.replies.at(-1).state !== "generating");

test("vision timeout records actual model wait and sends exactly one honest failure notice, without retry", async (t) => {
  const f = await setup(t, async () => { await pause(1500); return { content: "过期结果不得发送" }; });
  await done(f);
  const r = f.store.value.replies.at(-1);
  assert.equal(f.calls.length, 1);
  assert.equal(r.state, "failed");
  assert.match(r.error, /视觉模型调用失败.*超时/);
  assert.equal(r.media[0].stage, "ready");
  assert.equal(r.media.at(-1).code, "ERR_VISION_MODEL_REQUEST");
  assert(r.timings.modelMs >= 900);
  assert.equal(r.delivery, "acknowledged");
  assert.equal(r.segments.length, 1);
  assert.equal(f.backend.sends.length, 1);
  assert.equal(f.backend.sends[0].message[0].data.text, "图片已收到，但这次识图服务超时了，没能生成回答。");
  assert(!JSON.stringify(f.backend.sends).includes("过期结果"));
});

test("a vision service failure is not misreported as an unreadable image and never reveals the provider response", async (t) => {
  const f = await setup(t, (_body, _calls, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "INTERNAL_PROVIDER_DETAIL" } }));
    return null;
  });
  await done(f);
  assert.equal(f.calls.length, 1);
  assert.equal(f.backend.sends.length, 1);
  const notice = f.backend.sends[0].message[0].data.text;
  assert.match(notice, /图片已收到.*服务调用失败/);
  assert(!/未能读取|INTERNAL_PROVIDER_DETAIL|LOCAL_ONLY_SECRET/.test(notice));
});

test("manual cancellation or emergency stop suppresses the vision failure notice as well as the answer", async (t) => {
  for (const stop of [false, true]) {
    const f = await setup(t, async () => { await pause(1500); return { content: "不得发送" }; });
    await until(() => f.calls.length === 1);
    if (stop) await f.api("settings", { emergencyStop: true });
    else f.runtime.cancelReply(f.store.value.replies.at(-1).id);
    await done(f);
    assert.equal(f.store.value.replies.at(-1).state, "cancelled");
    assert.equal(f.backend.sends.length, 0);
  }
});
