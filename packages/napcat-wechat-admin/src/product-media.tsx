import { useState } from "react";
import { ArrowLeft, Image as ImageIcon, RefreshCw, Eye } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Heading, ErrorNotice, Empty, Busy } from "@/pages";
import { useResource, useAction, localTime } from "@/lib/api";
type Inspection = {
  id: string;
  state: string;
  stage: string;
  code?: string;
  error?: string;
  answer?: string;
  images: {
    id: string;
    quality: string;
    width: number;
    height: number;
    bytes: number;
  }[];
  sentToWechat: false;
};
type Media = {
  messages: {
    messageId: string;
    peerId: string;
    senderId: string;
    receivedAt: number;
    source: string;
    inspection?: Inspection;
  }[];
  providers: { id: string; name: string; model: string; verified: boolean }[];
};
export function ReceivedImages({ onBack }: { onBack: () => void }) {
  const data = useResource<Media>("product/media"),
    inspect = useAction<Inspection>(
      "product/media/inspect",
      "图片检查已结束，未发送微信",
    );
  const [selected, setSelected] = useState(""),
    [provider, setProvider] = useState(""),
    [question, setQuestion] = useState(
      "请描述这张图片的可见内容，并识别清晰可读的文字。看不清的部分请说明。",
    );
  const current = data.data?.messages.find((m) => m.messageId === selected),
    result = inspect.data ?? current?.inspection;
  return (
    <>
      <Heading
        title="收到的图片"
        action={
          <Button variant="ghost" onClick={onBack}>
            <ArrowLeft size={15} />
            返回对话
          </Button>
        }
      />
      <div className="source-boundary">
        <ImageIcon size={17} />
        <span>真实 NewSync 消息 · 仅现有授权会话</span>
        <span>管理员检查不会自动外发</span>
      </div>
      <ErrorNotice error={data.error} />
      <div className="media-workbench">
        <div className="media-message-list">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void data.refetch()}
          >
            <RefreshCw size={14} />
            刷新消息
          </Button>
          {data.isPending ? (
            <Busy />
          ) : !data.data?.messages.length ? (
            <Empty>授权会话中尚无已收到的图片。</Empty>
          ) : (
            data.data.messages.map((m) => (
              <button
                key={m.messageId}
                aria-pressed={selected === m.messageId}
                onClick={() => {
                  setSelected(m.messageId);
                  inspect.reset();
                }}
              >
                <ImageIcon size={18} />
                <span>
                  <strong>{m.peerId}</strong>
                  <small>{localTime(m.receivedAt)}</small>
                </span>
                {m.inspection && (
                  <small>
                    {m.inspection.state === "complete" ? "已读取" : "失败"}
                  </small>
                )}
              </button>
            ))
          )}
        </div>
        <section className="media-inspection">
          {!current ? (
            <Empty>
              <Eye size={26} />
              选择一条图片消息，检查实际内容和处理阶段。
            </Empty>
          ) : (
            <>
              <h2>图片检查</h2>
              <p className="quiet-note">
                {localTime(current.receivedAt)} · {current.source} ·
                不扩大群聊自动回复条件
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  inspect.mutate({
                    messageId: current.messageId,
                    providerId:
                      provider ||
                      data.data?.providers.find((p) => p.verified)?.id,
                    question,
                  });
                }}
              >
                <label className="product-field">
                  视觉模型
                  <select
                    className="native-select"
                    required
                    value={
                      provider ||
                      data.data?.providers.find((p) => p.verified)?.id ||
                      ""
                    }
                    onChange={(e) => setProvider(e.target.value)}
                  >
                    <option value="">选择已通过视觉检查的模型</option>
                    {data.data?.providers.map((p) => (
                      <option key={p.id} value={p.id} disabled={!p.verified}>
                        {p.name} · {p.model}
                        {p.verified ? "" : "（尚未验证）"}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="product-field">
                  问题
                  <Textarea
                    maxLength={2000}
                    required
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                  />
                </label>
                <Button
                  disabled={
                    inspect.isPending ||
                    !data.data?.providers.some((p) => p.verified)
                  }
                >
                  <Eye size={15} />
                  {inspect.isPending
                    ? "正在取得并理解图片"
                    : "读取并理解 · 不发微信"}
                </Button>
              </form>
              <ErrorNotice error={inspect.error} />
              {result && (
                <div className="inspection-result">
                  {result.images.map((i) => (
                    <figure key={i.id}>
                      <a
                        href={"/webui/api/product/image?id=" + i.id}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <img
                          alt="此消息实际取得并解码的微信图片"
                          src={"/webui/api/product/image?id=" + i.id}
                        />
                      </a>
                      <figcaption>
                        {i.quality} · {i.width} × {i.height} · {i.bytes} 字节
                      </figcaption>
                    </figure>
                  ))}
                  {result.error ? (
                    <div className="error-notice">
                      <strong>
                        {result.stage === "vision"
                          ? "视觉模型失败"
                          : "媒体取得/解码失败"}
                      </strong>
                      <p>
                        {result.code} · {result.error}
                      </p>
                    </div>
                  ) : (
                    <p className="preview-answer">{result.answer}</p>
                  )}
                  <p className="quiet-note">
                    管理员只读检查 · 未发送微信；不代表原会话自动回复验收。
                  </p>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </>
  );
}
