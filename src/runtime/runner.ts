/**
 * Runner：单次 run 的引擎，也是全框架唯一的状态机。
 * - 事件驱动：所有行为通过 SEEvent 闭式联合对外表达，AgentRun 只是被动事件视图
 * - 流式止步于 rawCall：策略与循环逻辑只见累积完成的 LLMResponse
 * - Middleware 分阶段洋葱链：onLLMCall 包裹每次 LLM 调用，onActing 包裹每轮工具执行
 * - abort 立即取消 / interrupt 优雅暂停 / inject 随时插话（下一轮 LLM 立即可见）
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CancelledError, MaxStepsError, PauseSignal, SEError, isAbortLike, toErrorSummary } from "../core/errors.js";
import type { RunWarning } from "../core/types/run.js";
import { textContentOf } from "../core/types/content.js";
import type { ContentPart } from "../core/types/content.js";
import type {
  ChatMessage,
  FinishReason,
  JsonSchemaObject,
  LLMRequest,
  LLMResponse,
  Model,
  TokenUsage,
  ToolCall,
} from "../core/types/llm.js";
import type { ActingMiddleware, ActingScope, AgentMiddleware, LLMCallScope, LLMMiddleware, RunMiddleware, RunScope } from "../core/types/middleware.js";
import type { SEEvent, SeedEvent } from "../core/types/events.js";
import { toEvent } from "../core/types/events.js";
import type { EventBus, Logger } from "../core/types/observability.js";
import type { PersistedRun, PersistedRunInit, SessionStore } from "../core/types/storage.js";
import type { PendingApproval } from "../core/types/storage.js";
import type {
  AgentConfig,
  AgentRun,
  AgentRunResult,
  AgentState,
  OrchestrationStrategy,
  RunContext,
  StrategyContext,
  SuspendOptions,
} from "../core/types/run.js";
import type { ToolRegistry, ToolResult } from "../core/types/tool.js";
import { ToolExecutor, type ExecutionOutcome } from "./tool-executor.js";
import { StructuredOutputMiddleware } from "../middleware/structured-output-middleware.js";
import type { BackgroundTaskManager } from "../tools/background-tasks.js";
import type { Workspace } from "../core/types/workspace.js";
import { ingestInputFiles } from "../tools/workspace.js";

export interface RunnerDeps {
  config: AgentConfig;
  model: Model;
  strategy: OrchestrationStrategy;
  registry: ToolRegistry;
  middleware: AgentMiddleware[];
  logger: Logger;
  eventBus: EventBus | undefined;
  store: SessionStore | undefined;
  maxSteps: number;
  stream: boolean;
  onMaxSteps: "fail" | "force_answer";
  parallelToolCalls: boolean;
  /** 后台任务能力开关：middleware 里挂载了 BackgroundTaskMiddleware 即开启（false 时工具的 background 声明被无视，一律同步执行） */
  backgroundEnabled: boolean;
  /** 后台竞速阈值（毫秒，默认 2000）：background 工具阈值内完成则同步返回，超过才转后台 */
  backgroundThresholdMs: number;
  /** 后台任务管理器（装配期从 middleware 中的 BackgroundTaskMiddleware 实例发现接线；未挂载则缺省，backgroundEnabled=false） */
  backgroundTasks?: BackgroundTaskManager;
  /** B 路线挂起快照的接收方（Agent 级暂存，供 resumeRun 恢复重放） */
  onPauseSnapshot?: (snapshot: SuspendedSnapshot) => void;
  /** 心跳间隔（秒），0 关闭；RunOptions.heartbeatOverride 优先 */
  heartbeatInterval: number;
  /** 事件缓冲上限（默认 2000，0 = 无界） */
  maxBuffered: number;
  /** 事件溢出落盘目录（null = 不落盘，超限丢弃最旧 text_delta） */
  eventSpillDir: string | null;
}

/** 事件溢出日志的默认目录（超限才写入；OS 临时目录随系统清理） */
export const DEFAULT_EVENT_SPILL_DIR = join(tmpdir(), "se-agent-events");

/**
 * B 路线挂起快照：Agent 级暂存（runId 记录挂起 run，恢复消费时清理落盘记录），供 resumeRun
 * 恢复重放；配置 store 后同一份状态也随 persist() 落盘，跨进程可恢复（agent.resumeRun 从
 * store 重建本快照）。
 */
export interface SuspendedSnapshot {
  /** 挂起 run 的 ID：恢复消费旧落盘记录（deleteRun）与 resumedFrom 溯源用 */
  runId: string;
  init: EngineInit;
  state: AgentState;
  pending: PendingApproval;
}

/** 心跳默认间隔（秒）：通道静默达到该时长发 heartbeat 保活事件；0 = 关闭 */
export const DEFAULT_HEARTBEAT_SEC = 15;

export interface EngineInit {
  input: string | ContentPart[];
  sessionId: string;
  parentRunId?: string;
  depth: number;
  /** 本 run 的共享文件空间（AgentConfig.workspace → RunOptions.workspace 注入） */
  workspace?: Workspace;
  externalSignal?: AbortSignal;
  controller: AbortController;
  streamOverride?: boolean;
  vars?: Record<string, string>;
  /** Run 级结构化上下文（只读控制面），经 RunContext.context 对全部扩展点可见 */
  context?: Record<string, unknown>;
  schema?: JsonSchemaObject;
  parallelOverride?: boolean;
  /** Run 级服务商参数（如深度思考开关），与 AgentConfig.providerOptions 合并后进每次请求 */
  providerOptions?: Record<string, unknown>;
  /** Run 级采样温度覆盖（RunOptions.temperature > AgentConfig.temperature > 服务商默认） */
  temperature?: number;
  /** Run 级最大生成 token（总闸） */
  maxTokens?: number;
  /** 用户级作用域键（记忆等外部组件的规范寻址键，见 RunContext.userId） */
  userId?: string;
  /**
   * 恢复重放（agent.resumeRun），二选一：
   * - 直接快照（内存路线）：还原状态 + 挂起批次 + 恢复数据；resumedFrom 为被消费的旧挂起 runId
   * - load（store 跨进程路线）：引擎启动前异步加载快照（agent 侧重建），无快照时消费句柄
   *   的 await 抛出原始错误
   */
  resume?:
    | {
        state: AgentState;
        pending: PendingApproval;
        resumeData: Record<string, unknown>;
        resumedFrom?: string;
      }
    | {
        load: () => Promise<SuspendedSnapshot>;
        resumeData: Record<string, unknown>;
      };
  /** 单次覆盖心跳间隔（秒；0 关闭） */
  heartbeatOverride?: number;
  /**
   * 启动闸门（同会话串行排队用）：Promise settle 后才 boot（前一个同会话 run 终态并
   * 收尾后才开始本轮）。排队期间 abort 已生效——boot 先检查 aborted 直接按取消收场。
   */
  startGate?: Promise<unknown>;
}

