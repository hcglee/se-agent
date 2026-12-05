/**
 * 后台任务配套工具：task_status（查询不等待）/ task_wait（等待并取结果）。
 * SEAgent 挂载 BackgroundTaskMiddleware 后注册 background 工具时自动注入，无需手动注册；
 * 同时把 BACKGROUND_TASK_GUIDE 追加到 systemPrompt（工具用法在提示词与 description 双重说明）。
 */
import type { BackgroundTaskStore, Tool } from "../core/types/tool.js";

/** 后台任务指引（挂载 BackgroundTaskMiddleware 时追加到 systemPrompt 末尾） */
export const BACKGROUND_TASK_GUIDE =
  "\n\n[后台任务] 声明为后台的工具会立即返回 taskId、不阻塞对话。用 task_status(taskId) 查询状态，用 task_wait(taskId, timeoutSec) 等待完成并获取结果；等待超时可再次调用。";

export function createTaskTools(manager: BackgroundTaskStore): Tool[] {
  return [
    {
      name: "task_status",
      description: "查询后台任务的状态与结果（不等待，立即返回）",
      parameters: {
        type: "object",
        properties: { taskId: { type: "string", description: "后台任务 ID（形如 bgt_1）" } },
        required: ["taskId"],
      },
      async execute(args) {
        const st = manager.status(String(args.taskId));
        if (st.status === "running") return `任务 ${st.id}（${st.name}）仍在执行中`;
        if (st.status === "cancelled") return `任务 ${st.id}（${st.name}）已被取消。${st.content ?? ""}`;
        return `任务 ${st.id}（${st.name}）已${st.status === "completed" ? "完成" : "失败"}。结果：${st.content ?? ""}`;
      },
    },
    {
      name: "task_wait",
      description: "等待后台任务完成并返回其结果；超时则返回当前状态，可再次调用",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "后台任务 ID（形如 bgt_1）" },
          timeoutSec: { type: "number", description: "最长等待秒数，默认 120" },
        },
        required: ["taskId"],
      },
      async execute(args, ctx) {
        const st = await manager.wait(String(args.taskId), (Number(args.timeoutSec) || 120) * 1000, ctx.signal);
        if (st.status === "running") return `等待超时，任务仍在执行中，可稍后再次 task_wait`;
        if (st.status === "cancelled") return `任务已被取消。${st.content ?? ""}`;
        return `任务已${st.status === "completed" ? "完成" : "失败"}。结果：${st.content ?? ""}`;
      },
    },
  ];
}
