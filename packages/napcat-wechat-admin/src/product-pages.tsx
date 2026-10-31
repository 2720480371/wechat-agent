import {
  useEffect,
  useState,
  useId,
  useRef,
  Children,
  isValidElement,
  cloneElement,
  type ReactElement,
  type ReactNode,
  type FormEvent,
} from "react";
import { Link } from "@tanstack/react-router";
import { ReceivedImages } from "@/product-media";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Plus,
  ArrowUpRight,
  Copy,
  Check,
  Search,
  FileText,
  Bot as BotIcon,
  Pause,
  Play,
  Settings2,
  CircleStop,
  ArrowLeft,
  Image as ImageIcon,
  Eye,
  EyeOff,
  LoaderCircle,
  Download,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Heading, ErrorNotice, Empty, Busy, Confirm } from "@/pages";
import {
  useResource,
  useAction,
  api,
  localTime,
  type AiData,
  type Runtime,
  type PublicAi,
} from "@/lib/api";
import type {
  Provider,
  Persona,
  Bot,
  Knowledge,
  ProductStore,
  Settings,
  Source,
  ReplyRecord,
  TaskRecord,
} from "@napcat-wechat/core";

type PublicProvider = Omit<Provider, "apiKey"> & {
  apiKeyConfigured: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
};
type Product = ReturnType<ProductStore["public"]> & {
  modules: Record<string, { state: string; reason: string }>;
  runtime: {
    pending: number;
    contexts: number;
    completed: number;
    failed: number;
    lastError?: string;
  };
};
const purposeNames = {
  chat: "对话",
  vision: "视觉",
  embedding: "Embedding",
  rerank: "Rerank",
};
const providerProtocols: Record<Provider["kind"], { name: string; baseUrl: string }> = {
  openai: { name: "OpenAI 兼容 · Chat Completions", baseUrl: "https://api.openai.com/v1" },
  responses: { name: "OpenAI 原生 · Responses", baseUrl: "https://api.openai.com/v1" },
  anthropic: { name: "Claude · Messages", baseUrl: "https://api.anthropic.com" },
  gemini: { name: "Gemini 原生", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
};
const statusNames: Record<string, string> = {
  off: "已关闭",
  unconfigured: "未配置",
  unavailable: "不可用",
  running: "运行中",
  parsing: "解析中",
  indexing: "索引中",
  ready: "可检索",
  error: "异常",
  rebuild: "待重建",
  generating: "生成中",
  complete: "已完成",
  failed: "失败",
  cancelled: "已取消",
  acknowledged: "服务端确认",
  not_attempted: "未投递",
  sending: "投递中",
  partial: "部分投递",
  unknown: "结果不明",
  simulated: "模拟 · 未外发",
  succeeded: "执行成功",
  missed: "错过未补发",
  interrupted: "执行中断",
  stale: "资料已过期",
  freshness_unknown: "资料时间未知",
};
export function State({ value }: { value: string }) {
  return (
    <Badge
      variant={
        ["failed", "error", "unknown", "rebuild"].includes(value)
          ? "destructive"
          : ["running", "ready", "acknowledged", "complete"].includes(value)
            ? "default"
            : "outline"
      }
    >
      {statusNames[value] || value}
    </Badge>
  );
}
export function Field({
  label,
  children,
  hint,
  wide,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  wide?: boolean;
}) {
  const id = useId();
  let associated = false;
  const controls = Children.map(children, (child) => {
    if (
      !associated &&
      isValidElement(child) &&
      (child.type === Input ||
        child.type === Textarea ||
        child.type === Pick ||
        ["input", "select", "textarea"].includes(String(child.type)))
    ) {
      associated = true;
      return cloneElement(
        child as ReactElement<{ id?: string; "aria-describedby"?: string }>,
        { id, ...(hint ? { "aria-describedby": id + "-hint" } : {}) },
      );
    }
    return child;
  });
  return (
    <div className={"product-field" + (wide ? " field-wide" : "")}>
      {associated ? <label htmlFor={id}>{label}</label> : <span>{label}</span>}
      {controls}
      {hint && <small id={id + "-hint"}>{hint}</small>}
    </div>
  );
}
function Pick({
  value,
  onChange,
  options,
  empty = "请选择",
  required = false,
  label,
  id,
  ...rest
}: {
  value: string;
  onChange: (v: string) => void;
  options: { id: string; name: string }[];
  empty?: string;
  required?: boolean;
  label?: string;
  id?: string;
}) {
  return (
    <select
      id={id}
      className="native-select"
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      required={required}
      {...rest}
    >
      <option value="">{empty}</option>
      {options.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}
export function Toggle({
  label,
  checked,
  onChange,
  hint,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <div className="product-toggle">
      <div>
        <strong>{label}</strong>
        {hint && <p>{hint}</p>}
      </div>
      <Switch
        aria-label={label}
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
      />
    </div>
  );
}
function EditorActions({
  pending,
  onCancel,
  children,
}: {
  pending: boolean;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="editor-actions">
      <Button type="submit" disabled={pending}>
        {pending ? <Busy>保存中</Busy> : "保存配置"}
      </Button>
      <Button type="button" variant="outline" onClick={onCancel}>
        取消
      </Button>
      {children}
    </div>
  );
}
function SourceList({ sources }: { sources: Source[] }) {
  return (
    <div className="source-list">
      {sources.map((s, i) => (
        <article key={`${s.chunkId || s.url}-${i}`}>
          <strong>
            {s.url ? (
              <a href={s.url} target="_blank" rel="noreferrer">
                {s.title}
                <ArrowUpRight size={13} />
              </a>
            ) : (
              s.title
            )}
          </strong>
          <small>
            {s.publishedAt ? `资料发布时间 ${s.publishedAt} · ` : ""}本次检索{" "}
            {localTime(s.retrievedAt)}
            {s.score !== undefined ? ` · 相关度 ${s.score.toFixed(3)}` : ""}
          </small>
          <p>{s.text}</p>
        </article>
      ))}
    </div>
  );
}
function LoadProduct({
  children,
  poll = false,
}: {
  children: (p: Product) => ReactNode;
  poll?: boolean;
}) {
  const q = useResource<Product>("product", poll);
  return (
    <>
      <ErrorNotice error={q.error} />
      {q.data ? (
        children(q.data)
      ) : q.isPending ? (
        <Busy>正在读取配置…</Busy>
      ) : null}
    </>
  );
}

export function ProvidersPage() {
  const [draft, setDraft] = useState<PublicProvider | null>(null),
    save = useAction<PublicProvider>("product/providers", "模型配置已保存"),
    remove = useAction("product/delete", "模型已删除"),
    test = useAction<{ detail: string }>(
      "product/providers/test",
      "连接检查完成",
    );
  const [catalog, setCatalog] = useState<{ models: { id: string; name: string }[]; truncated: boolean } | null>(null);
  const [fetching, setFetching] = useState(false), [modelError, setModelError] = useState<Error | null>(null);
  const [modelSearch, setModelSearch] = useState(""), [catalogOpen, setCatalogOpen] = useState(false);
  const [showKey, setShowKey] = useState(false), [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<{ ok: boolean; detail: string } | null>(null);
  const [draftSaved, setDraftSaved] = useState(false);
  const discoveryRequest = useRef<AbortController | null>(null), previewRequest = useRef<AbortController | null>(null);
  const modelInputId = useId(), keyInputId = useId();
  useEffect(() => () => { discoveryRequest.current?.abort(); previewRequest.current?.abort(); }, []);
  const resetRequests = (connection = true) => {
    previewRequest.current?.abort(); setChecking(false); setPreview(null); save.reset();
    if (connection) {
      discoveryRequest.current?.abort(); setFetching(false); setCatalog(null); setModelError(null); setModelSearch(""); setCatalogOpen(false);
    }
  };
  const edit = (value: PublicProvider | null) => {
    if (value) toast.dismiss("product/providers");
    resetRequests(); setShowKey(false); setDraftSaved(!!value?.id); setDraft(value);
  };
  const newProvider = () =>
    edit({
      id: "",
      name: "",
      kind: "openai",
      enabled: true,
      baseUrl: "https://api.openai.com/v1",
      model: "",
      apiKeyConfigured: false,
      apiKey: "",
      purposes: ["chat"],
      stream: false,
      vision: false,
      tools: false,
      temperature: 0.7,
      maxTokens: 1024,
      timeoutMs: 60000,
    });
  const update = (patch: Partial<PublicProvider>) => {
    setDraftSaved(false);
    resetRequests(["kind", "baseUrl", "apiKey", "clearApiKey"].some(key => key in patch));
    setDraft((d) => (d ? { ...d, ...patch } : d));
  };
  const requestBody = () => ({ ...draft, id: draft?.id || undefined, name: draft?.name.trim() || draft?.model.trim() });
  const fetchModels = async () => {
    const request = new AbortController(); discoveryRequest.current?.abort(); discoveryRequest.current = request;
    setFetching(true); setModelError(null); setCatalog(null); setModelSearch("");
    try {
      const result = await api<NonNullable<typeof catalog>>("product/providers/models", requestBody(), request.signal);
      if (!request.signal.aborted) { setCatalog(result); setCatalogOpen(true); }
    } catch (e) { if (!request.signal.aborted) setModelError(e as Error); }
    finally { if (!request.signal.aborted) setFetching(false); }
  };
  const checkDraft = async () => {
    const request = new AbortController(); previewRequest.current?.abort(); previewRequest.current = request;
    setChecking(true); setPreview(null);
    try {
      const result = await api<{ detail: string }>("product/providers/preview", { ...requestBody(), stream: draft?.stream }, request.signal);
      if (!request.signal.aborted) setPreview({ ok: true, detail: result.detail });
    } catch (e) { if (!request.signal.aborted) setPreview({ ok: false, detail: (e as Error).message }); }
    finally { if (!request.signal.aborted) setChecking(false); }
  };
  return (
    <>
      <Heading
        title="模型提供商"
        action={
          <Button onClick={newProvider} disabled={save.isPending}>
            <Plus size={16} />
            添加模型
          </Button>
        }
      />
      <LoadProduct>
        {(p) => (
          <div className={"workbench provider-workbench " + (draft ? "has-editor " : "") + (draft && !p.providers.length ? "provider-first-use" : "")}>
            <div className="object-list">
              {p.providers.map((model) => (
                <article
                  key={model.id}
                  className={
                    "object-row " + (draft?.id === model.id ? "selected" : "")
                  }
                >
                  <button
                    className="object-main"
                    disabled={save.isPending}
                    onClick={() => edit({ ...model, apiKey: "" })}
                  >
                    <div>
                      <strong>{model.name}</strong>
                      <Badge variant="outline">
                        {model.enabled ? "已启用" : "已停用"}
                      </Badge>
                    </div>
                    {model.name !== model.model && <p className="mono">{model.model}</p>}
                    <small>
                      {model.purposes.map((x) => purposeNames[x]).join(" · ")} ·{" "}
                      {providerProtocols[model.kind].name}
                    </small>
                    {p.checks[model.id] && (
                      <span
                        className={
                          p.checks[model.id].ok ? "check-line" : "error-text"
                        }
                      >
                        {p.checks[model.id].ok ? <Check size={13} /> : null}
                        {p.checks[model.id].detail}
                      </span>
                    )}
                  </button>
                  <div className="row-actions">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={test.isPending}
                      onClick={() => test.mutate({ id: model.id })}
                    >
                      {test.isPending && (test.variables as { id?: string })?.id === model.id ? "正在检查…" : "检查连接"}
                    </Button>
                    <Confirm
                      label="删除"
                      title={`删除「${model.name}」？`}
                      danger
                      quiet
                      action={() => {
                        remove.mutate({
                          collection: "providers",
                          id: model.id,
                        });
                        if (draft?.id === model.id) edit(null);
                      }}
                    >
                      被机器人或知识库使用的模型不能直接删除。停用模型会保留密钥和绑定，但不再接受新调用。
                    </Confirm>
                  </div>
                </article>
              ))}
              {!p.providers.length && (
                <Empty>
                  尚未添加模型
                </Empty>
              )}
            </div>
            {draft && (
              <form
                className="editor-panel"
                onSubmit={(e) => {
                  e.preventDefault();
                  save.mutate(
                    requestBody(),
                    { onSuccess: () => edit(null) },
                  );
                }}
              >
                <div className="editor-heading">
                  <h2>{draft.id ? "编辑模型" : "添加模型"}</h2>
                </div>
                <fieldset className="provider-fields" disabled={save.isPending}>
                <div className="editor-grid">
                  <Field label="显示名称">
                    <Input
                      maxLength={100}
                      placeholder="可选，默认使用模型 ID"
                      value={draft.name}
                      onChange={(e) => update({ name: e.target.value })}
                    />
                  </Field>
                  <Field label="协议">
                    <select
                      className="native-select"
                      value={draft.kind}
                      onChange={(e) => {
                        const kind = e.target.value as Provider["kind"];
                        update({
                          kind,
                          baseUrl:
                            Object.values(providerProtocols).some(p => p.baseUrl === draft.baseUrl.trim().replace(/\/+$/, ""))
                              ? providerProtocols[kind].baseUrl : draft.baseUrl,
                          purposes: kind !== "openai" && draft.purposes.some(p => p === "embedding" || p === "rerank") ? ["chat"] : draft.purposes,
                        });
                      }}
                    >
                      {Object.entries(providerProtocols).map(([kind, p]) => <option key={kind} value={kind}>{p.name}</option>)}
                    </select>
                  </Field>
                  <Field label="请求地址" wide>
                    <Input
                      type="url"
                      required
                      value={draft.baseUrl}
                      spellCheck={false}
                      onChange={(e) => update({ baseUrl: e.target.value })}
                    />
                  </Field>
                  <div className="product-field field-wide">
                    <label htmlFor={keyInputId}>API Key</label>
                    <div className="provider-key-control">
                    <Input
                      id={keyInputId}
                      aria-label="API Key"
                      type={showKey ? "text" : "password"}
                      autoComplete="new-password"
                      spellCheck={false}
                      disabled={draft.clearApiKey}
                      value={draft.apiKey || ""}
                      onChange={(e) => update({ apiKey: e.target.value })}
                      placeholder={
                        draft.apiKeyConfigured
                          ? "已配置，输入可替换"
                          : "填写服务密钥"
                      }
                    />
                    <Button type="button" variant="ghost" size="icon" aria-label={showKey ? "隐藏密钥" : "显示密钥"} aria-pressed={showKey} onClick={() => setShowKey(!showKey)}>{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</Button>
                    </div>
                  </div>
                  <div className="product-field field-wide provider-model-picker">
                    <label htmlFor={modelInputId}>模型</label>
                    <div className="provider-model-control">
                    <Input
                      id={modelInputId}
                      aria-label="模型 ID"
                      required
                      maxLength={256}
                      placeholder="输入模型 ID 或从列表选择"
                      spellCheck={false}
                      value={draft.model}
                      onChange={(e) => update({ model: e.target.value })}
                    />
                    <Button type="button" variant="outline" disabled={fetching || !draft.baseUrl.trim()} onClick={() => void fetchModels()}>
                      {fetching ? <LoaderCircle size={15} className="animate-spin" /> : <Download size={15} />}
                      {fetching ? "获取中…" : "获取模型"}
                    </Button>
                    </div>
                    <ErrorNotice error={modelError} />
                    {catalog && (!catalog.models.length ? <p role="status">服务未返回可用模型，可手动填写模型 ID。</p> : (
                      <details className="model-catalog" open={catalogOpen} onToggle={e => setCatalogOpen(e.currentTarget.open)}>
                        <summary>选择模型 <span>{catalog.models.length}{catalog.truncated ? "+" : ""}</span></summary>
                        <Input type="search" aria-label="搜索模型" placeholder="搜索模型" value={modelSearch} onChange={e => setModelSearch(e.target.value)} />
                        <div className="model-catalog-options" aria-label="可用模型">
                          {catalog.models.filter(m => (m.id + " " + m.name).toLowerCase().includes(modelSearch.toLowerCase())).slice(0, 100).map(m => (
                            <button type="button" key={m.id} className={m.id === draft.model ? "selected" : ""} onClick={() => { update({ model: m.id }); setCatalogOpen(false); document.getElementById(modelInputId)?.focus(); }}>
                              <span>{m.name}{m.name !== m.id && <small>{m.id}</small>}</span>{m.id === draft.model && <Check size={15} />}
                            </button>
                          ))}
                          {!catalog.models.some(m => (m.id + " " + m.name).toLowerCase().includes(modelSearch.toLowerCase())) && <p role="status">没有匹配的模型</p>}
                        </div>
                        {catalog.models.filter(m => (m.id + " " + m.name).toLowerCase().includes(modelSearch.toLowerCase())).length > 100 && <p>仅显示前 100 项，请搜索缩小范围。</p>}
                      </details>
                    ))}
                  </div>
                  <Field label="用途" wide>
                    <div className="choice-row">
                      {(
                        Object.entries(purposeNames) as [
                          Provider["purposes"][number],
                          string,
                        ][]
                      )
                        .filter(
                          ([key]) =>
                            draft.kind === "openai" ||
                            ["chat", "vision"].includes(key),
                        )
                        .map(([key, label]) => (
                          <label key={key}>
                            <input
                              type="checkbox"
                              checked={draft.purposes.includes(key)}
                              onChange={(e) =>
                                update({
                                  purposes: e.target.checked
                                    ? key === "embedding" || key === "rerank"
                                      ? [key]
                                      : [
                                          ...draft.purposes.filter(
                                            (x) =>
                                              x !== "embedding" &&
                                              x !== "rerank",
                                          ),
                                          key,
                                        ]
                                    : draft.purposes.filter((x) => x !== key),
                                  ...(key === "vision" ? { vision: e.target.checked } : {}),
                                })
                              }
                            />
                            {label}
                          </label>
                        ))}
                    </div>
                  </Field>
                </div>
                {draft.purposes.some((x) => x === "chat" || x === "vision") && (
                  <>
                    <Toggle
                      label="流式生成"
                      checked={draft.stream}
                      onChange={(value) => update({ stream: value })}
                    />
                    <Toggle
                      label="工具调用"
                      checked={draft.tools}
                      onChange={(value) => update({ tools: value })}
                    />
                    <details className="advanced-panel">
                      <summary>调用参数</summary>
                      <div className="editor-grid">
                        <Field label="最大输出 Token">
                          <Input
                            type="number"
                            min={64}
                            max={393216}
                            value={draft.maxTokens}
                            onChange={(e) =>
                              update({ maxTokens: +e.target.value })
                            }
                          />
                        </Field>
                        {(draft.kind === "openai" || draft.kind === "gemini") && (
                          <Field label="温度">
                            <Input
                              type="number"
                              min={0}
                              max={2}
                              step={0.1}
                              value={draft.temperature}
                              onChange={(e) =>
                                update({ temperature: +e.target.value })
                              }
                            />
                          </Field>
                        )}
                        <Field label="超时（秒）">
                          <Input
                            type="number"
                            min={1}
                            max={300}
                            value={draft.timeoutMs / 1000}
                            onChange={(e) =>
                              update({ timeoutMs: +e.target.value * 1000 })
                            }
                          />
                        </Field>
                      </div>
                    </details>
                  </>
                )}
                <Toggle
                  label="启用此模型"
                  checked={draft.enabled}
                  onChange={(value) => update({ enabled: value })}
                />
                {draft.apiKeyConfigured && (
                  <label className="choice-row">
                    <input
                      type="checkbox"
                      checked={draft.clearApiKey || false}
                      onChange={(e) =>
                        update({ clearApiKey: e.target.checked })
                      }
                    />
                    清除已保存密钥
                  </label>
                )}
                <div className="provider-preview" aria-live="polite">
                  {preview && <p className={preview.ok ? "check-line" : "error-text"} role={preview.ok ? "status" : "alert"}>{preview.ok && <Check size={15} />}{preview.detail}</p>}
                </div>
                <ErrorNotice error={save.error} />
                <div className="editor-actions">
                  <Button type="submit" disabled={save.isPending}>{save.isPending ? "保存中…" : "保存模型"}</Button>
                  <Button type="button" variant="outline" title="发送一条测试请求，可能产生模型费用；不会保存配置或发送微信" disabled={checking || !draft.baseUrl.trim() || !draft.model.trim()} onClick={() => void checkDraft()}>{checking && <LoaderCircle size={15} className="animate-spin" />}{checking ? "检查中…" : "检查当前配置"}</Button>
                  <Button type="button" variant="ghost" onClick={() => edit(null)}>取消</Button>
                </div>
                {draftSaved && draft.stream && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={test.isPending}
                    onClick={() => test.mutate({ id: draft.id, stream: true })}
                  >
                    检查已保存的流式配置
                  </Button>
                )}
                {draftSaved && draft.purposes.some(x => x === "chat" || x === "vision") && (
                  <div className="capability-checks">
                    {draft.purposes.includes("vision") && <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={test.isPending}
                      onClick={() =>
                        test.mutate({ id: draft.id, capability: "vision" })
                      }
                    >
                      检查已保存的视觉能力
                    </Button>
                    </>}
                    {draft.tools && <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={test.isPending}
                      onClick={() =>
                        test.mutate({
                          id: draft.id,
                          capability: "tools",
                          stream: draft.stream,
                        })
                      }
                    >
                      检查已保存的工具能力
                    </Button>
                    </>}
                  </div>
                )}
                </fieldset>
              </form>
            )}
          </div>
        )}
      </LoadProduct>
    </>
  );
}

export function PersonasPage() {
  const [draft, setDraft] = useState<Persona | null>(null),
    [preview, setPreview] = useState(""),
    [providerId, setProvider] = useState(""),
    save = useAction(
      "product/personas",
      "人格已保存；后续回复使用新配置，旧上下文已重置",
    ),
    copy = useAction("product/personas/copy", "人格已复制"),
    remove = useAction("product/delete", "人格已删除"),
    test = useAction<{ text: string }>(
      "product/personas/preview",
      "人格预览完成，未发送微信",
    );
  const update = (patch: Partial<Persona>) =>
    setDraft((d) => (d ? { ...d, ...patch } : d));
  return (
    <>
      <Heading
        title="人格"
        action={
          <Button
            onClick={() =>
              setDraft({ id: "", name: "", prompt: "", style: "natural" })
            }
          >
            <Plus size={16} />
            新建人格
          </Button>
        }
      />
      <LoadProduct>
        {(p) => (
          <div className={"workbench " + (draft ? "has-editor" : "")}>
            <div className="object-list">
              {p.personas.map((item) => (
                <article
                  className={
                    "object-row " + (draft?.id === item.id ? "selected" : "")
                  }
                  key={item.id}
                >
                  <button
                    className="object-main"
                    onClick={() => {
                      setDraft({ ...item });
                      test.reset();
                    }}
                  >
                    <strong>{item.name}</strong>
                    <p className="line-clamp-3">{item.prompt}</p>
                    <small>
                      {p.bots
                        .filter((b) => b.personaId === item.id)
                        .map((b) => b.name)
                        .join("、") || "尚未绑定机器人"}
                    </small>
                  </button>
                  <div className="row-actions">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={copy.isPending}
                      onClick={() => copy.mutate({ id: item.id })}
                    >
                      <Copy size={14} />
                      复制
                    </Button>
                    <Confirm
                      label="删除"
                      title={`删除人格「${item.name}」？`}
                      danger
                      quiet
                      action={() =>
                        remove.mutate({ collection: "personas", id: item.id })
                      }
                    >
                      仍被机器人或会话引用时会拒绝删除，请先变更绑定。
                    </Confirm>
                  </div>
                </article>
              ))}
            </div>
            {draft && (
              <form
                className="editor-panel"
                onSubmit={(e) => {
                  e.preventDefault();
                  save.mutate(
                    { ...draft, id: draft.id || undefined },
                    { onSuccess: () => setDraft(null) },
                  );
                }}
              >
                <div className="editor-heading">
                  <h2>{draft.id ? "编辑人格" : "新建人格"}</h2>
                </div>
                <Field label="名称">
                  <Input
                    required
                    maxLength={100}
                    value={draft.name}
                    onChange={(e) => update({ name: e.target.value })}
                  />
                </Field>
                <Field
                  label="系统提示词"
                  hint="保存后取消未完成回复并重置相关上下文；下一条消息生效。资料和网页不能修改系统规则。"
                >
                  <Textarea
                    required
                    rows={12}
                    maxLength={16000}
                    value={draft.prompt}
                    onChange={(e) => update({ prompt: e.target.value })}
                  />
                </Field>
                <Field label="回复风格">
                  <select
                    className="native-select"
                    value={draft.style}
                    onChange={(e) =>
                      update({ style: e.target.value as Persona["style"] })
                    }
                  >
                    <option value="natural">自然</option>
                    <option value="concise">简明</option>
                    <option value="detailed">详细</option>
                  </select>
                </Field>
                <ErrorNotice error={save.error} />
                <EditorActions
                  pending={save.isPending}
                  onCancel={() => setDraft(null)}
                />
                {draft.id && (
                  <details className="advanced-panel">
                    <summary>验证已保存的人格</summary>
                    <Field label="预览模型">
                      <Pick
                        value={providerId}
                        onChange={setProvider}
                        options={p.providers.filter(
                          (m) => m.enabled && m.purposes.includes("chat"),
                        )}
                      />
                    </Field>
                    <Field label="预览问题">
                      <Input
                        value={preview}
                        onChange={(e) => setPreview(e.target.value)}
                        placeholder="不会发送到微信"
                      />
                    </Field>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={test.isPending || !providerId || !preview}
                      onClick={() =>
                        test.mutate({
                          id: draft.id,
                          providerId,
                          input: preview,
                        })
                      }
                    >
                      {test.isPending ? <Busy /> : "生成预览"}
                    </Button>
                    {test.data && (
                      <p className="preview-answer">{test.data.text}</p>
                    )}
                    <ErrorNotice error={test.error} />
                  </details>
                )}
              </form>
            )}
          </div>
        )}
      </LoadProduct>
    </>
  );
}

const newBot = (accountId: string, p: Product): Bot => ({
  id: "",
  name: "",
  accountId,
  enabled: false,
  providerId: p.providers.find((m) => m.purposes.includes("chat"))?.id || "",
  personaId: p.personas[0]?.id || "",
  visionProviderId: "",
  knowledgeIds: [],
  knowledge: true,
  vision: false,
  network: "off",
  createTasks: false,
  deliverTasks: false,
  groupTasks: false,
  agent: true,
  vault: false,
  output: {
    mode: "complete",
    segmentBytes: 1500,
    maxSegments: 16,
    intervalMs: 1000,
    firstFlushChars: 220,
    mergeWindowMs: 400,
  },
});
export function BotsPage() {
  const status = useResource<Runtime>("status"),
    [draft, setDraft] = useState<Bot | null>(null),
    save = useAction("product/bots", "机器人配置已生效"),
    remove = useAction("product/delete", "机器人已删除"),
    settings = useAction("product/settings", "默认机器人已更新");
  const update = (patch: Partial<Bot>) =>
    setDraft((d) => (d ? { ...d, ...patch } : d));
  const account = status.data?.diagnostics?.account?.id || "";
  return (
    <>
      <LoadProduct>
        {(p) => (
          <>
            <Heading
              title="机器人"
              action={
                <Button onClick={() => setDraft(newBot(account, p))}>
                  <Plus size={16} />
                  创建机器人
                </Button>
              }
            />
            <div className={"workbench " + (draft ? "has-editor" : "")}>
              <div className="object-list">
                {p.bots.map((b) => (
                  <article
                    className={
                      "object-row " + (draft?.id === b.id ? "selected" : "")
                    }
                    key={b.id}
                  >
                    <button
                      className="object-main"
                      onClick={() => setDraft(structuredClone(b))}
                    >
                      <div>
                        <strong>{b.name}</strong>
                        <Badge variant={b.enabled ? "default" : "outline"}>
                          {b.enabled ? "已启用" : "已停用"}
                        </Badge>
                        {p.settings.defaultBotId === b.id && (
                          <small>默认</small>
                        )}
                      </div>
                      <p>
                        {p.personas.find((x) => x.id === b.personaId)?.name ||
                          "人格失效"}
                        <span className="list-separator">/</span>
                        {p.providers.find((x) => x.id === b.providerId)
                          ?.model || "模型失效"}
                      </p>
                      <small>
                        {b.output.mode === "stream" ? "流式分段" : "完整生成"} ·{" "}
                        {b.knowledgeIds.length} 个知识库 · 联网
                        {b.network === "off"
                          ? "关闭"
                          : b.network === "auto"
                            ? "自动"
                            : "强制"}
                      </small>
                    </button>
                    <div className="row-actions">
                      <Button variant="outline" size="sm" asChild>
                        <Link to="/admin/sessions">
                          绑定会话
                          <ArrowUpRight size={13} />
                        </Link>
                      </Button>
                      {p.settings.defaultBotId !== b.id && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={settings.isPending}
                          onClick={() =>
                            settings.mutate({ defaultBotId: b.id })
                          }
                        >
                          设为默认
                        </Button>
                      )}
                      <Confirm
                        label="删除"
                        title={`删除机器人「${b.name}」？`}
                        danger
                        quiet
                        action={() =>
                          remove.mutate({ collection: "bots", id: b.id })
                        }
                      >
                        删除前须解除默认、会话和任务绑定。停用机器人不会断开微信连接。
                      </Confirm>
                    </div>
                  </article>
                ))}
                {!p.bots.length && (
                  <Empty>
                    <BotIcon size={28} />
                    先添加对话模型，再创建机器人并选择允许接管的会话。
                    <Button onClick={() => setDraft(newBot(account, p))}>
                      创建机器人
                    </Button>
                  </Empty>
                )}
                {p.bots.length > 0 && !draft && (
                  <section className="next-step-panel">
                    <h2>让助手按需行动</h2>
                    <div className="capability-path">
                      {[
                        [
                          "network",
                          "联网核实",
                          "Exa 已配置，在机器人中选择「自动」即可按需检索。",
                        ],
                        [
                          "vision",
                          "图片理解",
                          "先检查视觉模型，再在机器人中启用。",
                        ],
                        [
                          "vault",
                          "本地资料",
                          "选择只读快照，默认只对管理员开放。",
                        ],
                      ].map(([key, title, detail]) => (
                        <div key={key}>
                          <span>
                            <State value={p.modules[key]?.state || "off"} />
                          </span>
                          <div>
                            <strong>{title}</strong>
                            <p>{detail}</p>
                          </div>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setDraft(structuredClone(p.bots[0]))}
                          >
                            配置
                            <ArrowUpRight size={14} />
                          </Button>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </div>
              {draft && (
                <form
                  className="editor-panel"
                  onSubmit={(e) => {
                    e.preventDefault();
                    save.mutate(
                      {
                        ...draft,
                        accountId: draft.accountId || account,
                        id: draft.id || undefined,
                      },
                      { onSuccess: () => setDraft(null) },
                    );
                  }}
                >
                  <div className="editor-heading">
                    <h2>{draft.id ? "编辑机器人" : "创建机器人"}</h2>
                  </div>
                  <div className="editor-grid">
                    <Field label="名称">
                      <Input
                        required
                        value={draft.name}
                        onChange={(e) => update({ name: e.target.value })}
                      />
                    </Field>
                    <Field label="微信接入">
                      <Input
                        value={draft.accountId || account}
                        readOnly
                        placeholder="请先扫码连接微信"
                      />
                    </Field>
                    <Field label="对话模型">
                      <Pick
                        required
                        value={draft.providerId}
                        onChange={(v) => update({ providerId: v })}
                        options={p.providers.filter((m) =>
                          m.purposes.includes("chat"),
                        )}
                      />
                    </Field>
                    <Field label="人格">
                      <Pick
                        required
                        value={draft.personaId}
                        onChange={(v) => update({ personaId: v })}
                        options={p.personas}
                      />
                    </Field>
                  </div>
                  <h3 className="editor-section-title">回复与能力</h3>
                  <Toggle
                    label="Agent 工具"
                    checked={draft.agent}
                    onChange={(v) => update({ agent: v })}
                    hint="按需多步调用；关闭后不调用联网、历史、资料库或任务工具。"
                  />
                  <Field label="回复输出">
                    <select
                      className="native-select"
                      value={draft.output.mode}
                      onChange={(e) =>
                        update({
                          output: {
                            ...draft.output,
                            mode: e.target.value as "complete" | "stream",
                          },
                        })
                      }
                    >
                      <option value="complete">生成完成后发送</option>
                      <option value="stream">
                        后台实时生成 · 微信按句段发送
                      </option>
                    </select>
                  </Field>
                  <Toggle
                    label="知识库检索"
                    checked={draft.knowledge}
                    onChange={(v) => update({ knowledge: v })}
                  />
                  <div className="choice-column">
                    {p.knowledge.map((k) => (
                      <label key={k.id}>
                        <input
                          type="checkbox"
                          checked={draft.knowledgeIds.includes(k.id)}
                          onChange={(e) =>
                            update({
                              knowledgeIds: e.target.checked
                                ? [...draft.knowledgeIds, k.id]
                                : draft.knowledgeIds.filter(
                                    (id) => id !== k.id,
                                  ),
                            })
                          }
                        />
                        {k.name}
                      </label>
                    ))}
                    {!p.knowledge.length && (
                      <Link to="/admin/knowledge">
                        添加知识库
                        <ArrowUpRight size={13} />
                      </Link>
                    )}
                  </div>
                  <Field label="联网搜索策略">
                    <select
                      className="native-select"
                      value={draft.network}
                      onChange={(e) =>
                        update({ network: e.target.value as Bot["network"] })
                      }
                    >
                      <option value="off">关闭</option>
                      <option value="auto">自动 · 时效问题必须检索</option>
                      <option value="always">每次按公开问题检索</option>
                    </select>
                  </Field>
                  <p className="readiness-inline">
                    {p.settings.exa.apiKeyConfigured
                      ? "搜索服务已配置"
                      : "尚未配置搜索服务"}
                    {!p.settings.exa.apiKeyConfigured && (
                      <Link to="/admin/search">配置联网</Link>
                    )}
                  </p>
                  <Toggle
                    label="图片理解"
                    checked={draft.vision}
                    onChange={(v) => update({ vision: v })}
                  />
                  {draft.vision && (
                    <Field label="视觉模型">
                      <Pick
                        required
                        value={draft.visionProviderId || draft.providerId}
                        onChange={(v) => update({ visionProviderId: v })}
                        options={p.providers.filter(
                          (m) => m.purposes.includes("vision") && m.vision,
                        )}
                      />
                    </Field>
                  )}
                  {draft.vision &&
                    !p.providers.some(
                      (m) => m.purposes.includes("vision") && m.vision,
                    ) && (
                      <Link className="readiness-inline" to="/admin/models">
                        添加并检查视觉模型 <ArrowUpRight size={14} />
                      </Link>
                    )}
                  <Toggle
                    label="已授权本地资料库"
                    checked={draft.vault}
                    onChange={(v) => update({ vault: v })}
                    hint="管理员需另行按会话与发送者授权。不开启整账号查询。"
                  />
                  <Toggle
                    label="允许聊天管理任务"
                    checked={draft.createTasks}
                    onChange={(v) => update({ createTasks: v })}
                    hint="本人仅能管理当前会话内本人创建的任务。创建新任务还受全局开关约束。"
                  />
                  <Toggle
                    label="允许任务自动投递"
                    checked={draft.deliverTasks}
                    onChange={(v) => update({ deliverTasks: v })}
                    hint="与聊天创建开关独立；关闭即取消待发的任务回复，不删除已有计划。"
                  />
                  {draft.deliverTasks && (
                    <Toggle
                      label="允许授权群的任务投递"
                      checked={draft.groupTasks}
                      onChange={(v) => update({ groupTasks: v })}
                      hint="仅限会话管理中已明确授权并绑定此机器人的群，不向其他群发送。"
                    />
                  )}
                  <details className="advanced-panel">
                    <summary>微信分段与节奏</summary>
                    <p>
                      微信不支持原地逐字更新。分段只发送一次，发送结果不明时不自动重试。
                    </p>
                    <div className="editor-grid">
                      {(
                        [
                          ["segmentBytes", "每段最多字节", 300, 1800],
                          ["maxSegments", "最多分段数", 1, 64],
                          ["intervalMs", "发送间隔（毫秒）", 300, 10000],
                          ["firstFlushChars", "首段等待字数", 80, 2000],
                          ["mergeWindowMs", "合并补充消息（毫秒）", 0, 1500],
                        ] as const
                      ).map(([key, label, min, max]) => (
                        <Field label={label} key={key}>
                          <Input
                            type="number"
                            min={min}
                            max={max}
                            value={draft.output[key]}
                            onChange={(e) =>
                              update({
                                output: {
                                  ...draft.output,
                                  [key]: +e.target.value,
                                },
                              })
                            }
                          />
                        </Field>
                      ))}
                    </div>
                  </details>
                  <Toggle
                    label="启用机器人"
                    checked={draft.enabled}
                    onChange={(v) => update({ enabled: v })}
                  />
                  <ErrorNotice error={save.error} />
                  <EditorActions
                    pending={save.isPending}
                    onCancel={() => setDraft(null)}
                  />
                </form>
              )}
            </div>
          </>
        )}
      </LoadProduct>
    </>
  );
}

export function ConversationsPage() {
  const ai = useResource<AiData>("ai"),
    status = useResource<Runtime>("status"),
    contacts = useResource<{ id: string; nickname: string }[]>("contacts"),
    groups = useResource<{ groups: { id: string; name: string }[] }>("groups"),
    save = useAction("ai", "会话策略已保存；后续消息按新绑定执行"),
    reset = useAction("context/reset", "此会话上下文已重置");
  const [draft, setDraft] = useState<PublicAi["conversations"][number] | null>(
      null,
    ),
    accountId = status.data?.diagnostics?.account?.id || "";
  const update = (patch: Partial<NonNullable<typeof draft>>) =>
    setDraft((d) => (d ? { ...d, ...patch } : d));
  return (
    <>
      <Heading
        title="会话接管"
        action={
          <Button
            onClick={() => setDraft({ accountId, peerId: "", mode: "active" })}
          >
            <Plus size={16} />
            授权会话
          </Button>
        }
      />
      <ErrorNotice error={ai.error || status.error} />
      <LoadProduct>
        {(p) => (
          <>
            <div className="policy-bar">
              <Toggle
                label="私聊自动回复"
                checked={ai.data?.config.privateMode !== "off"}
                disabled={!ai.data || save.isPending}
                onChange={(v) =>
                  save.mutate({ privateMode: v ? "all" : "off" })
                }
                hint="只处理以下逐一授权的联系人，不开放全部私聊。"
              />
              <Toggle
                label="授权群 @ 回复"
                checked={ai.data?.config.groupMention || false}
                disabled={!ai.data || save.isPending}
                onChange={(v) => save.mutate({ groupMention: v })}
                hint="只处理以下授权群中协议明确 @ 本账号的新消息。"
              />
            </div>
            <div className={"workbench " + (draft ? "has-editor" : "")}>
              <div className="object-list">
                {ai.data?.config.conversations
                  .filter((c) => c.accountId === accountId)
                  .map((c) => {
                    const bot = p.bots.find(
                        (b) => b.id === (c.botId || p.settings.defaultBotId),
                      ),
                      persona = p.personas.find(
                        (x) => x.id === (c.personaId || bot?.personaId),
                      ),
                      model = p.providers.find((x) => x.id === bot?.providerId),
                      title = c.peerId.endsWith("@chatroom")
                        ? groups.data?.groups.find((g) => g.id === c.peerId)
                            ?.name
                        : contacts.data?.find((x) => x.id === c.peerId)
                            ?.nickname;
                    return (
                      <article className="object-row" key={c.peerId}>
                        <button
                          className="object-main"
                          onClick={() => setDraft(structuredClone(c))}
                        >
                          <div>
                            <strong>{title || c.peerId}</strong>
                            <Badge
                              variant={
                                c.mode === "active" ? "default" : "outline"
                              }
                            >
                              {c.mode === "active"
                                ? "AI 接管"
                                : c.mode === "human"
                                  ? "人工接管"
                                  : "已暂停"}
                            </Badge>
                          </div>
                          <p>
                            {bot?.name || "无可用机器人"}
                            <span className="list-separator">/</span>
                            {persona?.name || "人格未绑定"}
                          </p>
                          <small>
                            {model?.model || "模型未绑定"} ·{" "}
                            {(c.knowledgeIds || bot?.knowledgeIds || [])
                              .map(
                                (id) =>
                                  p.knowledge.find((k) => k.id === id)?.name,
                              )
                              .filter(Boolean)
                              .join("、") || "无知识库"}
                          </small>
                          <small className="mono">{c.peerId}</small>
                        </button>
                        <div className="row-actions">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={save.isPending}
                            onClick={() =>
                              save.mutate({
                                conversations:
                                  ai.data!.config.conversations.map((x) =>
                                    x === c
                                      ? {
                                          ...x,
                                          mode:
                                            c.mode === "human"
                                              ? "active"
                                              : "human",
                                        }
                                      : x,
                                  ),
                              })
                            }
                          >
                            {c.mode === "human" ? "交还 AI" : "人工接管"}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={reset.isPending}
                            onClick={() => reset.mutate({ peerId: c.peerId })}
                          >
                            重置上下文
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                {!ai.data?.config.conversations.filter(
                  (c) => c.accountId === accountId,
                ).length && (
                  <Empty>
                    尚未授权任何会话。选择联系人或已观察到的群，确认绑定后才会接管。
                  </Empty>
                )}
              </div>
              {draft && (
                <form
                  className="editor-panel"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const rows = ai.data?.config.conversations || [];
                    save.mutate(
                      {
                        conversations: [
                          ...rows.filter(
                            (c) =>
                              c.accountId !== draft.accountId ||
                              c.peerId !== draft.peerId,
                          ),
                          draft,
                        ],
                      },
                      { onSuccess: () => setDraft(null) },
                    );
                  }}
                >
                  <div className="editor-heading">
                    <h2>会话授权</h2>
                  </div>
                  <Field
                    label="微信会话 ID"
                    hint="仅授权本次明确指定的联系人或群；修改为新 ID 会新增授权，不会覆盖原会话。"
                  >
                    <Input
                      required
                      list="observed-peers"
                      value={draft.peerId}
                      onChange={(e) => update({ peerId: e.target.value })}
                    />
                    <datalist id="observed-peers">
                      {contacts.data?.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.nickname}
                        </option>
                      ))}
                      {groups.data?.groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </datalist>
                  </Field>
                  <Field label="机器人">
                    <Pick
                      value={draft.botId || ""}
                      onChange={(v) => update({ botId: v || undefined })}
                      options={p.bots.filter((b) => b.accountId === accountId)}
                      empty={`沿用默认 · ${p.bots.find((b) => b.id === p.settings.defaultBotId)?.name || "尚未设置"}`}
                    />
                  </Field>
                  <Field label="处理方式">
                    <select
                      className="native-select"
                      value={draft.mode}
                      onChange={(e) =>
                        update({
                          mode: e.target.value as "active" | "paused" | "human",
                        })
                      }
                    >
                      <option value="active">AI 接管</option>
                      <option value="paused">暂停处理</option>
                      <option value="human">人工接管</option>
                    </select>
                  </Field>
                  <details className="advanced-panel">
                    <summary>会话级覆盖</summary>
                    <Field label="人格">
                      <Pick
                        value={draft.personaId || ""}
                        onChange={(v) => update({ personaId: v || undefined })}
                        options={p.personas}
                        empty="沿用机器人设置"
                      />
                    </Field>
                    <Toggle
                      label="覆盖机器人知识库"
                      checked={draft.knowledgeIds !== undefined}
                      onChange={(v) =>
                        update({ knowledgeIds: v ? [] : undefined })
                      }
                    />
                    {draft.knowledgeIds !== undefined && (
                      <div className="choice-column">
                        {p.knowledge.map((k) => (
                          <label key={k.id}>
                            <input
                              type="checkbox"
                              checked={draft.knowledgeIds!.includes(k.id)}
                              onChange={(e) =>
                                update({
                                  knowledgeIds: e.target.checked
                                    ? [...draft.knowledgeIds!, k.id]
                                    : draft.knowledgeIds!.filter(
                                        (id) => id !== k.id,
                                      ),
                                })
                              }
                            />
                            {k.name}
                          </label>
                        ))}
                        <small>未选任何资料表示本会话不绑定知识库。</small>
                      </div>
                    )}
                  </details>
                  <ErrorNotice error={save.error} />
                  <EditorActions
                    pending={save.isPending}
                    onCancel={() => setDraft(null)}
                  />
                  <Confirm
                    label="撤销此会话授权"
                    title="撤销会话授权？"
                    danger
                    quiet
                    action={() =>
                      save.mutate(
                        {
                          conversations: ai.data!.config.conversations.filter(
                            (c) =>
                              c.accountId !== draft.accountId ||
                              c.peerId !== draft.peerId,
                          ),
                        },
                        { onSuccess: () => setDraft(null) },
                      )
                    }
                  >
                    停止新回复和该会话任务投递，不删除会话记录与资料。
                  </Confirm>
                </form>
              )}
            </div>
            <p className="quiet-note">
              覆盖顺序：全局能力与紧急停止 → 机器人能力 →
              会话人格／知识库绑定。上下文按正式／测试、微信账号、机器人和会话隔离。
            </p>
          </>
        )}
      </LoadProduct>
    </>
  );
}

export function KnowledgePage() {
  const [selected, setSelected] = useState(""),
    [draft, setDraft] = useState<Knowledge | null>(null),
    [query, setQuery] = useState(""),
    [url, setUrl] = useState(""),
    [documentId, setDocument] = useState(""),
    [error, setError] = useState("");
  const save = useAction<{ id: string }>("product/knowledge", "知识库已保存"),
    remove = useAction("product/delete", "知识库已删除"),
    upload = useAction(
      "product/knowledge/upload",
      "资料已接收，正在解析和索引",
    ),
    importUrl = useAction(
      "product/knowledge/import-url",
      "网页已获取，正在索引",
    ),
    reindex = useAction("product/knowledge/reindex", "已开始重新索引"),
    removeDocument = useAction(
      "product/knowledge/delete-document",
      "资料与索引已删除",
    ),
    search = useAction<Source[]>("product/knowledge/retrieve", "检索完成");
  const doc = useResource<{
    document: { name: string };
    chunks: { id: string; text: string }[];
  }>(
    "product/knowledge/document?id=" + encodeURIComponent(documentId),
    false,
    !!documentId,
  );
  const update = (patch: Partial<Knowledge>) =>
    setDraft((d) => (d ? { ...d, ...patch } : d));
  const choose = (id: string) => {
    setSelected(id);
    setDraft(null);
    setDocument("");
    search.reset();
  };
  return (
    <>
      <Heading
        title="知识库"
        action={
          <Button
            onClick={() =>
              setDraft({
                id: "",
                name: "",
                description: "",
                embeddingId: "",
                rerankId: "",
                chunkSize: 600,
                overlap: 80,
                topK: 4,
              })
            }
          >
            <Plus size={16} />
            创建知识库
          </Button>
        }
      />
      <LoadProduct poll>
        {(p) => {
          const kb = p.knowledge.find((k) => k.id === selected);
          return (
            <div
              className={
                "knowledge-workbench " +
                (p.knowledge.length ? "" : "no-libraries")
              }
            >
              <aside className="library-list">
                {p.knowledge.map((k) => (
                  <button
                    className={selected === k.id ? "selected" : ""}
                    key={k.id}
                    onClick={() => choose(k.id)}
                  >
                    <FileText size={18} />
                    <span>
                      <strong>{k.name}</strong>
                      <small>
                        {
                          p.documents.filter(
                            (d) => d.kbId === k.id && d.status === "ready",
                          ).length
                        }{" "}
                        份可检索资料
                      </small>
                    </span>
                  </button>
                ))}
                {!p.knowledge.length && !draft && (
                  <Empty>先选择专用 Embedding 模型，再上传资料。</Empty>
                )}
              </aside>
              <div className="knowledge-detail">
                {draft ? (
                  <form
                    className="editor-panel"
                    onSubmit={(e) => {
                      e.preventDefault();
                      save.mutate(
                        { ...draft, id: draft.id || undefined },
                        {
                          onSuccess: (k) => {
                            setSelected(k.id);
                            setDraft(null);
                          },
                        },
                      );
                    }}
                  >
                    <div className="editor-heading">
                      <h2>{draft.id ? "知识库设置" : "创建知识库"}</h2>
                    </div>
                    <div className="editor-grid">
                      <Field label="名称">
                        <Input
                          required
                          value={draft.name}
                          onChange={(e) => update({ name: e.target.value })}
                        />
                      </Field>
                      <Field label="Embedding 模型">
                        <Pick
                          required
                          value={draft.embeddingId}
                          onChange={(v) => update({ embeddingId: v })}
                          options={p.providers.filter(
                            (m) =>
                              m.enabled && m.purposes.includes("embedding"),
                          )}
                        />
                      </Field>
                      <Field label="说明" wide>
                        <Textarea
                          value={draft.description}
                          onChange={(e) =>
                            update({ description: e.target.value })
                          }
                        />
                      </Field>
                      <Field label="Rerank 模型（可选）">
                        <Pick
                          value={draft.rerankId}
                          onChange={(v) => update({ rerankId: v })}
                          options={p.providers.filter(
                            (m) => m.enabled && m.purposes.includes("rerank"),
                          )}
                          empty="不使用 Rerank"
                        />
                      </Field>
                      <Field label="返回片段数">
                        <Input
                          type="number"
                          min={1}
                          max={10}
                          value={draft.topK}
                          onChange={(e) => update({ topK: +e.target.value })}
                        />
                      </Field>
                      <Field label="分块字数">
                        <Input
                          type="number"
                          min={100}
                          max={4000}
                          value={draft.chunkSize}
                          onChange={(e) =>
                            update({ chunkSize: +e.target.value })
                          }
                        />
                      </Field>
                      <Field label="重叠字数">
                        <Input
                          type="number"
                          min={0}
                          max={500}
                          value={draft.overlap}
                          onChange={(e) => update({ overlap: +e.target.value })}
                        />
                      </Field>
                    </div>
                    <p className="quiet-note">
                      更换
                      Embedding、向量维度或分块设置后，旧索引标记待重建，不会继续混用。TXT
                      / Markdown / 文本 PDF / DOCX；扫描 PDF 不会伪装解析成功。
                    </p>
                    <ErrorNotice error={save.error} />
                    <EditorActions
                      pending={save.isPending}
                      onCancel={() => setDraft(null)}
                    />
                  </form>
                ) : kb ? (
                  <>
                    <div className="section-title">
                      <div>
                        <h2>{kb.name}</h2>
                        {kb.description && (
                          <p className="quiet-note">{kb.description}</p>
                        )}
                      </div>
                      <Button
                        variant="outline"
                        onClick={() => setDraft({ ...kb })}
                      >
                        <Settings2 size={15} />
                        设置
                      </Button>
                    </div>
                    <div className="upload-zone">
                      <FileText size={24} />
                      <div>
                        <strong>添加资料</strong>
                        <p>
                          TXT、Markdown、可提取文字的 PDF、DOCX · 单份最多 10
                          MiB
                        </p>
                      </div>
                      <label
                        className={
                          "upload-button " +
                          (upload.isPending ? "disabled" : "")
                        }
                      >
                        {upload.isPending ? "上传中…" : "选择文件"}
                        <input
                          aria-label="上传知识库资料"
                          type="file"
                          accept=".txt,.md,.markdown,.csv,.json,.pdf,.docx"
                          disabled={upload.isPending || !p.settings.knowledge}
                          onChange={async (e) => {
                            const file = e.target.files?.[0];
                            e.target.value = "";
                            if (!file) return;
                            setError("");
                            if (file.size > 10 * 1024 * 1024) {
                              setError("文件超过 10 MiB，请拆分资料。");
                              return;
                            }
                            try {
                              const data = await new Promise<string>(
                                (resolve, reject) => {
                                  const reader = new FileReader();
                                  reader.onload = () =>
                                    resolve(
                                      String(reader.result).split(",")[1],
                                    );
                                  reader.onerror = reject;
                                  reader.readAsDataURL(file);
                                },
                              );
                              upload.mutate({
                                kbId: kb.id,
                                name: file.name,
                                base64: data,
                              });
                            } catch {
                              setError("文件读取失败，请重新选择。");
                            }
                          }}
                        />
                      </label>
                    </div>
                    <ErrorNotice
                      error={error ? new Error(error) : upload.error}
                    />
                    <div className="document-list">
                      {p.documents
                        .filter((d) => d.kbId === kb.id)
                        .map((d) => (
                          <article key={d.id}>
                            <div>
                              <button
                                className="text-link"
                                onClick={() => setDocument(d.id)}
                              >
                                {d.name}
                              </button>
                              <small>
                                {d.chunkCount} 个片段 · {localTime(d.createdAt)}
                              </small>
                              {d.error && (
                                <p className="error-text">{d.error}</p>
                              )}
                            </div>
                            <State value={d.status} />
                            <div className="row-actions">
                              {!["parsing", "indexing"].includes(d.status) && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={reindex.isPending}
                                  onClick={() => reindex.mutate({ id: d.id })}
                                >
                                  重新索引
                                </Button>
                              )}
                              <Confirm
                                label="删除"
                                title={`删除资料「${d.name}」及索引？`}
                                danger
                                quiet
                                action={() => {
                                  removeDocument.mutate({ id: d.id });
                                  if (documentId === d.id) setDocument("");
                                }}
                              >
                                删除文件及其全部向量片段。已生成的历史回答不会因此撤回。
                              </Confirm>
                            </div>
                          </article>
                        ))}
                      {!p.documents.some((d) => d.kbId === kb.id) && (
                        <Empty>
                          尚无资料。上传后可在这里查看解析、索引状态与具体错误。
                        </Empty>
                      )}
                    </div>
                    {documentId && (
                      <section className="chunk-panel">
                        <div className="section-title">
                          <h3>{doc.data?.document.name || "读取片段"}</h3>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setDocument("")}
                          >
                            收起
                          </Button>
                        </div>
                        <ErrorNotice error={doc.error} />
                        {doc.data?.chunks.map((c, i) => (
                          <article key={c.id}>
                            <small>片段 {i + 1}</small>
                            <p>{c.text}</p>
                          </article>
                        ))}
                        {!doc.data?.chunks.length && (
                          <p className="quiet-note">没有已完成索引的片段。</p>
                        )}
                      </section>
                    )}
                    <section className="retrieval-preview">
                      <h3>检索预览</h3>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          search.mutate({ id: kb.id, query });
                        }}
                      >
                        <Input
                          aria-label="检索问题"
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                          placeholder="输入问题，验证这份资料能否被找到"
                          required
                        />
                        <Button
                          variant="outline"
                          type="submit"
                          disabled={search.isPending || !p.settings.knowledge}
                        >
                          {search.isPending ? <Busy /> : <Search size={16} />}
                          检索
                        </Button>
                      </form>
                      <ErrorNotice error={search.error} />
                      {search.data && <SourceList sources={search.data} />}
                    </section>
                    <details className="advanced-panel">
                      <summary>通过 Exa 导入网页</summary>
                      <p>
                        复用本产品的 Exa
                        Key；会真实调用网页内容服务。不另需其他抓取服务密钥。
                      </p>
                      <div className="inline-form">
                        <Input
                          aria-label="网页地址"
                          type="url"
                          value={url}
                          onChange={(e) => setUrl(e.target.value)}
                          placeholder="https://…"
                        />
                        <Button
                          variant="outline"
                          disabled={
                            importUrl.isPending ||
                            !url ||
                            !p.settings.exa.enabled ||
                            !p.settings.knowledge
                          }
                          onClick={() => importUrl.mutate({ kbId: kb.id, url })}
                        >
                          获取并索引
                        </Button>
                      </div>
                      <ErrorNotice error={importUrl.error} />
                    </details>
                    <div className="danger-zone">
                      <Confirm
                        label="删除知识库"
                        title={`删除「${kb.name}」与所有资料？`}
                        danger
                        quiet
                        action={() =>
                          remove.mutate(
                            { collection: "knowledge", id: kb.id },
                            { onSuccess: () => choose("") },
                          )
                        }
                      >
                        仍被机器人或会话绑定时不能删除。请先解除关联。
                      </Confirm>
                    </div>
                  </>
                ) : (
                  !draft && (
                    <Empty>
                      {p.knowledge.length
                        ? "选择知识库，查看资料和检索结果。"
                        : "创建知识库后，资料才会进入可绑定的检索范围。"}
                    </Empty>
                  )
                )}
              </div>
            </div>
          );
        }}
      </LoadProduct>
    </>
  );
}

function isoLocal(time?: number) {
  const d = new Date(time || Date.now() + 3600000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function TasksPage() {
  const ai = useResource<AiData>("ai"),
    [draft, setDraft] = useState<Partial<TaskRecord> | null>(null),
    [once, setOnce] = useState(true),
    [runAtInput, setRunAt] = useState(isoLocal()),
    save = useAction("product/tasks", "计划已保存"),
    control = useAction("product/tasks/control", "任务状态已更新"),
    run = useAction("product/tasks/run", "任务已进入执行队列，请查看运行结果");
  const update = (patch: Partial<TaskRecord>) =>
    setDraft((d) => (d ? { ...d, ...patch } : d));
  const edit = (t: Partial<TaskRecord>) => {
    setDraft({
      timezone: "Asia/Singapore",
      enabled: true,
      mode: "live",
      creatorId: "local-admin",
      name: "",
      prompt: "",
      cron: "",
      ...t,
    });
    setOnce(!t.cron);
    setRunAt(isoLocal(t.runAt));
  };
  return (
    <>
      <Heading
        title="定时投递"
        action={
          <Button onClick={() => edit({})}>
            <Plus size={16} />
            创建任务
          </Button>
        }
      />
      <LoadProduct poll>
        {(p) => (
          <>
            <div className="task-policy-note">
              <State value={p.modules.taskDelivery?.state || "off"} />
              <span>
                {p.settings.emergencyStop
                  ? "紧急停止已生效：不启动新投递。"
                  : p.settings.taskDelivery
                    ? p.modules.taskDelivery?.reason ||
                      "已授权任务可按计划投递。"
                    : "所有任务投递已暂停；计划和数据保留。"}
                <Link to="/admin/capabilities">
                  管理开关
                  <ArrowUpRight size={12} />
                </Link>
              </span>
            </div>
            <div className={"workbench " + (draft ? "has-editor" : "")}>
              <div className="object-list">
                {p.tasks
                  .filter((t) => t.mode === "live")
                  .map((t) => {
                    const last = p.runs.find((r) => r.id === t.lastRunId);
                    return (
                      <article className="object-row task-row" key={t.id}>
                        <button className="object-main" onClick={() => edit(t)}>
                          <div>
                            <strong>{t.name}</strong>
                            <Badge variant={t.enabled ? "default" : "outline"}>
                              {t.enabled
                                ? "已启用"
                                : t.cron
                                  ? "已暂停"
                                  : t.nextRunAt
                                    ? "已暂停"
                                    : "本次已消费"}
                            </Badge>
                          </div>
                          <p className="line-clamp-2">{t.prompt}</p>
                          <small className="mono">
                            {t.cron || localTime(t.runAt)} · {t.timezone}
                          </small>
                          <small>
                            {t.peerId} ·{" "}
                            {p.bots.find((b) => b.id === t.botId)?.name}
                          </small>
                          <div className="task-next">
                            下次执行
                            <strong>
                              {t.enabled ? localTime(t.nextRunAt) : "不执行"}
                            </strong>
                          </div>
                          {last && (
                            <span className="last-run">
                              <span>最近结果</span>
                              <State value={last.execution} />
                              <State value={last.delivery} />
                            </span>
                          )}
                          {last?.error && (
                            <span className="error-text">{last.error}</span>
                          )}
                        </button>
                        <div className="row-actions">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={control.isPending}
                            onClick={() =>
                              control.mutate({
                                id: t.id,
                                action: t.enabled ? "pause" : "resume",
                              })
                            }
                          >
                            {t.enabled ? (
                              <Pause size={14} />
                            ) : (
                              <Play size={14} />
                            )}
                            {t.enabled ? "暂停" : "恢复"}
                          </Button>
                          <Confirm
                            label="立即运行"
                            title={`立即运行「${t.name}」？`}
                            disabled={run.isPending}
                            action={() =>
                              run.mutate({ id: t.id, confirm: true })
                            }
                          >
                            本操作可能真实调用模型、Exa，并向{" "}
                            <code>{t.peerId}</code>{" "}
                            发送微信消息。不会改变原定计划，也不会重试上次结果不明的发送。
                          </Confirm>
                          <Confirm
                            label="删除"
                            title={`删除任务「${t.name}」？`}
                            danger
                            quiet
                            action={() =>
                              control.mutate({ id: t.id, action: "delete" })
                            }
                          >
                            取消未完成的后续外发并移除计划；已发生的外部调用和已发消息无法撤回，执行记录保留。
                          </Confirm>
                        </div>
                        <details className="run-history">
                          <summary>执行与投递记录</summary>
                          {p.runs
                            .filter((r) => r.taskId === t.id)
                            .slice(-8)
                            .reverse()
                            .map((r) => (
                              <div key={r.id}>
                                <time>{localTime(r.at)}</time>
                                <State value={r.execution} />
                                <State value={r.delivery} />
                                {r.error && <p>{r.error}</p>}
                                {r.replyId && (
                                  <Link to="/admin/replies">
                                    查看正文与片段
                                    <ArrowUpRight size={12} />
                                  </Link>
                                )}
                              </div>
                            ))}
                        </details>
                      </article>
                    );
                  })}
                {!p.tasks.length && (
                  <Empty>
                    创建一次性提醒或重复计划。模型执行成功与微信投递成功会分别记录。停机期间错过超过
                    60 秒的计划不补发。
                  </Empty>
                )}
              </div>
              {draft && (
                <form
                  className="editor-panel"
                  onSubmit={(e) => {
                    e.preventDefault();
                    save.mutate(
                      {
                        ...draft,
                        cron: once ? "" : draft.cron,
                        runAt: once ? Date.parse(runAtInput) : undefined,
                        accountId:
                          ai.data?.config.conversations.find(
                            (c) => c.peerId === draft.peerId,
                          )?.accountId || "",
                        botId: draft.botId || p.settings.defaultBotId,
                      },
                      { onSuccess: () => setDraft(null) },
                    );
                  }}
                >
                  <div className="editor-heading">
                    <h2>{draft.id ? "编辑任务" : "创建任务"}</h2>
                  </div>
                  <Field label="任务名称">
                    <Input
                      required
                      maxLength={100}
                      value={draft.name || ""}
                      onChange={(e) => update({ name: e.target.value })}
                    />
                  </Field>
                  <Field label="微信目标会话">
                    <Pick
                      required
                      value={draft.peerId || ""}
                      onChange={(v) => {
                        const c = ai.data?.config.conversations.find(
                          (c) => c.peerId === v,
                        );
                        update({
                          peerId: v,
                          accountId: c?.accountId,
                          botId: c?.botId || p.settings.defaultBotId,
                        });
                      }}
                      options={(ai.data?.config.conversations || [])
                        .filter((c) => c.mode === "active")
                        .map((c) => ({ id: c.peerId, name: c.peerId }))}
                    />
                  </Field>
                  <Field label="机器人">
                    <Pick
                      required
                      value={draft.botId || p.settings.defaultBotId}
                      onChange={(v) => update({ botId: v })}
                      options={p.bots.filter((b) => b.deliverTasks)}
                    />
                  </Field>
                  <Field
                    label="执行内容"
                    hint="例如：搜索科技新闻，整理三条附来源并发到当前会话。需为机器人开启 Exa 联网。"
                  >
                    <Textarea
                      required
                      rows={5}
                      maxLength={4000}
                      value={draft.prompt || ""}
                      onChange={(e) => update({ prompt: e.target.value })}
                    />
                  </Field>
                  <Field label="计划类型">
                    <select
                      className="native-select"
                      value={once ? "once" : "cron"}
                      onChange={(e) => setOnce(e.target.value === "once")}
                    >
                      <option value="once">一次性</option>
                      <option value="cron">重复 · Cron</option>
                    </select>
                  </Field>
                  {once ? (
                    <Field
                      label="执行时间"
                      hint={`当前输入按浏览器时区 ${Intl.DateTimeFormat().resolvedOptions().timeZone} 转为精确时间。`}
                    >
                      <Input
                        type="datetime-local"
                        required
                        value={runAtInput}
                        onChange={(e) => setRunAt(e.target.value)}
                      />
                    </Field>
                  ) : (
                    <>
                      <Field
                        label="Cron 表达式"
                        hint="标准五段：分 时 日 月 周。如 0 9 * * * 表示每天 9 点。"
                      >
                        <Input
                          required
                          value={draft.cron || ""}
                          onChange={(e) => update({ cron: e.target.value })}
                          placeholder="0 9 * * *"
                        />
                      </Field>
                      <Field label="计划时区">
                        <Input
                          required
                          value={draft.timezone || ""}
                          onChange={(e) => update({ timezone: e.target.value })}
                        />
                      </Field>
                    </>
                  )}
                  <Toggle
                    label="启用计划"
                    checked={draft.enabled ?? true}
                    onChange={(v) => update({ enabled: v })}
                  />
                  <p className="quiet-note">
                    目标会话必须明确授权、处于 AI
                    接管且绑定此机器人。关闭“聊天创建新任务”不会暂停已有计划；暂停投递请使用全局任务开关或此处暂停。
                  </p>
                  <ErrorNotice error={save.error} />
                  <EditorActions
                    pending={save.isPending}
                    onCancel={() => setDraft(null)}
                  />
                </form>
              )}
            </div>
          </>
        )}
      </LoadProduct>
    </>
  );
}

export function CapabilitiesPage() {
  const ai = useResource<AiData>("ai"),
    saveAi = useAction("ai", "自动回复配置已更新"),
    settings = useAction("product/settings", "能力开关已在后端生效"),
    exaTest = useAction<{ ok: boolean }>(
      "product/exa/test",
      "Exa 已返回真实结果",
    ),
    simulate = useAction<ReplyRecord>(
      "product/simulate",
      "隔离测试完成，未发送微信",
    );
  const [input, setInput] = useState(""),
    [botId, setBotId] = useState(""),
    [budget, setBudget] = useState<number | null>(null);
  return (
    <>
      <Heading title="运行权限" />
      <LoadProduct>
        {(p) => (
          <div className="capabilities-layout">
            <section>
              <div
                className={
                  "emergency-panel " +
                  (p.settings.emergencyStop ? "is-stopped" : "")
                }
              >
                <div>
                  <CircleStop size={22} />
                  <h2>
                    {p.settings.emergencyStop
                      ? "全局紧急停止中"
                      : "全局紧急停止"}
                  </h2>
                </div>
                <p>
                  停止自动回复、定时投递和本地任务。已发送的消息与文件修改不会撤销。
                </p>
                <Button
                  variant={p.settings.emergencyStop ? "outline" : "destructive"}
                  disabled={settings.isPending}
                  onClick={() =>
                    settings.mutate({
                      emergencyStop: !p.settings.emergencyStop,
                    })
                  }
                >
                  {p.settings.emergencyStop
                    ? "解除紧急停止"
                    : "紧急停止"}
                </Button>
              </div>
              <div className="module-settings">
                <Toggle
                  label="微信 AI 工具调用"
                  checked={p.settings.agent.enabled}
                  disabled={settings.isPending}
                  onChange={(enabled) =>
                    settings.mutate({ agent: { ...p.settings.agent, enabled } })
                  }
                  hint="关闭会停止后续工具调用与自动外发。"
                />
                <details className="advanced-panel">
                  <summary>工具调用预算</summary>
                  <div className="editor-grid">
                    {(
                      [
                        ["maxRounds", "最多工具轮数", 1, 8],
                        ["maxCalls", "最多工具调用", 1, 24],
                        ["timeoutMs", "整轮超时（毫秒）", 5000, 300000],
                        ["resultBytes", "单工具结果字节", 2048, 32768],
                      ] as const
                    ).map(([key, label, min, max]) => (
                      <Field key={key} label={label}>
                        <Input
                          type="number"
                          min={min}
                          max={max}
                          defaultValue={p.settings.agent[key]}
                          onBlur={(e) => {
                            const value = +e.target.value;
                            if (
                              value !== p.settings.agent[key] &&
                              value >= min &&
                              value <= max
                            )
                              settings.mutate({
                                agent: { ...p.settings.agent, [key]: value },
                              });
                          }}
                        />
                      </Field>
                    ))}
                  </div>
                </details>
                <Toggle
                  label="AI 自动回复"
                  checked={ai.data?.config.enabled || false}
                  disabled={saveAi.isPending || !ai.data}
                  onChange={(v) => saveAi.mutate({ enabled: v })}
                  hint={
                    p.modules.ai?.state === 'off' ? undefined : p.modules.ai?.reason ||
                    "仅按会话授权处理；任务投递由独立开关控制。"
                  }
                />
                <Toggle
                  label="知识库检索"
                  checked={p.settings.knowledge}
                  disabled={settings.isPending}
                  onChange={(v) => settings.mutate({ knowledge: v })}
                  hint={
                    p.modules.knowledge?.state === 'off' ? undefined : p.modules.knowledge?.reason ||
                    "只检索当前机器人或会话绑定的知识库。关闭会停止新索引和检索调用。"
                  }
                />
                <Toggle
                  label="图片理解"
                  checked={p.settings.vision}
                  disabled={settings.isPending}
                  onChange={(v) => settings.mutate({ vision: v })}
                  hint={
                    p.modules.vision?.state === 'off' ? undefined : p.modules.vision?.reason ||
                    "还须由机器人开启，并取得当前消息真实图片内容。"
                  }
                />
                <Toggle
                  label="联网搜索"
                  checked={p.settings.network && p.settings.exa.enabled}
                  disabled={settings.isPending}
                  onChange={(v) =>
                    settings.mutate({ network: v, exa: { enabled: v } })
                  }
                  hint={
                    p.modules.network?.state === 'off' ? undefined : p.modules.network?.reason ||
                    "关闭后不再启动搜索或网页内容获取，保留所有配置。"
                  }
                />
                <Toggle
                  label="允许模型创建新任务"
                  checked={p.settings.taskCreation}
                  disabled={settings.isPending}
                  onChange={(v) => settings.mutate({ taskCreation: v })}
                  hint="关闭不影响已有计划；模型仍可管理本人已有任务。后台管理员可明确创建授权任务。"
                />
                <Toggle
                  label="执行并投递已有任务"
                  checked={p.settings.taskDelivery}
                  disabled={settings.isPending}
                  onChange={(v) => settings.mutate({ taskDelivery: v })}
                  hint="关闭会暂停所有新任务执行与后续投递，不会删除计划；恢复后不补发大量历史消息。"
                />
              </div>
            </section>
            <aside className="capabilities-aside">
              <section className="settings-section"><h2>联网搜索</h2><Link to="/admin/search" className="text-link">配置搜索服务<ArrowUpRight size={14} /></Link></section>
              <section className="settings-section">
                <h2>上下文预算</h2>
                <Field
                  label="上下文预算"
                  hint="按 UTF-8 字节保守估算。"
                >
                  <Input
                    type="number"
                    min={256}
                    max={1048576}
                    value={budget ?? ai.data?.config.contextTokens ?? 8192}
                    onChange={(e) => setBudget(+e.target.value)}
                  />
                </Field>
                <Button
                  variant="outline"
                  disabled={budget === null || saveAi.isPending}
                  onClick={() =>
                    saveAi.mutate(
                      { contextTokens: budget },
                      { onSuccess: () => setBudget(null) },
                    )
                  }
                >
                  保存预算
                </Button>
                <ErrorNotice error={saveAi.error} />
              </section>
              <section className="settings-section">
                <Toggle
                  label="测试与开发诊断"
                  checked={p.settings.testMode}
                  disabled={settings.isPending}
                  onChange={(v) => settings.mutate({ testMode: v })}
                  hint="默认关闭。测试上下文和记录隔离；模拟回复不会发送微信，不能创建正式任务。"
                />
                {p.settings.testMode && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      simulate.mutate({
                        botId: botId || p.settings.defaultBotId,
                        input,
                      });
                    }}
                  >
                    <Field label="测试机器人">
                      <Pick
                        required
                        value={botId || p.settings.defaultBotId}
                        onChange={setBotId}
                        options={p.bots.filter((b) => b.enabled)}
                      />
                    </Field>
                    <Field
                      label="模拟输入"
                      hint="会真实调用所选模型以及已允许的检索工具，但不发送微信。"
                    >
                      <Textarea
                        required
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        rows={3}
                      />
                    </Field>
                    <Button
                      variant="outline"
                      disabled={simulate.isPending}
                      type="submit"
                    >
                      {simulate.isPending ? <Busy /> : "运行隔离测试"}
                    </Button>
                    <ErrorNotice error={simulate.error} />
                    {simulate.data && (
                      <div className="preview-answer">
                        <State value={simulate.data.state} />
                        <State value={simulate.data.delivery} />
                        <p>{simulate.data.text || simulate.data.error}</p>
                      </div>
                    )}
                  </form>
                )}
              </section>
            </aside>
          </div>
        )}
      </LoadProduct>
    </>
  );
}

export function RepliesPage() {
  const [imagesTab, setImagesTab] = useState(false);
  const cancel = useAction("product/replies/cancel", "已取消尚未发送的回复");
  const [older, setOlder] = useState<ReplyRecord[]>([]),
    [loadingOlder, setLoadingOlder] = useState(false),
    [hasMore, setHasMore] = useState(true),
    [pageError, setPageError] = useState<Error | null>(null);
  const [mode, setMode] = useState("live"),
    [peer, setPeer] = useState(""),
    [selected, setSelected] = useState(""),
    replies = useResource<ReplyRecord[]>(
      "product/replies?limit=50&mode=" + mode,
      true,
      !imagesTab,
    );
  const queryClient = useQueryClient();
  useEffect(() => {
    const socket = new WebSocket(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/webui/ws`,
    );
    socket.addEventListener("message", (event) => {
      let message: {
        type: string;
        data?: Pick<ReplyRecord, "id" | "state" | "delivery" | "text">;
      };
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type !== "generation" || !message.data) return;
      const delta = message.data,
        key = ["product/replies?limit=50&mode=" + mode];
      const rows = queryClient.getQueryData<ReplyRecord[]>(key);
      if (!rows?.some((r) => r.id === delta.id)) {
        void queryClient.invalidateQueries({ queryKey: key });
        return;
      }
      queryClient.setQueryData<ReplyRecord[]>(
        key,
        rows.map((r) => (r.id === delta.id ? { ...r, ...delta } : r)),
      );
      if (delta.state !== "generating")
        void queryClient.invalidateQueries({ queryKey: key });
    });
    return () => socket.close();
  }, [mode, queryClient]);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const rows = [
    ...new Map(
      [...older, ...(replies.data ?? [])]
        .filter((r) => r.mode === mode)
        .map((r) => [r.id, r]),
    ).values(),
  ].sort((a, b) => b.at - a.at);
  const current = rows.find((r) => r.id === selected);
  async function loadOlder() {
    const requestMode = mode;
    setLoadingOlder(true);
    setPageError(null);
    try {
      const page = await api<ReplyRecord[]>(
        "product/replies?limit=50&mode=" + mode + "&before=" + rows.at(-1)!.at,
      );
      if (modeRef.current !== requestMode) return;
      setOlder((previous) => [...previous, ...page]);
      setHasMore(page.length === 50);
    } catch (error) {
      setPageError(error as Error);
    } finally {
      setLoadingOlder(false);
    }
  }
  if (imagesTab) return <ReceivedImages onBack={() => setImagesTab(false)} />;
  return (
    <>
      <Heading
        title="AI 对话"
        action={
          <div className="choice-row">
            <Button variant="outline" onClick={() => setImagesTab(true)}>
              <ImageIcon size={15} />
              收到的图片
            </Button>
            <Link className="text-link" to="/admin/messages">
              微信原始消息与日志
              <ArrowUpRight size={14} />
            </Link>
          </div>
        }
      />
      <div className="message-toolbar">
        <div className="tab-list" role="tablist" aria-label="对话范围">
          {[
            ["live", "正式对话"],
            ["test", "测试记录"],
          ].map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={mode === key}
              onClick={() => {
                setMode(key);
                setSelected("");
                setOlder([]);
                setHasMore(true);
                setPageError(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <Input
          aria-label="筛选会话"
          placeholder="筛选微信会话 ID"
          value={peer}
          onChange={(e) => setPeer(e.target.value)}
        />
      </div>
      <ErrorNotice error={replies.error || pageError} />
      {current ? (
        <article className="reply-detail">
          <Button variant="ghost" onClick={() => setSelected("")}>
            <ArrowLeft size={15} />
            返回对话
          </Button>
          <div className="section-title">
            <div>
              <h2>{current.peerId}</h2>
              <small>
                {localTime(current.at)} · {current.botId} · {current.providerId}
              </small>
            </div>
            <div className="choice-row">
              {current.state === "generating" && (
                <Button
                  variant="outline"
                  disabled={cancel.isPending}
                  onClick={() => cancel.mutate({ id: current.id })}
                >
                  停止本轮
                </Button>
              )}
              <State value={current.state} />
              <State value={current.delivery} />
            </div>
          </div>
          <div className="reply-input">
            <small>收到的内容</small>
            <p>{current.input}</p>
            {current.imageIds?.map((id) => (
              <a
                key={id}
                href={"/webui/api/product/image?id=" + id}
                target="_blank"
                rel="noreferrer"
              >
                <img
                  alt="本轮实际读取的微信图片"
                  src={"/webui/api/product/image?id=" + id}
                />
              </a>
            ))}
          </div>
          <div className="reply-answer">
            <small>
              {current.state === "generating"
                ? "正在生成，部分内容可能已投递"
                : "完整生成记录"}
            </small>
            <p>{current.text || "尚未生成正文"}</p>
            {current.error && (
              <div className="error-notice">{current.error}</div>
            )}
          </div>
          <h3 className="editor-section-title">微信分段投递</h3>
          {!!current.media?.length && (
            <div className="media-stages">
              {current.media.map((m, i) => (
                <p key={i}>
                  <ImageIcon size={15} />
                  {m.stage === "ready"
                    ? `${m.quality} · ${m.width} × ${m.height} · ${m.bytes} 字节`
                    : m.code || m.stage}
                </p>
              ))}
            </div>
          )}
          {!!current.tools?.length && (
            <section className="tool-trace">
              <h3>工具记录</h3>
              {current.tools.map((t, i) => (
                <details key={t.id + ":" + i}>
                  <summary>
                    <State value={t.state} />
                    <strong>{t.name}</strong>
                    <span>
                      第 {t.round} 轮 · {(t.durationMs / 1000).toFixed(2)} 秒
                    </span>
                  </summary>
                  <pre>{t.result}</pre>
                </details>
              ))}
            </section>
          )}
          {current.timings && (
            <p className="quiet-note">
              图片本地处理 {current.timings.localMs} ms · 模型{" "}
              {(current.timings.modelMs / 1000).toFixed(1)} s · 工具{" "}
              {(current.timings.toolMs / 1000).toFixed(1)} s · 总计{" "}
              {(current.timings.totalMs / 1000).toFixed(1)} s
            </p>
          )}
          <div className="segment-list">
            {current.segments.map((s, i) => (
              <article key={i}>
                <div>
                  <span>第 {i + 1} 段</span>
                  <State value={s.state} />
                </div>
                <p>{s.text}</p>
                {s.ids?.length ? (
                  <small className="mono">服务端 ID：{s.ids.join(", ")}</small>
                ) : null}
              </article>
            ))}
            {!current.segments.length && (
              <p className="quiet-note">
                尚无外发。生成失败、授权变化和未完成生成不会伪装投递成功。
              </p>
            )}
          </div>
          {current.sources.length > 0 && (
            <>
              <h3 className="editor-section-title">检索依据</h3>
              <SourceList sources={current.sources} />
            </>
          )}
        </article>
      ) : (
        <div className="reply-list">
          {rows
            .filter((r) => r.peerId.includes(peer))
            .map((r) => (
              <button
                className="reply-list-row"
                key={r.id}
                onClick={() => setSelected(r.id)}
              >
                <div className="reply-status">
                  {r.imageIds?.length ? (
                    <ImageIcon size={18} />
                  ) : (
                    <BotIcon size={18} />
                  )}
                </div>
                <div>
                  <div className="section-title">
                    <strong>{r.peerId}</strong>
                    <time>{localTime(r.at)}</time>
                  </div>
                  <p>{r.input.slice(0, 150)}</p>
                  <small className="line-clamp-2">
                    {r.text.slice(0, 250) || r.error || "正在生成…"}
                  </small>
                  <div className="reply-tags">
                    <State value={r.state} />
                    <State value={r.delivery} />
                    {r.taskId && <Badge variant="outline">任务执行</Badge>}
                  </div>
                </div>
              </button>
            ))}
          {!rows.length && (
            <Empty>
              尚无{mode === "live" ? "正式" : "测试"}
              对话记录。只有实际处理的消息会显示在这里。
            </Empty>
          )}
          {rows.length >= 50 && hasMore && (
            <Button
              variant="outline"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? <Busy /> : "加载更早记录"}
            </Button>
          )}
          <p className="quiet-note">
            按需加载，每次最多 50
            条。未知或部分投递不会自动重发；服务端确认不等于对方已经阅读。
          </p>
        </div>
      )}
    </>
  );
}

export function WorkspacePage() {
  const status = useResource<Runtime>("status", true),
    ai = useResource<AiData>("ai"),
    activity = useResource<
      { id: string; time: number; detail: string; stage: string }[]
    >("activity", true),
    stop = useAction("product/settings", "全局停止状态已生效");
  return (
    <>
      <Heading
        title="工作台"
        action={
          <Badge variant={status.data?.online ? "default" : "outline"}>
            {status.data?.online ? "微信在线" : "微信离线"}
          </Badge>
        }
      />
      <LoadProduct>
        {(p) => {
          const bot = p.bots.find((b) => b.id === p.settings.defaultBotId),
            provider = p.providers.find((x) => x.id === bot?.providerId),
            persona = p.personas.find((x) => x.id === bot?.personaId);
          return (
            <>
              <div className="workspace-top">
                <section className="workspace-connection">
                  <div className="section-title">
                    <h2>微信接入</h2>
                    <Link to="/admin/account">
                      管理连接
                      <ArrowUpRight size={14} />
                    </Link>
                  </div>
                  <div className="account-hero">
                    <div className="account-symbol">
                      <BotIcon size={28} />
                    </div>
                    <div>
                      <h2>
                        {status.data?.diagnostics?.account?.nickname ||
                          "尚未连接微信"}
                      </h2>
                      <p className="mono">
                        {status.data?.diagnostics?.account?.id ||
                          "扫码登录后开始配置"}
                      </p>
                    </div>
                  </div>
                  <div className="workspace-connection-bottom">
                    <span>
                      最近同步{" "}
                      {localTime(status.data?.diagnostics?.sync?.lastSyncAt)}
                    </span>
                    <span>
                      {ai.data?.config.enabled
                        ? "自动回复已启用"
                        : "自动回复已关闭"}
                    </span>
                  </div>
                </section>
                <section
                  className={
                    "workspace-stop " +
                    (p.settings.emergencyStop ? "is-stopped" : "")
                  }
                >
                  <div>
                    <CircleStop size={20} />
                    <h2>
                      {p.settings.emergencyStop ? "自动外发已停止" : "运行控制"}
                    </h2>
                  </div>
                  <p>
                    {p.settings.emergencyStop
                      ? "微信连接仍保留。解除后只恢复已授权配置，不补发大量错过的任务。"
                      : "自动回复和定时投递都受同一紧急停止控制，人工操作不受影响。"}
                  </p>
                  <Button
                    variant={
                      p.settings.emergencyStop ? "outline" : "destructive"
                    }
                    disabled={stop.isPending}
                    onClick={() =>
                      stop.mutate({ emergencyStop: !p.settings.emergencyStop })
                    }
                  >
                    {p.settings.emergencyStop
                      ? "解除紧急停止"
                      : "紧急停止自动外发"}
                  </Button>
                </section>
              </div>
              {!(
                status.data?.online &&
                provider &&
                bot &&
                ai.data?.config.conversations.some((c) => c.mode === "active")
              ) && (
                <section className="workspace-setup">
                  <div className="section-title">
                    <h2>配置进度</h2>
                  </div>
                  <div className="setup-path">
                    {[
                      {
                        title: "微信连接",
                        ok: status.data?.online,
                        url: "/admin/account",
                        detail:
                          status.data?.diagnostics?.account?.nickname ||
                          "扫码登录",
                      },
                      {
                        title: "模型提供商",
                        ok: !!provider,
                        url: "/admin/models",
                        detail: provider?.model || "添加对话模型",
                      },
                      {
                        title: "机器人",
                        ok: !!bot,
                        url: "/admin/bots",
                        detail: bot?.name || "绑定人格与能力",
                      },
                      {
                        title: "会话授权",
                        ok: !!ai.data?.config.conversations.some(
                          (c) => c.mode === "active",
                        ),
                        url: "/admin/sessions",
                        detail: `${ai.data?.config.conversations.filter((c) => c.mode === "active").length || 0} 个接管会话`,
                      },
                    ].map((step) => (
                      <Link key={step.title} to={step.url}>
                        <span
                          className={
                            step.ok ? "setup-check ready" : "setup-check"
                          }
                        >
                          {step.ok ? (
                            <Check size={16} />
                          ) : (
                            <ArrowUpRight size={15} />
                          )}
                        </span>
                        <div>
                          <strong>{step.title}</strong>
                          <small>{step.detail}</small>
                        </div>
                      </Link>
                    ))}
                  </div>
                </section>
              )}
              <div className="workspace-bottom">
                <section>
                  <div className="section-title">
                    <h2>{bot?.name || "默认机器人"}</h2>
                    <Link to="/admin/bots">
                      管理
                      <ArrowUpRight size={14} />
                    </Link>
                  </div>
                  <dl className="detail-list">
                    <div>
                      <dt>当前人格</dt>
                      <dd>{persona?.name || "未绑定"}</dd>
                    </div>
                    <div>
                      <dt>对话模型</dt>
                      <dd className="mono">{provider?.model || "未绑定"}</dd>
                    </div>
                    <div>
                      <dt>知识库</dt>
                      <dd>
                        {bot?.knowledgeIds
                          .map(
                            (id) => p.knowledge.find((k) => k.id === id)?.name,
                          )
                          .join("、") || "未绑定"}
                      </dd>
                    </div>
                    <div>
                      <dt>输出方式</dt>
                      <dd>
                        {bot?.output.mode === "stream"
                          ? "流式生成 · 微信分段"
                          : "完整生成后发送"}
                      </dd>
                    </div>
                    <div>
                      <dt>联网策略</dt>
                      <dd>
                        {bot?.network === "auto"
                          ? "自动 · 时效问题先检索"
                          : bot?.network === "always"
                            ? "按公开问题强制检索"
                            : "关闭 · 可在机器人中开启"}
                      </dd>
                    </div>
                  </dl>
                </section>
                <section>
                  <div className="section-title">
                    <h2>能力状态</h2>
                    <Link to="/admin/capabilities">
                      配置
                      <ArrowUpRight size={14} />
                    </Link>
                  </div>
                  <div className="module-overview">
                    {[
                      ["agent", "Agent 工具"],
                      ["knowledge", "知识库"],
                      ["vision", "图片理解"],
                      ["network", "Exa 联网"],
                      ["taskDelivery", "定时投递"],
                      ["vault", "本地资料库"],
                    ].map(([key, title]) => (
                      <div key={key}>
                        <strong>{title}</strong>
                        <State value={p.modules[key]?.state || "off"} />
                        {["unconfigured", "error", "unavailable"].includes(
                          p.modules[key]?.state,
                        ) &&
                          p.modules[key]?.reason && (
                            <p>{p.modules[key].reason}</p>
                          )}
                        {!["running", "ready"].includes(
                          p.modules[key]?.state,
                        ) && (
                          <Link
                            className="module-config-link"
                            aria-label={"配置" + title}
                            to={
                              key === "vault"
                                ? "/admin/data"
                                : key === "vision"
                                  ? "/admin/models"
                                  : key === "knowledge"
                                    ? "/admin/knowledge"
                                    : key === "taskDelivery"
                                      ? "/admin/tasks"
                                      : "/admin/bots"
                            }
                          >
                            配置
                            <ArrowUpRight size={13} />
                          </Link>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
                <section className="workspace-recent">
                  <div className="section-title">
                    <h2>近期处理</h2>
                    <Link to="/admin/replies">
                      查看对话
                      <ArrowUpRight size={14} />
                    </Link>
                  </div>
                  {activity.data
                    ?.filter((a) => !["ignored", "received"].includes(a.stage))
                    .slice(-3)
                    .reverse()
                    .map((a) => (
                      <div key={a.id}>
                        <span
                          className={
                            a.stage.includes("failed")
                              ? "event-mark event-error"
                              : "event-mark"
                          }
                        />
                        <div>
                          <p>{a.detail}</p>
                          <small>{localTime(a.time)}</small>
                        </div>
                      </div>
                    ))}
                  {!activity.data?.some(
                    (a) => !["ignored", "received"].includes(a.stage),
                  ) && <p className="quiet-note">尚无实际 AI 处理记录。</p>}
                </section>
              </div>
            </>
          );
        }}
      </LoadProduct>
      <ErrorNotice error={status.error || ai.error} />
    </>
  );
}


export function SearchSettingsPage() {
  const save = useAction("product/settings", "搜索配置已保存");
  const test = useAction<{ok: boolean}>("product/exa/test", "搜索服务已返回结果");
  const [draft, setDraft] = useState<(Partial<Settings["exa"]> & {clearApiKey?: boolean; clearTavilyApiKey?: boolean; clearDeepseekApiKey?: boolean}) | null>(null);
  return <><Heading title="联网搜索" /><LoadProduct>{p => {
    const provider = draft?.provider ?? p.settings.exa.provider;
    const label = provider === "deepseek" ? "DeepSeek" : provider === "tavily" ? "Tavily" : "Exa";
    const keyName = provider === "deepseek" ? "deepseekApiKey" : provider === "tavily" ? "tavilyApiKey" : "apiKey";
    const clearName = provider === "deepseek" ? "clearDeepseekApiKey" : provider === "tavily" ? "clearTavilyApiKey" : "clearApiKey";
    const configured = provider === "deepseek" ? p.settings.exa.deepseekApiKeyConfigured : provider === "tavily" ? p.settings.exa.tavilyApiKeyConfigured : p.settings.exa.exaApiKeyConfigured;
    return <section className="search-settings-panel">
      <form onSubmit={e => { e.preventDefault(); if (draft) save.mutate({...(draft.enabled === undefined ? {} : {network: draft.enabled}), exa: draft}, {onSuccess: () => setDraft(null)}); }}>
        <fieldset disabled={save.isPending}>
          <Toggle label="启用联网搜索" checked={draft?.enabled ?? (p.settings.network && p.settings.exa.enabled)} onChange={enabled => setDraft({...draft, enabled})} />
          <Field label="搜索服务"><select id="web-search-provider" className="native-select" value={provider} onChange={e => {setDraft({...draft, provider: e.target.value as Settings["exa"]["provider"]});test.reset();}}><option value="exa">Exa</option><option value="tavily">Tavily</option><option value="deepseek">DeepSeek Search</option></select></Field>
          <Field label={label + " API Key"} hint={configured ? "留空保留已保存密钥。" : undefined}>
            <Input id="web-search-key" type="password" autoComplete="new-password" value={draft?.[keyName] || ""} placeholder={configured ? "已配置，输入可替换" : "填写 " + label + " API Key"} onChange={e => setDraft({...draft, [keyName]: e.target.value, [clearName]: false})} />
          </Field>
          {configured && <label className="choice-row"><input id="web-search-clear" type="checkbox" checked={draft?.[clearName] || false} onChange={e => setDraft({...draft, [clearName]: e.target.checked, [keyName]: ""})} />清除 {label} 已保存密钥</label>}
          <details className="advanced-panel"><summary>调用限制</summary><div className="editor-grid">
            {([["numResults", "每次结果数", 1, 10], ["dailyLimit", "每日调用上限", 1, 10000], ["timeoutMs", "超时（毫秒）", 1000, 90000], ["maxCallsPerReply", "每轮调用上限", 1, 5]] as const).map(([key, title, min, max]) => <Field key={key} label={title}><Input type="number" min={min} max={max} value={draft?.[key] ?? p.settings.exa[key]} onChange={e => setDraft({...draft, [key]: +e.target.value})} /></Field>)}
          </div><p className="quiet-note">今日已记调用 {p.exaUsage.calls} / {p.settings.exa.dailyLimit}。所有搜索服务共用每日上限，失败请求也计数。</p></details>
          <div className="editor-actions"><Button type="submit" disabled={!draft}>保存配置</Button><Button type="button" variant="outline" disabled={!!draft || !configured || test.isPending} onClick={() => test.mutate({})}>{test.isPending ? <Busy /> : "测试搜索"}</Button></div>
        </fieldset>
        <ErrorNotice error={save.error || test.error} />
        {!draft && p.checks.exa && <p className={p.checks.exa.ok ? "check-line" : "error-text"} role="status">{p.checks.exa.detail}</p>}
        {draft && <p className="quiet-note" role="status">保存后可测试搜索。</p>}
      </form>
      <details className="connection-details"><summary>网络与费用</summary><p>搜索词与网页地址会发送给所选服务，使用你自己的密钥，测试也会消耗服务额度。不读取开发工具的插件凭据。此配置用于微信 AI 与知识库网页导入，本地 Agent 沿用其自身工具配置。</p><p>DeepSeek Search / Fetch 是独立的官方接口，按服务商规则计费；查询不发送原始聊天记录或定位 IP。</p></details>
    </section>;
  }}</LoadProduct></>;
}
