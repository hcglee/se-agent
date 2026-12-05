/**
 * 后台异步任务管理器（工具系组件）：声明 background 的工具由执行器竞速分流——阈值内完成
 * 走同步路径，超时转后台（立即返回 taskId，ReAct 循环不阻塞）；任务真正结束时才广播
 * tool_call_completed(background:true)，结果经 task_status / task_wait 工具回到模型
 * 上下文（AgentScope TS 无此机制，参照 Claude Code 后台任务模式设计）。
 *
 * 由 BackgroundTaskMiddleware 实例自持（跨 run 存活；Agent 装配期经 instanceof 发现接线），
 * 同时是 UI 的观测/控制入口：
 * - list()：全部任务快照（状态/耗时/结果）
 * - cancel(id, reason?)：主动结束运行中任务（任务级 AbortSignal，独立于 run 信号）
 */
import { CancelledError, SEError } from "../core/errors.js";
import type { SeedEvent } from "../core/types/events.js";
import type { RunContext } from "../core/types/run.js";
import type { ToolOutput, ToolResult } from "../core/types/tool.js";

export type BackgroundStatus = "running" | "completed" | "failed" | "cancelled";

interface BackgroundTask {
  id: string;
  name: string;
  step: number;
  callId: string;
  startedAt: number;
  /** 任务级取消控制器：cancel() 或 run 信号中止时 abort；tool.execute 收到的是它的 signal */
  controller: AbortController;
  /** 永不 reject（内部已捕获），resolve 即任务终态已记录 */
  promise: Promise<void>;
  status: BackgroundStatus;
  result?: ToolResult;
  emit: (event: SeedEvent) => void;
}

export interface StartMeta {
  name: string;
  callId: string;
  /** 启动时的步数（完成事件沿用，标记任务从哪一步发起） */
  step: number;
  ctx: RunContext;
  emit: (event: SeedEvent) => void;
}

/** 任务句柄：竞速分流由执行器驱动——先 begin 占位，同步完成则 dispose，转后台则 attach */
export interface BackgroundHandle {
  readonly id: string;
  /** 任务级 signal（联动 run 信号 + cancel()），tool.execute 应使用它 */
  readonly signal: AbortSignal;
  /** 竞速失败的执行体纳入管理：终态就绪时记录并广播 */
  attach(execPromise: Promise<ToolOutput>): void;
  /** 竞速内同步完成：任务从未真正后台化，撤销占位记录 */
  dispose(): void;
}

/** UI 观测视图：listBackgroundTasks() 的元素 */
export interface BackgroundTaskInfo {
  id: string;
  name: string;
  step: number;
  status: BackgroundStatus;
  /** 已运行毫秒数（终态任务为总耗时） */
  elapsedMs: number;
  result?: ToolResult;
}

export class BackgroundTaskManager {
  private tasks = new Map<string, BackgroundTask>();
  private seq = 0;

  /** 占位注册：生成 taskId + 任务级 signal；调用方竞速后决定 attach 或 dispose */
  begin(meta: StartMeta): BackgroundHandle {
    const id = `bgt_${++this.seq}`;
    const controller = new AbortController();
    // 任务 signal 联动 run 信号：run 被 abort 时任务一并取消
    const runSignal = meta.ctx.signal;
    if (runSignal.aborted) controller.abort(runSignal.reason);
    else runSignal.addEventListener("abort", () => controller.abort(runSignal.reason), { once: true });
    const task: BackgroundTask = {
      id,
      name: meta.name,
      step: meta.step,
      callId: meta.callId,
      startedAt: Date.now(),
      controller,
      promise: Promise.resolve(),
      status: "running",
      emit: meta.emit,
    };
    this.tasks.set(id, task);
    const manager = this;
    return {
      id,
      signal: controller.signal,
      attach(execPromise) {
        task.promise = (async () => {
          let result: ToolResult;
          try {
            const output = await execPromise;
            const { content, data } =
              typeof output === "string" ? { content: output, data: undefined } : output;
            result = { callId: meta.callId, name: meta.name, content, state: "success", data };
          } catch (e) {
            result = manager.terminalResult(meta, task, e);
          }
          if (task.status !== "running") return; // 已被 cancel（终态已广播），不覆盖
          task.result = result;
          task.status = result.state === "error" ? "failed" : "completed";
          meta.emit({ type: "tool_call_completed", step: meta.step, result, background: true });
        })();
      },
      dispose() {
        manager.tasks.delete(id);
      },
    };
  }

  /** 直接启动后台任务（非竞速路径；taskFn 收到任务级 signal） */
  start(taskFn: (signal: AbortSignal) => Promise<ToolOutput>, meta: StartMeta): string {
    const handle = this.begin(meta);
    handle.attach(taskFn(handle.signal));
    return handle.id;
  }

  /** UI 控制入口：结束运行中任务；已终态返回 false。取消立即广播终态事件 */
  cancel(id: string, reason?: string): boolean {
    const t = this.tasks.get(id);
    if (!t || t.status !== "running") return false;
    t.status = "cancelled";
    t.result = {
      callId: t.callId,
      name: t.name,
      content: `后台任务已取消${reason ? `：${reason}` : "（用户主动取消）"}`,
      state: "cancelled",
    };
    t.controller.abort(new CancelledError(reason ?? "后台任务被取消"));
    t.emit({ type: "tool_call_completed", step: t.step, result: t.result, background: true });
    return true;
  }

  /** UI 观测入口：全部任务快照（含运行中/终态） */
  list(): BackgroundTaskInfo[] {
    return [...this.tasks.values()].map((t) => ({
      id: t.id,
      name: t.name,
      step: t.step,
      status: t.status,
      elapsedMs: Date.now() - t.startedAt,
      ...(t.result ? { result: t.result } : {}),
    }));
  }

  /** 错误 → 终态结果（取消信号中止 → cancelled，其余 → error） */
  private terminalResult(meta: StartMeta, task: BackgroundTask, e: unknown): ToolResult {
    const message = e instanceof Error ? e.message : String(e);
    if (task.controller.signal.aborted && !meta.ctx.signal.aborted) {
      return {
        callId: meta.callId,
        name: meta.name,
        content: `后台任务已取消：${message}`,
        state: "cancelled",
      };
    }
    return {
      callId: meta.callId,
      name: meta.name,
      content: `后台任务出错: ${message}`,
      state: "error",
    };
  }

  status(id: string): { id: string; name: string; status: BackgroundStatus; content?: string } {
    const t = this.tasks.get(id);
    if (!t) throw new SEError(`未知后台任务: ${id}`);
    return {
      id,
      name: t.name,
      status: t.status,
      ...(t.result ? { content: t.result.content } : {}),
    };
  }

  /** 等待任务终态或超时；signal 取消时抛 CancelledError */
  async wait(
    id: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ status: BackgroundStatus; content?: string }> {
    const t = this.tasks.get(id);
    if (!t) throw new SEError(`未知后台任务: ${id}`);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new CancelledError());
      if (signal.aborted) return onAbort();
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      t.promise.then(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
    return { status: t.status, ...(t.result ? { content: t.result.content } : {}) };
  }
}
