/**
 * BufferMemory：Memory 的基础实现——对话历史缓冲 + 记忆压缩 + 可选 SessionStore 背书。
 *
 * - 跨 run 会话记忆：Runner 在 begin 前调 load()（注入历史）、finally 调 append()（存本 run
 *   增量，即真实对话轮次，不含 system 与注入的历史）——同一 sessionId 连续 run 天然连续对话；
 * - **按会话分桶**（组合层关键语义）：同一个 Memory 实例可服务同一 Agent 的多个会话
 *   （team 成员各轮、org 下属各次委派、super-agent 的 router/ticket:<id>），历史按
 *   sessionId 严格隔离——跨会话零串扰，同会话跨 run 接续；
 * - SessionStore 背书：配置 store 后历史随 append 落盘、load 时从 store 恢复（跨进程记忆；
 *   与挂起恢复的落盘同用 JsonFileStore，PersistedSession.messages 就是为它准备的字段）；
 * - 记忆压缩（吸收 AgentScope CompressionConfig 思路）：load 时超过 maxMessages 触发，
 *   tool_call/tool_result 配对不拆散（tool 消息永远跟随其 assistant 进入保留区），可选经
 *   Model 产出结构化摘要注入历史开头；摘要失败降级为直接截断，不阻断本次 run。压缩策略
 *   本身是端口（MemoryCompressor），内置 Truncate/Summarize 两个参考实现，应用可整体替换。
 */
import type { ChatMessage, Model } from "../core/types/llm.js";
import type { Memory, MemoryCompressor } from "../core/types/memory.js";
import type { RunContext } from "../core/types/run.js";
import type { SessionStore } from "../core/types/storage.js";
import { SummarizeCompressor, TruncateCompressor } from "./compressors.js";

/** 记忆压缩配置（AgentScope CompressionConfig 同款字段） */
export interface CompressionConfig {
  /** 触发阈值：load 时历史超过 maxMessages 条则压缩（默认 40） */
  maxMessages?: number;
  /** 压缩后保留最近 N 条原始消息（默认 4；配对不拆散可能多留几条） */
  keepRecent?: number;
  /** 摘要模型：strategy 为 "summarize" 时用于生成摘要 */
  model?: Model;
  /**
   * 压缩策略（缺省：配了 model 为 "summarize"，否则 "truncate"）：
   * - "summarize"：被压缩旧消息经 model 产出摘要注入历史开头（摘要失败降级为截断，不阻断 run）
   * - "truncate"：直接截断——静默丢历史！每次压缩发 memory_compacted 事件，应用应提示用户
   * - "none"：不压缩，历史无限增长（长会话上下文上限由应用负责）
   */
  strategy?: "summarize" | "truncate" | "none";
  /**
   * 自定义压缩器（MemoryCompressor 端口）：配置后优先于 strategy/model/keepRecent——
   * 摘要、截断之外可自实现滚动窗口、检索重建等任意策略（tool 配对不拆散由实现保证）。
   * strategy: "none" 仍表示完全关闭压缩（优先级最高，compressor 不生效）。
   */
  compressor?: MemoryCompressor;
}

export interface BufferMemoryOptions {
  /** 可选 SessionStore 背书：append 落盘、load 从 store 恢复（跨进程记忆） */
  store?: SessionStore;
  /**
   * 记忆压缩兜底（默认开启！）：历史超过 maxMessages（默认 40）触发压缩，默认策略
   * truncate 保留最近 keepRecent（默认 4）条——旧上下文会被移除并随 store 落盘覆盖。
   * 每次压缩发 MemoryCompactedEvent 类型化事件（instanceof 判别，字段 before/after/
   * removed/summarized），应用据此提示"较早对话已压缩"；strategy:"none" 完全关闭压缩；
   * 也可配自定义 compression.compressor 整体替换压缩策略。
   */
  compression?: CompressionConfig;
}

