/**
 * se-agent 事件：SEEvent 基类 + 具体子类体系。
 * 消费侧用 `ev instanceof TextDeltaEvent` 判别，instanceof 收窄即得完整字段类型（参照
 * OpenAI Agents SDK 的 RunItem 类体系）。Runner 内部发射用 SeedEvent 纯数据联合，
 * 在 emit 边界经 toEvent 统一构造为类实例并填充基座字段。
 */
import type { ChatMessage, FinishReason, TokenUsage, ToolCall } from "./llm.js";
import type { ToolResult } from "./tool.js";

export type PauseReason = "interrupted" | "approval" | "external";

/** 事件基座字段：由 Runner 统一填充，业务代码无需关心 */
export interface SEEventBase {
  ts: number;
  runId: string;
  /** 子 Agent 事件携带父 runId */
  parentRunId?: string;
  agentName: string;
  sessionId: string;
  /** run 内单调递增序号（Runner 填充，从 1 开始）：配合 run.from(seq) 断点重放 */
  seq?: number;
}

/** 事件基类：只承载基座字段与 type 名，具体业务字段在子类上 */
export class SEEvent {
  declare readonly ts: number;
  declare readonly runId: string;
  declare readonly parentRunId?: string;
  declare readonly agentName: string;
  declare readonly sessionId: string;
  /** run 内单调递增序号（Runner 在 emit 边界填充，从 1 开始）：配合 run.from(seq) 断点重放 */
  declare seq?: number;
  /** 事件名（序列化/日志/跨语言消费用），与子类一一对应 */
  readonly type: string;

  constructor(base: SEEventBase, type: string) {
    Object.assign(this, base);
    this.type = type;
  }
}

// ---------- Seed（Runner 内部发射的纯数据形态） ----------

export interface RunStartedSeed { type: "run_started"; input: string }
export interface StepStartedSeed { type: "step_started"; step: number }
export interface LLMRequestSeed { type: "llm_request"; step: number; model: string; toolNames: string[] }
export interface ReasoningDeltaSeed { type: "llm_reasoning_delta"; step: number; delta: string }
export interface TextDeltaSeed { type: "llm_text_delta"; step: number; delta: string }
export interface LLMResponseSeed {
  type: "llm_response";
  step: number;
  message: ChatMessage;
  finishReason: FinishReason;
  usage?: TokenUsage;
}
/** HITL（Step2）：本批次待决策的工具调用，UI 渲染数据源 */
export interface ToolApprovalRequiredSeed { type: "tool_approval_required"; step: number; calls: ToolCall[] }
export interface ToolCallStartedSeed { type: "tool_call_started"; step: number; call: ToolCall }
/** 工具流式产出（工具 execute 返回生成器时逐块发射；callId 关联所属调用） */
export interface ToolResultDeltaSeed { type: "tool_result_delta"; step: number; callId: string; name: string; delta: string }
export interface ToolCallCompletedSeed {
  type: "tool_call_completed";
  step: number;
  result: ToolResult;
  /** 后台异步工具：此事件在任务真正结束时才发出（早于它的 tool 消息只含 taskId） */
  background?: boolean;
}
export interface RunPausedSeed { type: "run_paused"; reason?: PauseReason; pending?: ToolCall[] }
/** 挂起恢复：resumeData 以挂起点 ID（工具场景即 callId）为键 */
export interface RunResumedSeed { type: "run_resumed"; resumeData: Record<string, unknown> }
/** 任意点挂起（工具/中间件内 ctx.suspend）：persist=false 进程内等待、true 持久化挂起；工具场景 id 即 callId */
export interface ExternalInputRequiredSeed {
  type: "external_input_required";
  step: number;
  /** 挂起点定位 ID：外部 run.resume(id, data) / agent.resumeRun 用 */
  id: string;
  /** 工具发起挂起时随事件带出的上下文 */
  payload?: unknown;
  persist: boolean;
}
/** 插话（不中断模式）：注入的 user 消息已进入消息栈 */
export interface MessageInjectedSeed { type: "message_injected"; step: number; message: ChatMessage; mode: "inject" }
export interface StepCompletedSeed { type: "step_completed"; step: number }
export interface HeartbeatSeed { type: "heartbeat"; step: number }
export interface RunCompletedSeed { type: "run_completed"; output: string; steps: number; usage?: TokenUsage }
/**
 * 可序列化的错误摘要（失败事件的载体）：保留协议层已有结构（HTTP status/body 等），
 * 后端无需正则解析 message 即可分类（401 密钥 / 429 限流 / 5xx 服务端 / 网络超时），
 * 跨 IPC/JSON 后字段仍完整。由 toErrorSummary（core/errors）从 Error 实例统一提取。
 */
