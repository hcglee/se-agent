/**
 * 后台任务中间件（Step7 能力收敛）：AgentConfig.backgroundTasks 只是本工厂的声明式糖
 * （连接管理器仍是 Agent 级构造期资源——BackgroundTaskManager 跨 run 存活，不属 run 行为）。
 * - 工具注入：tools 声明 task_status / task_wait
 * - 指引注入：每次 run 首次 LLM 调用时把 BACKGROUND_TASK_GUIDE 追加进 system
 */
import type { BackgroundTaskStore } from "../core/types/tool.js";
import type { AgentMiddleware } from "../core/types/middleware.js";
import { createTaskTools, BACKGROUND_TASK_GUIDE } from "../tools/task-tools.js";
import { appendToSystem, oncePerRun } from "./inject.js";

export function createBackgroundTaskMiddleware(manager: BackgroundTaskStore): AgentMiddleware {
  const last = { runId: undefined as string | undefined };
  return {
    name: "background-tasks",
    tools: createTaskTools(manager),
    async onLLMCall(scope, next) {
      if (oncePerRun(scope.run.runId, last)) {
        scope.request = appendToSystem(scope.request, BACKGROUND_TASK_GUIDE);
      }
      await next();
    },
  };
}
