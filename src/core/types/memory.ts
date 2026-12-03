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
