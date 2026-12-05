/**
 * 知识库中间件（Step7 能力收敛示范——"要加知识库就是加一个中间件"）：
 * - RAG 自动注入：每次 run 首次请求按用户输入检索 top-k，结果追加进 system
 *   （恢复重放 run 跳过：state 已含历史，避免重复注入）
 * - 工具注入：knowledge_search（模型按需主动检索，多轮/改写查询词）
 * 文档经 hashEmbedding 离线确定性向量化进 InMemoryVectorStore（零外部服务；
 * 换向量库 = 换传 store/embed 参数）。
 */
import type { AgentMiddleware, LLMMiddleware } from "../core/types/middleware.js";
import type { VectorStore } from "../core/types/memory.js";
import type { Tool } from "../core/types/tool.js";
import { InMemoryVectorStore } from "../memory/vector/in-memory-store.js";
import { hashEmbedding } from "../memory/vector/embedding.js";
import { createKnowledgeSearchTool } from "../tools/knowledge-search.js";
import { appendToSystem } from "./inject.js";

export interface KnowledgeMiddlewareOptions {
  /** 知识文档（每条一个字符串；建议单条一个主题，过长自行拆分） */
  documents: string[];
  /** 自动注入条数（默认 2；knowledge_search 工具默认 3） */
  topK?: number;
  /** 最低相似度阈值（默认 0.1） */
  minScore?: number;
  /** 向量库（默认内置 InMemoryVectorStore；传共享实例即与其他扩展共享知识库） */
  store?: VectorStore;
  /** 向量化函数（默认 hashEmbedding；写入与检索必须同一函数） */
  embed?: (text: string) => number[];
}

export class KnowledgeMiddleware implements AgentMiddleware {
  readonly name = "knowledge";
  readonly tools: Tool[];
  private readonly embed: (text: string) => number[];
  private readonly store: VectorStore;
  private readonly topK: number;
  private readonly minScore: number;
  /** 预建索引（懒执行一次；add 非幂等 push，禁止重复索引） */
  private readonly indexed: Promise<unknown>;

  constructor(options: KnowledgeMiddlewareOptions) {
    this.embed = options.embed ?? ((text) => hashEmbedding(text));
    this.store = options.store ?? new InMemoryVectorStore();
    this.topK = options.topK ?? 2;
    this.minScore = options.minScore ?? 0.1;
    this.indexed = this.store.add(
      options.documents.map((text, i) => ({
        id: `kb-${i + 1}`,
        text,
        vector: this.embed(text),
        meta: { index: i + 1 },
      })),
    );
    this.tools = [
      createKnowledgeSearchTool({
        store: this.store,
        embed: this.embed,
        ...(options.topK !== undefined ? { topK: options.topK } : {}),
        minScore: this.minScore,
      }),
    ];
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    if (!scope.run.resumed) {
      await this.indexed;
      const input = scope.run.input ?? "";
      if (input) {
        const hits = (await this.store.query(this.embed(input), this.topK)).filter(
          (h) => h.score >= this.minScore,
        );
        if (hits.length) {
          const block = `\n\n[知识库检索（依据用户输入自动检索）]\n${hits
            .map((h, i) => `${i + 1}. ${h.text}（相关度 ${h.score.toFixed(3)}）`)
            .join("\n")}`;
          scope.request = appendToSystem(scope.request, block);
        }
      }
    }
    await next();
  };
}
