/**
 * 内置记忆压缩器（MemoryCompressor 参考实现）：应用可用自定义压缩器替换（见
 * core/types/memory.ts 端口契约）。
 * - TruncateCompressor：直接截断——保留最近 keepRecent 条，tool_call/tool_result
 *   配对不拆散（tool 消息永远跟随其 assistant(toolCalls) 进入保留区）；
 * - SummarizeCompressor：被压缩旧消息经 Model 产出结构化摘要注入历史开头；摘要失败
 *   降级为直接截断，不阻断本次 run。
 */
import { textContentOf } from "../core/types/content.js";
import type { ChatMessage, Model } from "../core/types/llm.js";
import type { CompressionOutcome, MemoryCompressor } from "../core/types/memory.js";
import type { RunContext } from "../core/types/run.js";

const SUMMARY_SYSTEM =
  "你是对话摘要器。把下面的对话历史压缩为一段摘要，必须保留：用户提供的个人事实（姓名、编号、偏好等）、" +
  "关键决定与数字、未完成的事项。直接输出摘要正文，不要任何前言或解释。";

/** 切割点：保留最近 keepRecent 条；切割点落在 tool 结果上时左移，把它与其 assistant(toolCalls) 一起留在保留区 */
function cutIndex(messages: ChatMessage[], keepRecent: number): number {
  let cut = messages.length - keepRecent;
  while (cut > 0 && messages[cut].role === "tool") cut--;
  return cut;
}

export class TruncateCompressor implements MemoryCompressor {
  constructor(private keepRecent = 4) {}
  compress(messages: ChatMessage[]): CompressionOutcome {
    const cut = cutIndex(messages, this.keepRecent);
    if (cut <= 0) return { messages }; // 无可压缩（保留区已达全部历史）：返回原数组表示 no-op
    return { messages: messages.slice(cut) };
  }
}

export class SummarizeCompressor implements MemoryCompressor {
  constructor(
    private model: Model,
    private keepRecent = 4,
  ) {}
  async compress(messages: ChatMessage[], ctx: RunContext): Promise<CompressionOutcome> {
    const cut = cutIndex(messages, this.keepRecent);
    if (cut <= 0) return { messages };
    const oldPart = messages.slice(0, cut);
    try {
      const summary = await this.summarize(oldPart);
      return {
        messages: [
          { role: "user" as const, content: `[早前对话摘要]\n${summary}` },
          ...messages.slice(cut),
        ],
        summarized: true,
      };
    } catch (e) {
      // 摘要是优化不是正确性：失败降级为直接截断，不阻断本次 run
      ctx.logger.warn("memory 摘要生成失败，降级为截断", { error: String(e) });
      return { messages: messages.slice(cut) };
    }
  }

  private async summarize(oldPart: ChatMessage[]): Promise<string> {
    const transcript = oldPart.map((m) => `${m.role}: ${textContentOf(m.content)}`).join("\n");
    const res = await this.model.complete({
      messages: [
        { role: "system", content: SUMMARY_SYSTEM },
        { role: "user", content: transcript },
      ],
      temperature: 0.2,
    });
    return textContentOf(res.message.content);
  }
}
