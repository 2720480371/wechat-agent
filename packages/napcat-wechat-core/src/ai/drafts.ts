import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { BridgeError, object } from "@napcat-wechat/protocol";
import { atomicJson, readJson } from "../protocol/session.js";
import { ProtocolBackend } from "../protocol/backend.js";
import { AiEngine } from "./engine.js";
import { modelRequest } from "./model.js";
import { chat } from '../product/provider.js';

export interface Draft {
  id: string;
  accountId: string;
  peerId: string;
  text: string;
  time: number;
  state: "draft" | "sending" | "sent" | "unknown" | "failed";
  result?: unknown;
}
export class DraftStore {
  rows: Draft[];
  private controllers = new Set<AbortController>();
  constructor(
    readonly file: string,
    readonly ai: AiEngine,
    readonly backend: ProtocolBackend,
  ) {
    this.rows = existsSync(file) ? (readJson(file) as Draft[]) : [];
    for (const row of this.rows)
      if (row.state === "sending") row.state = "unknown";
  }
  private save() {
    this.rows = this.rows.slice(-100);
    atomicJson(this.file, this.rows);
  }
  async create(raw: unknown) {
    const p = object(raw),
      accountId = this.ai.accountId(),
      peerId = p.peerId;
    if (typeof peerId !== "string" || !this.ai.permitted(accountId, peerId))
      throw new BridgeError(
        "ERR_DRAFT_PERMISSION",
        "仅能为明确授权的大号私聊生成草稿",
      );
    let text = p.text;
    if (p.instruction !== undefined) {
      if (
        typeof p.instruction !== "string" ||
        !p.instruction.trim() ||
        p.instruction.length > 4000
      )
        throw new BridgeError("ERR_DRAFT_INPUT", "请填写 1–4000 字的草稿要求");
      const controller = new AbortController();
      this.controllers.add(controller);
      let reply;
      try {
        if (this.ai.product) {
          const bot = this.ai.product.resolve(accountId, peerId), store = this.ai.product.store;
          const persona = store.value.personas.find(p => p.id === bot.personaId);
          reply = await chat(store.provider(bot.providerId, 'chat'), [{ role: 'system', content: `${persona?.prompt}\n仅生成待管理员审核的私聊正文，不执行发送，不调用工具。` }, { role: 'user', content: p.instruction }], controller.signal);
        } else reply = await modelRequest(
          this.ai.store.value,
          [
            {
              role: "system",
              content: `${this.ai.store.value.systemPrompt}\n仅生成待管理员审核的私聊消息正文，不执行发送，不调用工具。`,
            },
            { role: "user", content: p.instruction },
          ],
          controller.signal,
        );
      } finally {
        this.controllers.delete(controller);
      }
      if (reply.tool_calls?.length)
        throw new BridgeError("ERR_DRAFT_TOOLS", "草稿生成不允许工具调用");
      text = reply.content;
    }
    if (
      typeof text !== "string" ||
      !text.trim() ||
      Buffer.byteLength(text) > 16000
    )
      throw new BridgeError("ERR_DRAFT_INPUT", "草稿不能为空或超过 16000 字节");
    const draft: Draft = {
      id: randomUUID(),
      accountId,
      peerId,
      text: text.trim(),
      time: Date.now(),
      state: "draft",
    };
    this.rows.push(draft);
    this.save();
    this.ai.activity.add({
      accountId,
      peerId,
      stage: "draft",
      detail: "草稿已生成，等待管理员确认",
      result: { draftId: draft.id },
    });
    return draft;
  }
  async confirm(raw: unknown) {
    const p = object(raw),
      draft = this.rows.find((d) => d.id === p.id);
    if (!draft || draft.state !== "draft")
      throw new BridgeError(
        "ERR_DRAFT_STATE",
        "草稿已发送、正在发送或结果不明，不能再次发送",
      );
    if (
      p.confirmation !== "SEND" ||
      !this.ai.permitted(draft.accountId, draft.peerId)
    )
      throw new BridgeError(
        "ERR_DRAFT_PERMISSION",
        "缺少确认或账号/会话授权已变化",
      );
    this.backend.assertReady("action.send_msg");
    draft.state = "sending";
    this.save();
    try {
      const result = await this.backend.sendMessage({
        chatType: "private",
        peerId: draft.peerId,
        message: [{ type: "text", data: { text: draft.text } }],
      });
      draft.state = "sent";
      draft.result = {
        delivery: result.delivery,
        serverMessageIds: result.serverMessageIds,
      };
      this.save();
      this.ai.activity.add({
        accountId: draft.accountId,
        peerId: draft.peerId,
        stage: "sent",
        detail: "管理员确认草稿，微信服务端已确认",
        result: draft.result,
      });
      return draft;
    } catch (error) {
      draft.state =
        error instanceof BridgeError && error.details.delivery === "rejected"
          ? "failed"
          : "unknown";
      draft.result =
        error instanceof BridgeError
          ? error.toJSON()
          : { message: "发送失败，结果不明" };
      this.save();
      this.ai.activity.add({
        accountId: draft.accountId,
        peerId: draft.peerId,
        stage: "send_failed",
        detail: "草稿发送失败或结果不明，禁止自动重发",
        result: draft.result,
      });
      throw error;
    }
  }
  close() {
    for (const controller of this.controllers) controller.abort();
  }
}
