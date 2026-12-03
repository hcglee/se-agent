/**
 * 异构子 Agent 适配：子 Agent 不必是 SEAgent——任意 agent（其他框架的对象、规则引擎、
 * 远端 HTTP 服务）只要收敛到一个执行函数，createForeignAgent 就把它包装成 AgentLike
 * （createAgentTool 可直接包装成工具），并把执行过程/结果转换为带 parentRunId 的
 * SEAgent 事件——适配产生的事件进委派树，父 Agent 的观测体验与原生子 Agent 完全一致。
 *
 * 事件适配：run_started → llm_text_delta（handler 可选分块回调，远端有流式就透传）→
 * run_completed / run_failed / run_cancelled。abort 级联照常成立（signal 直通 handler，
 * fetch 可直接使用）；父 run 超时/取消，异构子 run 同步取消（即使 handler 不尊重
 * signal，适配器也会竞速收场，保证 run 一定终结）。inject/resume 等进程内控制对
 * 异构 agent 无意义（no-op，契约见 ForeignAgentRun）。
 *
 * 与 MCP 的分工：MCP 接的是"工具"（无状态单次调用）；本层接的是"agent"（有独立
 * 任务语义、可观测的委派节点）。远端 agent 想走 MCP 也行（createMcpTools），但那
 * 只是一个工具——要进委派树、要 parentRunId 溯源，用本层。
 */
import { SEError } from "../core/errors.js";
import {
  RunCancelledEvent,
  RunCompletedEvent,
  RunFailedEvent,
  RunStartedEvent,
  TextDeltaEvent,
} from "../core/types/events.js";
import type { SEEvent, SEEventBase } from "../core/types/events.js";
import type { TokenUsage } from "../core/types/llm.js";
import type { EventBus } from "../core/types/observability.js";
import type { AgentLike, AgentRun, AgentRunResult, RunOptions, RunStatus } from "../core/types/run.js";

/** 异构 agent 的统一结果结构（handler 负责把任意框架/远端的返回收敛到这里） */
export interface ForeignAgentResult {
  /** 最终文本输出（作为 tool 结果喂回父模型） */
  output: string;
  /** 可选 token 用量（缺省字段按 0 计入） */
  usage?: Partial<TokenUsage>;
}

/** 异构 agent 的执行函数契约：task 为父委派的任务描述 */
export type ForeignAgentHandler = (
  task: string,
  controls: {
    /** 父 abort 级联：handler 应尊重该信号（fetch 可直接作 signal；超时同样经它触发） */
    signal: AbortSignal;
    /** 父 run 的结构化上下文（RunOptions.context）透传 */
    context?: Record<string, unknown>;
    /** 可选流式分块回调：有则适配器逐块发 llm_text_delta（委派树里可见流式输出） */
    emitText?: (delta: string) => void;
  },
) => Promise<ForeignAgentResult>;

export interface ForeignAgentOptions {
  /** 事件 agentName（委派树节点名） */
  name: string;
  /** 异构 agent 的执行函数（任意框架/远端都能收敛到这一个函数） */
  handler: ForeignAgentHandler;
  /** 与父 Agent 相同的 EventBus 实例：适配事件据此进委派树（不传则只能 await 结果，无树） */
  eventBus?: EventBus;
  /** 调用超时毫秒（默认 120000；超时按 cancelled 收场） */
  timeoutMs?: number;
}

/**
 * 把任意异构 agent 包装成 AgentLike：run() 返回轻量 AgentRun（ForeignAgentRun），
 * 事件（run_started → llm_text_delta* → 终态）同步进 eventBus 成委派树。
 */
export function createForeignAgent(options: ForeignAgentOptions): AgentLike {
  return {
    name: options.name,
    run(input: string, runOpts?: RunOptions): AgentRun {
      return new ForeignAgentRun(options, input, runOpts ?? {});
    },
  };
}

// ---------- 远端 HTTP 适配 ----------

