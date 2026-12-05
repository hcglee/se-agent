/**
 * 记忆中间件（一切皆中间件终态）：对话记忆、会话分桶、store 背书、压缩全部内聚于此——
 * Runner 不再感知 memory，框架也没有独立的记忆组件层。语义取舍（LangGraph summarization
 * 同款）：记忆进"请求层"而非状态层——state.messages 只含本次 run（持久化/策略视图不受
 * 影响），历史由中间件在每次请求注入到 user 消息之前。
 *
 * - load：run 开始（onRun 前段）取本会话历史（store 背书时以落盘历史为准，跨进程），
 *   超过压缩阈值先压缩再注入；恢复重放 run（ctx.resumed）state 已含历史，跳过
 * - 注入：每次 LLM 调用都把历史垫在本次消息之前（state 不含历史，注入须逐步进行）
 * - append：run 结束（onRun 后段）用 RunScope.messages（内核填充的本次增量）并入会话桶；
 *   store 背书时整体落盘；失败只告警不阻断 run（错误不中断循环原则）
 * - 压缩：MemoryCompressor 端口（内置 Truncate/Summarize 参考实现，应用可整体替换），
 *   tool_call/tool_result 配对不拆散由压缩器负责；每次压缩发 memory_compacted 事件
 *
 * 并发安全（双层隔离）：历史视图按 runId 隔离（组合层常态 = 同一 Agent 实例并发多会话，
 * team/org/super-agent 皆是）——并发 run 各自注入各自的会话历史，互不串扰；会话桶按
 * sessionId 严格隔离——同一实例服务多会话，跨会话零串扰、同会话跨 run 接续。
 *
 * 自定义记忆 = 写一个中间件（教程 09 章配方）：onRun 前段注入历史、onLLMCall 用
 * injectAfterSystem 垫进请求、onRun 后段用 scope.messages 落账（失败推 scope.warnings
 * + 发 memory_warning）、finally 清理——本类即该配方的内置参考实现，接入 Redis/Mem0
 * 等真实存储时照抄四段式即可。
 */
import type { ChatMessage, Model } from "../core/types/llm.js";
import type { MemoryCompressor } from "../core/types/memory.js";
import type { AgentMiddleware, LLMMiddleware, RunMiddleware } from "../core/types/middleware.js";
import type { RunContext } from "../core/types/run.js";
import type { SessionStore } from "../core/types/storage.js";
import { SummarizeCompressor, TruncateCompressor } from "../memory/compressors.js";
import { injectAfterSystem } from "./inject.js";

/** 记忆压缩配置（AgentScope CompressionConfig 同款字段） */
export interface CompressionConfig {
  /** 触发阈值：run 开始取历史时超过 maxMessages 条则压缩（默认 40） */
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

export interface MemoryMiddlewareOptions {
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

export class MemoryMiddleware implements AgentMiddleware {
  readonly name = "memory";
  /** 运行中 run 的历史视图（runId → 该 run 注入的会话历史活引用）；run 收场即清理 */
  private histories = new Map<string, ChatMessage[]>();
  /** 会话分桶：同一实例服务多会话（组合层常态）时历史按 sessionId 严格隔离 */
  private sessions = new Map<string, ChatMessage[]>();
  private readonly store?: SessionStore;
  private readonly maxMessages: number;
  private readonly keepRecent: number;
  private readonly summaryModel?: Model;
  private readonly strategy: "summarize" | "truncate" | "none";
  /** 压缩器端口：显式配置优先，否则按策略取内置参考实现（none 时不会被调用） */
  private readonly compressor: MemoryCompressor;

  constructor(options: MemoryMiddlewareOptions = {}) {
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

  /** 清空指定会话的历史（内存桶 + store 落盘）：退出登录、重置会话等场景使用 */
  async clear(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    if (this.store) await this.store.delete(sessionId);
  }

  /** 会话桶（store 背书时桶内以落盘历史为准——run 开始恢复一次，此后进程内为准） */
  private bucketOf(sessionId: string): ChatMessage[] {
    let bucket = this.sessions.get(sessionId);
    if (!bucket) {
      bucket = [];
      this.sessions.set(sessionId, bucket);
    }
    return bucket;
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

  onRun: RunMiddleware = async (scope, next) => {
    if (!scope.run.resumed) {
      // load：取本会话历史（store 背书时以落盘历史为准），超限先压缩——
      // histories 存桶的活引用：压缩/append 对同 run 后续 LLM 调用可见
      const bucket = this.bucketOf(scope.run.sessionId);
      if (this.store) {
        const session = await this.store.load(scope.run.sessionId);
        const persisted = session?.messages ?? [];
        bucket.length = 0;
        bucket.push(...persisted);
      }
      if (this.strategy !== "none" && bucket.length > this.maxMessages) {
        await this.compress(scope.run, bucket);
      }
      this.histories.set(scope.run.runId, bucket);
    } else {
      // 恢复重放：state 已含历史，不再注入（仍置空数组，保持 onLLMCall 无 undefined 分支）
      this.histories.set(scope.run.runId, []);
    }
    try {
      await next();
      if (scope.messages?.length) {
        try {
          // append：本次 run 增量并入会话桶；store 背书时整体落盘
          const bucket = this.bucketOf(scope.run.sessionId);
          bucket.push(...scope.messages);
          if (this.store) await this.store.save({ sessionId: scope.run.sessionId, messages: [...bucket] });
        } catch (e) {
          // 记忆落账失败：run 不失败（错误不中断循环），但必须可观测——
          // memory_warning 类型化事件 + scope.warnings（随 AgentRunResult.warnings 透出）
          scope.warnings.push({
            kind: "memory",
            message: "memory.append 失败（本轮对话未进入历史，下轮可能丢失上下文）",
            error: String(e),
          });
          scope.run.emit({ type: "memory_warning", phase: "append", error: String(e) });
          scope.run.logger.warn("memory.append 失败", { error: String(e) });
        }
      }
    } finally {
      this.histories.delete(scope.run.runId);
    }
  };

  onLLMCall: LLMMiddleware = async (scope, next) => {
    const history = this.histories.get(scope.run.runId);
    if (history?.length) {
      scope.request = injectAfterSystem(scope.request, history);
    }
    await next();
  };
}
