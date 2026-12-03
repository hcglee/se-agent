/**
 * createAgentTool：把子 Agent（AgentLike）包装成一个工具——委派即工具调用（Step4）。
 *
 * - 父 ReAct 循环决定"何时委派、委派什么"，子 Agent 在自己的 run 里独立完成（有自己的
 *   策略/工具/记忆/审批流），最终回答作为 tool 结果回到父循环（错误不中断循环原则：
 *   失败/取消也以语义化消息喂回，父模型可改道）；
 * - 事件成树：子 run 以 parentRunId=父 runId 发射，父子传同一 EventBus 即可还原委派树；
 * - 父 abort 级联：子 run 挂在父 run 的 signal 上，父取消/超时/挂起，子立即取消；
 * - depth 防递归：子 run depth = 父 depth + 1，达到 maxDepth 的调用返回语义化提示，
 *   模型会改为自己直接回答（防 A 委派 B、B 又委派 A 式无限递归）。
 *
 * 子 Agent 的挂起恢复同样成立：子 run 挂起（persist）时工具返回恢复指引，对派生的
 * 子 sessionId 执行 agent.resumeRun 即可让子任务继续（见示例 10）。
 */
import type { AgentLike } from "../core/types/run.js";
import type { Tool } from "../core/types/tool.js";

export interface AgentToolOptions {
  /** 被包装的子 Agent（SEAgent 满足 AgentLike；父 abort 级联 / 委派树由包装自动保证） */
  agent: AgentLike;
  /** 工具名（默认 delegate_to_<agent.name>，非法字符替换为 _） */
  name?: string;
  /** 工具描述：模型据此决定何时委派（默认通用描述；建议写清子 Agent 的能力边界） */
  description?: string;
  /** 最大委派深度：run depth 达到该值的委派被拒绝（默认 1，即只允许一层委派） */
  maxDepth?: number;
}

export function createAgentTool(options: AgentToolOptions): Tool {
  const maxDepth = options.maxDepth ?? 1;
  const name =
    options.name ?? `delegate_to_${options.agent.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const description =
    options.description ??
    `把任务委派给子 Agent「${options.agent.name}」独立完成。传入自包含的任务描述（子 Agent 看不到当前对话），返回子 Agent 的最终回答。`;
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "委派给子 Agent 的任务描述（自包含：目标、需要的上下文、期望产出）",
        },
      },
      required: ["task"],
    },
    async execute(args, ctx) {
      if (ctx.run.depth >= maxDepth) {
        return `已达到最大委派深度（${maxDepth}），请基于已有信息直接回答，或改用其他工具`;
      }
      const task = String(args.task ?? "");
      // 子 run 三件套：parentRunId 让事件成树；signal 让父 abort 级联；sessionId 由父会话
      // 与调用 id 确定性派生（子任务挂起后按它 resumeRun 恢复）
      const sessionId = `${ctx.run.sessionId}:${ctx.callId}`;
      const run = options.agent.run(task, {
        parentRunId: ctx.run.runId,
        depth: ctx.run.depth + 1,
        signal: ctx.signal,
        sessionId,
      });
      const result = await run;
      if (result.status === "completed") return result.output || "(子任务完成但没有输出)";
      if (result.status === "paused") {
        return `子任务已挂起等待外部输入。对该子会话执行 resumeRun 即可恢复：sessionId=${sessionId}（挂起点 id 见 external_input_required 事件）`;
      }
      if (result.status === "cancelled") return "子任务被取消";
      return `子任务失败：${result.error?.message ?? "未知原因"}`;
    },
  };
}
