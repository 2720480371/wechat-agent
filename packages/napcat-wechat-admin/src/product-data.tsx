import { useState } from "react";
import {
  Plus,
  FolderOpen,
  Search,
  Check,
  Database,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Heading, ErrorNotice, Empty, Busy, Confirm } from "@/pages";
import { Field, State, Toggle } from "@/product-pages";
import { useResource, useAction, localTime, type Runtime } from "@/lib/api";

type Source = {
  id: string;
  name: string;
  directory: string;
  accountId: string;
  enabled: boolean;
  staleDays: number;
  state: string;
  error?: string;
  check?: {
    verifiedAt: number;
    snapshotAt?: string;
    capabilities: string[];
    integrity: string;
  };
  grants: {
    peerId: string;
    senderId: string;
    kinds: string[];
    contacts: string[];
  }[];
};
type QueryResult = {
  rows: Record<string, unknown>[];
  sourceName: string;
  verifiedAt: number;
  snapshotAt?: string;
  scope?: string;
  retrieval: string;
};
const kindNames: Record<string, string> = {
  contacts: "联系人",
  sessions: "会话",
  history: "历史消息",
  members: "群成员",
  favorites: "收藏正文",
  moments: "朋友圈正文",
};
export function DataSourcesPage() {
  const data = useResource<{ sources: Source[]; defaultDirectory: string }>(
    "product/vault",
  );
  const status = useResource<Runtime>("status");
  const save = useAction<Source>("product/vault/save", "资料源配置已生效");
  const validate = useAction(
    "product/vault/validate",
    "快照完整性与账号验证通过",
  );
  const query = useAction<QueryResult>(
    "product/vault/query",
    "已读取所选资料范围",
  );
  const [draft, setDraft] = useState<Source | null>(null),
    [selected, setSelected] = useState(""),
    [kind, setKind] = useState("contacts"),
    [keyword, setKeyword] = useState(""),
    [contact, setContact] = useState(""),
    [start, setStart] = useState(""),
    [end, setEnd] = useState("");
  const current = data.data?.sources.find((s) => s.id === selected);
  const newSource = () =>
    setDraft({
      id: "",
      name: "",
      directory: data.data?.defaultDirectory || "",
      accountId: status.data?.diagnostics?.account?.id || "",
      enabled: false,
      staleDays: 7,
      state: "unconfigured",
      grants: [],
    });
  return (
    <>
      <Heading
        title="本地资料库"
        action={
          <Button onClick={newSource}>
            <Plus size={16} />
            选择数据源
          </Button>
        }
      />
      <ErrorNotice error={data.error} />
      <div className="source-boundary">
        <Database size={18} />
        <span>只读快照 · 与实时微信通道独立</span>
        <span>默认仅管理员可查</span>
      </div>
      <div className={"workbench " + (draft ? "has-editor" : "")}>
        <div>
          {data.isPending ? (
            <Busy />
          ) : !data.data?.sources.length ? (
            <Empty>
              <FolderOpen size={30} />
              <strong>尚未配置本地资料</strong>
              <p>
                选择你已授权、已解密且完成一致性导出的快照目录。不扫描磁盘，不读取客户端内存。
              </p>
              <Button variant="outline" onClick={newSource}>
                选择快照目录
              </Button>
            </Empty>
          ) : (
            data.data.sources.map((s) => (
              <article className="source-row" key={s.id}>
                <div>
                  <button
                    className="text-link"
                    onClick={() => {
                      setSelected(s.id);
                      query.reset();
                    }}
                  >
                    <strong>{s.name}</strong>
                  </button>
                  <State value={s.state} />
                  <p className="path-value">{s.directory}</p>
                  <small>
                    快照时间 {s.check?.snapshotAt || "提供方未声明"} · 验证{" "}
                    {localTime(s.check?.verifiedAt)}
                  </small>
                  {s.error && <p className="error-text">{s.error}</p>}
                </div>
                <div className="row-actions">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setDraft(structuredClone(s))}
                  >
                    设置
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={validate.isPending}
                    onClick={() => validate.mutate({ id: s.id })}
                  >
                    <RefreshCw size={14} />
                    {validate.isPending ? "验证中" : "验证快照"}
                  </Button>
                </div>
              </article>
            ))
          )}
          <ErrorNotice error={validate.error} />
          {!draft && (
            <div className="data-contract">
              <h2>可读取的范围</h2>
              <p>
                联系人、指定会话历史、收藏与朋友圈正文按实际 Schema
                提供。压缩正文在本机有界解码；没有对应库时明确提示，不补造资料。
              </p>
              <p>
                需要
                contact/contact.db、session/session.db、message/message_N.db，以及带账号与
                snapshot_id 的 snapshot-manifest.json。仍带 WAL/SHM
                的目录不会被当成完整快照。
              </p>
            </div>
          )}
        </div>
        {draft && (
          <form
            className="editor-panel"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(
                { ...draft, id: draft.id || undefined },
                {
                  onSuccess: (s) => {
                    setSelected(s.id);
                    setDraft(null);
                  },
                },
              );
            }}
          >
            <h2>{draft.id ? "资料源设置" : "选择只读快照"}</h2>
            <Field label="名称">
              <Input
                required
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field
              label="快照目录"
              hint="明确的本地绝对路径，支持中文与空格。不会写入源目录。"
            >
              <Input
                required
                value={draft.directory}
                onChange={(e) =>
                  setDraft({ ...draft, directory: e.target.value })
                }
              />
            </Field>
            <Field label="所属账号">
              <Input
                required
                value={draft.accountId}
                onChange={(e) =>
                  setDraft({ ...draft, accountId: e.target.value })
                }
              />
            </Field>
            <Field label="资料提醒周期（天）">
              <Input
                type="number"
                min={1}
                max={365}
                value={draft.staleDays}
                onChange={(e) =>
                  setDraft({ ...draft, staleDays: +e.target.value })
                }
              />
            </Field>
            <Toggle
              label="启用此资料源"
              checked={draft.enabled}
              onChange={(enabled) => setDraft({ ...draft, enabled })}
            />
            <details className="advanced-panel">
              <summary>微信查询授权 · 默认无</summary>
              <p>
                仅授权这里明确填写的会话与发送者。群里其他成员不继承权限。历史目标另行填写，留空仅允许当前会话。
              </p>
              {draft.grants.map((g, i) => (
                <div className="vault-grant" key={i}>
                  <Field label="会话 ID">
                    <Input
                      value={g.peerId}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          grants: draft.grants.map((x, j) =>
                            i === j ? { ...x, peerId: e.target.value } : x,
                          ),
                        })
                      }
                    />
                  </Field>
                  <Field label="发送者 ID">
                    <Input
                      value={g.senderId}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          grants: draft.grants.map((x, j) =>
                            i === j ? { ...x, senderId: e.target.value } : x,
                          ),
                        })
                      }
                    />
                  </Field>
                  <div className="choice-row">
                    {Object.entries(kindNames).map(([key, name]) => (
                      <label key={key}>
                        <input
                          type="checkbox"
                          checked={g.kinds.includes(key)}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              grants: draft.grants.map((x, j) =>
                                i === j
                                  ? {
                                      ...x,
                                      kinds: e.target.checked
                                        ? [...x.kinds, key]
                                        : x.kinds.filter((k) => k !== key),
                                    }
                                  : x,
                              ),
                            })
                          }
                        />
                        {name}
                      </label>
                    ))}
                  </div>
                  <Field label="额外允许的历史联系人（逗号分隔）">
                    <Input
                      value={g.contacts.join(",")}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          grants: draft.grants.map((x, j) =>
                            i === j
                              ? {
                                  ...x,
                                  contacts: e.target.value
                                    .split(",")
                                    .map((s) => s.trim())
                                    .filter(Boolean),
                                }
                              : x,
                          ),
                        })
                      }
                    />
                  </Field>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        grants: draft.grants.filter((_, j) => i !== j),
                      })
                    }
                  >
                    移除此授权
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  setDraft({
                    ...draft,
                    grants: [
                      ...draft.grants,
                      {
                        peerId: "",
                        senderId: "",
                        kinds: ["history"],
                        contacts: [],
                      },
                    ],
                  })
                }
              >
                添加明确授权
              </Button>
            </details>
            <ErrorNotice error={save.error} />
            <div className="editor-actions">
              <Button disabled={save.isPending} type="submit">
                保存配置
              </Button>
              <Button
                variant="ghost"
                type="button"
                onClick={() => setDraft(null)}
              >
                取消
              </Button>
            </div>
          </form>
        )}
      </div>
      {!!data.data?.sources.length && (
        <section className="vault-query">
          <h2>只读查询</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              query.mutate({
                sourceId: selected,
                kind,
                query: keyword,
                ...(contact ? { contact } : {}),
                ...(start
                  ? { start: Math.floor(new Date(start).getTime() / 1000) }
                  : {}),
                ...(end
                  ? { end: Math.floor(new Date(end).getTime() / 1000) + 86399 }
                  : {}),
                limit: 30,
              });
            }}
          >
            <div className="editor-grid">
              <Field label="资料源">
                <select
                  className="native-select"
                  required
                  value={selected}
                  onChange={(e) => {
                    setSelected(e.target.value);
                    query.reset();
                  }}
                >
                  <option value="">选择已验证的快照</option>
                  {data.data.sources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="资料类型">
                <select
                  className="native-select"
                  value={kind}
                  onChange={(e) => setKind(e.target.value)}
                >
                  {Object.entries(kindNames).map(([key, title]) => (
                    <option key={key} value={key}>
                      {title}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label="联系人/群 ID"
                hint="历史消息须选精确 ID，可先从联系人查询。"
              >
                <Input
                  required={kind === "history" || kind === "members"}
                  value={contact}
                  onChange={(e) => setContact(e.target.value)}
                />
              </Field>
              <Field label="关键词">
                <Input
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </Field>
              <Field label="开始日期">
                <Input
                  type="date"
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                />
              </Field>
              <Field label="结束日期">
                <Input
                  type="date"
                  value={end}
                  onChange={(e) => setEnd(e.target.value)}
                />
              </Field>
            </div>
            <Button
              disabled={query.isPending || !current?.enabled || !current?.check}
            >
              <Search size={15} />
              {query.isPending ? "读取中" : "查询所选范围"}
            </Button>
          </form>
          <ErrorNotice error={query.error} />
          {query.data && (
            <div className="vault-results">
              <div className="result-provenance">
                <Check size={14} />
                {query.data.sourceName} · 快照{" "}
                {query.data.snapshotAt || "时间未声明"} ·
                关键词/条件检索，非向量 RAG
              </div>
              {query.data.rows.length ? (
                query.data.rows.map((r, i) => (
                  <article key={i}>
                    {Object.entries(r).map(([key, value]) => (
                      <div key={key}>
                        <small>
                          {(
                            {
                              contact: "联系人 ID",
                              name: "名称",
                              kind: "类型",
                              time: "消息时间",
                              text: "正文",
                              type: "消息类型",
                              senderRef: "发送者引用",
                              row: "源行号",
                            } as Record<string, string>
                          )[key] || key}
                        </small>
                        <p>
                          {key === "time" && typeof value === "number"
                            ? localTime(value * 1000)
                            : String(value ?? "未提供")}
                        </p>
                      </div>
                    ))}
                  </article>
                ))
              ) : (
                <Empty>此范围没有匹配资料。</Empty>
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}
type Storage = {
  root: string;
  locations: { name: string; bytes: number; files: number }[];
  externalWrites: string[];
  policy: string;
};
const size = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
export function StoragePage() {
  const data = useResource<Storage>("product/storage");
  const plan = useAction<{
    files: { file: string; bytes: number }[];
    bytes: number;
    token: string;
  }>("product/storage/plan", "清理范围已计算，尚未删除");
  const clean = useAction("product/storage/clean", "已清理确认范围");
  return (
    <>
      <Heading
        title="存储与维护"
        action={
          <Button variant="outline" onClick={() => void data.refetch()}>
            <RefreshCw size={15} />
            重新统计
          </Button>
        }
      />
      <ErrorNotice error={data.error} />
      {data.isPending ? (
        <Busy />
      ) : (
        data.data && (
          <>
            <section className="storage-root">
              <FolderOpen size={24} />
              <div>
                <h2>项目内存储</h2>
                <p className="path-value">{data.data.root}</p>
              </div>
            </section>
            <div className="storage-list">
              {data.data.locations.map((x) => (
                <div key={x.name}>
                  <strong>{x.name}</strong>
                  <span>{x.files.toLocaleString()} 个文件</span>
                  <b>{size(x.bytes)}</b>
                </div>
              ))}
            </div>
            <section className="settings-section">
              <h2>先预览，再清理</h2>
              <p>{data.data.policy}</p>
              <Button
                variant="outline"
                disabled={plan.isPending}
                onClick={() => plan.mutate({})}
              >
                预览可清理范围
              </Button>
              {plan.data && (
                <div className="cleanup-preview">
                  <p>
                    {plan.data.files.length} 个文件 · 预计释放{" "}
                    {size(plan.data.bytes)}
                  </p>
                  <ul>
                    {plan.data.files.slice(0, 30).map((f) => (
                      <li key={f.file}>
                        {f.file} <span>{size(f.bytes)}</span>
                      </li>
                    ))}
                  </ul>
                  {plan.data.files.length > 0 && (
                    <Confirm
                      label="确认清理以上文件"
                      title="清理预览中的临时文件与旧日志？"
                      danger
                      action={() =>
                        clean.mutate(
                          { token: plan.data!.token, confirm: true },
                          { onSuccess: () => plan.reset() },
                        )
                      }
                    >
                      不会删除聊天、session、任务、快照或用户资料。范围改变时会拒绝清理。
                    </Confirm>
                  )}
                </div>
              )}
              <ErrorNotice error={plan.error || clean.error} />
            </section>
            <details className="advanced-panel">
              <summary>仍由系统或第三方管理的位置</summary>
              <ul>
                {data.data.externalWrites.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </details>
          </>
        )
      )}
    </>
  );
}
