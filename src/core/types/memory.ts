/** 记忆契约（实现见 Step3 memory/；一切记忆能力都是本接口的扩展）。 */
import type { ChatMessage } from "./llm.js";
import type { RunContext } from "./run.js";

export interface Memory {
  /** run 开始时调用：返回要注入 prompt 的历史/检索上下文 */
  load(ctx: RunContext): Promise<ChatMessage[]>;
  /** run 结束时调用：Runner 传本次 run 新增的消息增量 */
  append(ctx: RunContext, messages: ChatMessage[]): Promise<void>;
  clear(ctx: RunContext): Promise<void>;
}

/** 压缩结果：压缩后的历史（新数组）+ 是否产生了摘要（透传给 memory_compacted 事件） */
export interface CompressionOutcome {
  messages: ChatMessage[];
  summarized?: boolean;
}

/**
 * 记忆压缩器（端口）：历史超过触发阈值时由 Memory 实现调用，压缩策略由实现方自定义
 * （摘要、截断、滚动窗口、检索重建上下文……）。内置参考实现见 memory/compressors.ts
 * （TruncateCompressor / SummarizeCompressor），经 BufferMemory 的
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
