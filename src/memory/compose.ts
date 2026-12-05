/**
 * 多记忆组合（接口级 compose）：把多个 Memory 合成一个交给 createMemoryMiddleware——
 * Runner 仍只调一次 load/append。load 结果按顺序拼接（如 BufferMemory 的对话历史 +
 * VectorMemory 的知识注入），append/clear 广播给全部成员。
 */
import type { ChatMessage } from "../core/types/llm.js";
import type { Memory } from "../core/types/memory.js";
import type { RunContext } from "../core/types/run.js";

export function composeMemories(...memories: Memory[]): Memory {
  return {
    async load(ctx: RunContext): Promise<ChatMessage[]> {
      const parts = await Promise.all(memories.map((m) => m.load(ctx)));
      return parts.flat();
    },
    async append(ctx: RunContext, messages: ChatMessage[]): Promise<void> {
      await Promise.all(memories.map((m) => m.append(ctx, messages)));
    },
    async clear(ctx: RunContext): Promise<void> {
      await Promise.all(memories.map((m) => m.clear(ctx)));
    },
  };
}
