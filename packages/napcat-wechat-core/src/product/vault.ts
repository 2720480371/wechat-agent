import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BridgeError } from "@napcat-wechat/protocol";
import { atomicJson } from "../protocol/session.js";
import { pythonExecutable, workerEnvironment } from "../paths.js";
import { parse } from "./store.js";
import type { ToolArguments } from "./tools.js";

const kinds = z.enum([
  "contacts",
  "sessions",
  "members",
  "history",
  "favorites",
  "moments",
]);
const sourceSchema = z.object({
  id: z
    .string()
    .max(128)
    .default(() => randomUUID()),
  name: z.string().trim().min(1).max(100),
  directory: z.string().min(1).max(1024),
  accountId: z.string().min(1).max(256),
  enabled: z.boolean().default(false),
  staleDays: z.number().int().min(1).max(365).default(7),
  grants: z
    .array(
      z.object({
        peerId: z.string().min(1).max(256),
        senderId: z.string().min(1).max(256),
        kinds: z.array(kinds).max(6),
        contacts: z.array(z.string().max(256)).max(30).default([]),
      }),
    )
    .max(30)
    .default([]),
});
type Check = {
  snapshotId: string;
  snapshotAt?: string;
  capabilities: string[];
  files: { path: string; size: number; mtimeNs: string }[];
  verifiedAt: number;
  integrity: string;
};
export type VaultSource = z.infer<typeof sourceSchema> & {
  check?: Check;
  error?: string;
};
export class VaultService {
  sources: VaultSource[] = [];
  private file: string;
  constructor(
    readonly stateDir: string,
    readonly root: string,
  ) {
    this.file = path.join(stateDir, "vault-sources.json");
    if (existsSync(this.file))
      this.sources = JSON.parse(readFileSync(this.file, "utf8"));
  }
  status() {
    return this.sources.map((s) => ({
      ...s,
      state: !s.enabled
        ? "off"
        : s.error
          ? "error"
          : !s.check
            ? "unconfigured"
            : !s.check.snapshotAt ||
                !Number.isFinite(Date.parse(s.check.snapshotAt))
              ? "freshness_unknown"
              : Date.now() - Date.parse(s.check.snapshotAt) >
                  s.staleDays * 86400000
                ? "stale"
                : "ready",
      source: "authorized-local-snapshot",
    }));
  }
  async save(raw: unknown) {
    const s = parse(sourceSchema, raw),
      old = this.sources.find((x) => x.id === s.id);
    if (!path.isAbsolute(s.directory))
      throw new BridgeError(
        "ERR_VAULT_PATH",
        "请选择明确的绝对快照目录，不自动扫描微信目录",
      );
    const changed =
      !old || old.directory !== s.directory || old.accountId !== s.accountId;
    const next = {
      ...old,
      ...s,
      ...(changed ? { check: undefined, error: undefined } : {}),
    };
    this.sources = this.sources.filter((x) => x.id !== s.id);
    this.sources.push(next);
    this.persist();
    return next;
  }
  persist() {
    atomicJson(this.file, this.sources);
  }
  allowed(accountId: string, peerId: string, senderId: string) {
    return this.sources.filter(
      (s) =>
        s.enabled &&
        s.check &&
        s.accountId === accountId &&
        s.grants.some((g) => g.peerId === peerId && g.senderId === senderId),
    );
  }
  async validate(id: string, signal: AbortSignal) {
    const s = this.source(id);
    try {
      const result = (await this.worker(
        { directory: s.directory, accountId: s.accountId, kind: "validate" },
        signal,
      )) as Check;
      s.check = { ...result, verifiedAt: Date.now() };
      s.error = undefined;
      this.persist();
      return this.status().find((x) => x.id === id);
    } catch (e) {
      s.error = e instanceof Error ? e.message : "验证失败";
      s.check = undefined;
      this.persist();
      throw e;
    }
  }
  source(id: string) {
    const s = this.sources.find((s) => s.id === id);
    if (!s) throw new BridgeError("ERR_VAULT_SOURCE", "资料源不存在");
    return s;
  }
  async query(
    args: ToolArguments["vault_query"],
    signal: AbortSignal,
    subject?: { accountId: string; peerId: string; senderId: string },
  ) {
    const s = this.source(args.sourceId);
    if (!s.enabled || !s.check)
      throw new BridgeError(
        "ERR_VAULT_DISABLED",
        "资料源未启用或未通过一致性验证",
      );
    if (!s.check.capabilities.includes(args.kind))
      throw new BridgeError(
        "ERR_VAULT_SCHEMA",
        "此快照未提供该能力，不表示空数据",
      );
    if (subject) {
      const grant =
        s.accountId === subject.accountId
          ? s.grants.find(
              (g) =>
                g.peerId === subject.peerId && g.senderId === subject.senderId,
            )
          : undefined;
      if (!grant?.kinds.includes(args.kind))
        throw new BridgeError(
          "ERR_VAULT_PERMISSION",
          "当前主体未获此私密资料查询授权",
        );
      if (
        ["history", "members"].includes(args.kind) &&
        args.contact !== subject.peerId &&
        !grant.contacts.includes(args.contact ?? "")
      )
        throw new BridgeError(
          "ERR_VAULT_PERMISSION",
          "未获查询该历史会话的明确授权",
        );
    }
    const result = (await this.worker(
      {
        ...args,
        directory: s.directory,
        accountId: s.accountId,
        files: s.check.files,
        expectedSnapshotId: s.check.snapshotId,
      },
      signal,
    )) as Record<string, unknown>;
    const { files, ...data } = result;
    return {
      ...data,
      sourceId: s.id,
      sourceName: s.name,
      verifiedAt: s.check.verifiedAt,
      snapshotAt: s.check.snapshotAt ?? null,
      freshness: s.check.snapshotAt
        ? "provider-declared"
        : "capture-time-unknown",
      retrieval: "keyword-and-filter; not vector RAG",
    };
  }
  private worker(request: unknown, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        pythonExecutable(this.root),
        ["-X", "utf8", path.join(process.env.NAPCAT_RESOURCE_ROOT || this.root, "runtime/vault_worker.py")],
        {
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
          env: workerEnvironment(this.root),
          signal,
        },
      );
      let output = "",
        size = 0;
      const timer = setTimeout(() => {
        child.kill();
        reject(
          new BridgeError(
            "ERR_VAULT_TIMEOUT",
            "快照操作超过 30 秒，已停止；请缩小范围",
          ),
        );
      }, 30000);
      child.stdout.on("data", (b) => {
        size += b.length;
        if (size > 2 * 1024 * 1024) {
          child.kill();
          reject(new BridgeError("ERR_VAULT_LIMIT", "快照结果过大"));
        } else output += b.toString();
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", () => {
        clearTimeout(timer);
        let r;
        try {
          r = JSON.parse(output);
        } catch {
          reject(
            new BridgeError("ERR_VAULT_WORKER", "快照读取进程未返回有效结果"),
          );
          return;
        }
        if (!r.ok)
          reject(
            new BridgeError("ERR_VAULT_QUERY", String(r.error).slice(0, 1000)),
          );
        else resolve(r.result);
      });
      child.stdin.end(JSON.stringify(request));
    });
  }
}
