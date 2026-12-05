/**
 * 记忆契约（一切皆中间件终态）：记忆能力全部以中间件形态存在——内置参考实现
 * MemoryMiddleware（对话记忆/会话分桶/store 背书/压缩）、KnowledgeMiddleware（RAG 注入），
 * 自定义记忆 = 自写记忆中间件（教程 09 章配方）。本文件只保留压缩端口与向量原语类型。
 */
import type { ChatMessage } from "./llm.js";
import type { RunContext } from "./run.js";

/** 压缩结果：压缩后的历史（新数组）+ 是否产生了摘要（透传给 memory_compacted 事件） */
export interface CompressionOutcome {
  messages: ChatMessage[];
  summarized?: boolean;
}

/**
 * 记忆压缩器（端口）：历史超过触发阈值时由记忆中间件调用，压缩策略由实现方自定义
 * （摘要、截断、滚动窗口、检索重建上下文……）。内置参考实现见 memory/compressors.ts
 * （TruncateCompressor / SummarizeCompressor），经记忆中间件的
 * `compression.compressor` 接入。
 *
 * 契约：返回压缩后的**新数组**（不要原地修改入参——实现以"是否返回原数组"判定无可压缩）；
 * tool_call/tool_result 配对不拆散由实现自行保证（内置实现已处理）。
 */
export interface MemoryCompressor {
  /**
   * 压缩本次历史。
   * @param messages 当前会话的全部对话历史（时间序）——压缩前输入，实现从中决定保留什么
   * @param ctx 运行上下文：sessionId（按会话定制策略）、logger（内部日志 / 降级告警）、
   *   emit（需要时发自定义事件进事件流）
   * @returns 压缩结果：messages 必须是压缩后的**新数组**（返回入参原数组 = 本次无可压缩，
   *   不发事件不落盘）；summarized 表示是否产生了摘要，透传给 memory_compacted 事件
   */
  compress(messages: ChatMessage[], ctx: RunContext): CompressionOutcome | Promise<CompressionOutcome>;
}

export interface VectorItem {
  id: string;
  text: string;
  vector: number[];
  meta?: Record<string, unknown>;
}

export interface VectorSearchHit extends VectorItem {
  score: number;
}

/** 向量存储抽象：Step3 提供 InMemoryVectorStore，可扩展接入任意向量库 */
export interface VectorStore {
  add(items: VectorItem[]): Promise<void>;
  query(vector: number[], k: number): Promise<VectorSearchHit[]>;
  size(): number;
  clear(): void;
  snapshot(): unknown;
  restore(data: unknown): void;
}
