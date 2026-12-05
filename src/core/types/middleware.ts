/**
 * Middleware 契约：分阶段洋葱中间件（对齐 AgentScope 的分阶段设计，
 * 采用 se-agent 的函数式形状）。内核之上的第一扩展点。
 *
 * - 每个阶段都是洋葱包裹：middleware[0] 在最外层，数组顺序 = 注册顺序
 * - 不调用 next() 即**接管该阶段**（短路，如缓存命中、mock 注入）
 * - next(patch?) 可**显式覆盖**该阶段输入（等价于直接改 scope，优先级更高）
 * - 异常沿洋葱链向外传播，middleware 可捕获后重新 next() 实现重试
 */
import type { LLMRequest, LLMResponse, ToolCall } from "./llm.js";
import type { ChatMessage } from "./llm.js";
import type { Tool, ToolResult } from "./tool.js";
import type { AgentRunResult, RunContext, RunInput, RunWarning } from "./run.js";

// ---------- 阶段零：整次 run ----------

export interface RunScope {
  run: RunContext;
  /** 本次 run 的原始输入 */
  input: RunInput;
  /** next() 之后可读可改（收尾/审计/结果加工） */
  result?: AgentRunResult;
  /** next() 之后由内核填充：本次 run 新增的消息增量（记忆落账等收尾用） */
  messages?: ChatMessage[];
  /** 非致命告警收集（内核创建；收尾中间件如 memory.append 失败时 push，随 AgentRunResult.warnings 透出） */
  warnings: RunWarning[];
  /** 由 middleware 自行记录；错误沿链向外传播 */
  error?: unknown;
}

export type RunMiddleware = (
  scope: RunScope,
  next: (patch?: { result?: AgentRunResult }) => Promise<void>,
) => Promise<void>;

// ---------- 阶段一：LLM 调用 ----------

export interface LLMCallScope {
  run: RunContext;
  /** next() 之前可改写（注入上下文/切换模型/打限流标记） */
  request: LLMRequest;
  /** next() 之后可读可改（脱敏/统计/缓存写入） */
  response?: LLMResponse;
  /** 由 middleware 自行记录待重试的异常 */
  error?: unknown;
}

export type LLMMiddleware = (
  scope: LLMCallScope,
  next: (patch?: { request?: LLMRequest }) => Promise<void>,
) => Promise<void>;

// ---------- 阶段二：工具执行 ----------

export interface ActingScope {
  run: RunContext;
  step: number;
  /** 本轮待执行的工具调用（可经 next({calls}) 覆盖/增删） */
  calls: ToolCall[];
  /** next() 之后可读可改（审计/改写结果） */
  results?: ToolResult[];
  error?: unknown;
}

export type ActingMiddleware = (
  scope: ActingScope,
  next: (patch?: { calls?: ToolCall[] }) => Promise<void>,
) => Promise<void>;

// ---------- 组合 ----------

/**
 * 一个中间件可选实现任意阶段子集（对齐 AgentScope `implemented()` 分桶反射的语义，
 * 这里用可选属性 + 运行时过滤实现）。这是内核之上唯一的"过程包裹"扩展点
 * （逐调用权限决策内聚在工具声明的 permission 字段，不属于包裹语义）。
 *
 * 能力收敛（一切皆中间件）：内置扩展（记忆/技能/后台任务/知识库/todo/结构化输出/
 * 护栏/压缩/重试）全部是 AgentMiddleware 实现，统一 `new XxxMiddleware(...)` 放进
 * config.middleware 显式挂载。加功能 = 写一个中间件 + 挂载，核心循环不变。
 */
export interface AgentMiddleware {
  /** 日志与调试用 */
  name?: string;
  /**
   * 中间件贡献的工具（Agent 装配期注册进 registry，走标准执行路径——事件齐全）。
   * 内置扩展的"工具注入"由此声明，而非在 onLLMCall 里 patch request.tools。
   */
  tools?: Tool[];
  /** 包裹整次 run（外→内第一层；错误也会经过这里，可捕获记录后再抛出） */
  onRun?: RunMiddleware;
  /** 包裹每次 LLM 调用；洋葱最内层为实际 Provider 调用（流式止步于此） */
  onLLMCall?: LLMMiddleware;
  /** 包裹每轮工具执行批次；洋葱最内层为批量执行 + tool 消息按序回填（工具级 permission 在内层逐调用执行） */
  onActing?: ActingMiddleware;
}
