/**
 * knowledge_search 工具：把 VectorStore 暴露给模型——RAG 自动注入（KnowledgeMiddleware）
 * 之外的第二种知识获取路径，由模型按需主动检索（ReAct 循环内多轮检索、自主改写查询词）。
 *
 * 与 task-tools 同款手写 JSON Schema（zod 只允许出现在 zod-tool.ts，本工具参数简单，
 * 无需 zod 校验）。与 KnowledgeMiddleware 共享同一 store + embed 即共享同一知识库与向量空间。
 */
import type { VectorStore } from "../core/types/memory.js";
import type { Tool } from "../core/types/tool.js";
import { hashEmbedding } from "../memory/vector/embedding.js";

export interface KnowledgeSearchOptions {
  /** 向量存储（与 KnowledgeMiddleware 传同一实例即共享知识库） */
  store: VectorStore;
  /** 文本向量化函数（默认 hashEmbedding；必须与写入知识库时用的同一函数） */
  embed?: (text: string) => number[];
  /** 默认返回条数（模型可用 k 参数覆盖；默认 3） */
  topK?: number;
  /** 最低相似度阈值（默认 0.1） */
  minScore?: number;
}

export function createKnowledgeSearchTool(options: KnowledgeSearchOptions): Tool {
  const embed = options.embed ?? ((text) => hashEmbedding(text));
  const topK = options.topK ?? 3;
  const minScore = options.minScore ?? 0.1;
  return {
    name: "knowledge_search",
    description:
      "在知识库中检索与查询相关的资料（公司制度、产品信息、领域知识等）。需要不在对话中的事实信息时调用。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词或问题" },
        k: { type: "number", description: "返回条数，默认 3" },
      },
      required: ["query"],
    },
    async execute(args) {
      const k = Number(args.k) > 0 ? Number(args.k) : topK;
      const hits = (await options.store.query(embed(String(args.query ?? "")), k)).filter(
        (h) => h.score >= minScore,
      );
      if (!hits.length) return "知识库中没有相关资料";
      return hits.map((h, i) => `${i + 1}. ${h.text}（相关度 ${h.score.toFixed(3)}）`).join("\n");
    },
  };
}
