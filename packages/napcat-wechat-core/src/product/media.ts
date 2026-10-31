import path from "node:path";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { createHash } from "node:crypto";
import sharp from "sharp";
import type { BridgeMessage } from "@napcat-wechat/protocol";
import { BridgeError } from "@napcat-wechat/protocol";
import { imageMime, type ImageDescriptor } from "../protocol/media.js";

export type AcquiredImage = {
  id: string;
  dataUrl: string;
  quality: string;
  width: number;
  height: number;
  bytes: number;
  localMs: number;
  downloadMs: number;
};
export interface MediaInspection {
  id: string;
  messageId: string;
  peerId: string;
  at: number;
  state: "complete" | "failed";
  stage: "acquire" | "vision";
  images: Omit<AcquiredImage, "dataUrl">[];
  answer?: string;
  error?: string;
  code?: string;
  sentToWechat: false;
}
type SavedImage = Omit<AcquiredImage, "dataUrl"> & {
  file: string;
  mime: string;
  sha256: string;
};
export class MediaService {
  readonly dir: string;
  constructor(
    stateDir: string,
    readonly observedMediaDir: string,
    readonly uin?: () => number | undefined,
  ) {
    this.dir = path.join(stateDir, "images");
    mkdirSync(this.dir, { recursive: true });
    // Message attachments are not disposable cache. Cleanup is explicit and never
    // deletes an attachment still referenced by a message or a reply.
  }
  private inside(file: string, root: string) {
    if (!existsSync(file) || !existsSync(root)) return false;
    const rel = path.relative(realpathSync(root), realpathSync(file));
    return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  }
  read(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new BridgeError("ERR_IMAGE_ID", "图片 ID 无效");
    const metaFile = path.join(this.dir, id + ".json");
    if (existsSync(metaFile)) {
      const meta = JSON.parse(readFileSync(metaFile, "utf8")) as SavedImage;
      if (
        !this.inside(meta.file, this.dir) &&
        !this.inside(meta.file, this.observedMediaDir)
      )
        throw new BridgeError("ERR_IMAGE_PATH", "图片归属路径无效");
      const content = readFileSync(meta.file);
      if (createHash("sha256").update(content).digest("hex") !== meta.sha256)
        throw new BridgeError(
          "ERR_IMAGE_INTEGRITY",
          "已保存图片内容变化，拒绝预览或模型输入",
        );
      return { content, mime: meta.mime, meta };
    }
    const old = path.join(this.dir, id + ".image");
    if (!existsSync(old))
      throw new BridgeError(
        "ERR_IMAGE_UNAVAILABLE",
        "此图片尚未取得可解码内容",
      );
    const content = readFileSync(old);
    return { content, mime: imageMime(content), meta: undefined };
  }
  input(id: string) {
    const { content, mime } = this.read(id);
    return `data:${mime};base64,${content.toString("base64")}`;
  }
  private descriptor(
    m: BridgeMessage,
    resourceId?: string,
  ): ImageDescriptor | undefined {
    if (!resourceId || !/^[a-f0-9]{64}$/.test(resourceId) || !this.uin?.())
      return;
    const f = path.join(
      this.observedMediaDir,
      String(this.uin()),
      resourceId + ".json",
    );
    if (!existsSync(f)) return;
    const d = JSON.parse(readFileSync(f, "utf8")) as ImageDescriptor;
    if (d.messageId !== `${m.peerId}:${m.serverMessageId}`)
      throw new BridgeError("ERR_IMAGE_OWNER", "媒体描述不属于此消息");
    return d;
  }
  async acquire(
    m: BridgeMessage,
    signal: AbortSignal,
  ): Promise<AcquiredImage[]> {
    const images: AcquiredImage[] = [];
    for (const [index, s] of m.message.entries()) {
      if (s.type !== "image") continue;
      const acquiredAt = Date.now();
      let downloadMs = 0;
      if (images.length >= 4)
        throw new BridgeError("ERR_IMAGE_LIMIT", "单轮最多处理四张图片");
      const id = createHash("sha256")
        .update(`${m.peerId}:${m.id}:${index}`)
        .digest("hex");
      const d = this.descriptor(m, s.data.resourceId);
      if (d?.inlineError === "length-mismatch")
        throw new BridgeError(
          "ERR_IMAGE_LENGTH",
          "本消息 ImgBuf 长度与其描述不符，拒绝将错误资源交给模型",
        );
      let b: Buffer,
        file = s.data.file,
        quality = "inline · 原图级别未确认";
      if (this.inside(file, this.observedMediaDir)) b = readFileSync(file);
      else {
        const ref = d?.resources.find((r) =>
          r.reference.startsWith("https://"),
        );
        const url = ref?.reference ?? s.data.url;
        if (!url) {
          const tiers = d?.resources.map((r) => r.quality).join("、") || "无";
          throw new BridgeError(
            "ERR_IMAGE_CDN_REFERENCE",
            `NewSync 未包含可解码 ImgBuf。已保留 ${tiers} 资源描述；${d?.resources.some((r) => r.aesKey) ? "媒体密钥存在" : "媒体密钥未提供"}。资源标识不是 HTTPS URL，当前 PC 协议缺少可验证的 CDN fileid 下载握手，不能套用 iLink/公众号接口或客户端附件目录。`,
          );
        }
        const u = new URL(url);
        if (
          u.protocol !== "https:" ||
          u.username ||
          u.password ||
          u.port ||
          !/(^|\.)(qpic\.cn|weixin\.qq\.com|wx\.qq\.com)$/.test(u.hostname)
        )
          throw new BridgeError(
            "ERR_IMAGE_URL",
            "图片不是允许的微信 HTTPS 媒体地址",
          );
        const downloadAt = Date.now();
        const response = await fetch(u, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
          redirect: "error",
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new BridgeError(
            "ERR_IMAGE_DOWNLOAD",
            `微信图片下载 HTTP ${response.status}`,
          );
        }
        if (!response.body)
          throw new BridgeError("ERR_IMAGE_DOWNLOAD", "微信图片下载未返回内容");
        const reader = response.body.getReader(),
          parts: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 10 * 1024 * 1024)
              throw new BridgeError("ERR_IMAGE_LIMIT", "图片超过 10 MiB");
            parts.push(value);
          }
        } finally {
          await reader.cancel();
        }
        b = Buffer.concat(parts);
        downloadMs = Date.now() - downloadAt;
        quality = ref?.quality ?? "HTTPS · 级别未确认";
        try {
          imageMime(b);
        } catch {
          throw new BridgeError(
            "ERR_IMAGE_DECRYPT",
            "下载结果不是明文图片；此 PC CDN 格式的加密模式尚未被真实报文证实，未猜测密钥或偏移，未调用视觉模型",
          );
        }
        if (ref?.size && b.length !== ref.size)
          throw new BridgeError(
            "ERR_IMAGE_LENGTH",
            "下载资源长度与本消息描述不符",
          );
        if (ref?.md5 && createHash("md5").update(b).digest("hex") !== ref.md5)
          throw new BridgeError(
            "ERR_IMAGE_INTEGRITY",
            "下载资源摘要与本消息描述不符",
          );
        const hash = createHash("sha256").update(b).digest("hex");
        file = path.join(this.dir, hash + ".image");
        if (!existsSync(file)) writeFileSync(file, b, { mode: 0o600 });
      }
      signal.throwIfAborted();
      if (b.length > 10 * 1024 * 1024)
        throw new BridgeError("ERR_IMAGE_LIMIT", "图片超过 10 MiB");
      let mime: string, width: number, height: number;
      try {
        mime = imageMime(b);
        const decoder = sharp(b, {
          limitInputPixels: 32_000_000,
          failOn: "error",
        });
        const meta = await decoder.metadata();
        await decoder.clone().stats();
        width = meta.width!;
        height = meta.height!;
        if (!width || !height) throw new Error("dimensions");
      } catch {
        throw new BridgeError(
          "ERR_IMAGE_DECODE",
          "图片签名存在但解码失败或像素超过 3200 万；未调用视觉模型",
        );
      }
      signal.throwIfAborted();
      const saved: SavedImage = {
        id,
        file,
        mime,
        quality,
        width,
        height,
        bytes: b.length,
        sha256: createHash("sha256").update(b).digest("hex"),
        localMs: Date.now() - acquiredAt - downloadMs,
        downloadMs,
      };
      writeFileSync(path.join(this.dir, id + ".json"), JSON.stringify(saved), {
        mode: 0o600,
      });
      images.push({
        id,
        dataUrl: `data:${mime};base64,${b.toString("base64")}`,
        quality,
        width,
        height,
        bytes: b.length,
        localMs: saved.localMs,
        downloadMs,
      });
    }
    return images;
  }
}
