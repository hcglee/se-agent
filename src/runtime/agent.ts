/** SEAgent：se-agent 公共入口。Config → 装配 registry/strategy/middleware → run。 */
import type { Tool, ToolRegistry } from "../core/types/tool.js";
import type { AgentMiddleware } from "../core/types/middleware.js";
import type { EventBus, Logger } from "../core/types/observability.js";
import { SEError } from "../core/errors.js";
import type { PendingApproval, PersistedRun } from "../core/types/storage.js";
import type {
  AgentConfig,
  AgentRun,
  OrchestrationStrategy,
  RunInput,
  RunOptions,
} from "../core/types/run.js";
import { ConsoleLogger } from "../observability/logger.js";
import { ToolRegistryImpl } from "../tools/registry.js";
import { createTaskTools } from "../tools/task-tools.js";
import { createSkillMiddleware } from "../middleware/skill-middleware.js";
import { createBackgroundTaskMiddleware } from "../middleware/background-task-middleware.js";
import { createMemoryMiddleware } from "../middleware/memory-middleware.js";
import type { BackgroundTaskInfo } from "./background-tasks.js";
import { BackgroundTaskManager } from "./background-tasks.js";
import {
  RunEngine,
  DEFAULT_HEARTBEAT_SEC,
  DEFAULT_EVENT_SPILL_DIR,
  type RunnerDeps,
  type SuspendedSnapshot,
} from "./runner.js";
import { ReActStrategy } from "./strategies/react-strategy.js";

export class SEAgent {
  readonly name: string;
  private registry = new ToolRegistryImpl();
  private backgroundTasks = new BackgroundTaskManager();
  /** B 路线挂起快照（按 sessionId 暂存，供 resumeRun 恢复重放；配置 store 后同状态落盘，跨进程可恢复） */
  private suspendedRuns = new Map<string, SuspendedSnapshot>();
  /** 同会话串行排队尾指针（serializeSameSession 开启时生效；按 sessionId 隔离） */
  private sessionQueues = new Map<string, Promise<unknown>>();
  private deps: RunnerDeps;

  constructor(public readonly config: AgentConfig) {
    this.name = config.name;
    const bgEnabled = config.backgroundTasks ?? false;
    // 能力收敛（Step7）：内置扩展全部实现为中间件，Config 字段只是组装内置中间件的糖。
    // 用户中间件在外层（洋葱外→内：用户 → 内置扩展 → 内核），保证用户包裹/重试覆盖内置行为。
    const extras: AgentMiddleware[] = [];
    if (config.memory) extras.push(createMemoryMiddleware(config.memory));
    if (bgEnabled) extras.push(createBackgroundTaskMiddleware(this.backgroundTasks));
    const skills = config.skills ?? [];
    if (skills.length) extras.push(createSkillMiddleware(skills));
    const middleware: AgentMiddleware[] = [...(config.middleware ?? []), ...extras];
    for (const tool of config.tools ?? []) this.registry.register(tool);
    for (const m of middleware) for (const tool of m.tools ?? []) this.registry.register(tool);
    const logger = config.logger ?? new ConsoleLogger();
    const strategy =
      typeof config.strategy === "function" ? config.strategy(config) : config.strategy;

    this.deps = {
      config,
      model: config.model,
      strategy: strategy ?? new ReActStrategy(config),
      registry: this.registry,
      middleware,
      logger,
      eventBus: config.eventBus,
      store: config.store,
      maxSteps: config.maxSteps ?? 10,
      stream: config.stream ?? true,
      onMaxSteps: config.onMaxSteps ?? "fail",
      parallelToolCalls: config.parallelToolCalls ?? false,
      backgroundTasks: this.backgroundTasks,
      backgroundEnabled: bgEnabled,
      backgroundThresholdMs: config.backgroundThresholdMs ?? 2000,
      onPauseSnapshot: (snap) => this.suspendedRuns.set(snap.init.sessionId, snap),
      heartbeatInterval: config.heartbeatInterval ?? DEFAULT_HEARTBEAT_SEC,
      maxBuffered: config.maxBuffered ?? 2000,
      eventSpillDir:
        config.eventSpillDir === null ? null : (config.eventSpillDir ?? DEFAULT_EVENT_SPILL_DIR),
    };
  }

  /** 注册工具；开启 backgroundTasks 后，background 工具自动配套注入 task_status / task_wait */
  registerTool(tool: Tool, bgEnabled = this.deps?.backgroundEnabled ?? false): void {
    this.registry.register(tool);
    if (bgEnabled && tool.background && !this.registry.has("task_status")) {
      for (const t of createTaskTools(this.backgroundTasks)) this.registry.register(t);
    }
  }

  // ---------- 后台任务观测/控制入口（给 UI 使用，不经过模型） ----------

  /** 全部后台任务快照（运行中/终态、耗时、结果）——UI 轮询或配合事件流实时刷新 */
  listBackgroundTasks(): BackgroundTaskInfo[] {
    return this.backgroundTasks.list();
  }

  /** 主动结束运行中任务（任务级 AbortSignal 中断 tool.execute）；返回 false 表示已终态 */
  cancelBackgroundTask(taskId: string, reason?: string): boolean {
    return this.backgroundTasks.cancel(taskId, reason);
  }

