import path from "node:path";
import { readdirSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { BridgeError } from "@napcat-wechat/protocol";
import { projectPaths } from "../paths.js";

export class StorageService {
  readonly paths;
  constructor(root: string) {
    this.paths = projectPaths(root);
  }
  private scan(dir: string): { file: string; bytes: number; mtime: number }[] {
    const result: { file: string; bytes: number; mtime: number }[] = [];
    for (const n of readdirSync(dir)) {
      const f = path.join(dir, n),
        s = lstatSync(f);
      if (s.isSymbolicLink() || realpathSync(f) !== path.resolve(f)) continue;
      if (s.isDirectory()) result.push(...this.scan(f));
      else if (s.isFile())
        result.push({ file: f, bytes: s.size, mtime: s.mtimeMs });
    }
    return result;
  }
  summary() {
    return {
      root: this.paths.storage,
      locations: [
        "state",
        "private",
        "media",
        "knowledge",
        "logs",
        "cache",
        "tmp",
        "exports",
        "backups",
      ].map((k) => {
        const rows = this.scan(this.paths[k as "state"]);
        return {
          name: k,
          bytes: rows.reduce((n, f) => n + f.bytes, 0),
          files: rows.length,
        };
      }),
      externalWrites: [
        "Node/npm/Python 安装本身及现有 .venv 未迁移",
        "Codex 与浏览器本身的用户配置和缓存由宿主管理；非本产品业务文件",
        "Windows 系统级事件、DNS/证书缓存不由本产品控制",
      ],
      policy:
        "仅清理 logs 中超过 14 天的已关闭日志、tmp 中超过 1 天的临时文件；正式聊天/媒体/任务/快照/备份不自动删除",
    };
  }
  plan() {
    const now = Date.now(),
      files = [
        ...this.scan(this.paths.tmp).filter(
          (f) =>
            now - f.mtime > 86400000 &&
            !path.basename(f.file).startsWith("active-"),
        ),
        ...this.scan(this.paths.logs).filter(
          (f) =>
            now - f.mtime > 14 * 86400000 &&
            /\.log(?:\.\d+)?$/.test(f.file) &&
            !path.basename(f.file).startsWith("current-"),
        ),
      ];
    return {
      files: files.map((f) => ({
        ...f,
        file: path.relative(this.paths.storage, f.file),
      })),
      bytes: files.reduce((n, f) => n + f.bytes, 0),
      token: createHash("sha256").update(JSON.stringify(files)).digest("hex"),
    };
  }
  clean(token: string) {
    const plan = this.plan();
    if (plan.token !== token)
      throw new BridgeError(
        "ERR_CLEANUP_CHANGED",
        "清理范围已改变，请重新预览",
      );
    for (const f of plan.files) {
      const target = path.resolve(this.paths.storage, f.file),
        rel = path.relative(this.paths.storage, target);
      if (
        rel.startsWith("..") ||
        path.isAbsolute(rel) ||
        !["tmp", "logs"].some((k) =>
          target.startsWith(this.paths[k as "tmp"] + path.sep),
        )
      )
        throw new BridgeError("ERR_CLEANUP_PATH", "清理目标越界");
      for (let p = target; p !== this.paths.storage; p = path.dirname(p))
        if (
          lstatSync(p).isSymbolicLink() ||
          realpathSync(p) !== path.resolve(p)
        )
          throw new BridgeError("ERR_CLEANUP_LINK", "清理拒绝重解析路径");
      unlinkSync(target);
    }
    return { removed: plan.files.length, bytes: plan.bytes };
  }
}
