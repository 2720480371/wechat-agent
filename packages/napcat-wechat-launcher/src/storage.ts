import path from "node:path";
import {
  existsSync,
  mkdirSync,
  cpSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  lstatSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { BridgeError } from "@napcat-wechat/protocol";
import { projectPaths, atomicJson, protectStorage } from "@napcat-wechat/core";

/** Run before creating a backend; old live JSON+cursor writers must be stopped. */
export function migrateStorage(root: string) {
  protectStorage(root);
  const p = projectPaths(root),
    marker = path.join(p.state, "migration-v1.json");
  if (existsSync(marker)) return;
  const oldLock = path.join(root, ".cache/protocol/session.json.lock");
  if (existsSync(oldLock)) {
    const pid = Number(readFileSync(oldLock, "utf8"));
    let running = true;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") running = false;
      else throw e;
    }
    if (running)
      throw new BridgeError(
        "ERR_MIGRATION_BUSY",
        "旧版微信服务仍在运行，请先正常退出后迁移；不会复制活动游标",
      );
  }
  const pairs = [
    [".cache/assistant", "storage/state/assistant"],
    [".cache/protocol", "storage/private/protocol"],
    [".cache/login-material", "storage/private/login-material"],
    [".cache/admin-token.json", "storage/private/admin-token.json"],
    [
      ".cache/onebot-protocol-identities.json",
      "storage/private/identities.json",
    ],
    ["config/ai.json", "storage/private/ai.json"],
    ["config/napcat.json", "storage/state/network.json"],
  ] as const;
  const files: { old: string; next: string; sha256: string; bytes: number }[] =
    [];
  function copy(from: string, to: string) {
    const st = lstatSync(from);
    if (st.isSymbolicLink())
      throw new BridgeError("ERR_MIGRATION_LINK", "迁移目录包含链接，未继续");
    if (st.isDirectory()) {
      mkdirSync(to, { recursive: true });
      for (const n of readdirSync(from))
        if (!n.endsWith(".lock")) copy(path.join(from, n), path.join(to, n));
      return;
    }
    if (/\.(db|sqlite)(-wal|-shm)?$/i.test(from))
      throw new BridgeError(
        "ERR_MIGRATION_SQLITE",
        "检测到旧 SQLite 文件，须先用 SQLite backup 一致性导出，不能直接复制主库",
      );
    const content = readFileSync(from);
    mkdirSync(path.dirname(to), { recursive: true });
    if (existsSync(to) && !readFileSync(to).equals(content))
      throw new BridgeError(
        "ERR_MIGRATION_CONFLICT",
        "目标已有不同数据，未覆盖：" + path.relative(root, to),
      );
    cpSync(from, to);
    const hash = createHash("sha256").update(content).digest("hex");
    if (createHash("sha256").update(readFileSync(to)).digest("hex") !== hash)
      throw new BridgeError("ERR_MIGRATION_VERIFY", "迁移校验失败");
    files.push({
      old: path.relative(root, from),
      next: path.relative(root, to),
      sha256: hash,
      bytes: content.length,
    });
  }
  for (const [a, b] of pairs)
    if (existsSync(path.join(root, a)))
      copy(path.join(root, a), path.join(root, b));
  // Existing absolute attachment/document paths are remapped only in copied JSON.
  for (const f of files.filter((f) => f.next.endsWith(".json"))) {
    const file = path.join(root, f.next);
    let text = readFileSync(file, "utf8");
    for (const [a, b] of pairs)
      text = text
        .split(JSON.stringify(path.join(root, a)).slice(1, -1))
        .join(JSON.stringify(path.join(root, b)).slice(1, -1));
    if (text !== readFileSync(file, "utf8"))
      writeFileSync(file, text, { mode: 0o600 });
  }
  const network = path.join(p.state, "network.json");
  const c = existsSync(network)
    ? JSON.parse(readFileSync(network, "utf8"))
    : {};
  c.protocol = {
    ...c.protocol,
    sessionFile: "storage/private/protocol/session.json",
    cacheDir: "storage/private/protocol/accounts",
  };
  atomicJson(network, c);
  atomicJson(marker, {
    at: Date.now(),
    files,
    oldDataRetained: true,
    method: "stopped-writer; per-file SHA256; remap copied JSON only",
  });
}