export class RunEngine {
  readonly runId: string;
  private promise: Promise<AgentRunResult>;
  /** run 终态 Promise（含中间件收尾完成）：同会话串行排队把它作为下一 run 的启动闸门 */
  get settled(): Promise<AgentRunResult> {
    return this.promise;
  }
  private state: AgentState;
  private ctx: RunContext;
  private sctx: StrategyContext;
  private llmMiddlewares!: LLMMiddleware[];
  private actingMiddlewares!: ActingMiddleware[];
  private runMiddlewares!: RunMiddleware[];
  /** 本 run 生效的中间件链（agent 级 + run 级糖如结构化输出） */
  private middlewareChain: AgentMiddleware[];
  private structuredAttached = false;
  private executor: ToolExecutor;
  private pendingInjects: ChatMessage[] = [];
  private interruptReason?: string;
  private buffered: SEEvent[] = [];
  /** 停在 live 边缘的消费协程唤醒信号（emit/关闭时唤醒，nextEvent 内重新判定） */
  private waiters: Array<() => void> = [];
  private closed = false;
  private usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  private lastResult?: AgentRunResult;
  /** 本次 run 的消息增量（execute 收尾时定格；经 RunScope.messages 交收尾型中间件） */
  private increment: ChatMessage[] = [];
  private abortListener?: () => void;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private lastEmitAt = Date.now();
  /** A 路线进程内挂起等待点：run.resume(id, data) 投喂数据后 resolve */
  private suspendWaiters = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  /** B 路线恢复重放时的恢复数据（以挂起点 ID 为键） */
  private resumeData?: Record<string, unknown>;
  /** 解析后的恢复信息：直接快照在构造时确定；store 路线在 boot 异步解析后确定 */
  private resumeInfo?: {
    state: AgentState;
    pending: PendingApproval;
    resumeData: Record<string, unknown>;
    resumedFrom?: string;
  };
  /** 恢复重放时旧挂起落盘记录是否已消费（成功删除后置位，失败则下次落盘重试） */
  private consumedOldSnapshot = false;
  /** 非致命告警（persist/memory 失败等）；随 AgentRunResult.warnings 透出（run 状态不受影响） */
  private warnings: RunWarning[] = [];
  /** 事件缓冲上限（0 = 无界） */
  private maxBuffered: number;
  private bufferWarned = false;
  /** 事件序号计数器（run 内从 1 单调递增；emit 时填充） */
  private seqCounter = 0;
  /** 消费游标：下一个要交付的事件 seq（from(seq) 重置，断点重放用） */
  private cursorSeq = 1;
  /** 溢出日志路径（超限驱逐时惰性创建；NDJSON 每行一个完整事件） */
  private spillPath?: string;
  /** 已驱逐到磁盘的最大 seq（窗口持有其后的所有事件） */
  private spilledCount = 0;
  private spillBytes = 0;
  private spillDirReady = false;
  /** 溢出写入串行链（emit 是同步上下文，追加为 fire-and-forget，读侧先等写入完成） */
  private spillWrites: Promise<void> = Promise.resolve();
  private spillLoadedBytes = -1;
  private spillMap = new Map<number, SEEvent>();

  constructor(
    private deps: RunnerDeps,
    private init: EngineInit,
  ) {
    this.runId = crypto.randomUUID();
    const direct = init.resume && !("load" in init.resume) ? init.resume : undefined;
    this.resumeInfo = direct;
    this.state = direct ? direct.state : { status: "running", messages: [], step: 0, data: {} };
    this.state.status = "running";
    this.resumeData = direct?.resumeData;
    this.ctx = {
      runId: this.runId,
      parentRunId: init.parentRunId,
      sessionId: init.sessionId,
      agentName: deps.config.name,
      ...(init.userId ? { userId: init.userId } : {}),
      step: direct ? direct.state.step : 0,
      depth: init.depth,
      ...(init.workspace ? { workspace: init.workspace } : {}),
      signal: init.controller.signal,
      logger: deps.logger,
      input: typeof init.input === "string" ? init.input : textContentOf(init.input),
      vars: init.vars,
      context: init.context,
      emit: (eventOrName, payload?) => {
        // 双形态：SeedEvent（类型化事件）直接透传；(name, payload) 收敛为 custom
        this.emit(
          typeof eventOrName === "string"
            ? { type: "custom", name: eventOrName, payload }
            : eventOrName,
        );
      },
      resumed: Boolean(direct),
      suspend: (opts) => this.handleSuspend(opts),
    };
    this.sctx = { state: this.state, run: this.ctx, tools: deps.registry };
    this.executor = new ToolExecutor(deps.registry, (e) => this.emit(e), {
      parallel: this.init.parallelOverride ?? deps.parallelToolCalls,
      background: deps.backgroundTasks,
      backgroundEnabled: deps.backgroundEnabled,
      backgroundThresholdMs: deps.backgroundThresholdMs,
    });
    // 分阶段中间件分桶（对齐 AgentScope 的 implemented() 反射语义）；RunOptions.schema
    // 属 run 级糖：组装结构化输出中间件（能力收敛——实现归 middleware，Runner 只认
    // terminates 终止协议）
    this.middlewareChain = [...deps.middleware];
    this.attachStructuredMiddleware();
    this.rebucket();
    if (init.externalSignal) {
      const ext = init.externalSignal;
      this.abortListener = () => init.controller.abort(ext.reason);
      ext.addEventListener("abort", this.abortListener, { once: true });
    }
    this.maxBuffered = deps.maxBuffered;
    // startGate（同会话排队）：闸门 settle 后才 boot；gate 不应 reject，双保险仍走 boot
    this.promise = Promise.resolve(init.startGate)
      .then(
        () => this.boot(),
        () => this.boot(),
      )
      .then((r) => this.withWarnings(r));
  }