export interface ErrorSummary {
  name: string;
  message: string;
  /** HTTP 状态码（ProtocolError 时存在）：401/403/429/5xx… */
  status?: number;
  /** 是否值得重试（按 status 启发：429 与 5xx 为 true；无 status 时缺省） */
  retryable?: boolean;
  /** 服务商原始响应体截断（ProtocolError 时存在，≤500 字符，用于诊断） */
  body?: string;
}
export interface RunFailedSeed { type: "run_failed"; error: ErrorSummary }
export interface RunCancelledSeed { type: "run_cancelled"; reason?: string }
/**
 * 最终答案确定：ReAct 的流式 delta 无法预知"本轮是否最终答案"（取决于模型本轮是否
 * 调用工具），因此本事件在最终响应完成时发出，携带完整最终文本——UI 收到后把此前
 * 最后一段连续 text_delta 归位为"最终答案"展示（此前它们应先按中间过程渲染）。
 * 结构化输出 / force_answer 等一切正常完成路径都会发出。
 */
export interface FinalAnswerSeed { type: "final_answer"; output: string; steps: number }
export interface MemoryCompactedSeed { type: "memory_compacted"; before: number; after: number; removed: number; summarized: boolean }
export interface MemoryWarningSeed { type: "memory_warning"; phase: "append"; error: string }
export interface PersistenceWarningSeed { type: "persistence_warning"; phase: "persist"; error: string }
/** 唯一逃生舱：为工具/策略开新事件之前，先考虑新增子类 */
export interface SECustomSeed { type: "custom"; name: string; payload: unknown }

/** Runner.emit 的入参：只需提供业务字段（基座由引擎填充） */
export type SeedEvent =
  | RunStartedSeed
  | StepStartedSeed
  | LLMRequestSeed
  | ReasoningDeltaSeed
  | TextDeltaSeed
  | LLMResponseSeed
  | ToolApprovalRequiredSeed
  | ToolCallStartedSeed
  | ToolResultDeltaSeed
  | ToolCallCompletedSeed
  | RunPausedSeed
  | RunResumedSeed
  | ExternalInputRequiredSeed
  | MessageInjectedSeed
  | StepCompletedSeed
  | HeartbeatSeed
  | RunCompletedSeed
  | RunFailedSeed
  | RunCancelledSeed
  | FinalAnswerSeed
  | MemoryCompactedSeed
  | MemoryWarningSeed
  | PersistenceWarningSeed
  | SECustomSeed;

// ---------- 具体事件类（消费侧 instanceof 判别） ----------

export class RunStartedEvent extends SEEvent {
  declare readonly type: "run_started";
  readonly input: string;
  constructor(base: SEEventBase, seed: RunStartedSeed) {
    super(base, seed.type);
    this.input = seed.input;
  }
}

export class StepStartedEvent extends SEEvent {
  declare readonly type: "step_started";
  readonly step: number;
  constructor(base: SEEventBase, seed: StepStartedSeed) {
    super(base, seed.type);
    this.step = seed.step;
  }
}

export class LLMRequestEvent extends SEEvent {
  declare readonly type: "llm_request";
  readonly step: number;
  readonly model: string;
  readonly toolNames: string[];
  constructor(base: SEEventBase, seed: LLMRequestSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.model = seed.model;
    this.toolNames = seed.toolNames;
  }
}

export class ReasoningDeltaEvent extends SEEvent {
  declare readonly type: "llm_reasoning_delta";
  readonly step: number;
  readonly delta: string;
  constructor(base: SEEventBase, seed: ReasoningDeltaSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.delta = seed.delta;
  }
}

export class TextDeltaEvent extends SEEvent {
  declare readonly type: "llm_text_delta";
  readonly step: number;
  readonly delta: string;
  constructor(base: SEEventBase, seed: TextDeltaSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.delta = seed.delta;
  }
}

export class LLMResponseEvent extends SEEvent {
  declare readonly type: "llm_response";
  readonly step: number;
  readonly message: ChatMessage;
  readonly finishReason: FinishReason;
  readonly usage?: TokenUsage;
  constructor(base: SEEventBase, seed: LLMResponseSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.message = seed.message;
    this.finishReason = seed.finishReason;
    if (seed.usage) this.usage = seed.usage;
  }
}

export class ToolApprovalRequiredEvent extends SEEvent {
  declare readonly type: "tool_approval_required";
  readonly step: number;
  readonly calls: ToolCall[];
  constructor(base: SEEventBase, seed: ToolApprovalRequiredSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.calls = seed.calls;
  }
}