export interface RemoteAgentOptions {
  /** 事件 agentName（委派树节点名） */
  name: string;
  /** 远端 agent 的 HTTP 端点（POST JSON） */
  url: string;
  headers?: Record<string, string>;
  /**
   * 请求体映射（默认 `{ task, context }`）——可适配任意既有远端 API 的请求形态；
   * 远端是自己人时可让 API 直接兼容默认形态，是别人的 API 就写个映射函数。
   */
  buildRequest?: (task: string, context?: Record<string, unknown>) => unknown;
  /** 响应映射（默认取 `json.output`）——同样可适配任意响应形态 */
  parseResponse?: (json: unknown) => ForeignAgentResult;
  /** 调用超时毫秒（默认 120000） */
  timeoutMs?: number;
  /** 与父 Agent 相同的 EventBus 实例 */
  eventBus?: EventBus;
}

/**
 * 远端 HTTP agent 适配器：POST JSON 调用远端 agent 服务（自研 fetch，零 SDK），
 * 同样产出 AgentLike——远端 agent 在委派树里就是一个普通子节点。
 * 远端若支持流式，可在 handler 自行调 emitText 透传（SSE 增量解析在 backlog）。
 */
export function createRemoteAgent(options: RemoteAgentOptions): AgentLike {
  const buildRequest =
    options.buildRequest ?? ((task, context) => ({ task, ...(context ? { context } : {}) }));
  const parseResponse =
    options.parseResponse ??
    ((json) => {
      const output = (json as { output?: unknown } | null)?.output;
      if (typeof output !== "string") {
        throw new SEError(`远端 agent 响应缺少 output 字段：${JSON.stringify(json)?.slice(0, 200)}`);
      }
      return { output };
    });
  return createForeignAgent({
    name: options.name,
    eventBus: options.eventBus,
    timeoutMs: options.timeoutMs,
    handler: async (task, { signal, context }) => {
      const res = await fetch(options.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...options.headers },
        body: JSON.stringify(buildRequest(task, context)),
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new SEError(`远端 agent HTTP ${res.status}：${text.slice(0, 300)}`);
      }
      return parseResponse(await res.json());
    },
  });
}

// ---------- 内部：轻量 AgentRun ----------

/**
 * ForeignAgentRun：AgentRun 的轻量实现——事件即发（EventBus + 本地队列双通道），
 * PromiseLike 收敛 AgentRunResult，AsyncIterable 按事件发生顺序流出（不消费也不影响运行）。
 * inject/resume 为 no-op（异构 agent 不支持插话/挂起恢复）；interrupt 降级为 abort
 * （异构 agent 不支持优雅暂停）。
 */
class ForeignAgentRun implements AgentRun {
  readonly runId = crypto.randomUUID();
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private abortListener?: () => void;
  private queue: SEEvent[] = [];
  private waiters: Array<(r: IteratorResult<SEEvent>) => void> = [];
  private closed = false;
  private promise: Promise<AgentRunResult>;

  constructor(private options: ForeignAgentOptions, input: string, runOpts: RunOptions) {
    const base: SEEventBase = {
      ts: Date.now(),
      runId: this.runId,
      parentRunId: runOpts.parentRunId,
      agentName: options.name,
      sessionId: runOpts.sessionId ?? "foreign",
    };
    const bus = options.eventBus;
    const emit = (ev: SEEvent) => {
      bus?.emit(ev);
      this.push(ev);
    };
    // 外部 signal（父 abort 级联）：父取消/超时 → 本 run 取消（reason 透传）
    if (runOpts.signal) {
      const ext = runOpts.signal;
      this.abortListener = () => this.controller.abort(ext.reason);
      ext.addEventListener("abort", this.abortListener, { once: true });
    }
    const timeoutMs = options.timeoutMs ?? 120000;
    if (timeoutMs > 0) this.timer = setTimeout(() => this.abort(`超时（${timeoutMs}ms）`), timeoutMs);
    emit(new RunStartedEvent(base, { type: "run_started", input }));
    this.promise = this.execute(input, runOpts, base, emit);
  }

