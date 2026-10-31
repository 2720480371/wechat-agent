import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { BridgeError, object } from "@napcat-wechat/protocol";
import { ProtocolBackend } from "./backend.js";
import { workerEnvironment, resourcePath } from '../paths.js';

export class QrLoginManager {
  private child?: ChildProcess;
  private data: Record<string, unknown> = { state: "idle" };
  private accepting?: Promise<void>;
  constructor(
    readonly root: string,
    readonly backend: ProtocolBackend,
    private changed: () => void,
  ) {}
  status() {
    const status = this.backend.status(), online = status.online;
    const protocolState = (status.diagnostics as { state?: string })?.state;
    return {
      ...this.data,
      state:
        this.data.state === "session-ready"
          ? online ? "online" : protocolState === "reconnecting" || protocolState === "error" || protocolState === "stopped" ? "offline" : "connecting"
          : this.data.state === "idle" && online ? "online" : this.data.state,
      supported: true,
      running: !!this.child,
      pid: this.child?.pid ?? null,
      online,
      authentication: "qrcode-or-import",
      restoreVerified: false,
    };
  }
  start(replace = false) {
    if (this.child || this.accepting)
      throw new BridgeError("ERR_LOGIN_BUSY", "已有扫码登录任务，请先取消");
    if (this.backend.session.value && !replace)
      throw new BridgeError(
        "ERR_SESSION_EXISTS",
        "已有会话，重新扫码替换需要明确确认",
      );
    const directory = path.join(this.root, "storage/private/qrcode", randomUUID());
    mkdirSync(directory, { recursive: true });
    this.data = { state: "requesting" };
    const child = spawn(
      process.env.NAPCAT_PYTHON ||
        (existsSync(path.join(this.root, ".venv/Scripts/python.exe"))
          ? path.join(this.root, ".venv/Scripts/python.exe")
          : "python"),
      [
        resourcePath(this.root, "runtime/login_worker.py"),
        "--directory",
        directory,
        "--identity-file",
        path.join(this.root, "storage/private/login-material/device.json"),
      ],
      {
        cwd: this.root,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...workerEnvironment(this.root),
          PYTHONIOENCODING: "utf-8",
          WX39_CCDATA: process.env.WX39_CCDATA ?? (existsSync(
            path.join(this.root, "storage/private/login-material/manualauth_ccdata.bin"),
          )
            ? path.join(
                this.root,
                "storage/private/login-material/manualauth_ccdata.bin",
              )
            : "none"),
        },
      },
    );
    this.child = child;
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (this.child !== child) return;
      try {
        const event = object(JSON.parse(line));
        const state = String(event.state);
        if (
          ![
            "waiting",
            "scanned",
            "confirmed",
            "authenticating",
            "expired",
            "cancelled",
            "failed",
            "session-ready",
          ].includes(state)
        )
          return;
        this.data = {
          ...this.data,
          state,
          ...(event.error ? { error: event.error } : {}),
        };
        if (event.imageFile) {
          const image = path.resolve(String(event.imageFile));
          if (path.dirname(image) !== directory) return;
          this.data = {
            ...this.data,
            image:
              "data:image/png;base64," + readFileSync(image).toString("base64"),
            expiresAt: event.expiresAt,
            scanBefore: event.scanBefore,
            pollInterval: event.pollInterval,
            refresh: event.refresh,
          };
        }
        if (state === "session-ready") {
          const file = path.resolve(String(event.sessionFile));
          if (path.dirname(file) !== directory) return;
          this.accepting = this.accept(file)
            .catch(() => {
              this.data = {
                state: "failed",
                error: "凭据交接失败；原会话已备份，请检查日志",
              };
            })
            .finally(() => {
              this.accepting = undefined;
              this.changed();
            });
        }
        this.changed();
      } catch {
        this.data = {
          state: "failed",
          error: "登录进程状态或本地文件无效，已中止登录任务",
        };
        this.child = undefined;
        child.kill();
        this.changed();
      }
    });
    // Never forward arbitrary Python output to the browser or console.
    child.stderr!.resume();
    child.on("error", () => {
      if (this.child === child) {
        this.data = {
          state: "failed",
          error: "无法启动 Python 登录进程，请运行安装入口检查依赖",
        };
        this.child = undefined;
        this.changed();
      }
    });
    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = undefined;
        if (code && this.data.state !== "cancelled")
          this.data = {
            state: "failed",
            error: this.data.error || "登录进程失败，未继续认证",
          };
        this.changed();
      }
    });
    this.changed();
    return this.status();
  }
  private async accept(file: string) {
    const c = object(JSON.parse(readFileSync(file, "utf8")));
    const session = this.backend.session;
    if (existsSync(session.file))
      copyFileSync(
        session.file,
        session.file + `.before-qr-${Date.now()}.json`,
      );
    await this.backend.importSession({
      uin: c.uin,
      token: c.token,
      wxid: c.wxid,
      nickname: c.nickname,
      host: c.host,
      port: c.port,
      body_key: c.session_key,
      sync_key: c.sync_key,
      edges: [],
    });
  }
  async cancel() {
    if (this.accepting)
      throw new BridgeError(
        "ERR_LOGIN_HANDOFF",
        "正在交接会话，请等待连接结果",
      );
    const child = this.child;
    this.child = undefined;
    if (child)
      await new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.kill();
      });
    this.data = { state: "cancelled" };
    this.changed();
  }
  async close() {
    if (!this.accepting) await this.cancel();
    else await this.accepting;
  }
}
