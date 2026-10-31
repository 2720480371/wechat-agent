// Semantics adapted from AstrBot core/cron/manager.py and tools/cron_tools.py,
// abf683071952375ec36baa4cad6b6f3d9c9bb03f: persisted plans, current-session
// ownership, date/cron distinction. Scheduling uses cron-parser (MIT), not a
// second AstrBot process or a second WeChat message consumer.
import { randomUUID } from "node:crypto";
import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import { BridgeError } from "@napcat-wechat/protocol";
import { ProductStore, parse, type TaskRecord, type TaskRun } from "./store.js";

const TaskInput = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(100),
  accountId: z.string().min(1).max(256),
  peerId: z.string().regex(/^[\w.:-]+(?:@chatroom)?$/),
  botId: z.string().min(1),
  creatorId: z.string().min(1).max(256),
  prompt: z.string().trim().min(1).max(4000),
  cron: z.string().max(100).default(""),
  runAt: z.number().int().positive().optional(),
  timezone: z.string().max(100).default("Asia/Singapore"),
  enabled: z.boolean().default(true),
  mode: z.enum(["live", "test"]).default("live"),
});
export class TaskService {
  private timer?: NodeJS.Timeout;
  private running = new Map<string, Promise<void>>();
  constructor(
    readonly store: ProductStore,
    private authorized: (t: TaskRecord) => boolean,
    private execute: (t: TaskRecord, r: TaskRun) => Promise<void>,
    private cancelTask: (id: string) => void,
  ) {}
  next(t: Pick<TaskRecord, "cron" | "runAt" | "timezone">, after = Date.now()) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: t.timezone }).format();
      if (t.cron) {
        if (t.cron.trim().split(/\s+/).length !== 5)
          throw new Error("使用标准五段 Cron：分 时 日 月 周");
        return CronExpressionParser.parse(t.cron, {
          currentDate: new Date(after),
          tz: t.timezone,
        })
          .next()
          .getTime();
      }
      if (!t.runAt) throw new Error("一次性任务须填写含时区的执行时间");
      return t.runAt;
    } catch (e) {
      throw new BridgeError(
        "ERR_TASK_SCHEDULE",
        `计划或时区无效：${e instanceof Error ? e.message : "请检查输入"}`,
      );
    }
  }
  save(raw: unknown) {
    const p = parse(TaskInput, raw),
      old = this.store.value.tasks.find((t) => t.id === p.id);
    if (p.id && !old) throw new BridgeError("ERR_NOT_FOUND", "任务不存在");
    const t: TaskRecord = {
      ...p,
      id: old?.id ?? randomUUID(),
      createdAt: old?.createdAt ?? Date.now(),
      lastRunId: old?.lastRunId,
    };
    if (!this.authorized(t))
      throw new BridgeError(
        "ERR_TASK_PERMISSION",
        "任务必须绑定当前微信账号、已授权会话和允许任务投递的机器人；群聊还须开启群任务授权",
      );
    if (
      !t.cron &&
      (!t.runAt || t.runAt <= Date.now()) &&
      (!old || t.runAt !== old.runAt)
    )
      throw new BridgeError(
        "ERR_TASK_SCHEDULE",
        "一次性任务执行时间必须在未来",
      );
    t.nextRunAt = this.next(t);
    this.cancelTask(t.id);
    if (old) this.store.value.tasks[this.store.value.tasks.indexOf(old)] = t;
    else this.store.value.tasks.push(t);
    this.store.persist();
    return t;
  }
  control(id: string, action: "pause" | "resume" | "delete") {
    const t = this.store.value.tasks.find((t) => t.id === id);
    if (!t) throw new BridgeError("ERR_NOT_FOUND", "任务不存在");
    this.cancelTask(id);
    if (action === "delete")
      this.store.value.tasks = this.store.value.tasks.filter(
        (t) => t.id !== id,
      );
    else {
      if (action === "resume") {
        if (!this.authorized(t))
          throw new BridgeError(
            "ERR_TASK_PERMISSION",
            "任务投递授权已失效，请先检查机器人与会话",
          );
        if (!t.cron && t.runAt! <= Date.now())
          throw new BridgeError(
            "ERR_TASK_SCHEDULE",
            "一次性任务已过期，请编辑执行时间",
          );
        t.nextRunAt = this.next(t);
      }
      t.enabled = action === "resume";
    }
    this.store.persist();
    return { ok: true };
  }
  start() {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }
  tick(now = Date.now()) {
    if (
      this.store.value.settings.emergencyStop ||
      !this.store.value.settings.taskDelivery
    )
      return;
    for (const t of this.store.value.tasks) {
      if (
        !t.enabled ||
        !t.nextRunAt ||
        t.nextRunAt > now ||
        this.running.has(t.id)
      )
        continue;
      const late = now - t.nextRunAt;
      // A persisted occurrence is consumed before executing. Restart never registers
      // duplicate schedules. Missed occurrences older than 60s are not replayed.
      t.nextRunAt = t.cron ? this.next(t, now) : undefined;
      if (!t.cron) t.enabled = false;
      if (late > 60000) {
        this.store.value.runs.push({
          id: randomUUID(),
          taskId: t.id,
          at: now,
          finishedAt: now,
          trigger: "schedule",
          execution: "missed",
          delivery: "not_attempted",
          error: "停机或暂停期间错过计划；超过 60 秒不补发历史消息",
        });
        this.store.persist();
        continue;
      }
      this.launch(t, "schedule");
    }
  }
  runNow(id: string) {
    const t = this.store.value.tasks.find((t) => t.id === id);
    if (!t) throw new BridgeError("ERR_NOT_FOUND", "任务不存在");
    if (this.running.has(id))
      throw new BridgeError("ERR_TASK_BUSY", "任务正在执行，不能重复运行");
    if (
      !this.authorized(t) ||
      this.store.value.settings.emergencyStop ||
      !this.store.value.settings.taskDelivery
    )
      throw new BridgeError(
        "ERR_TASK_PERMISSION",
        "任务投递已暂停、紧急停止或授权已失效",
      );
    return this.launch(t, "manual");
  }
  private launch(t: TaskRecord, trigger: TaskRun["trigger"]) {
    const r: TaskRun = {
      id: randomUUID(),
      taskId: t.id,
      at: Date.now(),
      trigger,
      execution: "running",
      delivery: "not_attempted",
    };
    t.lastRunId = r.id;
    this.store.value.runs.push(r);
    this.store.value.runs = this.store.value.runs.slice(-500);
    this.store.persist();
    const promise = this.execute(t, r)
      .catch((e) => {
        r.execution = "failed";
        r.error = this.store.safeError(e);
      })
      .finally(() => {
        r.finishedAt = Date.now();
        this.running.delete(t.id);
        this.store.persist();
      });
    this.running.set(t.id, promise);
    return r;
  }
  async close() {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const id of this.running.keys()) this.cancelTask(id);
    await Promise.all(this.running.values());
  }
}