export class ToolCallStartedEvent extends SEEvent {
  declare readonly type: "tool_call_started";
  readonly step: number;
  readonly call: ToolCall;
  constructor(base: SEEventBase, seed: ToolCallStartedSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.call = seed.call;
  }
}

export class ToolCallCompletedEvent extends SEEvent {
  declare readonly type: "tool_call_completed";
  readonly step: number;
  readonly result: ToolResult;
  readonly background?: boolean;
  constructor(base: SEEventBase, seed: ToolCallCompletedSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.result = seed.result;
    this.background = seed.background;
  }
}

export class ToolResultDeltaEvent extends SEEvent {
  declare readonly type: "tool_result_delta";
  readonly step: number;
  readonly callId: string;
  readonly name: string;
  readonly delta: string;
  constructor(base: SEEventBase, seed: ToolResultDeltaSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.callId = seed.callId;
    this.name = seed.name;
    this.delta = seed.delta;
  }
}

export class RunPausedEvent extends SEEvent {
  declare readonly type: "run_paused";
  readonly reason?: PauseReason;
  readonly pending?: ToolCall[];
  constructor(base: SEEventBase, seed: RunPausedSeed) {
    super(base, seed.type);
    if (seed.reason !== undefined) this.reason = seed.reason;
    if (seed.pending !== undefined) this.pending = seed.pending;
  }
}

export class RunResumedEvent extends SEEvent {
  declare readonly type: "run_resumed";
  /** 以挂起点 ID（工具场景即 callId）为键的恢复数据 */
  readonly resumeData: Record<string, unknown>;
  constructor(base: SEEventBase, seed: RunResumedSeed) {
    super(base, seed.type);
    this.resumeData = seed.resumeData;
  }
}

export class ExternalInputRequiredEvent extends SEEvent {
  declare readonly type: "external_input_required";
  readonly step: number;
  /** 挂起点定位 ID：外部 run.resume(id, data) / agent.resumeRun 用；工具场景即 callId */
  readonly id: string;
  readonly payload?: unknown;
  /** true = 持久化挂起（run 结束于 paused，agent.resumeRun 恢复）；false = 进程内等待 */
  readonly persist: boolean;
  constructor(base: SEEventBase, seed: ExternalInputRequiredSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.id = seed.id;
    this.payload = seed.payload;
    this.persist = seed.persist;
  }
}

export class MessageInjectedEvent extends SEEvent {
  declare readonly type: "message_injected";
  readonly step: number;
  readonly message: ChatMessage;
  readonly mode: "inject";
  constructor(base: SEEventBase, seed: MessageInjectedSeed) {
    super(base, seed.type);
    this.step = seed.step;
    this.message = seed.message;
    this.mode = seed.mode;
  }
}

export class StepCompletedEvent extends SEEvent {
  declare readonly type: "step_completed";
  readonly step: number;
  constructor(base: SEEventBase, seed: StepCompletedSeed) {
    super(base, seed.type);
    this.step = seed.step;
  }
}

/** 心跳：通道静默（长任务执行/挂起等待/慢响应）达到 heartbeatInterval 时的保活信号 */
export class HeartbeatEvent extends SEEvent {
  declare readonly type: "heartbeat";
  readonly step: number;
  constructor(base: SEEventBase, seed: HeartbeatSeed) {
    super(base, seed.type);
    this.step = seed.step;
  }
}

export class RunCompletedEvent extends SEEvent {
  declare readonly type: "run_completed";
  readonly output: string;
  readonly steps: number;
  readonly usage?: TokenUsage;
  constructor(base: SEEventBase, seed: RunCompletedSeed) {
    super(base, seed.type);
    this.output = seed.output;
    this.steps = seed.steps;
    if (seed.usage) this.usage = seed.usage;
  }
}

export class RunFailedEvent extends SEEvent {
  declare readonly type: "run_failed";
  readonly error: ErrorSummary;
  constructor(base: SEEventBase, seed: RunFailedSeed) {
    super(base, seed.type);
    this.error = seed.error;
  }
}

export class RunCancelledEvent extends SEEvent {
  declare readonly type: "run_cancelled";
  readonly reason?: string;
  constructor(base: SEEventBase, seed: RunCancelledSeed) {
    super(base, seed.type);
    if (seed.reason !== undefined) this.reason = seed.reason;
  }
}

