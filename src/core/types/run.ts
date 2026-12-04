/** 运行时契约枢纽：Runner/Strategy/Middleware/Agent 的全部接口定义。 */
import type {
  ChatMessage,
  JsonSchemaObject,
  LLMRequest,
  LLMResponse,
  Model,
  TokenUsage,
} from "./llm.js";
import type { ContentPart } from "./content.js";
import type { Tool, ToolRegistry, ToolResult } from "./tool.js";
import type { Memory } from "./memory.js";
import type { Skill } from "./skill.js";
import type { AgentMiddleware } from "./middleware.js";
import type { EventBus, Logger } from "./observability.js";
import type { SEEvent, SeedEvent } from "./events.js";
import type { PendingApproval, SessionStore } from "./storage.js";

export type RunStatus = "running" | "paused" | "completed" | "failed" | "cancelled" | "max_steps";

export interface RunContext {
  runId: string;
  parentRunId?: string;
  sessionId: string;
  agentName: string;
  /**
   * 用户级作用域键（RunOptions.userId）：记忆等外部组件的规范寻址键——
   * 跨会话用户记忆以 `user:${userId}` 寻址，会话级以 `session:${sessionId}`，
   * 组件实现按 `ctx.userId ?? ctx.sessionId` 取键（RunOptions.userId 未设则回退会话级）。
   */
  userId?: string;
  step: number;
  /** 子 Agent 委派深度，防止无限递归（Step4） */
  depth: number;
  signal: AbortSignal;
  logger: Logger;
  /** 本次 run 的用户输入（VectorMemory 检索用） */
  input?: string;
  /** 指令模板变量（字符串）：strategy 用它做 {{key}} 替换，会进 prompt——给模型看的数据面 */
  vars?: Record<string, string>;
  /** 本次 run 的结构化上下文（只读控制面，不进对话栈）：工具/中间件/strategy 经 run.context 读取 */
  context?: Record<string, unknown>;
  /** 全局事件通道：发送 SeedEvent（类型化事件，消费侧 instanceof 判别）或
   *  (name, payload) custom 业务事件进主通道与 EventBus（内核系统事件不可伪造） */
  emit(event: SeedEvent): void;
  emit(name: string, payload?: unknown): void;
  /**
   * 本次 run 是否为挂起恢复重放（agent.resumeRun）：恢复 run 的 state 已含历史消息，
   * 请求层注入类中间件（记忆等）据此跳过 load；收尾落账（append）不做区分。
   */
  resumed?: boolean;
  /**
   * 任意点挂起原语：暂停 ReAct 循环等待外部数据。
   * - persist=false（默认）：进程内等待，外部 run.resume(id, data) 投喂数据后 resolve；
   *   超时 resolve undefined；abort 抛 CancelledError
   * - persist=true：持久化挂起（工具执行栈在此终结，run 结束于 paused），
   *   agent.resumeRun(sessionId, resumeData) 恢复重放时返回恢复数据（LangGraph interrupt 语义，
   *   挂起点之前的副作用需幂等）
   */
  suspend(opts?: SuspendOptions): Promise<unknown>;
}

/** ctx.suspend 选项 */
export interface SuspendOptions {
  /** 挂起点定位 ID（外部 run.resume(id, data) / agent.resumeRun 用）；工具场景默认 callId */
  id?: string;
  /** 随 external_input_required 事件带出的上下文 */
  payload?: unknown;
  /** 仅进程内等待：超时秒数，超时 resolve undefined（工具自行兜底） */
  timeoutSec?: number;
  /** true = 持久化挂起（恢复重放）；false = 进程内等待（默认） */
  persist?: boolean;
}

/** Runner 内部的可变状态；data 只允许 JSON-safe 值（可持久化恢复） */
export interface AgentState {
  status: RunStatus;
  messages: ChatMessage[];
  step: number;
  data: Record<string, unknown>;
  pending?: PendingApproval;
}

// ---------- 编排策略（可插拔的核心扩展点，Step4 提供第二种实现） ----------

export interface StrategyContext {
  state: AgentState;
  run: RunContext;
  tools: ToolRegistry;
}

export interface StepOutcome {
  response: LLMResponse;
  toolResults?: ToolResult[];
}

export type StrategyDecision = { done: false } | { done: true; output: string };

export interface OrchestrationStrategy {
  readonly name: string;
  /** 新 run 开始：组装初始 messages（system + user input，支持多模态 parts；跨 run 历史由记忆中间件在请求层注入） */
  begin(ctx: StrategyContext, input: string | ContentPart[]): Promise<void>;
  /** 每步：产出下一个 LLM 请求（选模型/消息/tools） */
  buildRequest(ctx: StrategyContext): Promise<LLMRequest>;
  /** 每步 LLM 响应（+工具结果）后：判断继续/结束；可写 state.data */
  afterStep(ctx: StrategyContext, outcome: StepOutcome): Promise<StrategyDecision>;
}

// ---------- Agent 配置与运行 ----------

