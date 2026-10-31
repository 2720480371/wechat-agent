import { useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  ArrowUpRight,
  BrainCircuit,
  Check,
  ChevronRight,
  Loader2,
  MessageCircle,
  Plug,
  QrCode,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";
import {
  useAction,
  useResource,
  localTime,
  textOf,
  type Runtime,
  type AiData,
  type Login,
  type BridgeMessage,
  type Activity,
  type Draft,
} from "@/lib/api";

export function Heading({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {action}
    </div>
  );
}
export function ErrorNotice({ error }: { error?: Error | null }) {
  return error ? (
    <div role="alert" className="error-notice">
      {error.message}
    </div>
  ) : null;
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty-state">{children}</div>;
}
export function Busy({ children }: { children?: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2" role="status">
      <Loader2 className="animate-spin" size={16} />
      {children ?? "处理中…"}
    </span>
  );
}
export function Confirm({
  label,
  title,
  children,
  action,
  disabled,
  danger,
  quiet,
}: {
  label: string;
  title: string;
  children: ReactNode;
  action: () => void;
  disabled?: boolean;
  danger?: boolean;
  quiet?: boolean;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          disabled={disabled}
          variant={quiet ? "ghost" : danger ? "destructive" : "outline"}
          className={quiet && danger ? 'text-destructive hover:text-destructive' : undefined}
        >
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="confirmation-copy">{children}</div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction onClick={action} className={danger ? 'bg-destructive text-white hover:bg-destructive/90' : undefined}>
            确认{danger ? "操作" : "执行"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
function ConnectionBadge({ status }: { status?: Runtime }) {
  return (
    <Badge
      variant="outline"
      className={status?.online ? "status-online" : "status-offline"}
    >
      <span className="status-dot" />
      {status?.online ? "微信在线" : "微信离线"}
    </Badge>
  );
}
function AutoReplySwitch({ data }: { data: AiData }) {
  const action = useAction(
    "ai",
    data.config.enabled
      ? "自动回复已紧急关闭，未发送任务已取消"
      : "已按授权策略启用",
  );
  return (
    <div className="safety-control">
      <div className="flex items-center gap-3">
        <ShieldCheck size={22} />
        <h2>自动回复</h2>
        <Badge variant={data.config.enabled ? "default" : "secondary"}>
          {data.config.enabled ? "已启用" : "已关闭"}
        </Badge>
      </div>
      <p>
        {data.config.enabled
          ? data.config.groupMention ? "仅处理授权私聊，以及授权群中明确 @ 本账号的消息。" : "只处理当前账号明确授权的大号私聊。"
          : "完成模型和会话授权后，再开启自动回复。"}
      </p>
      {data.config.enabled ? (
        <Button
          variant="destructive"
          disabled={action.isPending}
          onClick={() => action.mutate({ enabled: false })}
        >
          {action.isPending ? <Busy /> : "紧急停止自动回复"}
        </Button>
      ) : (
        <Confirm
          label="开启自动回复"
          title="仅为已授权私聊开启自动回复？"
          disabled={action.isPending}
          action={() => action.mutate({ enabled: true })}
        >
          <p>
            授权对象：<code>{data.config.ownerWxid || "尚未设置"}</code>
          </p>
          <p>群聊、陌生人和主动外发仍不会自动执行。</p>
        </Confirm>
      )}
    </div>
  );
}

export function Overview() {
  const status = useResource<Runtime>("status", true),
    ai = useResource<AiData>("ai"),
    activity = useResource<Activity[]>("activity", true);
  const s = status.data,
    c = ai.data?.config;
  return (
    <>
      <Heading
        title="你的微信工作台"
        action={<ConnectionBadge status={s} />}
      />
      <ErrorNotice error={status.error || ai.error} />
      {status.isPending ? (
        <Busy>正在读取运行状态…</Busy>
      ) : (
        <>
          <div className="overview-grid">
            <section className="connection-panel">
              <div className="panel-label">
                <MessageCircle size={20} />
                <span>微信连接</span>
              </div>
              <div className="account-hero">
                <div className="account-symbol">
                  <MessageCircle size={34} />
                </div>
                <div>
                  <h2>{s?.diagnostics?.account?.nickname || "连接你的微信"}</h2>
                  <p className="mono">
                    {s?.diagnostics?.account?.id || "尚无账号会话"}
                  </p>
                </div>
              </div>
              <div className="connection-line">
                <span className={s?.online ? "connection-line-active" : ""} />
                <p>
                  {s?.online
                    ? "协议连接已建立，同步由现有 Node 服务处理。"
                    : s?.diagnostics?.credentials?.present
                      ? "已有本地凭据，但尚未建立在线连接；必要时请重新扫码。"
                      : "使用微信扫码登录，或在高级设置导入已有会话。"}
                </p>
              </div>
              <Button asChild>
                <Link to="/admin/account">
                  {s?.online ? "管理微信账号" : "前往扫码登录"}
                  <ArrowUpRight size={16} />
                </Link>
              </Button>
              <div className="connection-meta">
                <div>
                  <span>最近同步</span>
                  <strong>{localTime(s?.diagnostics?.sync?.lastSyncAt)}</strong>
                </div>
                <div>
                  <span>同步间隔</span>
                  <strong>
                    {s?.diagnostics?.sync?.intervalMs
                      ? `${s.diagnostics.sync.intervalMs / 1000} 秒`
                      : "—"}
                  </strong>
                </div>
                <div>
                  <span>记录范围</span>
                  <strong>本地已观察消息</strong>
                </div>
              </div>
            </section>
            {ai.data && <AutoReplySwitch data={ai.data} />}
          </div>
          <div className="overview-bottom">
            <section>
              <div className="section-title">
                <h2>当前助手</h2>
                <Link to="/admin/sessions">
                  管理
                  <ChevronRight size={15} />
                </Link>
              </div>
              <dl className="detail-list">
                <div>
                  <dt>助手名称</dt>
                  <dd>{c?.assistantName || "尚未配置"}</dd>
                </div>
                <div>
                  <dt>使用模型</dt>
                  <dd>
                    {c?.model || "尚未配置"}
                    <Link to="/admin/models" aria-label="配置模型">
                      <ArrowUpRight size={14} />
                    </Link>
                  </dd>
                </div>
                <div>
                  <dt>授权私聊</dt>
                  <dd className="mono">{c?.ownerWxid || "尚未授权"}</dd>
                </div>
                <div>
                  <dt>上下文</dt>
                  <dd>
                    {ai.data?.status.contexts ?? 0} 个本地会话 · 最多{" "}
                    {c?.maxTurns ?? "—"} 轮
                  </dd>
                </div>
              </dl>
            </section>
            <section>
              <div className="section-title">
                <h2>近期运行结果</h2>
                <Link to="/admin/messages">
                  查看全部
                  <ChevronRight size={15} />
                </Link>
              </div>
              {(activity.data?.length ?? 0) > 0 ? (
                <div className="activity-preview">
                  {activity
                    .data!.slice(-4)
                    .reverse()
                    .map((a) => (
                      <div key={a.id}>
                        <span
                          className={
                            "event-mark " +
                            (a.stage.includes("failed") ? "event-error" : "")
                          }
                        />
                        <div>
                          <p>{a.detail}</p>
                          <small>{localTime(a.time)}</small>
                        </div>
                      </div>
                    ))}
                </div>
              ) : (
                <Empty>
                  还没有处理记录。连接微信后，这里会显示真实运行结果。
                </Empty>
              )}
            </section>
          </div>
          {s?.diagnostics?.lastError && (
            <div className="error-notice">
              <strong>最近连接错误</strong>
              <p>{s.diagnostics.lastError}</p>
            </div>
          )}
        </>
      )}
    </>
  );
}

const loginNames: Record<string, string> = {
  idle: "尚未开始扫码",
  requesting: "正在获取二维码",
  waiting: "等待微信扫码",
  scanned: "已扫码，请在手机确认",
  confirmed: "已确认，正在认证",
  authenticating: "正在建立协议会话",
  "session-ready": "凭据已交接，等待实际连接",
  connecting: "凭据已交接，等待实际连接",
  expired: "二维码已过期",
  cancelled: "扫码已取消",
  failed: "登录失败",
  online: "微信已连接",
  offline: "协议连接离线，请检查连接状态或重新扫码",
};
const protocolNames: Record<string, string> = {
  "session-missing": "尚无会话", "credential-error": "凭据无效", connecting: "正在连接",
  online: "在线", reconnecting: "连接中断，正在重连", stopped: "已停止", error: "连接失败",
};
export function Account() {
  const status = useResource<Runtime>("status", true),
    login = useResource<Login>("login", true),
    start = useAction("login", "登录任务已启动"),
    cancel = useAction("login/cancel", "已取消扫码");
  const importer = useAction("session", "凭据已导入，等待实际同步确认"),
    [json, setJson] = useState(""),
    [replace, setReplace] = useState(false),
    [parseError, setParseError] = useState("");
  const l = login.data,
    s = status.data,
    present = s?.diagnostics?.credentials?.present;
  return (
    <>
      <Heading
        title="微信账号"
        action={<ConnectionBadge status={s} />}
      />
      <ErrorNotice error={status.error || login.error} />
      <div className="account-grid">
        <section className="qr-panel">
          <h2>{!l?.running && s?.online ? '微信已连接' : loginNames[l?.state || "idle"] || "正在读取登录状态…"}</h2>
          <div className="qr-stage">
            {l?.image && ["waiting", "scanned"].includes(l.state) ? (
              <img
                src={l.image}
                alt="微信服务端返回的登录二维码"
                width={260}
                height={260}
              />
            ) : (
              <div className="qr-placeholder">
                {l?.running ? (
                  <Loader2 size={40} className="animate-spin" />
                ) : s?.online ? (
                  <Check size={40} />
                ) : (
                  <QrCode size={48} />
                )}
                <p>
                  {l?.running
                    ? "正在获取登录二维码…"
                    : s?.online
                      ? "当前账号已在线"
                      : "获取二维码后，用微信扫一扫"}
                </p>
              </div>
            )}
          </div>
          {l?.scanBefore && l.state === "waiting" && (
            <p className="text-sm text-muted-foreground">
              建议在{" "}
              {new Date(l.scanBefore).toLocaleTimeString("zh-CN", {
                hour12: false,
              })}{" "}
              前扫码。
            </p>
          )}
          <div className="flex flex-wrap justify-center gap-3 mt-5">
            {l?.running ? (
              <Button
                variant="outline"
                onClick={() => cancel.mutate({})}
                disabled={cancel.isPending}
              >
                取消扫码
              </Button>
            ) : present ? (
              <Confirm
                label="重新扫码并替换会话"
                title="重新扫码并替换当前会话？"
                disabled={start.isPending}
                action={() => start.mutate({ replace: true })}
              >
                <p>
                  自动回复会先关闭。新凭据交接前，原会话会保存在本地备份；不能保证两个
                  PC 会话同时在线。
                </p>
              </Confirm>
            ) : (
              <Button
                onClick={() => start.mutate({})}
                disabled={start.isPending}
              >
                {start.isPending ? (
                  <Busy />
                ) : (
                  <>
                    <QrCode size={17} />
                    获取登录二维码
                  </>
                )}
              </Button>
            )}
          </div>
          {l?.error && (
            <div className="error-notice mt-5" role="alert">
              {l.error}
            </div>
          )}
        </section>
        <section className="account-facts">
          <h2>连接状态</h2>
          <dl className="detail-list">
            <div>
              <dt>账号</dt>
              <dd>{s?.diagnostics?.account?.nickname || "未连接"}</dd>
            </div>
            <div>
              <dt>微信 ID</dt>
              <dd className="mono">{s?.diagnostics?.account?.id || "—"}</dd>
            </div>
            <div>
              <dt>运行状态</dt>
              <dd>{protocolNames[s?.diagnostics?.state || ""] || s?.diagnostics?.state || "正在读取"}</dd>
            </div>
            <div>
              <dt>最近同步</dt>
              <dd>{localTime(s?.diagnostics?.sync?.lastSyncAt)}</dd>
            </div>
          </dl>
          <details className="advanced-panel">
            <summary>连接详情</summary>
            <dl className="detail-list"><div><dt>登录进程</dt><dd>{l?.running ? `运行中 · PID ${l.pid ?? '—'}` : '未运行'}</dd></div><div><dt>二维码轮询间隔</dt><dd>{l?.pollInterval ? `${l.pollInterval} 秒` : '暂无二维码'}</dd></div></dl>
            <p>使用独立协议会话，不操作微信客户端。凭据失效后需重新扫码。</p>
          </details>
          <details className="advanced-panel">
            <summary>导入会话凭据</summary>
            <p>
              attached-token 不带 body_key；独立扫码凭据必须使用 SessionKey 作为
              body_key。只导入已确认属于此账号的同步游标。
            </p>
            <label htmlFor="session-json">会话 JSON</label>
            <Textarea
              id="session-json"
              value={json}
              onChange={(e) => setJson(e.target.value)}
              rows={7}
              spellCheck={false}
              autoComplete="off"
            />
            <label className="checkbox-line">
              <input
                type="checkbox"
                checked={replace}
                onChange={(e) => setReplace(e.target.checked)}
              />
              明确替换已有会话（保留本地备份）
            </label>
            <ErrorNotice error={parseError ? new Error(parseError) : null} />
            <Button
              variant="outline"
              disabled={!json || importer.isPending || l?.running}
              onClick={() => {
                setParseError("");
                try {
                  const payload = JSON.parse(json);
                  importer.mutate(
                    { ...payload, replace },
                    { onSuccess: () => setJson("") },
                  );
                } catch {
                  setParseError("JSON 格式不正确，尚未导入");
                }
              }}
            >
              导入会话
            </Button>
          </details>
        </section>
      </div>
    </>
  );
}

const modelSchema = z.object({
  baseUrl: z.url("请输入完整的 HTTP(S) 地址"),
  model: z.string().trim().min(1, "请输入模型 ID"),
  apiKey: z.string(),
  clearApiKey: z.boolean(),
  temperature: z.number().min(0, "温度不能小于 0").max(2, "温度不能大于 2"),
  maxTokens: z.number().int("请输入整数").min(64, "至少 64 Token").max(393216, "最大输出最多 393216 Token（384K）"),
  contextTokens: z.number().int("请输入整数").min(256, "总预算至少 256").max(1048576, "上下文总预算最多 1048576 Token（1M）"),
  timeoutMs: z.number().int("请输入整数").min(1000, "至少 1000 毫秒").max(300000, "最多 300000 毫秒"),
});
export function Models() {
  const data = useResource<AiData>("ai"),
    save = useAction("ai", "模型配置已保存，微信回复使用同一份配置"),
    test = useAction<{ latencyMs: number; reply: string; model: string }>(
      "ai/test",
      "模型连接测试完成",
    );
  const form = useForm<z.infer<typeof modelSchema>>({
    resolver: zodResolver(modelSchema.superRefine((values, ctx) => {
      const minimum = values.maxTokens + new TextEncoder().encode(data.data?.config.systemPrompt ?? '').length + 65;
      if (values.contextTokens < minimum) ctx.addIssue({ code: 'custom', path: ['contextTokens'], message: `总预算不足，当前至少需要 ${minimum}。请提高总预算，或降低最大输出。` });
    })),
    defaultValues: {
      baseUrl: "",
      model: "",
      apiKey: "",
      clearApiKey: false,
      temperature: 0.7,
      maxTokens: 1024,
      contextTokens: 8192,
      timeoutMs: 60000,
    },
  });
  useEffect(() => {
    if (data.data)
      form.reset({ ...data.data.config, apiKey: "", clearApiKey: false });
  }, [data.data, form]);
  return (
    <>
      <Heading
        title="模型接入"
        description="OpenAI-compatible · 保存后立即用于微信 AI 链路。"
      />
      <ErrorNotice error={data.error} />
      {data.isPending ? (
        <Busy />
      ) : (
        <Form {...form}>
          <form
            onSubmit={form.handleSubmit((v) => save.mutate(v))}
            className="settings-form"
          >
            <section className="form-section">
              <h2>服务与模型</h2>
              <div className="form-grid">
                <FormField
                  control={form.control}
                  name="baseUrl"
                  render={({ field }) => (
                    <FormItem className="full-width">
                      <FormLabel>服务地址</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          placeholder="https://api.example.com/v1"
                          autoComplete="url"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="model"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>模型 ID</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          placeholder="填写服务商提供的模型 ID"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="apiKey"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>
                        API Key{" "}
                        {data.data?.config.apiKeyConfigured ? "· 已保存" : ""}
                      </FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          type="password"
                          autoComplete="new-password"
                          placeholder={
                            data.data?.config.apiKeyConfigured
                              ? "留空保留已保存密钥"
                              : "密钥仅由本机后端使用"
                          }
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <label className="checkbox-line">
                <input type="checkbox" {...form.register("clearApiKey")} />
                清除已保存的 API Key
              </label>
              <p className="quiet-note">
                地址通常包含 /v1，后端追加 /chat/completions。模型 ID
                可手动填写，不依赖模型列表接口。
              </p>
            </section>
            <section className="form-section">
              <h2>调用参数</h2>
              <div className="form-grid">
                {(["temperature", "maxTokens", "contextTokens", "timeoutMs"] as const).map(
                  (name) => (
                    <FormField
                      key={name}
                      control={form.control}
                      name={name}
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>
                            {
                              {
                                temperature: "温度",
                                maxTokens: "最大输出 Token",
                                contextTokens: "上下文总预算（估算）",
                                timeoutMs: "超时（毫秒）",
                              }[name]
                            }
                          </FormLabel>
                          <FormControl>
                            <Input
                              {...field}
                              type="number"
                              step={name === "temperature" ? 0.1 : 1}
                              onChange={(e) =>
                                field.onChange(Number(e.target.value))
                              }
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  ),
                )}
              </div>
              <p className="quiet-note">
                本地上限：输出 384K（393216），上下文 1M（1048576）。总预算包含输入与预留输出，输入按 UTF-8 字节保守估算；实际模型额度以服务商为准。连接测试仅预留 64 个输出 Token，不验证大输出额度，也不发送微信消息。
              </p>
            </section>
            <div className="form-actions">
              <Button
                type="button"
                variant="outline"
                disabled={test.isPending || save.isPending}
                onClick={form.handleSubmit((v) => test.mutate(v))}
              >
                {test.isPending ? (
                  <Busy>正在测试…</Busy>
                ) : (
                  <>
                    <Plug size={16} />
                    测试模型连接
                  </>
                )}
              </Button>
              <Button type="submit" disabled={save.isPending || test.isPending}>
                {save.isPending ? <Busy /> : "保存模型配置"}
              </Button>
            </div>
            {test.error && (
              <div className="error-notice" role="alert">
                {test.error.message}
              </div>
            )}
            {test.data && (
              <div className="success-notice" role="status">
                <Check size={18} />
                <div>
                  <strong>连接成功 · {test.data.latencyMs} ms</strong>
                  <p>
                    {test.data.model}：{test.data.reply}
                  </p>
                </div>
              </div>
            )}
          </form>
        </Form>
      )}
    </>
  );
}

const assistantSchema = z.object({
  assistantName: z.string().trim().min(1, "请填写助手名称").max(80, "最多 80 字"),
  systemPrompt: z.string().max(16000, "最多 16000 字"),
  ownerWxid: z.string().max(256, "微信 ID 最多 256 字"),
  maxTurns: z.number().int("请输入整数").min(1, "至少 1 轮").max(100, "最多 100 轮"),
  contextTokens: z.number().int("请输入整数").min(256, "预算至少 256").max(1048576, "上下文总预算最多 1048576 Token（1M）"),
  idleMinutes: z.number().int("请输入整数").min(1, "至少 1 分钟").max(10080, "最多 10080 分钟"),
});
export function Sessions() {
  const data = useResource<AiData>("ai"),
    status = useResource<Runtime>("status", true),
    messages = useResource<{ messages: BridgeMessage[] }>("messages", true),
    groups = useResource<{ groups: { id: string; name: string }[] }>("groups", true);
  const save = useAction("ai", "助手与会话策略已保存"),
    reset = useAction("context/reset", "上下文已清除，待处理任务已取消");
  const c = data.data?.config,
    accountId = status.data?.diagnostics?.account?.id;
  const form = useForm<z.infer<typeof assistantSchema>>({
    resolver: zodResolver(assistantSchema),
    defaultValues: {
      assistantName: "",
      systemPrompt: "",
      ownerWxid: "",
      maxTurns: 10,
      contextTokens: 8192,
      idleMinutes: 60,
    },
  });
  useEffect(() => {
    if (c) form.reset(c);
  }, [c, form]);
  const peers = [
    ...new Set(
      [
        c?.ownerWxid,
        ...(messages.data?.messages
          .filter((m) => m.chatType === "private")
          .map((m) => m.peerId) ?? []),
      ].filter((p): p is string => !!p),
    ),
  ];
  const groupIds = [...new Set([
    ...(groups.data?.groups.map(g => g.id) ?? []),
    ...(c?.conversations.filter(p => p.accountId === accountId && p.peerId.endsWith("@chatroom")).map(p => p.peerId) ?? []),
  ])];
  function policy(peerId: string) {
    return (
      c?.conversations.find(
        (p) => p.accountId === accountId && p.peerId === peerId,
      )?.mode ?? "paused"
    );
  }
  function setPolicy(peerId: string, mode: "active" | "paused" | "human") {
    if (!accountId || !c) return;
    save.mutate({
      conversations: [
        ...c.conversations.filter(
          (p) => !(p.accountId === accountId && p.peerId === peerId),
        ),
        { accountId, peerId, mode },
      ],
      ...(!peerId.endsWith("@chatroom") ? { privateMode: "all" } : {}),
      ...(mode !== "active" ? { enabled: false } : {}),
    });
  }
  return (
    <>
      <Heading
        title="助手与会话"
      />
      <ErrorNotice error={data.error || status.error} />
      {data.isPending ? (
        <Busy />
      ) : (
        <>
          <Form {...form}>
            <form
              className="settings-form"
              onSubmit={form.handleSubmit((v) =>
                save.mutate({
                  ...v,
                  ...(v.ownerWxid !== c?.ownerWxid ? { enabled: false } : {}),
                }),
              )}
            >
              <section className="form-section">
                <h2>助手行为</h2>
                <div className="form-grid">
                  <FormField
                    control={form.control}
                    name="assistantName"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>助手名称</FormLabel>
                        <FormControl>
                          <Input {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div>
                    <label>使用模型</label>
                    <div className="model-reference">
                      <BrainCircuit size={17} />
                      {c?.model || "尚未配置"}
                      <Link to="/admin/models">
                        配置
                        <ArrowUpRight size={14} />
                      </Link>
                    </div>
                  </div>
                  <FormField
                    control={form.control}
                    name="systemPrompt"
                    render={({ field }) => (
                      <FormItem className="full-width">
                        <FormLabel>人格 / 系统提示词</FormLabel>
                        <FormControl>
                          <Textarea {...field} rows={5} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="ownerWxid"
                    render={({ field }) => (
                      <FormItem className="full-width">
                        <FormLabel>明确授权的大号微信 ID</FormLabel>
                        <FormControl>
                          <Input
                            {...field}
                            placeholder="填写你授权用于联调的大号 wxid，不是微信号昵称"
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
                <p className="quiet-note">
                  私聊仅允许这个对象；群聊需在下方单独授权，且必须明确 @ 本账号。陌生私聊和自身消息不自动处理。
                </p>
              </section>
              <section className="form-section">
                <h2>上下文</h2>
                <div className="form-grid three-columns">
                  {(["maxTurns", "contextTokens", "idleMinutes"] as const).map(
                    (name) => (
                      <FormField
                        key={name}
                        control={form.control}
                        name={name}
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>
                              {
                                {
                                  maxTurns: "最多保留轮数",
                                  contextTokens: "上下文总预算（估算）",
                                  idleMinutes: "空闲清理（分钟）",
                                }[name]
                              }
                            </FormLabel>
                            <FormControl>
                              <Input
                                {...field}
                                type="number"
                                onChange={(e) =>
                                  field.onChange(Number(e.target.value))
                                }
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    ),
                  )}
                </div>
                <p className="quiet-note">
                  预算按 UTF-8
                  字节保守估算，不是具体模型的分词器。上下文按微信账号、私聊或群聊分别隔离，仅保留在内存；重启或修改配置会清空。
                </p>
              </section>
              <div className="form-actions">
                <Button type="submit" disabled={save.isPending}>
                  {save.isPending ? <Busy /> : "保存助手设置"}
                </Button>
              </div>
            </form>
          </Form>
          <section className="mt-10">
            <div className="section-title">
              <h2>私聊授权与人工接管</h2>
              <Button
                variant="outline"
                onClick={() => reset.mutate({})}
                disabled={reset.isPending}
              >
                清空全部上下文
              </Button>
            </div>
            {!peers.length ? (
              <Empty>尚无授权或观察到的私聊。请先填写授权的大号微信 ID。</Empty>
            ) : (
              <div className="table-frame">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>会话对象</TableHead>
                      <TableHead>权限</TableHead>
                      <TableHead>处理方式</TableHead>
                      <TableHead>上下文</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {peers.map((peer) => (
                      <TableRow key={peer}>
                        <TableCell className="mono">{peer}</TableCell>
                        <TableCell>
                          <Badge
                            variant={
                              peer === c?.ownerWxid ? "secondary" : "outline"
                            }
                          >
                            {peer === c?.ownerWxid ? "授权测试私聊" : "未授权"}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Select
                            value={policy(peer)}
                            disabled={
                              !accountId ||
                              peer !== c?.ownerWxid ||
                              save.isPending
                            }
                            onValueChange={(v) =>
                              setPolicy(
                                peer,
                                v as "active" | "paused" | "human",
                              )
                            }
                          >
                            <SelectTrigger
                              className="w-36"
                              aria-label={`${peer} 处理方式`}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="paused">暂停 AI</SelectItem>
                              <SelectItem value="active">
                                允许 AI 回复
                              </SelectItem>
                              <SelectItem value="human">人工接管</SelectItem>
                            </SelectContent>
                          </Select>
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => reset.mutate({ peerId: peer })}
                            disabled={reset.isPending}
                          >
                            重置
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            <p className="quiet-note">
              暂停或人工接管会同时关闭全局自动回复，并取消未发出的任务；已经发往微信的请求不能撤回。
            </p>
          </section>
          <section className="mt-10" aria-label="群聊授权">
            <div className="section-title">
              <h2>群聊 @ 回复</h2>
              <label className="flex items-center gap-3 text-sm">
                <span>允许群聊</span>
                <Switch
                  aria-label="允许授权群聊 @ 回复"
                  checked={c?.groupMention ?? false}
                  disabled={!c || save.isPending}
                  onCheckedChange={v => save.mutate({ groupMention: v })}
                />
              </label>
            </div>
            <ErrorNotice error={groups.error} />
            {groups.isPending ? <Busy>正在读取已观察群聊…</Busy> : !groupIds.length ? (
              <Empty>尚未观察到群聊。请在测试群里 @ 本账号发送一条消息；收到消息不会自动授权。</Empty>
            ) : (
              <div className="table-frame">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>群聊</TableHead>
                      <TableHead>处理方式</TableHead>
                      <TableHead>上下文</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {groupIds.map(peer => {
                      const name = groups.data?.groups.find(g => g.id === peer)?.name;
                      return (
                        <TableRow key={peer}>
                          <TableCell className="min-w-44 whitespace-normal">
                            <div>{name && name !== peer ? name : "群名尚未同步"}</div>
                            <code className="text-xs text-muted-foreground break-all">{peer}</code>
                          </TableCell>
                          <TableCell>
                            <Select
                              value={policy(peer)}
                              disabled={!accountId || !c?.groupMention || save.isPending}
                              onValueChange={v => setPolicy(peer, v as "active" | "paused" | "human")}
                            >
                              <SelectTrigger className="w-44" aria-label={`${peer} 群聊处理方式`}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="paused">未授权 / 暂停 AI</SelectItem>
                                <SelectItem value="active">仅 @ 本账号时回复</SelectItem>
                                <SelectItem value="human">人工接管</SelectItem>
                              </SelectContent>
                            </Select>
                          </TableCell>
                          <TableCell>
                            <Button variant="ghost" size="sm" aria-label={`${peer} 重置上下文`}
                              disabled={reset.isPending} onClick={() => reset.mutate({ peerId: peer })}>
                              重置
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
            <p className="quiet-note">
              只列出协议已观察的群聊。授权群内仅真实 @ 本账号的文字消息触发，普通文字 @ 昵称、@ 全体和 @ 其他人不触发；仍受全局自动回复开关控制。群聊未开放主动外发。
            </p>
          </section>
        </>
      )}
    </>
  );
}

const stages: Record<string, string> = {
  received: "收到消息",
  ignored: "未触发",
  queued: "排队中",
  model: "调用模型",
  tool: "只读工具",
  sent: "已确认发送",
  cancelled: "已取消",
  model_failed: "模型失败",
  tool_failed: "工具失败",
  send_failed: "发送失败 / 结果不明",
  receive_failed: "接收失败",
  draft: "待审核草稿",
};
export function Messages() {
  const messages = useResource<{ messages: BridgeMessage[]; scope: string }>(
      "messages",
      true,
    ),
    activity = useResource<Activity[]>("activity", true),
    logs = useResource<{ time: number; level: string; message: string }[]>(
      "logs",
      true,
    );
  const [tab, setTab] = useState("messages"),
    [filter, setFilter] = useState("");
  return (
    <>
      <Heading
        title="消息与运行日志"
        description="来自协议同步和本地处理记录，不是微信全部历史。"
      />
      <div className="message-toolbar">
        <div className="tab-list" role="tablist" aria-label="记录类型">
          {[
            ["messages", "消息记录"],
            ["activity", "处理链路"],
            ["logs", "运行日志"],
          ].map(([key, title]) => (
            <button
              role="tab"
              aria-selected={tab === key}
              key={key}
              onClick={() => setTab(key)}
            >
              {title}
            </button>
          ))}
        </div>
        <Input
          aria-label="筛选会话或内容"
          placeholder="筛选会话或内容…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <ErrorNotice error={messages.error || activity.error || logs.error} />
      {tab === "messages" ? (
        <div className="message-list">
          {messages.data?.messages
            .filter((m) => `${m.peerId} ${textOf(m)}`.includes(filter))
            .slice()
            .reverse()
            .map((m) => (
              <article className="message-row" key={m.id}>
                <div className={"message-direction " + m.direction}>
                  <MessageCircle size={18} />
                </div>
                <div className="message-body">
                  <div className="message-meta">
                    <strong>
                      {m.direction === "outgoing" ? "本账号 → " : ""}
                      {m.peerId}
                    </strong>
                    <span>{localTime(m.time * 1000)}</span>
                    <Badge variant="outline">
                      {m.direction === "incoming"
                        ? "收到"
                        : m.delivery === "server-ack"
                          ? "服务端确认"
                          : "观察到发出"}
                    </Badge>
                  </div>
                  <p className="message-text">{textOf(m)}</p>
                  <small>
                    {m.source} · {m.id}
                    {m.partial ? " · 部分解析" : ""}
                  </small>
                </div>
              </article>
            ))}
          {!messages.data?.messages.length && (
            <Empty>
              尚无本地消息记录。收到的消息和已确认的发送会显示在这里。
            </Empty>
          )}
        </div>
      ) : tab === "activity" ? (
        <div className="table-frame">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>时间</TableHead>
                <TableHead>会话 / 消息</TableHead>
                <TableHead>阶段</TableHead>
                <TableHead>结果</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {activity.data
                ?.filter((a) => JSON.stringify(a).includes(filter))
                .slice()
                .reverse()
                .map((a) => (
                  <TableRow key={a.id}>
                    <TableCell className="whitespace-nowrap">
                      {localTime(a.time)}
                    </TableCell>
                    <TableCell className="mono max-w-64 break-all whitespace-normal">
                      {a.peerId || "连接服务"}
                      <small className="block text-muted-foreground">
                        {a.messageId}
                      </small>
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          a.stage.includes("failed") ? "destructive" : "outline"
                        }
                      >
                        {stages[a.stage] || a.stage}
                      </Badge>
                    </TableCell>
                    <TableCell className="min-w-52 whitespace-normal">
                      {a.detail}
                      {a.result !== undefined && (
                        <details className="result-details">
                          <summary>实际结果</summary>
                          <pre>{JSON.stringify(a.result, null, 2)}</pre>
                        </details>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
            </TableBody>
          </Table>
          {!activity.data?.length && <Empty>尚无处理链路记录。</Empty>}
        </div>
      ) : (
        <div className="log-list">
          {logs.data
            ?.filter((l) => l.message.includes(filter))
            .slice()
            .reverse()
            .map((l, i) => (
              <div key={`${l.time}-${i}`}>
                <time>{localTime(l.time)}</time>
                <Badge
                  variant={l.level === "error" ? "destructive" : "outline"}
                >
                  {l.level}
                </Badge>
                <p>{l.message}</p>
              </div>
            ))}
          {!logs.data?.length && <Empty>尚无运行日志。</Empty>}
        </div>
      )}
    </>
  );
}

export function Tools() {
  const ai = useResource<AiData>("ai"),
    drafts = useResource<Draft[]>("drafts", true),
    config = useAction("ai", "工具权限已保存"),
    run = useAction("tool", "只读工具已执行"),
    generate = useAction("drafts", "草稿已生成，尚未发送"),
    send = useAction("drafts/confirm", "草稿发送已获服务端确认");
  const [result, setResult] = useState<unknown>(),
    [instruction, setInstruction] = useState("");
  const owner = ai.data?.config.ownerWxid;
  return (
    <>
      <Heading
        title="工具与草稿"
      />
      <ErrorNotice error={ai.error || drafts.error} />
      <section className="tools-section">
        <div className="section-title">
          <h2>只读工具</h2>
          <label className="flex items-center gap-3 text-sm">
            <span>允许 AI 使用</span>
            <Switch
              aria-label="允许 AI 使用只读工具"
              checked={ai.data?.config.readOnlyTools ?? false}
              disabled={!ai.data || config.isPending}
              onCheckedChange={(v) => config.mutate({ readOnlyTools: v })}
            />
          </label>
        </div>
        {[
          [
            "wechat_status",
            "微信连接状态",
            "仅返回在线状态、账号 ID 和协议模式。",
          ],
          [
            "recent_messages",
            "当前授权私聊近期消息",
            "最多 10 条本地已观察消息，不读取其它会话。",
          ],
        ].map(([name, title, detail]) => (
          <div className="tool-row" key={name}>
            <Wrench size={20} />
            <div>
              <h3>{title}</h3>
              <p>{detail}</p>
            </div>
            <Badge variant="secondary">只读</Badge>
            <Button
              variant="outline"
              disabled={
                !owner || !ai.data?.config.readOnlyTools || run.isPending
              }
              onClick={() =>
                run.mutate(
                  { name, peerId: owner },
                  { onSuccess: (data) => setResult(data) },
                )
              }
            >
              {run.isPending ? <Busy /> : "执行检查"}
            </Button>
          </div>
        ))}
        {result !== undefined && (
          <pre className="tool-result" aria-label="工具实际结果">
            {JSON.stringify(result, null, 2)}
          </pre>
        )}
        <p className="quiet-note">
          未接入任意命令、文件读取、自动插件安装、RAG 或
          MCP。模型不能改变工具目标会话。
        </p>
      </section>
      <section className="drafts-section">
        <div className="section-title">
          <h2>主动外发草稿</h2>
          <Badge variant="outline">管理员确认后才发送</Badge>
        </div>
        <div className="draft-composer">
          <label htmlFor="draft-instruction">草稿要求</label>
          <Textarea
            id="draft-instruction"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="说明想发给授权大号的内容、语气和目的…"
            rows={3}
            maxLength={4000}
          />
          <div>
            <span>
              发送目标：<code>{owner || "尚未授权"}</code>
            </span>
            <Button
              disabled={!owner || !instruction.trim() || generate.isPending}
              onClick={() =>
                generate.mutate(
                  { peerId: owner, instruction },
                  { onSuccess: () => setInstruction("") },
                )
              }
            >
              {generate.isPending ? <Busy>生成中…</Busy> : "用模型生成草稿"}
            </Button>
          </div>
        </div>
        <div className="draft-list">
          {drafts.data
            ?.slice()
            .reverse()
            .map((d) => (
              <article key={d.id}>
                <div className="section-title">
                  <div>
                    <strong>{d.peerId}</strong>
                    <small>{localTime(d.time)}</small>
                  </div>
                  <Badge variant="outline">
                    {
                      {
                        draft: "待审核",
                        sending: "发送中",
                        sent: "已确认发送",
                        unknown: "结果不明 · 禁止重发",
                        failed: "发送失败",
                      }[d.state]
                    }
                  </Badge>
                </div>
                <p>{d.text}</p>
                {d.state === "draft" && (
                  <Confirm
                    label="审核并确认发送"
                    title="向此授权私聊发送这条消息？"
                    disabled={send.isPending}
                    action={() =>
                      send.mutate({ id: d.id, confirmation: "SEND" })
                    }
                  >
                    <p>
                      目标：<code>{d.peerId}</code>
                    </p>
                    <div className="draft-confirm-text">{d.text}</div>
                    <p>这是一次真实微信外发。结果不明时不会自动重试。</p>
                  </Confirm>
                )}
                {d.result !== undefined && (
                  <details className="result-details">
                    <summary>发送结果</summary>
                    <pre>{JSON.stringify(d.result, null, 2)}</pre>
                  </details>
                )}
              </article>
            ))}
          {!drafts.data?.length && (
            <Empty>还没有草稿。生成草稿不会发送微信消息。</Empty>
          )}
        </div>
      </section>
    </>
  );
}

export function Settings() {
  const status = useResource<Runtime>("status", true),
    config = useResource<Record<string, unknown>>("config"),
    runtime = useAction("runtime", "运行状态已更新"),
    shutdown = useAction("shutdown", "Wechat Agent正在退出"),
    save = useAction("config", "OneBot 配置已保存");
  const [network, setNetwork] = useState(""),
    [error, setError] = useState("");
  useEffect(() => {
    if (config.data) setNetwork(JSON.stringify(config.data, null, 2));
  }, [config.data]);
  return (
    <>
      <Heading
        title="OneBot 连接"
      />
      <ErrorNotice error={status.error || config.error} />
      <section className="settings-form">
        <div className="form-section">
          <h2>本机服务</h2>
          <dl className="detail-list">
            <div>
              <dt>管理地址</dt>
              <dd>
                {status.data?.network.host}:{status.data?.network.port}
              </dd>
            </div>
            <div>
              <dt>启动时间</dt>
              <dd>{localTime(status.data?.startedAt)}</dd>
            </div>
          </dl>
          <div className="flex flex-wrap gap-3 mt-6">
            <Button
              variant="outline"
              disabled={runtime.isPending}
              onClick={() => runtime.mutate({ action: "start" })}
            >
              <Plug size={16} />
              启动微信连接
            </Button>
            <Confirm
              label="停止微信连接"
              title="停止微信连接？"
              disabled={runtime.isPending}
              action={() => runtime.mutate({ action: "stop" })}
            >
              <p>
                自动回复、当前登录流程和消息同步会停止，工作台仍可使用。
              </p>
            </Confirm>
            <Confirm
              label="退出Wechat Agent"
              title="退出Wechat Agent？"
              danger
              disabled={shutdown.isPending}
              action={() => shutdown.mutate({})}
            >
              <p>桌面版会正常退出；再次使用时双击Wechat Agent。Web 模式需重新启动本机服务。</p>
            </Confirm>
          </div>
          <details className="advanced-panel">
            <summary>OneBot 连接配置</summary>
            <p>
              修改后端、存储路径或底层时序后，需要重启应用。
            </p>
            <label htmlFor="network-json">
              配置 JSON（含本机访问令牌，勿外传）
            </label>
            <Textarea
              id="network-json"
              value={network}
              onChange={(e) => setNetwork(e.target.value)}
              rows={12}
              spellCheck={false}
            />
            <ErrorNotice error={error ? new Error(error) : null} />
            <Button
              variant="outline"
              disabled={save.isPending}
              onClick={() => {
                setError("");
                try {
                  const payload = JSON.parse(network);
                  save.mutate(payload);
                } catch {
                  setError("JSON 格式不正确");
                }
              }}
            >
              保存 OneBot 配置
            </Button>
          </details>
        </div>
      </section>
    </>
  );
}
