/**
 * 工具执行器：批量执行模型请求的工具调用，并把 tool 消息**严格成对**回填进消息栈。
 * 每个调用恰好产出一条 tool 消息（未知工具/参数错误/执行异常都转为 state:"error" 结果），
 * 这是 Chat Completions 服务端强校验的配对约束。
 *
 * 三种执行模式：
 * - 串行（默认）：逐个执行，事件与消息天然有序（AgentScope TS 同款）。
 * - 分段并发（parallelToolCalls 开启）：连续的 parallel !== false 调用并发执行，
 *   parallel === false 的调用独占执行（期间不与任何调用并发）；事件随完成交错发射，
 *   tool 消息仍按调用顺序回填，观察顺序确定。
 * - 后台竞速（挂载 BackgroundTaskMiddleware + tool.background）：执行体与 backgroundThresholdMs
 *   竞速——阈值内完成直接同步返回（省一轮查询），超时转后台：立即返回 taskId 引导消息，
 *   任务由 BackgroundTaskManager 接管，真正完成时才广播 tool_call_completed(background:true)。
 *
 * 权限管控：每个调用先过工具自身声明的 permission（与工具定义内聚）——undefined 放行 /
 * "deny" 静态禁用 / 函数动态决策（approve / deny / modify，拒绝生成语义化 tool 消息
 * state:"denied"）；需要人工审批的工具在 execute 内用 ctx.suspend 挂起等待。
 *
 * 任意点挂起：工具调用 ctx.suspend 后——persist=false 抛出进程内等待（run 不结束）；
 * persist=true 抛 PauseSignal，执行器捕获后把该调用及其后未执行的调用记入 pendingCalls
 * 返回给 Runner（挂起调用不回填 tool 消息，保持成对约束），run 转入 paused 待恢复重放。
 */
import { CancelledError, PauseSignal, SEError } from "../core/errors.js";
import type { ToolCall } from "../core/types/llm.js";
import type { SeedEvent } from "../core/types/events.js";
import type { AgentState, RunContext } from "../core/types/run.js";
import type {
  ToolRegistry,
  ToolResult,
  Tool,
  ToolContext,
  ToolStreamChunk,
  ToolPermissionDecision,
} from "../core/types/tool.js";
import type { BackgroundTaskManager } from "../tools/background-tasks.js";

export type EmitFn = (event: SeedEvent) => void;

export interface ExecutorOptions {
  /** 一轮多个 tool_calls 是否并发执行（默认 false 串行；开启时按 tool.parallel 分段调度） */
  parallel?: boolean;
  /** 后台任务管理器（BackgroundTaskMiddleware 实例自持，Agent 装配期发现接线；挂载时必有） */
  background?: BackgroundTaskManager;
  /** 后台任务能力开关（middleware 挂载 BackgroundTaskMiddleware）：false 时 tool.background 声明被无视，一律同步执行 */
  backgroundEnabled?: boolean;
  /** 后台竞速阈值（毫秒，默认 2000）：background 工具阈值内完成则同步返回结果，超过才转后台 */
  backgroundThresholdMs: number;
}

/** 单次批量执行产物：pendingCalls 非空表示发生持久化挂起，run 将转入 paused */
export interface ExecutionOutcome {
  results: ToolResult[];
  /** 挂起 + 未执行的调用（恢复重放时重新执行；挂起点的 suspend 直接返回恢复数据） */
  pendingCalls?: ToolCall[];
}

export class ToolExecutor {
  constructor(
    private registry: ToolRegistry,
    private emit: EmitFn,
    private opts: ExecutorOptions,
  ) {}