export interface AgentConfig {
  name: string;
  /** System prompt（系统提示词），支持 {{key}} 模板变量（由 RunOptions.vars 注入） */
  systemPrompt: string;
  /**
   * 模型对象：createModel({ baseURL, model, apiKey }) 产出。
   * 上层只见 Model；Provider 是其下层实现细节。
   */
  model: Model;
  tools?: Tool[];
  memory?: Memory;
  /**
   * 技能包（可选）：注册后自动注入 load_skill 工具并在 systemPrompt 末尾追加技能索引
   * （沿用 backgroundTasks 的"提示词与工具 description 双重说明"模式）——模型按需
   * load_skill 加载技能正文后再执行，索引常驻、正文按需，不占常驻上下文。
   * 来源：loadSkills(dir) 或手工构造 Skill[]。
   */
  skills?: Skill[];
  /** 分阶段洋葱中间件（外→内）：可选实现 onLLMCall / onActing；不调 next 即接管该阶段 */
  middleware?: AgentMiddleware[];
  /** 默认 ReActStrategy；工厂函数会收到完整 config */
  strategy?: OrchestrationStrategy | ((config: AgentConfig) => OrchestrationStrategy);
  logger?: Logger;
  /** 不传则创建私有实例；父子 Agent 传同一实例即可汇聚事件成委派树 */
  eventBus?: EventBus;
  store?: SessionStore;
  maxSteps?: number;
  stream?: boolean;
  temperature?: number;
  /**
   * 服务商特有参数默认值（对 Agent 的每次请求生效），典型用途是深度思考控制：
   * Qwen3 `{ enable_thinking: true, thinking_budget: 4096 }`、
   * GLM/豆包 `{ thinking: { type: "enabled" } }`、OpenAI o 系列 `{ reasoning_effort: "high" }`。
   * 优先级：RunOptions.providerOptions > AgentConfig.providerOptions > createModel 的默认。
   */
  providerOptions?: Record<string, unknown>;
  /** 一轮内多个 tool_calls 是否并发执行（默认 false 串行，事件交错但 tool 消息按调用顺序回填） */
  parallelToolCalls?: boolean;
  /** 触达最大步数时：fail 抛错 | force_answer 剥离 tools 请求一次最终答案 */
  onMaxSteps?: "fail" | "force_answer";
  /**
   * 心跳间隔（秒）：通道静默（长任务执行/挂起等待/慢响应）达到该时长时发 heartbeat 保活事件。
   * 默认 15；设 0 关闭。RunOptions.heartbeatInterval 可单次覆盖。
   */
  heartbeatInterval?: number;
  /**
   * 后台任务能力开关（默认 false，显式开启）：
   * - true：background:true 的工具后台化（立即返回 taskId 占位符，ReAct 循环不阻塞），
   *   自动注入 task_status / task_wait 工具并在 systemPrompt 末尾追加后台任务指引
   * - false（默认）：工具声明 background:true 被无视，一律同步执行；不注入任务工具与提示词
   */
  backgroundTasks?: boolean;
  /**
   * 后台竞速阈值（毫秒，默认 2000）：background 工具先同步执行，阈值内完成则直接返回
   * 结果（省一轮 task_wait 查询），超过才真正转后台——"可后台"而非"必后台"。
   */
  backgroundThresholdMs?: number;
  /**
   * 事件队列缓冲上限（默认 2000）：`for await` 不消费事件时 Runner 会缓冲全部事件直到
   * run 结束——长时间流式任务（只 await run 取结果）内存会随 token 数增长。达到上限后
   * 丢弃缓冲中**最旧的 text_delta**（对不消费事件的调用方无损失），终态/工具/LLM 事件
   * 永不丢弃（无可丢弃的 text_delta 时允许暂时超限，保证完整性优先）。设 0 = 无界（旧默认）。
   */
  maxBuffered?: number;
  /**
   * 同一会话串行排队（默认 false）：true 时同一 sessionId 的 run 按发起顺序逐个执行
   * （前一个终态且收尾完成后才启动下一个）——桌面端"用户快速连发两条消息"不会再产生
   * 两个并发 run 竞写同一会话历史。跨进程并发仍需应用层约束（一个存储目录只被一个
   * 进程写入；SessionStore.save 的 messages 是整体替换语义）。
   */
  serializeSameSession?: boolean;
  /**
   * 事件溢出落盘目录（默认 os.tmpdir()/se-agent-events）：事件缓冲达到 maxBuffered 后，
   * 最旧事件自动追加到该目录下的 NDJSON 文件（每 run 一个）——事件零丢弃，消费侧可用
   * run.from(seq) 从任意序号重放（内存没有的 seq 去磁盘读）。显式传 null 关闭落盘，
   * 超限退化为丢弃缓冲中最旧的 text_delta（终态/工具/LLM 事件仍永不丢）。
   */
  eventSpillDir?: string | null;
}

