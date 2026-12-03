/**
 * VectorMemory：Memory 的 RAG 实现——run 开始时按用户输入检索知识库，
 * 把命中的资料作为标记消息注入 prompt 头部（模型把它当参考资料读）。
 *
 * 与 BufferMemory 互补：对话记忆管"聊过什么"，向量记忆管"库有什么"。
 * 知识库显式 add() 填充，不自动索引对话增量（对话语义交给 BufferMemory）。
 */
import { textContentOf } from "../../core/types/content.js";
import type { ChatMessage } from "../../core/types/llm.js";
import type { Memory, VectorStore } from "../../core/types/memory.js";
import type { RunContext } from "../../core/types/run.js";
import { hashEmbedding } from "./embedding.js";
import { InMemoryVectorStore } from "./in-memory-store.js";

export interface VectorMemoryOptions {
  /** 向量存储（默认 InMemoryVectorStore；与 knowledge_search 工具共享同一实例即共享知识库） */
  store?: VectorStore;
  /** 文本向量化函数（默认 hashEmbedding；换 embedding 服务时与配套工具共用同一函数） */
  embed?: (text: string) => number[];
  /** 每次检索注入的条数（默认 3） */
  topK?: number;
  /** 最低相似度阈值，低于该分数的命中丢弃（默认 0.1） */
  minScore?: number;
}

export class VectorMemory implements Memory {
  readonly store: VectorStore;
  private embed: (text: string) => number[];
  private topK: number;
  private minScore: number;

  constructor(options: VectorMemoryOptions = {}) {
    this.store = options.store ?? new InMemoryVectorStore();
    this.embed = options.embed ?? ((text) => hashEmbedding(text));
    this.topK = options.topK ?? 3;
    this.minScore = options.minScore ?? 0.1;
  }

  /** 填充知识库（id 自动生成；meta 随条目存储，检索命中时原样带回） */
  async add(items: ReadonlyArray<{ text: string; meta?: Record<string, unknown> }>): Promise<void> {
    const base = this.store.size();
    await this.store.add(
      items.map((it, i) => ({
        id: `kb_${base + i}`,
        text: it.text,
        vector: this.embed(it.text),
        ...(it.meta ? { meta: it.meta } : {}),
      })),
    );
  }

  async load(ctx: RunContext): Promise<ChatMessage[]> {
    const input = ctx.input?.trim();
    if (!input || this.store.size() === 0) return [];
    const hits = (await this.store.query(this.embed(input), this.topK)).filter(
      (h) => h.score >= this.minScore,
    );
    if (!hits.length) return [];
    ctx.logger.debug("vector memory 命中", {
      sessionId: ctx.sessionId,
      hits: hits.map((h) => ({ id: h.id, score: Number(h.score.toFixed(3)) })),
    });
    return [
      {
        role: "user",
        content: `[知识库检索] 以下是与当前问题相关的资料，回答时可引用：\n${hits
          .map((h) => `- ${h.text}`)
          .join("\n")}`,
      },
    ];
  }

  /** 知识库只显式填充，对话增量不进向量库 */
  async append(): Promise<void> {}

  async clear(): Promise<void> {
    this.store.clear();
  }
}
