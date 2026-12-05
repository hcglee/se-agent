/** 工具契约：schema + execute 组合，是 ReAct 中 Action 的执行单元。 */
import type { JsonSchemaObject, ToolCall, ToolSchema } from "./llm.js";
import type { RunContext, SuspendOptions } from "./run.js";

/**
 * 工具权限决策（工具级 permission 函数的返回值）：
 * approve 放行 / deny 拒绝（语义化 tool 消息喂回模型）/ modify 改写参数后执行。
 */
export type ToolPermissionDecision =
  | { action: "approve" }
  | { action: "deny"; reason?: string }
  | { action: "modify"; args: Record<string, unknown> };

/**
 * 工具级权限函数：每次该工具被调用前询问一次（与工具声明内聚，非独立配置）。
 * 返回 void 表示放行。需要人工审批的工具在 execute 内用 ctx.suspend 挂起等待外部数据。
 */
export type ToolPermission = (
  ctx: RunContext,
  call: ToolCall,
) => Promise<ToolPermissionDecision | void>;

export type ToolOutput = string | { content: string; data?: unknown };
/** data 只进事件（供 UI/trace 使用），不写入 LLM 对话 */

/**
 * 工具流式产出块（Tool.execute 返回 AsyncGenerator<ToolStreamChunk> 时逐块吐出）：
 * - string / { delta }：文本增量，执行器拼接为最终 content 并逐块发 tool_result_delta 事件
 * - { data }：附带数据（只进事件不进对话），多次出现取最后一次
 * 对齐 AgentScope callToolFunction 的生成器归一化语义。
 */
export type ToolStreamChunk = string | { delta?: string; data?: unknown };

export interface ToolContext {
  run: RunContext;
  callId: string;
  /** 取消信号：长耗时工具应响应它 */
  signal: AbortSignal;
  /** 便捷挂起：等价 run.suspend({ id: callId, ... })，外部 run.resume(callId, data) 投喂数据 */
  suspend(payload?: unknown, opts?: Omit<SuspendOptions, "id">): Promise<unknown>;
}

export interface Tool<TArgs = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
  /**
   * 并行安全性声明（默认 true）：模型一轮发出多个调用时，parallel !== false 的调用
   * 彼此并发执行；parallel === false 的调用**独占执行**（执行期间不与任何调用并发）。
   * 仅在 parallelToolCalls 开启时生效；关闭时一律串行。
   * 有副作用 / 非线程安全的工具应显式声明 false。
   */
  parallel?: boolean;
  /**
   * 权限管控（与工具声明内聚，每次调用前执行）：undefined 默认放行；
   * "deny" 静态禁用（所有调用一律拒绝）；函数动态决策（approve / deny / modify）。
   * 需要人工审批的工具在 execute 内用 ctx.suspend 挂起等待（suspend 字段）。
   */
  permission?: "deny" | ToolPermission;
  /**
   * 后台异步：true 时执行器立即返回 taskId（消息栈收到引导文本，ReAct 循环不阻塞），
   * 真正完成时才广播 tool_call_completed(background:true)；
   * 结果经自动注入的 task_status / task_wait 工具回到模型上下文。
   */
  background?: boolean;
  /**
   * 终止型工具（Step7 泛化协议）：被模型调用即终止本轮 run——不执行后续循环、
   * 不回填 tool 消息，run.output 取该步响应文本。结构化输出（RunOptions.schema）
   * 的虚拟工具经此声明实现，Runner 只认协议、不认识任何具体工具名。
   */
  terminates?: boolean;
  /**
   * 流式工具：execute 返回 AsyncGenerator<ToolStreamChunk> 即为流式——执行器逐块消费，
   * 每块发 tool_result_delta 事件（UI 实时渲染），拼接结果作为最终 content 回填 tool 消息；
   * 生成器内可用 ctx.suspend / 抛错（语义与同步工具一致）。普通返回值工具不受影响。
   */
  execute(args: TArgs, ctx: ToolContext): Promise<ToolOutput | AsyncGenerator<ToolStreamChunk, void, unknown>>;
}

/**
 * 工具结果状态（参考 AgentScope ToolResponse.state）。
 * denied = 权限管控拒绝（语义化 tool 消息喂回模型）；
 * cancelled = 后台任务被 UI/调用方主动取消（仅广播事件使用，不回填消息）；
 * interrupted = HITL 中断（Step2 挂起/恢复路径）。
 */
export type ToolResultState = "success" | "error" | "denied" | "cancelled";

export interface ToolResult {
  callId: string;
  name: string;
  content: string;
  state: ToolResultState;
  data?: unknown;
}

export interface ToolRegistry {
  register(tool: Tool): void;
  /** 注销（MCP 工具动态刷新等场景：远端工具消失时从注册表移除） */
  unregister(name: string): void;
  get(name: string): Tool | undefined;
  has(name: string): boolean;
  list(): Tool[];
  /** 供 LLMRequest.tools 使用 */
  schemas(): ToolSchema[];
}

/** 后台任务视图：task_status / task_wait 只依赖此接口（tools 层的 BackgroundTaskManager 实现之），避免 tools→runtime 反向依赖 */
export type BackgroundTaskState = "running" | "completed" | "failed" | "cancelled";

export interface BackgroundTaskStore {
  status(id: string): {
    id: string;
    name: string;
    status: BackgroundTaskState;
    content?: string;
  };
  wait(
    id: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ status: BackgroundTaskState; content?: string }>;
}
