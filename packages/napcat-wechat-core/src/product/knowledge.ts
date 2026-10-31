import path from "node:path";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { BridgeError } from "@napcat-wechat/protocol";
import { atomicJson, readJson } from "../protocol/session.js";
import {
  ProductStore,
  type DocumentRecord,
  type Chunk,
  type Source,
} from "./store.js";
import { embed, embeddingFingerprint, rerank } from "./provider.js";
import { workerEnvironment } from '../paths.js';

export class KnowledgeService {
  private jobs = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();
  constructor(
    readonly store: ProductStore,
    readonly root: string,
  ) {}
  private indexFile(id: string) {
    return path.join(this.store.dir, "knowledge-index", id + ".json");
  }
  chunks(id: string): Chunk[] {
    const d = this.store.value.documents.find((d) => d.id === id);
    if (!d) throw new BridgeError("ERR_NOT_FOUND", "文档不存在");
    return existsSync(this.indexFile(id))
      ? (readJson(this.indexFile(id)) as Chunk[])
      : [];
  }
  upload(kbId: string, name: string, content: Buffer) {
    if (!this.store.value.knowledge.some((k) => k.id === kbId))
      throw new BridgeError("ERR_NOT_FOUND", "知识库不存在");
    if (
      !/\.(txt|md|markdown|csv|json|pdf|docx)$/i.test(name) ||
      name.length > 200 ||
      /[\\/\x00-\x1f]/.test(name)
    )
      throw new BridgeError(
        "ERR_DOCUMENT_FORMAT",
        "请选择 TXT、Markdown、文本 PDF 或 DOCX，文件名不能包含目录",
      );
    if (!content.length || content.length > 10 * 1024 * 1024)
      throw new BridgeError("ERR_DOCUMENT_SIZE", "文档须为 1 字节～10 MiB");
    const id = randomUUID(),
      file = path.join(
        this.store.dir,
        "uploads",
        id + path.extname(name).toLowerCase(),
      );
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, { mode: 0o600 });
    const d: DocumentRecord = {
      id,
      kbId,
      name,
      file,
      status: "parsing",
      chunkCount: 0,
      createdAt: Date.now(),
    };
    this.store.value.documents.push(d);
    this.store.persist();
    this.index(id);
    return d;
  }
  index(id: string) {
    if (this.jobs.has(id))
      throw new BridgeError("ERR_INDEX_BUSY", "此文档正在处理");
    const d = this.store.value.documents.find((d) => d.id === id);
    if (!d) throw new BridgeError("ERR_NOT_FOUND", "文档不存在");
    const k = this.store.value.knowledge.find((k) => k.id === d.kbId)!;
    const p = this.store.provider(k.embeddingId, "embedding"),
      fingerprint = embeddingFingerprint(p);
    const controller = new AbortController();
    d.status = "parsing";
    d.error = undefined;
    this.store.persist();
    const promise = (async () => {
      const parsed = await new Promise<{
        chunks: string[];
        textLength: number;
      }>((resolve, reject) => {
        const child = spawn(
          process.env.NAPCAT_PYTHON ||
            (existsSync(path.join(this.root, ".venv/Scripts/python.exe"))
              ? path.join(this.root, ".venv/Scripts/python.exe")
              : "python"),
          ["-X", "utf8", path.join(process.env.NAPCAT_RESOURCE_ROOT || this.root, "runtime/knowledge_worker.py")],
          {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: workerEnvironment(this.root),
            signal: controller.signal,
          },
        );
        let output = "",
          bytes = 0;
        const timer = setTimeout(() => {
          child.kill();
          reject(
            new BridgeError(
              "ERR_DOCUMENT_TIMEOUT",
              "文档解析超过 60 秒，请拆分文件后重试",
            ),
          );
        }, 60000);
        child.stdout.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 8 * 1024 * 1024) {
            child.kill();
            reject(
              new BridgeError(
                "ERR_DOCUMENT_SIZE",
                "解析内容超过 8 MiB，请拆分文件",
              ),
            );
          } else output += chunk.toString("utf8");
        });
        // Library diagnostics may contain document material; do not put stderr in product logs.
        child.stderr.resume();
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timer);
          try {
            const result = JSON.parse(output);
            if (code || result.error)
              reject(
                new BridgeError(
                  "ERR_DOCUMENT_PARSE",
                  result.error ?? "解析器异常退出",
                ),
              );
            else resolve(result);
          } catch {
            reject(
              new BridgeError(
                "ERR_DOCUMENT_PARSE",
                "解析器未返回有效结果，请运行项目 setup 安装 pypdf/python-docx，并核对文件格式",
              ),
            );
          }
        });
        child.stdin.end(
          JSON.stringify({
            path: d.file,
            name: d.name,
            chunkSize: k.chunkSize,
            overlap: k.overlap,
          }),
        );
      });
      d.status = "indexing";
      this.store.persist();
      const rows: Chunk[] = [];
      for (let start = 0; start < parsed.chunks.length; start += 32) {
        if (controller.signal.aborted || !this.store.value.settings.knowledge)
          throw new BridgeError(
            "ERR_CANCELLED",
            "知识库已关闭或索引已取消，未继续调用嵌入服务",
          );
        const texts = parsed.chunks.slice(start, start + 32),
          vectors = await embed(p, texts, controller.signal);
        if (rows.length && rows[0].vector.length !== vectors[0].length)
          throw new BridgeError(
            "ERR_INDEX_DIMENSIONS",
            "嵌入服务在索引过程中改变了向量维度，请固定模型后重建",
          );
        rows.push(
          ...texts.map((text, i) => ({
            id: `${id}:${start + i}`,
            documentId: id,
            text,
            vector: vectors[i],
          })),
        );
      }
      if (controller.signal.aborted) return;
      if (
        embeddingFingerprint(
          this.store.provider(k.embeddingId, "embedding"),
        ) !== fingerprint
      )
        throw new BridgeError(
          "ERR_INDEX_CHANGED",
          "索引过程中嵌入配置已改变，请重建",
        );
      atomicJson(this.indexFile(id), rows);
      d.status = "ready";
      d.chunkCount = rows.length;
      d.fingerprint = fingerprint;
      d.dimensions = rows[0]?.vector.length;
      this.store.persist();
    })()
      .catch((e) => {
        if (this.store.value.documents.includes(d)) {
          d.status = "error";
          d.error = this.store.safeError(e);
          this.store.persist();
        }
      })
      .finally(() => this.jobs.delete(id));
    this.jobs.set(id, { controller, promise });
    return d;
  }
  remove(id: string) {
    const d = this.store.value.documents.find((d) => d.id === id);
    if (!d) throw new BridgeError("ERR_NOT_FOUND", "文档不存在");
    this.jobs.get(id)?.controller.abort();
    this.store.value.documents = this.store.value.documents.filter(
      (d) => d.id !== id,
    );
    for (const file of [d.file, this.indexFile(id)])
      if (existsSync(file)) unlinkSync(file);
    this.store.persist();
  }
  invalidate(kbId: string) {
    for (const d of this.store.value.documents.filter((d) => d.kbId === kbId)) {
      this.jobs.get(d.id)?.controller.abort();
      d.status = "rebuild";
      d.error = "嵌入模型或分块配置改变，必须重新索引后才能检索";
    }
    this.store.persist();
  }
  cancel() {
    for (const j of this.jobs.values()) j.controller.abort();
  }
  async close() {
    this.cancel();
    await Promise.all([...this.jobs.values()].map((j) => j.promise));
  }
  async retrieve(
    ids: string[],
    query: string,
    signal: AbortSignal,
  ): Promise<Source[]> {
    if (!this.store.value.settings.knowledge)
      throw new BridgeError("ERR_MODULE_DISABLED", "知识库检索已关闭");
    const results: Source[] = [];
    for (const id of ids) {
      if (signal.aborted || !this.store.value.settings.knowledge)
        throw new BridgeError("ERR_CANCELLED", "知识检索已取消");
      const k = this.store.value.knowledge.find((k) => k.id === id);
      if (!k)
        throw new BridgeError("ERR_KNOWLEDGE_BINDING", "绑定的知识库已不存在");
      const p = this.store.provider(k.embeddingId, "embedding"),
        docs = this.store.value.documents.filter((d) => d.kbId === id);
      if (
        docs.some(
          (d) =>
            d.status === "ready" && d.fingerprint !== embeddingFingerprint(p),
        )
      )
        this.invalidate(id);
      if (docs.some((d) => d.status === "rebuild"))
        throw new BridgeError(
          "ERR_INDEX_REBUILD",
          `知识库「${k.name}」索引不兼容，请重新索引`,
        );
      const ready = docs.filter((d) => d.status === "ready");
      if (!ready.length)
        throw new BridgeError(
          "ERR_INDEX_EMPTY",
          `知识库「${k.name}」尚无可用索引，请检查文档状态`,
        );
      const [v] = await embed(p, [query.slice(0, 8000)], signal);
      if (ready.some((d) => d.dimensions !== v.length)) {
        this.invalidate(id);
        throw new BridgeError(
          "ERR_INDEX_DIMENSIONS",
          `知识库「${k.name}」向量维度改变，必须重新索引`,
        );
      }
      const norm = Math.sqrt(v.reduce((n, x) => n + x * x, 0));
      let hits = ready.flatMap((d) =>
        this.chunks(d.id).map((c) => ({
          title: d.name,
          documentId: d.id,
          chunkId: c.id,
          text: c.text,
          retrievedAt: Date.now(),
          score:
            c.vector.reduce((n, x, i) => n + x * v[i], 0) /
            (norm * Math.sqrt(c.vector.reduce((n, x) => n + x * x, 0))),
        })),
      );
      hits.sort((a, b) => b.score - a.score);
      hits = hits.slice(0, 20);
      if (k.rerankId && hits.length) {
        if (signal.aborted || !this.store.value.settings.knowledge)
          throw new BridgeError("ERR_CANCELLED", "知识检索已取消");
        const rank = await rerank(
          this.store.provider(k.rerankId, "rerank"),
          query,
          hits.map((h) => h.text),
          signal,
        );
        hits = rank.map((r) => ({
          ...hits[r.index],
          score: r.relevance_score,
        }));
      }
      results.push(...hits.slice(0, k.topK));
    }
    return results;
  }
}