  async execute(calls: ToolCall[], ctx: RunContext, state: AgentState): Promise<ExecutionOutcome> {
    if ((this.opts.parallel ?? false) && calls.length > 1) {
      // 分段并发调度：连续的 parallel !== false 调用并发执行；parallel === false 的调用
      // 独占执行（期间不与任何调用并发）。事件随完成交错；消息在结束后按调用顺序回填。
      const results: ToolResult[] = new Array(calls.length);
      // 把已完成的结果按调用顺序回填（挂起路径也要调用：恢复重放后消息栈必须完整成对）
      const flushDone = () => {
        for (const [i, r] of results.entries()) {
          if (r) this.pushMessage(state, calls[i], r);
        }
      };
      let i = 0;
      while (i < calls.length) {
        if (ctx.signal.aborted) throw new CancelledError();
        const call = calls[i];
        if (this.registry.get(call.name)?.parallel === false) {
          try {
            results[i] = await this.executeOne(call, ctx, state.step);
          } catch (e) {
            if (e instanceof PauseSignal) {
              // 独占调用挂起：已完成部分回填消息；本调用与后续未执行调用进 pending
              flushDone();
              return {
                results: results.filter((r): r is ToolResult => r !== undefined),
                pendingCalls: calls.slice(i),
              };
            }
            throw e;
          }
          i++;
          continue;
        }
        // 收集连续的可并行段 [i, end)
        let end = i;
        while (end < calls.length && this.registry.get(calls[end].name)?.parallel !== false) end++;
        const seg = calls.slice(i, end);
        const outcomes = await Promise.all(
          seg.map(async (call) => {
            try {
              return { kind: "result" as const, result: await this.executeOne(call, ctx, state.step) };
            } catch (e) {
              if (e instanceof PauseSignal) return { kind: "paused" as const, call };
              throw e;
            }
          }),
        );
        const pending: ToolCall[] = [];
        for (const [k, o] of outcomes.entries()) {
          if (o.kind === "result") results[i + k] = o.result;
          else pending.push(o.call);
        }
        if (pending.length) {
          // 并行段内挂起：段内兄弟照常完成并回填消息；段内挂起调用 + 后续未执行调用进 pending
          flushDone();
          return {
            results: results.filter((r): r is ToolResult => r !== undefined),
            pendingCalls: [...pending, ...calls.slice(end)],
          };
        }
        i = end;
      }
      flushDone();
      return { results };
    }
    const results: ToolResult[] = [];
    for (const [i, call] of calls.entries()) {
      if (ctx.signal.aborted) throw new CancelledError();
      let result: ToolResult;
      try {
        result = await this.executeOne(call, ctx, state.step);
      } catch (e) {
        if (e instanceof PauseSignal) {
          // 串行挂起：已完成部分正常回填，本调用及其后未执行的调用进 pending
          return { results, pendingCalls: calls.slice(i) };
        }
        throw e;
      }
      this.pushMessage(state, call, result);
      results.push(result);
    }
    return { results };
  }

  /** 执行单个调用（含权限检查 / 后台分流 / 事件），不负责回填消息 */
  private async executeOne(call: ToolCall, ctx: RunContext, step: number): Promise<ToolResult> {
    const tool = this.registry.get(call.name);

    // ---------- 权限管控（工具级 permission；modify 会原地改写 call.arguments，历史与执行保持一致） ----------
    const denied = await this.checkPermission(call, tool, ctx);
    if (denied) {
      this.emit({ type: "tool_call_started", step, call });
      this.emit({ type: "tool_call_completed", step, result: denied });
      return denied;
    }

    this.emit({ type: "tool_call_started", step, call });

    // ---------- 后台竞速分流（仅挂载 BackgroundTaskMiddleware 时生效；否则声明被无视，同步执行） ----------
    // background 表示"可以后台"而非"必须后台"：先同步执行并与阈值竞速——阈值内完成直接
    // 返回结果（省一轮 task_wait 查询）；超时转后台（立即返回 taskId 占位符）。
    if (tool?.background && this.opts.backgroundEnabled) {
      return this.raceBackground(tool, call, ctx, step);
    }

    let result: ToolResult;
    try {
      if (!tool) {
        result = {
          callId: call.id,
          name: call.name,
          content: `错误：未知工具 ${call.name}`,
          state: "error",
        };
      } else {
        const { content, data } = await this.execToolBody(tool, call, ctx, ctx.signal, step);
        result = { callId: call.id, name: call.name, content, state: "success", data };
      }
    } catch (e) {
      if (e instanceof PauseSignal) throw e; // 挂起信号不转错误结果，交由批次层转 pending
      result = {
        callId: call.id,
        name: call.name,
        content: `工具执行出错: ${e instanceof Error ? e.message : String(e)}`,
        state: "error",
      };
    }

    this.emit({ type: "tool_call_completed", step, result });
    return result;
  }