  /**
   * 引擎启动：store 跨进程恢复路线先加载挂起快照（回填构造期来自 init/ctx/executor 的
   * 派生字段），加载失败则事件流立即结束、await 句柄时抛出原始错误；随后进入主流程。
   */
  private async boot(): Promise<AgentRunResult> {
    // 排队期间被 abort（同会话串行排队/外部取消）：不进主循环，直接按取消收场
    if (this.init.controller.signal.aborted) {
      this.detachExternalSignal();
      this.closeQueue();
      throw new CancelledError(this.abortReason());
    }
    const loadForm = this.init.resume && "load" in this.init.resume ? this.init.resume : undefined;
    if (loadForm) {
      let snap: SuspendedSnapshot;
      try {
        snap = await loadForm.load();
      } catch (e) {
        this.detachExternalSignal();
        this.closeQueue();
        throw e;
      }
      this.resumeInfo = {
        state: snap.state,
        pending: snap.pending,
        resumeData: loadForm.resumeData,
        resumedFrom: snap.runId,
      };
      this.state = snap.state;
      this.state.status = "running";
      this.resumeData = loadForm.resumeData;
      this.ctx.resumed = true;
      // 回填派生字段：store 路线 input/parentRunId/depth/init 子集在快照加载后才可知
      this.init.input = snap.init.input;
      this.init.depth = snap.init.depth;
      if (snap.init.parentRunId) this.init.parentRunId = snap.init.parentRunId;
      if (snap.init.schema) this.init.schema = snap.init.schema;
      this.attachStructuredMiddleware(); // 恢复重放：schema 快照回填后补装结构化输出中间件
      if (snap.init.providerOptions) this.init.providerOptions = snap.init.providerOptions;
      if (snap.init.streamOverride !== undefined) this.init.streamOverride = snap.init.streamOverride;
      if (snap.init.parallelOverride !== undefined) this.init.parallelOverride = snap.init.parallelOverride;
      if (snap.init.heartbeatOverride !== undefined) this.init.heartbeatOverride = snap.init.heartbeatOverride;
      if (snap.init.temperature !== undefined) this.init.temperature = snap.init.temperature;
      if (snap.init.maxTokens !== undefined) this.init.maxTokens = snap.init.maxTokens;
      if (snap.init.userId) {
        this.init.userId = snap.init.userId;
        this.ctx.userId = snap.init.userId;
      }
      this.ctx.input = typeof snap.init.input === "string" ? snap.init.input : textContentOf(snap.init.input);
      this.ctx.step = snap.state.step;
      this.ctx.depth = snap.init.depth;
      this.executor = new ToolExecutor(this.deps.registry, (e) => this.emit(e), {
        parallel: snap.init.parallelOverride ?? this.deps.parallelToolCalls,
        background: this.deps.backgroundTasks,
        backgroundEnabled: this.deps.backgroundEnabled,
        backgroundThresholdMs: this.deps.backgroundThresholdMs,
      });
      this.sctx.state = this.state;
    }
    return this.runWithMiddleware();
  }

  // ---------- Run 级糖组装 ----------

  /** RunOptions.schema → 结构化输出中间件（幂等；工具注册进 registry，执行走标准路径） */
  private attachStructuredMiddleware(): void {
    if (!this.init.schema || this.structuredAttached) return;
    this.structuredAttached = true;
    const mw = new StructuredOutputMiddleware(this.init.schema);
    // registry 属 Agent 实例级共享（并发/后续 run 共用）：虚拟工具只注册一次，防重名冲突
    for (const t of mw.tools ?? []) {
      if (!this.deps.registry.has(t.name)) this.deps.registry.register(t);
    }
    this.middlewareChain = [...this.middlewareChain, mw];
    this.rebucket();
  }

  private rebucket(): void {
    this.llmMiddlewares = this.middlewareChain
      .map((m) => m.onLLMCall)
      .filter((m): m is LLMMiddleware => Boolean(m));
    this.actingMiddlewares = this.middlewareChain
      .map((m) => m.onActing)
      .filter((m): m is ActingMiddleware => Boolean(m));
    this.runMiddlewares = this.middlewareChain
      .map((m) => m.onRun)
      .filter((m): m is RunMiddleware => Boolean(m));
  }

  /** onRun 阶段洋葱链：包裹整次 run（含错误传播） */
  private async runWithMiddleware(): Promise<AgentRunResult> {
    const scope: RunScope = { run: this.ctx, input: this.init.input, warnings: this.warnings };
    const dispatch = (i: number) => async (patch?: { result?: AgentRunResult }): Promise<void> => {
      if (patch?.result) scope.result = patch.result;
      if (i >= this.runMiddlewares.length) {
        scope.result = await this.execute();
        scope.messages = this.increment;
        return;
      }
      await this.runMiddlewares[i](scope, dispatch(i + 1));
    };
    await dispatch(0)();
    return scope.result!;
  }

  // ---------- 事件队列（AsyncIterable 视图；不消费也不影响运行） ----------

