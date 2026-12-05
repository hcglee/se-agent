/**
 * 循环内压缩中间件（薄内核参考实现）：请求视图级上下文压缩——只在 onLLMCall 前段改写
 * scope.request.messages，state.messages 与持久化不受影响（LangGraph trim/summarize 同语义：
 * 模型"看见"的窗口被压缩，真实历史完整保留）。
 *
 * 触发：估算 token 超过 maxInputTokens。两个机制按序生效，都保证 tool_call/tool_result
 * 配对不拆散（Chat Completions 服务端强校验）：
 * 1. **轮边界裁剪**（跨 run 注入历史场景）：只允许在 user 消息处切割——tool 消息必然与
 *    发起它的 assistant(toolCalls) 处于同一轮内，user 边界整轮同弃绝不拆配对。
 *    保底窗（keepRecent 条）外的历史被裁掉，可选 summarize 生成摘要替代（"[历史摘要]"）；
 *    保底窗仍超预算时从最老的 user 轮开始逐轮丢弃直到进预算。
 * 2. **老工具结果收缩**（纯 ReAct 循环场景）：轮边界裁剪后仍超预算（或无中途 user 边界）时，
 *    把最近 keepRecent 条之外的老 tool 消息内容替换为占位符——消息全保留、只缩内容，配对天然安全。
 * 整个非 system 段在同一轮内且全部是近期消息时放弃压缩（宁可超限不冒险）。
 *
 * 与记忆中间件组合：记忆历史在请求层注入，本中间件应排在数组更靠内（更晚执行），
 * 压缩"注入历史后的完整请求视图"——每条请求都重新注入再重新压缩，语义自洽。
 */
import type { ChatMessage } from "../core/types/llm.js";
import { textContentOf } from "../core/types/content.js";
import type { AgentMiddleware, LLMMiddleware } from "../core/types/middleware.js";

/** 老工具结果收缩占位符前缀（幂等：已收缩的消息不再重复收缩） */
export const SHRUNK_MARK = "[工具结果已压缩";

export interface CompactionOptions {
  /** 触发阈值（估算 token，默认 24000） */
  maxInputTokens?: number;
  /** 尾部保留的最近消息数（轮边界裁剪的保底窗 + 老工具结果收缩的保护窗，默认 12） */
  keepRecent?: number;
  /** 可选摘要器：接收被裁掉的轮次历史，返回摘要文本（不传则直接丢弃） */
  summarize?: (dropped: ChatMessage[]) => Promise<string> | string;
  /** 自定义 token 估算（默认启发式：CJK ≈0.6 token/字、其余 ≈0.25 token/字符 + 每条消息开销） */
  estimateTokens?: (messages: ChatMessage[]) => number;
}

/** 默认 token 估算：按字符类别启发式（不精确，只为阈值触发；精确预算用自定义 estimateTokens） */
export function estimateTokensOf(messages: ChatMessage[]): number {
  let cjk = 0;
  let other = 0;
  const count = (s: string): void => {
    for (const ch of s) {
      if (ch >= "\u3000" && ch <= "\uffef") cjk++;
      else other++;
    }
  };
  for (const m of messages) {
    count(textContentOf(m.content));
    if (m.toolCalls) for (const c of m.toolCalls) count(c.arguments + c.name);
  }
  return Math.ceil(cjk * 0.6 + other * 0.25 + messages.length * 4);
}

export class CompactionMiddleware implements AgentMiddleware {
  readonly name = "compaction";
  private readonly max: number;
  private readonly keep: number;
  private readonly estimate: (messages: ChatMessage[]) => number;

  constructor(private readonly options: CompactionOptions = {}) {
    this.max = options.maxInputTokens ?? 24000;
    this.keep = Math.max(2, options.keepRecent ?? 12);
    this.estimate = options.estimateTokens ?? estimateTokensOf;
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    const messages = scope.request.messages;
    if (this.estimate(messages) <= this.max) {
      await next();
      return;
    }
    // 头部 system 块（连续 system 消息）整体保留
    let sysEnd = 0;
    while (sysEnd < messages.length && messages[sysEnd].role === "system") sysEnd++;
    const head = messages.slice(0, sysEnd);
    const fits = (from: number, msgs: ChatMessage[] = messages) =>
      this.estimate([...head, ...msgs.slice(from)]) <= this.max;

    let work = messages;
    let changed = false;

    // 机制 1：轮边界裁剪（只在 user 消息处切割，整轮同弃）
    const userIdxs: number[] = [];
    for (let i = sysEnd; i < messages.length; i++) {
      if (messages[i].role === "user") userIdxs.push(i);
    }
    if (userIdxs.length) {
      // 保底窗：最近 keepRecent 条，起点回退到 ≤ 窗口的最后一个 user 边界
      let boundary = Math.max(sysEnd, messages.length - this.keep);
      for (const idx of userIdxs) if (idx <= boundary) boundary = idx;
      // 保底窗仍超预算：从更老的轮起逐轮丢弃（boundary 上移）直到进预算或无可再丢
      if (!fits(boundary)) {
        for (const idx of userIdxs) {
          if (idx <= boundary) continue;
          boundary = idx;
          if (fits(idx)) break;
        }
      }
      const dropped = messages.slice(sysEnd, boundary);
      if (dropped.length) {
        const compacted = [...head];
        const summary = this.options?.summarize ? await this.options.summarize(dropped) : "";
        if (summary) compacted.push({ role: "user", content: `[历史摘要] ${summary}` });
        compacted.push(...messages.slice(boundary));
        work = compacted;
        changed = true;
      }
    }

    // 机制 2：老工具结果收缩（对裁剪后的视图再查一次；消息全保留、只缩内容 → 配对天然安全）
    if (this.estimate(work) > this.max) {
      const shrinkFrom = Math.max(0, work.length - this.keep);
      const shrunk = work.map((m, i) => {
        if (
          i < shrinkFrom &&
          m.role === "tool" &&
          typeof m.content === "string" &&
          m.content.length > 0 &&
          !m.content.startsWith(SHRUNK_MARK)
        ) {
          changed = true;
          return { ...m, content: `${SHRUNK_MARK}（原 ${m.content.length} 字符）` };
        }
        return m;
      });
      work = shrunk;
    }

    if (changed) scope.request = { ...scope.request, messages: work };
    await next();
  };
}