/** 记忆压缩完成：UI 据此提示"较早对话已压缩"，消除"界面看得见、模型看不见"的落差 */
export interface MemoryCompactedSeed {
  type: "memory_compacted";
  /** 压缩前消息条数 */
  before: number;
  /** 压缩后消息条数（含摘要消息，若有） */
  after: number;
  /** 被移除的条数（before - after，不含摘要置换） */
  removed: number;
  /** 本次压缩是否生成了摘要（strategy:"summarize" 且成功时为 true） */
  summarized: boolean;
}

/** 记忆落账失败（非致命）：run 仍成功，但本轮对话未进入历史 */
export interface MemoryWarningSeed {
  type: "memory_warning";
  /** 失败阶段（当前仅 append） */
  phase: "append";
  /** 错误描述（String(err)） */
  error: string;
}

/** 持久化失败（非致命）：run 仍成功，但会话/运行记录未保存 */
export interface PersistenceWarningSeed {
  type: "persistence_warning";
  /** 失败阶段（当前仅 persist） */
  phase: "persist";
  /** 错误描述（String(err)） */
  error: string;
}

export class MemoryCompactedEvent extends SEEvent {
  declare readonly type: "memory_compacted";
  readonly before: number;
  readonly after: number;
  readonly removed: number;
  readonly summarized: boolean;
  constructor(base: SEEventBase, seed: MemoryCompactedSeed) {
    super(base, seed.type);
    this.before = seed.before;
    this.after = seed.after;
    this.removed = seed.removed;
    this.summarized = seed.summarized;
  }
}

export class MemoryWarningEvent extends SEEvent {
  declare readonly type: "memory_warning";
  readonly phase: "append";
  readonly error: string;
  constructor(base: SEEventBase, seed: MemoryWarningSeed) {
    super(base, seed.type);
    this.phase = seed.phase;
    this.error = seed.error;
  }
}

export class PersistenceWarningEvent extends SEEvent {
  declare readonly type: "persistence_warning";
  readonly phase: "persist";
  readonly error: string;
  constructor(base: SEEventBase, seed: PersistenceWarningSeed) {
    super(base, seed.type);
    this.phase = seed.phase;
    this.error = seed.error;
  }
}

export class FinalAnswerEvent extends SEEvent {
  declare readonly type: "final_answer";
  readonly output: string;
  readonly steps: number;
  constructor(base: SEEventBase, seed: FinalAnswerSeed) {
    super(base, seed.type);
    this.output = seed.output;
    this.steps = seed.steps;
  }
}

/** 唯一逃生舱：工具/策略自定义事件 */
export class SECustomEvent extends SEEvent {
  declare readonly type: "custom";
  readonly name: string;
  readonly payload: unknown;
  constructor(base: SEEventBase, seed: SECustomSeed) {
    super(base, seed.type);
    this.name = seed.name;
    this.payload = seed.payload;
  }
}

// ---------- Seed → 类实例（Runner emit 边界唯一入口） ----------

/** 穷尽 switch：漏分支时 tsc 直接报错，保证 Seed 与子类体系同步 */
export function toEvent(base: SEEventBase, seed: SeedEvent): SEEvent {
  switch (seed.type) {
    case "run_started": return new RunStartedEvent(base, seed);
    case "step_started": return new StepStartedEvent(base, seed);
    case "llm_request": return new LLMRequestEvent(base, seed);
    case "llm_reasoning_delta": return new ReasoningDeltaEvent(base, seed);
    case "llm_text_delta": return new TextDeltaEvent(base, seed);
    case "llm_response": return new LLMResponseEvent(base, seed);
    case "tool_approval_required": return new ToolApprovalRequiredEvent(base, seed);
    case "tool_call_started": return new ToolCallStartedEvent(base, seed);
    case "tool_result_delta": return new ToolResultDeltaEvent(base, seed);
    case "tool_call_completed": return new ToolCallCompletedEvent(base, seed);
    case "run_paused": return new RunPausedEvent(base, seed);
    case "run_resumed": return new RunResumedEvent(base, seed);
    case "external_input_required": return new ExternalInputRequiredEvent(base, seed);
    case "message_injected": return new MessageInjectedEvent(base, seed);
    case "step_completed": return new StepCompletedEvent(base, seed);
    case "heartbeat": return new HeartbeatEvent(base, seed);
    case "run_completed": return new RunCompletedEvent(base, seed);
    case "run_failed": return new RunFailedEvent(base, seed);
    case "run_cancelled": return new RunCancelledEvent(base, seed);
    case "final_answer": return new FinalAnswerEvent(base, seed);
    case "memory_compacted": return new MemoryCompactedEvent(base, seed);
    case "memory_warning": return new MemoryWarningEvent(base, seed);
    case "persistence_warning": return new PersistenceWarningEvent(base, seed);
    case "custom": return new SECustomEvent(base, seed);
  }
}