  private emit(event: SeedEvent): void {
    this.lastEmitAt = Date.now();
    const full = toEvent(
      {
        ts: Date.now(),
        runId: this.runId,
        parentRunId: this.init.parentRunId,
        agentName: this.deps.config.name,
        sessionId: this.init.sessionId,
      },
      event,
    );
    full.seq = ++this.seqCounter;
    this.deps.eventBus?.emit(full);
    // run 已结束（如后台任务晚于 run 完成）时不再入队，避免缓冲无限增长
    if (this.closed) return;
    // 统一路径：一律入窗（保证溢出日志是无缺口连续前缀、窗口持有其后全部事件），
    // 再唤醒停在 live 边缘的消费协程重新取事件
    if (this.maxBuffered > 0 && this.buffered.length >= this.maxBuffered) this.evictOldest();
    this.buffered.push(full);
    const wake = this.waiters.shift();
    if (wake) wake();
  }

  /**
   * 缓冲超限：驱逐最旧事件。配置了溢出目录 → 追加 NDJSON 落盘（零丢弃，消费侧
   * run.from(seq) 可从磁盘重放）；未配置 → 丢弃最旧 text_delta（对不消费事件流的
   * 调用方无损失——最终正文在 run_completed/output 里；终态/工具/LLM 事件永不丢，
   * 无可丢时允许暂时超限，完整性优先）。
   */
  private evictOldest(): void {
    if (this.deps.eventSpillDir) {
      this.appendToSpill(this.buffered.shift()!);
      return;
    }
    const i = this.buffered.findIndex((e) => e.type === "text_delta");
    if (i < 0) return;
    this.buffered.splice(i, 1);
    if (!this.bufferWarned) {
      this.bufferWarned = true;
      this.deps.logger.warn(
        "事件缓冲达到上限且未配置溢出目录（eventSpillDir），已开始丢弃最旧的 text_delta；建议配置溢出目录（零丢弃 + 断点重放）或调大 maxBuffered",
      );
    }
  }

  /**
   * 追加事件到溢出日志（NDJSON，每行一个）。离开窗口的事件（驱逐/被消费/run 收尾
   * 刷盘）都经这里落盘——保证磁盘日志是无缺口连续前缀，spilledCount 恒为文件已覆盖
   * 的最大 seq。fire-and-forget（emit/nextEvent 是同步上下文），读侧先等写入链完成。
   */
  private appendToSpill(ev: SEEvent): void {
    if (!this.deps.eventSpillDir) return;
    if (ev.seq === undefined || ev.seq <= this.spilledCount) return; // 已落盘
    const line = JSON.stringify(ev) + "\n";
    this.spillBytes += Buffer.byteLength(line);
    this.spilledCount = ev.seq;
    if (!this.spillPath) this.spillPath = join(this.deps.eventSpillDir, `${this.runId}.ndjson`);
    const path = this.spillPath;
    this.spillWrites = this.spillWrites
      .then(async () => {
        if (!this.spillDirReady) {
          await mkdir(this.deps.eventSpillDir!, { recursive: true });
          this.spillDirReady = true;
        }
        await appendFile(path, line, { flag: "a" });
      })
      .catch((e) => this.deps.logger.warn("事件溢出落盘失败", { error: String(e) }));
  }