export interface RunOptions {
  sessionId?: string;
  parentRunId?: string;
  /** 用户级作用域键（记忆等外部组件的规范寻址键，见 RunContext.userId） */
  userId?: string;
  depth?: number;
  signal?: AbortSignal;
  stream?: boolean;
  vars?: Record<string, string>;
  /**
   * 结构化上下文，整个 ReAct 循环全局可读（工具 ctx.run.context / 中间件 scope.run /
   * 策略）。只读控制面：默认不进对话栈（模型要看见用 vars 或暴露读取工具）、
   * 不随会话持久化（跨进程恢复时经 agent.resumeRun 的 opts.context 重传）、
   * 只做 run 级（静态依赖用闭包捕获）。
   */
  context?: Record<string, unknown>;
  /** 单次 run 覆盖 AgentConfig.parallelToolCalls（优先级更高） */
  parallelToolCalls?: boolean;
  /**
   * 单次 run 的服务商特有参数（优先级高于 AgentConfig.providerOptions），
   * 深度思考开关/强度等按 run 切换：如 `{ enable_thinking: false }`。
   */
  providerOptions?: Record<string, unknown>;
  /** 单次覆盖 AgentConfig.heartbeatInterval（秒；0 关闭） */
  heartbeatInterval?: number;
  /**
   * 单次 run 覆盖采样温度（优先级：RunOptions.temperature > AgentConfig.temperature > 服务商默认）。
   * 典型用途：同一 agent 按 run 切换抽取（低温）/创作（高温）档位。
   */
  temperature?: number;
  /** 单次 run 覆盖最大生成 token（AgentConfig 无此字段——此前框架没有总闸，本字段补齐） */
  maxTokens?: number;
  /**
   * 结构化输出（JSON Schema）：传入后本 run 的每次 LLM 请求都会附加一个虚拟工具
   * `generate_structured_response` 并以 tool_choice 强制调用（AgentScope 方案，
   * 不依赖各家 JSON mode）；模型命中该调用即终止循环，解析结果放 result.structuredOutput。
   */
  schema?: JsonSchemaObject;
}

/**
 * 非致命告警（结构化，按 kind 过滤而非解析文案）：随 AgentRunResult.warnings 透出，
 * 与 memory_warning / persistence_warning 类型化事件一一对应。
 */
export interface RunWarning {
  /** 告警类别：memory = 记忆落账失败；persistence = 会话/运行记录落盘失败 */
  kind: "memory" | "persistence";
  /** 完整告警文案（人读，可直接展示） */
  message: string;
  /** 底层错误（String(err)） */
  error: string;
}

export interface AgentRunResult {
  runId: string;
  status: RunStatus;
  output?: string;
  /** failed/cancelled 时：中断前已生成的正文（最后一条 assistant 消息文本），UI 可展示半成品 */
  partialOutput?: string;
  /** 传入 RunOptions.schema 时：从虚拟工具调用中解析出的结构化结果 */
  structuredOutput?: unknown;
  error?: Error;
  steps: number;
  usage?: TokenUsage;
  /**
   * 非致命告警（区分"回答完成"与"持久化完成"）：memory.append 失败、会话/运行记录
   * 落盘失败等——run 状态仍是成功，但调用方应按 kind 分类透传给应用（提示用户检查
   * 磁盘等）。与 memory_warning / persistence_warning 事件内容一致，这里保证
   * await run 的后端调用方能稳定拿到（事件可能没被订阅）。
   */
  warnings?: RunWarning[];
}

/**
 * 运行句柄（参照 OpenAI Agents SDK / LangGraph 的 invoke+stream 双消费，收敛为同一句柄）：
 * - `await agent.run(input)`：Thenable —— 直接拿最终 AgentRunResult（唯一的取结果方式）
 * - `for await (const ev of run)`：AsyncIterable —— 事件仪表盘，不消费也不影响运行
 * - abort/interrupt/inject：运行中控制
 */
export interface AgentRun extends AsyncIterable<SEEvent>, PromiseLike<AgentRunResult> {
  readonly runId: string;
  abort(reason?: string): void;
  interrupt(reason?: string): void;
  inject(content: string | ContentPart[] | ChatMessage): void;
  /** 进程内挂起恢复：向挂起点（工具场景 id 即 callId）投递数据，ctx.suspend 的等待随即 resolve */
  resume(id: string, data: unknown): void;
  /**
   * 断点重放（Runner 实现的 run 才支持；异构 run 无此方法）：从指定 seq 开始消费——
   * seq ≤ 溢出日志的从磁盘读、其后的从内存窗口读、追平后进实时流。默认 for await
   * 从 seq=1 完整回放。事件序号见 SEEvent.seq。
   */
  from?(seq: number): AsyncIterable<SEEvent>;
}

/** 结构化子 Agent 类型：createAgentTool 只依赖它，避免 tools→runtime 反向依赖（Step4） */
export interface AgentLike {
  readonly name: string;
  run(input: string, opts?: RunOptions): AgentRun;
}

/** run 输入：纯文本直接传字符串；多模态传 ContentPart 数组（协议原生表示，唯一形式） */
export type RunInput = string | ContentPart[];