  abort(reason?: string): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason);
  }

  interrupt(reason?: string): void {
    this.abort(reason ?? "interrupted"); // 异构 agent 不支持优雅暂停，降级为取消
  }

  inject(): void {
    // 异构 agent 不支持插话：忽略（消息无处可去）
  }

  resume(): void {
    // 异构 agent 不支持挂起恢复：忽略
  }

  then<TResult1 = AgentRunResult, TResult2 = never>(
    onfulfilled?: ((value: AgentRunResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.promise.then(onfulfilled, onrejected);
  }

  [Symbol.asyncIterator](): AsyncIterator<SEEvent> {
    return {
      next: (): Promise<IteratorResult<SEEvent>> => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }

  // ---------- 内部 ----------

  private async execute(
    input: string,
    runOpts: RunOptions,
    base: SEEventBase,
    emit: (ev: SEEvent) => void,
  ): Promise<AgentRunResult> {
    // 异构 agent 可能不尊重 signal（挂死）：abort 竞速兜底，保证本 run 一定收场
    const aborted = new Promise<undefined>((resolve) => {
      const signal = this.controller.signal;
      if (signal.aborted) return resolve(undefined);
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    let result: ForeignAgentResult | undefined;
    let handlerError: unknown;
    try {
      result = await Promise.race([
        this.options.handler(input, {
          signal: this.controller.signal,
          context: runOpts.context,
          emitText: (delta) =>
            emit(new TextDeltaEvent(base, { type: "llm_text_delta", step: 0, delta })),
        }),
        aborted,
      ]);
    } catch (e) {
      handlerError = e;
    }
    const reason =
      typeof this.controller.signal.reason === "string" ? this.controller.signal.reason : undefined;
    if (result === undefined) {
      if (handlerError !== undefined && !this.controller.signal.aborted) {
        // handler 抛错且非取消：按失败收场
        const err = handlerError instanceof Error ? handlerError : new SEError(String(handlerError));
        emit(new RunFailedEvent(base, { type: "run_failed", error: { name: err.name, message: err.message } }));
        return this.settle("failed", undefined, err);
      }
      // 父 abort 级联 / 超时（abort 赢得竞速）
      emit(new RunCancelledEvent(base, { type: "run_cancelled", reason }));
      return this.settle("cancelled");
    }
    try {
      const usage = toUsage(result.usage);
      emit(
        new RunCompletedEvent(base, {
          type: "run_completed",
          output: result.output,
          steps: 1,
          ...(usage ? { usage } : {}),
        }),
      );
      return this.settle("completed", result.output, undefined, usage);
    } catch (e) {
      // handler 成功但结果整理/事件阶段异常：按失败收场
      const err = e instanceof Error ? e : new SEError(String(e));
      emit(new RunFailedEvent(base, { type: "run_failed", error: { name: err.name, message: err.message } }));
      return this.settle("failed", undefined, err);
    }
  }

  private settle(
    status: RunStatus,
    output?: string,
    error?: Error,
    usage?: TokenUsage,
  ): AgentRunResult {
    this.finish();
    return {
      runId: this.runId,
      status,
      ...(output !== undefined ? { output } : {}),
      ...(error ? { error } : {}),
      steps: 1,
      ...(usage ? { usage } : {}),
    };
  }

  private push(ev: SEEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: ev, done: false });
    else this.queue.push(ev);
  }

  private finish(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.abortListener) this.controller.signal.removeEventListener("abort", this.abortListener);
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
}

/** Partial<TokenUsage> → TokenUsage（缺省按 0 计入，totalTokens 缺省为两项之和） */
function toUsage(u?: ForeignAgentResult["usage"]): TokenUsage | undefined {
  if (!u) return undefined;
  const promptTokens = u.promptTokens ?? 0;
  const completionTokens = u.completionTokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: u.totalTokens ?? promptTokens + completionTokens,
  };
}