  /** 发起一次 run：返回事件流句柄（await 拿最终结果 / for await 订阅事件 / abort·interrupt·inject 控制）。
   * serializeSameSession 开启时同会话 run 经启动闸门排队（前一个终态并收尾后才启动本轮）。 */
  run(input: RunInput, opts: RunOptions = {}): AgentRun {
    const sessionId = opts.sessionId ?? crypto.randomUUID();
    const startGate = this.config.serializeSameSession
      ? (this.sessionQueues.get(sessionId) ?? Promise.resolve())
      : undefined;
    const controller = new AbortController();
    const engine = new RunEngine(this.deps, {
      input,
      sessionId,
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      depth: opts.depth ?? 0,
      externalSignal: opts.signal,
      controller,
      streamOverride: opts.stream,
      vars: opts.vars,
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(opts.context ? { context: opts.context } : {}),
      ...(opts.schema ? { schema: opts.schema } : {}),
      ...(opts.parallelToolCalls !== undefined ? { parallelOverride: opts.parallelToolCalls } : {}),
      ...(opts.providerOptions ? { providerOptions: opts.providerOptions } : {}),
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(opts.heartbeatInterval !== undefined ? { heartbeatOverride: opts.heartbeatInterval } : {}),
      ...(startGate ? { startGate } : {}),
    });
    if (startGate) {
      // 排队尾指针：本 run 完整收尾（含中间件洋葱）后才放行下一个同会话 run
      this.sessionQueues.set(sessionId, engine.settled.then(() => undefined, () => undefined));
    }
    return engine.toAgentRun();
  }

  /**
   * B 路线恢复：重建挂起的 run 并重放挂起批次（挂起点的 ctx.suspend 直接返回恢复数据）。
   * - 快照来源：优先 Agent 实例内存；miss 且配置了 store 时从 store 加载（引擎启动前加载，
   *   取该会话最新的 paused 记录重建快照）——进程重启后用同一 store 新建 Agent 即可跨进程恢复
   * - resumeData：以挂起点 ID（工具场景即 callId）为键的外部数据
   * - opts.context：RunOptions.context 不随会话持久化，跨进程恢复时需重传（重传值优先）
   * - 返回新的事件流句柄（新 runId，以 run_resumed 事件开场）；旧挂起记录随恢复消费删除，
   *   新 run 落盘时以 resumedFrom 留档
   * - 无可恢复快照：内存与 store 均无 → 抛 SEError（store 路线在 await 句柄时抛出）
   * - 挂起点之前的副作用会被重放，工具需幂等（LangGraph interrupt 同款要求）
   */
  resumeRun(
    sessionId: string,
    resumeData: Record<string, unknown> = {},
    opts: { context?: Record<string, unknown> } = {},
  ): AgentRun {
    const snap = this.suspendedRuns.get(sessionId);
    if (snap) {
      this.suspendedRuns.delete(sessionId);
      return new RunEngine(this.deps, {
        ...snap.init,
        controller: new AbortController(),
        externalSignal: undefined,
        ...(opts.context ? { context: opts.context } : {}),
        resume: { state: snap.state, pending: snap.pending, resumeData, resumedFrom: snap.runId },
      }).toAgentRun();
    }
    if (!this.deps.store) throw new SEError(`会话 ${sessionId} 没有可恢复的挂起 run`);
    // 跨进程路线：快照在引擎启动前从 store 加载（AgentRun 是 Thenable，恢复不能经 await
    // 返回句柄——await 会把两层 thenable 一起解包，故加载放进引擎 boot）
    return new RunEngine(this.deps, {
      input: "",
      sessionId,
      depth: 0,
      controller: new AbortController(),
      ...(opts.context ? { context: opts.context } : {}),
      resume: { load: () => this.loadSuspendedFromStore(sessionId), resumeData },
    }).toAgentRun();
  }

  /** 跨进程恢复：从 store 取该会话最新的 paused 挂起记录（含 pending 批次），重建 SuspendedSnapshot */
  private async loadSuspendedFromStore(sessionId: string): Promise<SuspendedSnapshot> {
    const session = await this.deps.store!.load(sessionId);
    const record = Object.values(session?.runs ?? {})
      .filter(
        (r): r is PersistedRun & { pending: PendingApproval } =>
          r.status === "paused" && Boolean(r.pending?.calls?.length),
      )
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
    if (!record) throw new SEError(`会话 ${sessionId} 没有可恢复的挂起 run`);
    const runInit = record.init ?? {};
    return {
      runId: record.runId,
      init: {
        input: record.input ?? "",
        sessionId,
        depth: record.depth ?? 0,
        controller: new AbortController(),
        ...(record.parentRunId ? { parentRunId: record.parentRunId } : {}),
        ...(runInit.schema ? { schema: runInit.schema } : {}),
        ...(runInit.providerOptions ? { providerOptions: runInit.providerOptions } : {}),
        ...(runInit.streamOverride !== undefined
          ? { streamOverride: runInit.streamOverride }
          : {}),
        ...(runInit.parallelOverride !== undefined
          ? { parallelOverride: runInit.parallelOverride }
          : {}),
        ...(runInit.heartbeatOverride !== undefined
          ? { heartbeatOverride: runInit.heartbeatOverride }
          : {}),
        ...(runInit.temperature !== undefined ? { temperature: runInit.temperature } : {}),
        ...(runInit.maxTokens !== undefined ? { maxTokens: runInit.maxTokens } : {}),
        ...(runInit.userId ? { userId: runInit.userId } : {}),
      },
      state: {
        status: "running",
        messages: record.messages,
        step: record.step,
        data: record.data ?? {},
        pending: record.pending,
      },
      pending: record.pending,
    };
  }

  /** 便捷访问已注册工具（对外只暴露 ToolRegistry 接口；子 Agent 工具包装在 Step4 提供 asTool） */
  get tools(): ToolRegistry {
    return this.registry;
  }
}
