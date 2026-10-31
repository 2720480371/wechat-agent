import test from "node:test";
import assert from "node:assert/strict";
import { ProductStore, validateAi } from "@napcat-wechat/core";
import { fixture } from "./product-support.mjs";

test("300-second model/Agent limits persist; timeout-only edits preserve verified capabilities, model changes invalidate them", async (t) => {
  const f = await fixture(t), original = f.store.value.providers[0];
  const check = { at: Date.now(), ok: true, detail: "local fixture, not a real model verification" };
  for (const suffix of ["", ":vision", ":tools"]) f.store.value.checks[original.id + suffix] = check;
  await f.api("providers", { id: original.id, timeoutMs: 300000 });
  await f.api("settings", { agent: { timeoutMs: 300000 } });
  assert.equal(f.store.value.providers[0].timeoutMs, 300000);
  assert.equal(f.store.value.settings.agent.timeoutMs, 300000);
  assert.equal(validateAi({ ...f.config.value, timeoutMs: 300000 }).timeoutMs, 300000);
  for (const suffix of ["", ":vision", ":tools"]) assert.deepEqual(f.store.value.checks[original.id + suffix], check);
  const restored = new ProductStore(f.store.file, f.config.value);
  assert.equal(restored.value.providers[0].timeoutMs, 300000);
  assert.equal(restored.value.settings.agent.timeoutMs, 300000);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.api("providers", { id: original.id, timeoutMs: 300001 }), /timeoutMs/);
  await f.api("providers", { id: original.id, model: "different-local-model" });
  for (const suffix of ["", ":vision", ":tools"]) assert.equal(f.store.value.checks[original.id + suffix], undefined);
});