  /**
   * 工具执行体：参数 JSON 解析 + execute + 输出归一化（异常向上抛）。
   * 归一化：string / {content,data} 原样取字段；AsyncGenerator<ToolStreamChunk> 逐块消费——
   * 文本增量拼为最终 content 并逐块发 tool_result_delta 事件（UI 实时渲染），{data} 取最后一次。
   * 生成器内抛错 / PauseSignal（挂起）/ abort 语义与同步工具一致。
   */
  private async execToolBody(
    tool: Tool,
    call: ToolCall,
    ctx: RunContext,
    signal: AbortSignal,
    step: number,
  ): Promise<{ content: string; data?: unknown }> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
    } catch (parseErr) {
      // 参数不是合法 JSON（模型产物问题）：带上原始片段便于定位
      throw new SEError(
        `工具 ${call.name} 参数不是合法 JSON: ${(parseErr as Error).message}，原始参数: ${call.arguments}`,
      );
    }
    const toolCtx: ToolContext = {
      run: ctx,
      callId: call.id,
      signal,
      suspend: (payload, opts) => ctx.suspend({ ...opts, id: call.id, payload }),
    };
    const output = await tool.execute(parsed, toolCtx);
    if (output !== null && typeof output === "object" && Symbol.asyncIterator in output) {
      let content = "";
      let data: unknown;
      for await (const chunk of output as AsyncGenerator<ToolStreamChunk, void, unknown>) {
        if (signal.aborted) throw new CancelledError();
        const delta = typeof chunk === "string" ? chunk : chunk.delta;
        if (delta) {
          content += delta;
          this.emit({ type: "tool_result_delta", step, callId: call.id, name: call.name, delta });
        }
        if (typeof chunk === "object" && chunk.data !== undefined) data = chunk.data;
      }
      return { content, ...(data !== undefined ? { data } : {}) };
    }
    return typeof output === "string" ? { content: output } : (output as { content: string; data?: unknown });
  }

  /**
   * 后台竞速分流：执行体与 backgroundThresholdMs 竞速。
   * - 同步胜出：dispose 占位、直接返回结果（事件与普通同步调用一致）
   * - 阈值胜出：attach 执行体（终态广播交给 manager）、返回 taskId 占位符，循环不阻塞
   */
  private async raceBackground(
    tool: Tool,
    call: ToolCall,
    ctx: RunContext,
    step: number,
  ): Promise<ToolResult> {
    const handle = this.opts.background!.begin({
      name: call.name, callId: call.id, step, ctx, emit: this.emit,
    });
    // 执行体用任务级 signal（cancel() / run abort 均可中断）；流式工具的 delta 在竞速窗口
    // 与后台化期间照常发射（emit 通道随 run 存活）
    const execPromise = this.execToolBody(tool, call, ctx, handle.signal, step);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<{ kind: "slow" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "slow" }), this.opts.backgroundThresholdMs);
    });
    const winner = await Promise.race([
      execPromise.then(
        (output) => ({ kind: "done" as const, output }),
        (e) => ({ kind: "done" as const, error: e }),
      ),
      slow,
    ]);
    clearTimeout(timer);
    if (winner.kind === "slow") {
      handle.attach(execPromise); // 终态记录 + 广播由 manager 接管
      const placeholder: ToolResult = {
        callId: call.id,
        name: call.name,
        content: `工具执行较慢，已转入后台（taskId: ${handle.id}）。可用 task_status 查询状态、task_wait 等待完成并获取结果。`,
        state: "success",
      };
      // 占位符也是该调用的一次"完成"：广播给 UI（此时任务 running，可观测可取消）；
      // 任务真正终态时 manager 再广播一次（两次 background:true 事件 = 一次发起 + 一次终态）
      this.emit({ type: "tool_call_completed", step, result: placeholder, background: true });
      return placeholder;
    }
    handle.dispose(); // 同步完成：从未真正后台化，撤销占位
    if ("error" in winner) {
      if (winner.error instanceof PauseSignal) throw winner.error;
      const result: ToolResult = {
        callId: call.id,
        name: call.name,
        content: `工具执行出错: ${winner.error instanceof Error ? winner.error.message : String(winner.error)}`,
        state: "error",
      };
      this.emit({ type: "tool_call_completed", step, result });
      return result;
    }
    const { content, data } = winner.output;
    const result: ToolResult = { callId: call.id, name: call.name, content, state: "success", data };
    this.emit({ type: "tool_call_completed", step, result });
    return result;
  }

  /**
   * 工具级权限管控（内聚于工具声明）：undefined 放行；"deny" 静态禁用；函数动态决策——
   * approve → null（放行）；modify → 改写 call.arguments 后 null；deny → denied 结果。
   * 返回 ToolResult 表示"调用已被否决"，调用方直接回填该结果。
   */
  private async checkPermission(
    call: ToolCall,
    tool: Tool | undefined,
    ctx: RunContext,
  ): Promise<ToolResult | null> {
    const permission = tool?.permission;
    if (!permission) return null; // 默认放行
    if (permission === "deny") {
      return {
        callId: call.id,
        name: call.name,
        content: `用户拒绝执行该工具：工具 ${call.name} 已被禁用`,
        state: "denied",
      };
    }
    const decision: ToolPermissionDecision | void = await permission(ctx, call);
    if (!decision) return null;
    switch (decision.action) {
      case "approve":
        return null;
      case "modify":
        call.arguments = JSON.stringify(decision.args);
        return null;
      case "deny":
        return {
          callId: call.id,
          name: call.name,
          content: `用户拒绝执行该工具${decision.reason ? `：${decision.reason}` : ""}`,
          state: "denied",
        };
    }
  }

  /** tool 消息严格成对回填 */
  private pushMessage(state: AgentState, call: ToolCall, result: ToolResult): void {
    state.messages.push({
      role: "tool",
      content: result.content,
      toolCallId: call.id,
      name: call.name,
    });
  }
}