const DEFAULT_MAX_MESSAGES = 40;
const DEFAULT_KEEP_RECENT = 4;

export class BufferMemory implements Memory {
  /** 会话分桶：同一实例服务多会话（组合层常态）时历史按 sessionId 严格隔离 */
  private sessions = new Map<string, ChatMessage[]>();
  private store?: SessionStore;
  private maxMessages: number;
  private keepRecent: number;
  private summaryModel?: Model;
  private strategy: "summarize" | "truncate" | "none";
  /** 压缩器端口：显式配置优先，否则按策略取内置参考实现（none 时不会被调用） */
  private compressor: MemoryCompressor;

  constructor(options: BufferMemoryOptions = {}) {
    this.store = options.store;
    this.maxMessages = options.compression?.maxMessages ?? DEFAULT_MAX_MESSAGES;
    this.keepRecent = options.compression?.keepRecent ?? DEFAULT_KEEP_RECENT;
    this.summaryModel = options.compression?.model;
    this.strategy = options.compression?.strategy ?? (options.compression?.model ? "summarize" : "truncate");
    this.compressor =
      options.compression?.compressor ??
      (this.strategy === "summarize" && this.summaryModel
        ? new SummarizeCompressor(this.summaryModel, this.keepRecent)
        : new TruncateCompressor(this.keepRecent));
  }

  /** 会话桶（store 背书时桶内以落盘历史为准——load 一次，此后进程内为准） */
  private bucketOf(ctx: RunContext): ChatMessage[] {
    let bucket = this.sessions.get(ctx.sessionId);
    if (!bucket) {
      bucket = [];
      this.sessions.set(ctx.sessionId, bucket);
    }
    return bucket;
  }

  /** run 开始：取本会话历史（store 背书时以落盘历史为准，跨进程），超限则压缩后注入 */
  async load(ctx: RunContext): Promise<ChatMessage[]> {
    const bucket = this.bucketOf(ctx);
    if (this.store) {
      const session = await this.store.load(ctx.sessionId);
      const persisted = session?.messages ?? [];
      bucket.length = 0;
      bucket.push(...persisted);
    }
    if (this.strategy !== "none" && bucket.length > this.maxMessages) await this.compress(ctx, bucket);
    return bucket;
  }

  /** run 结束：增量并入本会话桶；store 背书时整体落盘（save 的 messages 语义为整体替换） */
  async append(ctx: RunContext, increment: ChatMessage[]): Promise<void> {
    const bucket = this.bucketOf(ctx);
    bucket.push(...increment);
    if (this.store) await this.store.save({ sessionId: ctx.sessionId, messages: [...bucket] });
  }

  async clear(ctx: RunContext): Promise<void> {
    this.sessions.delete(ctx.sessionId);
    if (this.store) await this.store.delete(ctx.sessionId);
  }

  /**
   * 压缩：经压缩器端口执行（内置参考实现或应用自定义）。tool_call/tool_result 配对
   * 不拆散由压缩器实现负责（内置见 compressors.ts）。压缩可观测：发 MemoryCompactedEvent
   * 类型化事件（instanceof 判别），应用据此向用户提示"较早对话已压缩"，避免
   * "看得见、模型看不见"的落差。
   */
  private async compress(ctx: RunContext, bucket: ChatMessage[]): Promise<void> {
    const before = bucket.length;
    const outcome = await this.compressor.compress(bucket, ctx);
    if (outcome.messages === bucket) return; // 压缩器判定无可压缩（返回原数组）：不发声不落盘
    bucket.length = 0;
    bucket.push(...outcome.messages);
    ctx.emit({ type: "memory_compacted", before, after: bucket.length, removed: before - bucket.length, summarized: Boolean(outcome.summarized) });
    ctx.logger.info("memory 已压缩", { before, after: bucket.length });
    if (this.store) await this.store.save({ sessionId: ctx.sessionId, messages: [...bucket] });
  }
}
