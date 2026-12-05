/**
 * 后台任务中间件（Step7 能力收敛）："要加后台任务就是加一个中间件"——统一放进
 * config.middleware 显式挂载，AgentConfig 无后台任务糖。
 * - 任务表：中间件自持 Agent 级 BackgroundTaskManager（跨 run 存活）；Agent 装配期经
 *   instanceof 发现本实例，把 manager / thresholdMs 接线进执行器（未挂载 = 能力关闭，
 *   工具的 background 声明被无视、一律同步执行）
 * - 工具注入：tools 声明 task_status / task_wait
 * - 指引注入：每次 run 首次 LLM 调用时把 BACKGROUND_TASK_GUIDE 追加进 system
 */
import type { AgentMiddleware, LLMMiddleware } from "../core/types/middleware.js";
import type { Tool } from "../core/types/tool.js";
import { createTaskTools, BACKGROUND_TASK_GUIDE } from "../tools/task-tools.js";
import { BackgroundTaskManager } from "../tools/background-tasks.js";
import { appendToSystem, oncePerRun } from "./inject.js";
export class BackgroundTaskMiddleware implements AgentMiddleware {
  readonly name = "background-tasks";
  /** 任务表（Agent 级共享、跨 run 存活）：装配期发现本实例后接线进执行器与 UI 观测入口 */
  readonly manager = new BackgroundTaskManager();
  /** 后台竞速阈值（毫秒，默认 2000）：background 工具阈值内完成则同步返回，超过才转后台 */
  readonly thresholdMs: number;
  readonly tools: Tool[];
  private last = { runId: undefined as string | undefined };

  constructor(thresholdMs?: number) {
    this.thresholdMs = thresholdMs ?? 2000;
    this.tools = createTaskTools(this.manager);
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    if (oncePerRun(scope.run.runId, this.last)) {
      scope.request = appendToSystem(scope.request, BACKGROUND_TASK_GUIDE);
    }
    await next();
  };
}