  /** 读溢出日志中的指定 seq（整文件解析缓存；文件增长时重载） */
  private async readSpilled(seq: number): Promise<SEEvent> {
    // 快照本次等待覆盖的写入量：parse 期间的新驱逐会推进 spillBytes，
    // 用旧快照对比才能触发下次重载（否则缓存看似新鲜实则缺行）
    const snapshot = this.spillBytes;
    await this.spillWrites;
    if (this.spillLoadedBytes !== snapshot) {
      const raw = await readFile(this.spillPath!, "utf8");
      const map = new Map<number, SEEvent>();
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line) as SEEvent;
          if (ev.seq !== undefined) map.set(ev.seq, ev);
        } catch {
          // 半行损坏跳过（写入原子性由逐行追加保证，极端断电窗口内可容忍）
        }
      }
      this.spillMap = map;
      this.spillLoadedBytes = snapshot;
    }
    const hit = this.spillMap.get(seq);
    if (!hit) throw new SEError(`事件溢出日志缺少 seq=${seq}（${this.spillPath}）`);
    return this.reviveEvent(hit);
  }

  /**
   * 磁盘日志里的事件是 JSON 序列化的普通对象——直接交付会让消费侧 instanceof 判别
   * 全部失效（终态事件恰好在收尾时刷盘，全部走磁盘）。读回时按基座/种子拆分，经
   * toEvent 复原为真正的类实例。
   */
  private reviveEvent(raw: SEEvent): SEEvent {
    const { ts, runId, parentRunId, agentName, sessionId, seq, type, ...seed } = raw as SEEvent & { type: string };
    const revived = toEvent(
      {
        ts,
        runId,
        ...(parentRunId !== undefined ? { parentRunId } : {}),
        agentName,
        sessionId,
      },
      { ...seed, type } as SeedEvent,
    );
    revived.seq = seq;
    return revived;
  }

  /**
   * 断点重放：从指定 seq 开始消费。事件来源三级——溢出磁盘日志（seq ≤ spilledCount）、
   * 内存窗口（其后的缓冲）、实时流（游标追平后进入等待）。SSE 断线重连等场景用
   * 上次收到的最大 seq 调 from() 即可无缝续传；不调用则默认从 seq=1 完整回放。
   */
  from(seq: number): AsyncIterable<SEEvent> {
    this.cursorSeq = Math.max(1, seq);
    const engine = this;
    return {
      [Symbol.asyncIterator]() {
        return { next: () => engine.nextEvent() };
      },
    };
  }

  /** await run 收尾：并入全程收集的非致命告警（持久化/记忆失败等） */
  private withWarnings(r: AgentRunResult): AgentRunResult {
    return this.warnings.length ? { ...r, warnings: [...this.warnings] } : r;
  }

  /** 游标驱动的交付：磁盘日志 → 内存窗口 → 实时等待，逐级回退 */
  private async nextEvent(): Promise<IteratorResult<SEEvent>> {
    for (;;) {
      // 1) 落盘区（seq ≤ spilledCount）：从溢出日志读
      if (this.spillPath && this.cursorSeq <= this.spilledCount) {
        const ev = await this.readSpilled(this.cursorSeq);
        this.cursorSeq++;
        return { value: ev, done: false };
      }
      // 2) 内存窗口：交付第一条 seq ≥ 游标的事件（非落盘模式可能有丢 delta 的缺口）
      const idx = this.buffered.findIndex((e) => (e.seq ?? 0) >= this.cursorSeq);
      if (idx >= 0) {
        const leaving = this.buffered.splice(0, idx + 1);
        // 被消费的事件同步落盘（若未写过）：磁盘日志保持覆盖到当前交付位置，from() 之后可重放
        for (const e of leaving) this.appendToSpill(e);
        const ev = leaving[leaving.length - 1];
        this.cursorSeq = (ev.seq ?? this.cursorSeq) + 1;
        return { value: ev, done: false };
      }
      // 3) 已关闭且没有更多 → 流结束
      if (this.closed && this.cursorSeq > this.seqCounter) return { value: undefined as never, done: true };
      // 4) 游标已追平实时边缘：等待下一次 emit/关闭唤醒后重新取事件
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  // ---------- 心跳：通道静默期保活（长任务执行/挂起等待/慢响应） ----------

  private startHeartbeat(): void {
    const sec = this.init.heartbeatOverride ?? this.deps.heartbeatInterval;
    if (!sec || sec <= 0) return;
    const intervalMs = sec * 1000;
    this.lastEmitAt = Date.now();
    // 静默检测：距上次事件超过间隔才发心跳，流式增量等高频事件不会叠加噪音
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastEmitAt >= intervalMs) {
        this.emit({ type: "heartbeat", step: this.ctx.step });
      }
    }, Math.min(intervalMs, 1000));
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private closeQueue(): void {
    this.closed = true;
    // 窗口残余刷盘：保证磁盘日志覆盖到 seqCounter（之后 run.from() 全程可重放）
    if (this.deps.eventSpillDir) for (const e of this.buffered.splice(0)) this.appendToSpill(e);
    // 唤醒所有停在 live 边缘的消费协程：重新走 nextEvent 判定（游标已追平且 closed → done）
    while (this.waiters.length) this.waiters.shift()!();
  }

  toAgentRun(): AgentRun {
    const engine = this;
    return {
      runId: engine.runId,
      abort: (reason) => engine.init.controller.abort(reason ?? "运行已取消"),
      interrupt: (reason) => {
        engine.interruptReason = reason ?? "用户请求中断";
      },
      inject: (content) => {
        engine.pendingInjects.push(
          typeof content === "string" || Array.isArray(content)
            ? { role: "user", content }
            : content,
        );
      },
      resume: (id, data) => engine.resumeSuspend(id, data),
      from: (seq) => engine.from(seq),
      [Symbol.asyncIterator]() {
        return { next: () => engine.nextEvent() };
      },
      // Thenable：await agent.run(input) 直接得到最终结果
      then: (onfulfilled, onrejected) => engine.promise.then(onfulfilled, onrejected),
    };
  }

  // ---------- 主循环 ----------

  private async execute(): Promise<AgentRunResult> {
    let startIndex = this.state.messages.length;
    try {
      this.startHeartbeat();
      if (this.resumeInfo) {
        // 恢复重放：不重新 begin（消息栈已还原），先重放挂起批次再进入主循环。
        // 挂起点的 ctx.suspend 直接 resolve 恢复数据（LangGraph interrupt 语义：工具从头重放，
        // 挂起前副作用需幂等）。
        this.emit({ type: "run_resumed", resumeData: this.resumeInfo.resumeData });
        await this.persist();
        const replay = await this.executeActing(this.resumeInfo.pending.calls, this.ctx, this.state);
        if (replay.pendingCalls) return await this.pausePersist(replay.pendingCalls); // 恢复中再次挂起
        this.state.pending = undefined;
        this.state.step++;
        this.ctx.step = this.state.step;
        this.emit({ type: "step_completed", step: this.state.step });
        await this.persist();
      } else {
        // 输入文件落 workspace（多模态 parts → 文本占位，纯文本模型也能处理文件）
        if (this.ctx.workspace && Array.isArray(this.init.input)) {
          try {
            const [newInput, stored] = await ingestInputFiles(this.init.input, this.ctx.workspace);
            this.init.input = newInput;
            if (stored.length)
              this.emit({ type: "custom", name: "workspace_files_ingested", payload: { files: stored } });
          } catch (e) {
            this.warnings.push({
              kind: "workspace",
              message: `输入文件落 workspace 失败：${(e as Error).message}`,
              error: String(e),
            });
          }
        }
        this.emit({ type: "run_started", input: textContentOf(this.init.input) });
        // 增量起点记在 begin 前：user 输入属于真实对话轮次，必须进记忆（system 在收尾时滤除）
        startIndex = this.state.messages.length;
        await this.deps.strategy.begin(this.sctx, this.init.input);
        await this.persist();
      }

      while (true) {
        // 插话（不中断模式）：在每步构建请求前 drain，模型本轮立即可见
        this.drainInjects();
        if (this.ctx.signal.aborted) throw new CancelledError(this.abortReason());
        // 优雅中断：在步骤边界挂起（当前无未完成动作，状态一致）
        if (this.interruptReason) return await this.pause();

        if (this.state.step >= this.deps.maxSteps) {
          if (this.deps.onMaxSteps === "force_answer") {
            let req = this.applyRunOverrides(await this.deps.strategy.buildRequest(this.sctx));
            req = { ...req, tools: undefined }; // 剥掉全部工具；结构化中间件会在 onLLMCall 重新附加虚拟工具
            const response = await this.callLLM(req, this.state.step);
            this.state.messages.push(response.message);
            this.accumulateUsage(response.usage);
            this.emitLLMResponse(response, this.state.step);
            return await this.finish(textContentOf(response.message.content));
          }
          throw new MaxStepsError(this.deps.maxSteps);
        }

        this.emit({ type: "step_started", step: this.state.step });
        const request = this.applyRunOverrides(await this.deps.strategy.buildRequest(this.sctx));
        this.emit({
          type: "llm_request",
          step: this.state.step,
          model: request.model ?? this.deps.model.name,
          toolNames: request.tools?.map((t) => t.name) ?? [],
        });

        const response = await this.callLLM(request, this.state.step);
        this.state.messages.push(response.message); // 只有完整响应才入栈
        this.accumulateUsage(response.usage);
        this.emitLLMResponse(response, this.state.step);

        // 终止型工具协议（Step7 泛化）：registry 中声明 terminates 的工具被调用即终止——
        // 不执行真实工具、不回填 tool 消息、循环即止（结构化输出经此实现，Runner 不识具体工具名）
        const terminateCall = response.message.toolCalls?.find(
          (c) => this.deps.registry.get(c.name)?.terminates,
        );
        if (terminateCall) {
          this.state.step++;
          this.ctx.step = this.state.step;
          this.emit({ type: "step_completed", step: this.state.step });
          await this.persist();
          return await this.finish(textContentOf(response.message.content));
        }

        let toolResults: ToolResult[] | undefined;
        if (response.message.toolCalls?.length) {
          const acting = await this.executeActing(response.message.toolCalls, this.ctx, this.state);
          toolResults = acting.results;
          if (acting.pendingCalls) return await this.pausePersist(acting.pendingCalls); // B 路线挂起
        }

        this.state.step++;
        this.ctx.step = this.state.step;
        const decision = await this.deps.strategy.afterStep(this.sctx, { response, toolResults });
        this.emit({ type: "step_completed", step: this.state.step });
        await this.persist();
        if (decision.done) return await this.finish(decision.output);
      }
    } catch (e) {
      return await this.failOrCancel(e);
    } finally {
      this.stopHeartbeat();
      // 清理未决的进程内挂起（abort/异常/正常结束时不再等待）
      for (const [, w] of this.suspendWaiters) w.reject(new CancelledError(this.abortReason()));
      this.suspendWaiters.clear();
      // 本次 run 的消息增量（含 user 输入；开头 system 滤除）：经 RunScope.messages 交收尾型中间件
      this.increment = this.state.messages.slice(startIndex);
      if (this.increment[0]?.role === "system") this.increment = this.increment.slice(1);
      this.closeQueue();
      this.detachExternalSignal();
    }
  }

  /**
   * B 路线收尾：记录挂起批次 → 通知 Agent 级快照（供 resumeRun 恢复重放）→ run 结束于 paused。
   * 挂起调用不回填 tool 消息（保持 Chat Completions 成对约束），恢复时由重放补齐。
   */
  private async pausePersist(pendingCalls: ToolCall[]): Promise<AgentRunResult> {
    this.state.status = "paused";
    this.state.pending = { calls: pendingCalls };
    this.deps.onPauseSnapshot?.({
      runId: this.runId,
      init: this.init,
      state: this.state,
      pending: this.state.pending,
    });
    const result: AgentRunResult = { runId: this.runId, status: "paused", steps: this.state.step };
    this.lastResult = result;
    await this.persist();
    this.emit({ type: "run_paused", reason: "external", pending: pendingCalls });
    return result;
  }

  // ---------- 任意点挂起（ctx.suspend） ----------

  /** ctx.suspend 实现：A 进程内等待 / B 持久化挂起（恢复重放时直接返回恢复数据） */
  private handleSuspend(opts: SuspendOptions = {}): Promise<unknown> {
    const id = opts.id ?? crypto.randomUUID();
    const persist = opts.persist ?? false;
    // B 路线恢复重放：命中恢复数据即直接返回（suspend 点不再暂停）
    if (persist && this.resumeData && id in this.resumeData) {
      return Promise.resolve(this.resumeData[id]);
    }
    this.emit({ type: "external_input_required", step: this.ctx.step, id, payload: opts.payload, persist });
    if (persist) throw new PauseSignal(id);

    // A 路线：进程内等待外部 run.resume(id, data)
    return new Promise<unknown>((resolve, reject) => {
      if (this.ctx.signal.aborted) {
        reject(new CancelledError(this.abortReason()));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        this.ctx.signal.removeEventListener("abort", onAbort);
        if (timer) clearTimeout(timer);
      };
      const onAbort = () => {
        this.suspendWaiters.delete(id);
        cleanup();
        reject(new CancelledError(this.abortReason()));
      };
      this.suspendWaiters.set(id, {
        resolve: (v) => {
          cleanup();
          resolve(v);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      if (opts.timeoutSec) {
        timer = setTimeout(() => {
          this.suspendWaiters.delete(id);
          cleanup();
          resolve(undefined); // 超时：resolve undefined，由工具自行兜底
        }, opts.timeoutSec * 1000);
      }
      this.ctx.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** A 路线恢复：向挂起点投递数据（工具场景 id 即 callId） */
  private resumeSuspend(id: string, data: unknown): void {
    const entry = this.suspendWaiters.get(id);
    if (!entry) throw new SEError(`挂起点 ${id} 不存在或已恢复（run ${this.runId}）`);
    this.suspendWaiters.delete(id);
    entry.resolve(data);
  }

  /** 广播一次完整 LLM 响应事件 */
  private emitLLMResponse(response: LLMResponse, step: number): void {
    this.emit({
      type: "llm_response",
      step,
      message: response.message,
      finishReason: response.finishReason,
      ...(response.usage ? { usage: response.usage } : {}),
    });
  }

  // ---------- Run 级请求参数合并（AgentConfig < RunOptions；providerOptions/temperature/maxTokens） ----------

  /** 合并 run 级覆盖进每次请求（请求自带值为最底层默认） */
  private applyRunOverrides(request: LLMRequest): LLMRequest {
    let out = request;
    const merged = {
      ...this.deps.config.providerOptions,
      ...this.init.providerOptions,
    };
    if (Object.keys(merged).length) {
      out = { ...out, providerOptions: { ...out.providerOptions, ...merged } };
    }
    if (this.init.temperature !== undefined) out = { ...out, temperature: this.init.temperature };
    if (this.init.maxTokens !== undefined) out = { ...out, maxTokens: this.init.maxTokens };
    return out;
  }

  // ---------- 插话 ----------

  /** 插话：把注入的 user 消息追加进消息栈并广播事件 */
  private drainInjects(): void {
    const injects = this.pendingInjects.splice(0);
    for (const msg of injects) {
      this.state.messages.push(msg);
      this.emit({ type: "message_injected", step: this.state.step, message: msg, mode: "inject" });
    }
  }

  // ---------- LLM 调用（分阶段 Middleware 洋葱链 + 流式累积） ----------

  private async callLLM(request: LLMRequest, step: number): Promise<LLMResponse> {
    const scope: LLMCallScope = { run: this.ctx, request };
    const dispatch = (i: number) => async (patch?: { request?: LLMRequest }): Promise<void> => {
      // 直接改 scope.request 与 next({request}) 等价（契约承诺）：patch 只做同步，最内层永远读 scope
      if (patch?.request) scope.request = patch.request;
      if (i >= this.llmMiddlewares.length) {
        scope.response = await this.rawCall(scope.request, step);
        return;
      }
      await this.llmMiddlewares[i](scope, dispatch(i + 1));
    };
    await dispatch(0)();
    if (!scope.response) throw new SEError("middleware 链未产出 LLM 响应");
    return scope.response;
  }

  /** 工具执行阶段的洋葱链：包裹批量执行 + 消息回填（权限 gate 在内层逐调用执行） */
  private async executeActing(calls: ToolCall[], ctx: RunContext, state: AgentState): Promise<ExecutionOutcome> {
    const scope = { run: ctx, step: state.step, calls } as ActingScope;
    let outcome: ExecutionOutcome = { results: [] };
    const dispatch = (i: number) => async (patch?: { calls?: ToolCall[] }): Promise<void> => {
      // 直接改 scope.calls 与 next({calls}) 等价（契约承诺）：patch 只做同步，最内层永远读 scope
      if (patch?.calls) scope.calls = patch.calls;
      if (i >= this.actingMiddlewares.length) {
        outcome = await this.executor.execute(scope.calls, ctx, state);
        scope.results = outcome.results;
        return;
      }
      await this.actingMiddlewares[i](scope, dispatch(i + 1));
    };
    await dispatch(0)();
    return outcome;
  }

  private effectiveStream(): boolean {
    return this.init.streamOverride ?? this.deps.stream;
  }

  /** 流式是传输细节：无论如何累积出完整 LLMResponse，下游无感知 */
  private async rawCall(request: LLMRequest, step: number): Promise<LLMResponse> {
    const model = this.deps.model;
    const signal = this.ctx.signal;
    if (this.effectiveStream() && model.supportsStream === false) {
      this.deps.logger.warn("model 不支持流式，降级为 complete", { model: model.name });
    }
    const useStream = this.effectiveStream() && model.supportsStream !== false;
    if (!useStream) return model.complete(request, { signal });

    let text = "";
    const parts: ContentPart[] = [];
    const acc = new Map<number, { id: string; name: string; args: string }>();
    let finish: FinishReason = "stop";
    let usage: TokenUsage | undefined;
    let sawFinish = false;

    try {
      for await (const ev of model.stream(request, { signal })) {
        if (signal.aborted) throw new CancelledError(this.abortReason());
        switch (ev.type) {
          case "text_delta":
            text += ev.delta;
            this.emit({ type: "llm_text_delta", step, delta: ev.delta });
            break;
          case "reasoning_delta":
            this.emit({ type: "llm_reasoning_delta", step, delta: ev.delta });
            break;
          case "content_part":
            parts.push(ev.part);
            break;
          case "tool_call_delta": {
            const a = acc.get(ev.index) ?? { id: "", name: "", args: "" };
            if (ev.id) a.id = ev.id;
            if (ev.name) a.name = ev.name;
            a.args += ev.argsDelta;
            acc.set(ev.index, a);
            break;
          }
          case "finish":
            finish = ev.reason;
            if (ev.usage) usage = ev.usage;
            sawFinish = true;
            break;
          case "error":
            throw ev.error instanceof Error ? ev.error : new SEError(String(ev.error));
        }
      }
    } catch (e) {
      if (signal.aborted && isAbortLike(e)) throw new CancelledError(this.abortReason());
      throw e;
    }
    if (!sawFinish && signal.aborted) throw new CancelledError(this.abortReason());

    const toolCalls = [...acc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, a]) => ({ id: a.id, name: a.name, arguments: a.args }));
    const content: string | ContentPart[] | null = parts.length
      ? text
        ? [{ type: "text", text }, ...parts]
        : parts
      : text || null;
    return {
      message: { role: "assistant", content, toolCalls },
      finishReason: finish,
      ...(usage ? { usage } : {}),
    };
  }

  // ---------- 终态 ----------

  private accumulateUsage(u?: TokenUsage): void {
    if (!u) return;
    this.usage.promptTokens += u.promptTokens;
    this.usage.completionTokens += u.completionTokens;
    this.usage.totalTokens += u.totalTokens;
  }

  private abortReason(): string {
    const reason = this.ctx.signal.reason;
    if (reason instanceof Error) return reason.message;
    if (typeof reason === "string" && reason) return reason;
    return "运行已取消";
  }

  private async finish(output: string): Promise<AgentRunResult> {
    this.state.status = "completed";
    // structuredOutput 由结构化输出中间件在 onRun 后段 patch 进结果（Runner 不感知 schema）
    const result: AgentRunResult = {
      runId: this.runId,
      status: "completed",
      output,
      steps: this.state.step,
      ...(this.usage.totalTokens ? { usage: this.usage } : {}),
    };
    this.lastResult = result;
    await this.persist();
    this.emit({
      type: "run_completed",
      output,
      steps: this.state.step,
      ...(this.usage.totalTokens ? { usage: this.usage } : {}),
    });
    return result;
  }

  private async pause(): Promise<AgentRunResult> {
    this.state.status = "paused";
    const result: AgentRunResult = { runId: this.runId, status: "paused", steps: this.state.step };
    this.lastResult = result;
    await this.persist();
    this.emit({
      type: "run_paused",
      reason: "interrupted",
      ...(this.state.pending ? { pending: this.state.pending.calls } : {}),
    });
    return result;
  }

  private async failOrCancel(e: unknown): Promise<AgentRunResult> {
    const partial = this.lastAssistantText();
    if (e instanceof CancelledError || this.ctx.signal.aborted) {
      this.state.status = "cancelled";
      const result: AgentRunResult = {
        runId: this.runId,
        status: "cancelled",
        steps: this.state.step,
        ...(partial ? { partialOutput: partial } : {}),
        ...(e instanceof Error ? { error: e } : {}),
      };
      this.lastResult = result;
      await this.persist();
      this.emit({ type: "run_cancelled", reason: e instanceof Error ? e.message : this.abortReason() });
      return result;
    }
    const isMax = e instanceof MaxStepsError;
    this.state.status = isMax ? "max_steps" : "failed";
    const error = e instanceof Error ? e : new SEError(String(e));
    const result: AgentRunResult = {
      runId: this.runId,
      status: this.state.status,
      error,
      steps: this.state.step,
      ...(partial ? { partialOutput: partial } : {}),
    };
    this.lastResult = result;
    await this.persist();
    // 可序列化错误摘要：保留 ProtocolError 的 status/body，按状态码启发 retryable
    this.emit({ type: "run_failed", error: toErrorSummary(error) });
    return result;
  }

  // ---------- 持久化（store 未配置时为空操作） ----------

  private async persist(): Promise<void> {
    if (!this.deps.store) return;
    try {
      const runInit = this.persistedInit();
      const run: PersistedRun = {
        runId: this.runId,
        status: this.state.status,
        step: this.state.step,
        messages: this.state.messages,
        data: this.state.data,
        ...(this.state.pending ? { pending: this.state.pending } : {}),
        input: textContentOf(this.init.input),
        agentName: this.deps.config.name,
        ...(this.init.parentRunId ? { parentRunId: this.init.parentRunId } : {}),
        depth: this.init.depth,
        ...(this.lastResult?.output ? { output: this.lastResult.output } : {}),
        ...(this.lastResult?.error ? { error: this.lastResult.error.message } : {}),
        updatedAt: new Date().toISOString(),
        ...(runInit ? { init: runInit } : {}),
        ...(this.resumeInfo?.resumedFrom ? { resumedFrom: this.resumeInfo.resumedFrom } : {}),
      };
      await this.deps.store.save({ sessionId: this.init.sessionId, runs: { [this.runId]: run } });
      // 恢复重放首次落盘成功后消费旧挂起记录（新记录已可恢复，旧记录不再需要；
      // 先写新后删旧，崩溃窗口内旧记录仍在，恢复语义幂等）
      if (this.resumeInfo?.resumedFrom && !this.consumedOldSnapshot) {
        await this.deps.store.deleteRun(this.init.sessionId, this.resumeInfo.resumedFrom);
        this.consumedOldSnapshot = true;
      }
    } catch (e) {
      // 降级但必须可观测：warn 日志 + persistence_warning 类型化事件 + AgentRunResult.warnings
      const errorText = String(e);
      this.warnings.push({
        kind: "persistence",
        message: "持久化失败（运行不受影响，但会话/运行记录未保存）",
        error: errorText,
      });
      this.emit({ type: "persistence_warning", phase: "persist", error: errorText });
      this.deps.logger.warn("持久化失败（不影响运行）", { error: errorText });
    }
  }

  /** failed/cancelled 时已生成的正文：最后一条 assistant 消息文本（无则缺省） */
  private lastAssistantText(): string | undefined {
    for (let i = this.state.messages.length - 1; i >= 0; i--) {
      const m = this.state.messages[i];
      if (m.role === "assistant") {
        const text = textContentOf(m.content);
        return text || undefined;
      }
    }
    return undefined;
  }

  /** 可序列化 init 子集（跨进程恢复重建 EngineInit 用；context/vars 按 RunOptions 契约不落盘） */
  private persistedInit(): PersistedRunInit | undefined {
    const out: PersistedRunInit = {};
    if (this.init.schema) out.schema = this.init.schema;
    if (this.init.providerOptions) out.providerOptions = this.init.providerOptions;
    if (this.init.streamOverride !== undefined) out.streamOverride = this.init.streamOverride;
    if (this.init.parallelOverride !== undefined) out.parallelOverride = this.init.parallelOverride;
    if (this.init.heartbeatOverride !== undefined) out.heartbeatOverride = this.init.heartbeatOverride;
    if (this.init.temperature !== undefined) out.temperature = this.init.temperature;
    if (this.init.maxTokens !== undefined) out.maxTokens = this.init.maxTokens;
    if (this.init.userId) out.userId = this.init.userId;
    return Object.keys(out).length ? out : undefined;
  }

  private detachExternalSignal(): void {
    if (this.abortListener && this.init.externalSignal) {
      this.init.externalSignal.removeEventListener("abort", this.abortListener);
    }
  }
}
