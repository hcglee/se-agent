/**
 * createAgentTool：把子 Agent（AnyAgent）包装成一个工具——委派即工具调用（Step4）。
 *
 * - 父 ReAct 循环决定"何时委派、委派什么"，子 Agent 在自己的 run 里独立完成（有自己的
 *   策略/工具/记忆/审批流），最终回答作为 tool 结果回到父循环（错误不中断循环原则：
 *   失败/取消也以语义化消息喂回，父模型可改道）；
 * - 事件成树：子 run 以 parentRunId=父 runId 发射，父子传同一 EventBus 即可还原委派树；
 * - 父 abort 级联：子 run 挂在父 run 的 signal 上，父取消/超时/挂起，子立即取消；
 * - depth 防递归：子 run depth = 父 depth + 1，达到 maxDepth 的调用返回语义化提示，
 *   模型会改为自己直接回答（防 A 委派 B、B 又委派 A 式无限递归）。
 * - 子 Agent 的挂起恢复同样成立：子 run 挂起（persist）时工具返回恢复指引，对派生的
 *   子 sessionId 执行 agent.resumeRun 即可让子任务继续（见示例 10）。
 *
 * 委派协作增强（对齐 se-agent-py，见教程 14 章 workspace）：
 * - workspace 共享（文件透传的 workspace 方案）：主 Agent 的 Workspace 默认共享给子 Agent
 *   （args.files=false 关闭）——主/子 Agent 在同一空间读写文件（同环境共享同一实例；
 *   异构环境通过 HttpWorkspace 指向同一 serveWorkspace 端点抽象成同一空间）。
 *   子 Agent 的产出文件经 workspace 快照 diff 回传主 Agent（主 Agent 只收结论 + 产出清单）
 * - 会话延续（persistent）：args.session 命名会话保存协作历史（与主 Agent 上下文相互独立），
 *   同名会话再次委派自动携带此前任务与结论
 * - 后台执行（background）：委派立即返回 ticketId（主 Agent 可先做别的任务），
 *   之后传 { wait: ticketId } 收取结论
 *
 * 只依赖 AnyAgent 结构化协议（name + run），不依赖 runtime，避免 tools→runtime 反向依赖。
 */
import type { AnyAgent } from "../core/types/run.js";
import type { Tool } from "../core/types/tool.js";
import type { Workspace } from "../core/types/workspace.js";
import { splitInputFiles } from "./workspace.js";

export interface AgentToolOptions {
  /** 被包装的子 Agent（SEAgent 满足 AnyAgent；父 abort 级联 / 委派树由包装自动保证） */
  agent: AnyAgent;
  /** 工具名（默认 delegate_to_<agent.name>，非法字符替换为 _） */
  name?: string;
  /** 工具描述：模型据此决定何时委派（默认通用描述；建议写清子 Agent 的能力边界） */
  description?: string;
  /** 最大委派深度：run depth 达到该值的委派被拒绝（默认 1，即只允许一层委派） */
  maxDepth?: number;
  /**
   * 会话延续：开启后 args.session 命名会话跨调用携带协作历史（任务→结论→产出文件，
   * 与主 Agent 上下文相互独立）；同名会话再次委派自动注入此前记录。
   */
  persistent?: boolean;
  /**
   * 后台执行：开启后委派立即返回 ticketId（主 Agent 可先做别的任务），
   * 之后传 { wait: ticketId } 收取结论。
   */
  background?: boolean;
}

interface SessionRecord {
  task: string;
  answer: string;
  files: string[];
}

interface BackgroundTicket {
  promise: Promise<{ result: { status: string; output?: string; error?: { message: string } }; produced: string[] }>;
  sessionId: string;
}

function historyText(records: SessionRecord[]): string {
  if (!records.length) return "";
  const lines = ["【此前协作记录（延续会话）】"];
  records.forEach((r, i) => {
    lines.push(`第${i + 1}次任务：${r.task}`);
    lines.push(`你的结论：${r.answer}`);
    if (r.files.length) lines.push("你产出的文件（workspace）：\n" + r.files.map((p) => `- ${p}`).join("\n"));
  });
  return lines.join("\n");
}

async function wsSnapshot(ws: Workspace | undefined): Promise<Set<string>> {
  if (!ws) return new Set();
  try {
    return new Set(await ws.list());
  } catch {
    return new Set();
  }
}

export function createAgentTool(options: AgentToolOptions): Tool {
  const maxDepth = options.maxDepth ?? 1;
  const name =
    options.name ?? `delegate_to_${options.agent.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  let description =
    options.description ??
    `把任务委派给子 Agent「${options.agent.name}」独立完成，返回其最终结论与产出文件清单。主 Agent 的 workspace（共享文件空间）默认共享给子 Agent，双方在同一空间读写文件。`;
  if (options.persistent)
    description +=
      " 支持命名会话（args.session）：同名会话自动延续此前协作历史，与主 Agent 上下文相互独立。";
  if (options.background)
    description +=
      ' 后台执行：提交后立即返回 ticketId（期间可先做其他任务），之后传 {"wait": ticketId} 收取结论。';

  const sessions = new Map<string, SessionRecord[]>(); // persistent：命名会话的协作历史
  const tickets = new Map<string, BackgroundTicket>(); // background：进行中的后台工单

  function collectText(
    result: { status: string; output?: string; error?: { message: string } },
    sessionId: string,
    produced: string[],
  ): string {
    if (result.status === "completed") {
      let text = result.output || "(子任务完成但没有输出)";
      if (produced.length)
        text += "\n\n【产出文件（workspace 共享空间）】\n" + produced.map((p) => `- ${p}`).join("\n");
      return text;
    }
    if (result.status === "paused")
      return `子任务已挂起等待外部输入。对该子会话执行 resumeRun 即可恢复：sessionId=${sessionId}`;
    if (result.status === "cancelled") return "子任务被取消";
    return `子任务失败：${result.error?.message ?? "未知原因"}`;
  }

  async function runAndCollect(
    agent: AnyAgent,
    task: string,
    args: Record<string, unknown>,
    ctx: { run: { runId: string; sessionId: string; depth: number; workspace?: Workspace }; signal: AbortSignal; callId: string },
    key: string,
    sessionId: string,
  ): Promise<{ result: { status: string; output?: string; error?: { message: string } }; produced: string[] }> {
    const history = key ? historyText(sessions.get(key) ?? []) : "";
    const subInput = history ? `${history}\n\n【本次新任务】\n${task}` : task;
    // workspace 共享：主/子 Agent 在同一空间读写文件（同环境共享实例；异构走同一服务端点）
    const ws = ctx.run.workspace;
    const shareFiles = args.files !== false && args.files !== "false" && args.files !== 0;
    let before = new Set<string>();
    if (ws && shareFiles) before = await wsSnapshot(ws);
    const run = agent.run(subInput, {
      sessionId,
      parentRunId: ctx.run.runId,
      depth: ctx.run.depth + 1,
      signal: ctx.signal,
      ...(ws && shareFiles ? { workspace: ws } : {}),
    });
    const result = await run;
    let produced: string[] = [];
    if (ws && shareFiles) {
      const after = await wsSnapshot(ws);
      produced = [...after].filter((p) => !before.has(p)).sort();
    }
    if (key && result.status === "completed") {
      sessions.set(key, [...(sessions.get(key) ?? []), { task, answer: result.output || "(无输出)", files: produced }]);
    }
    return { result, produced };
  }

  return {
    name,
    description,
    parallel: true,
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "委派给子 Agent 的任务描述（自包含：目标、需要的上下文、期望产出）。收取后台结果时省略，改用 wait。",
        },
        ...(options.persistent
          ? {
              session: {
                type: "string",
                description: "命名会话 key：同名会话自动延续此前协作历史（persistent 工具）",
              },
            }
          : {}),
        files: {
          type: "boolean",
          description: "是否把主 Agent 的 workspace 共享给子 Agent（默认 true）——子 Agent 在同一空间读写文件，产出经文件清单回传",
        },
        ...(options.background
          ? {
              wait: { type: "string", description: "收取后台任务结果：传提交时返回的 ticketId（background 工具）" },
              timeoutSec: { type: "number", description: "收取后台结果的等待上限（秒），默认 300" },
            }
          : {}),
      },
      required: [],
    },
    async execute(args, ctx) {
      if (ctx.run.depth >= maxDepth) {
        return `已达到最大委派深度（${maxDepth}），请基于已有信息直接回答，或改用其他工具`;
      }
      const typed = args as {
        task?: unknown;
        session?: unknown;
        files?: unknown;
        wait?: unknown;
        timeoutSec?: unknown;
      };

      // 收取后台任务结果
      const waitId = String(typed.wait ?? "");
      if (waitId) {
        const ticket = tickets.get(waitId);
        if (!ticket) {
          const known = [...tickets.keys()].join("、") || "（无）";
          return `未知 ticketId：${waitId}（已有：${known}）`;
        }
        const timeoutMs = (Number(typed.timeoutSec) || 300) * 1000;
        try {
          const { result, produced } = await withTimeout(ticket.promise, timeoutMs);
          return collectText(result, ticket.sessionId, produced);
        } catch (e) {
          const msg = (e as Error).name === "TimeoutError" || /timed?\s?out/i.test(String(e))
            ? `后台任务 ${waitId} 仍在执行（已等待 ${timeoutMs / 1000}s），可稍后再收取`
            : `后台任务 ${waitId} 执行失败：${(e as Error).message}`;
          return msg;
        }
      }

      const task = String(typed.task ?? "");
      if (!task) return "请提供 task（后台收取结果则传 wait=ticketId）";

      // 会话延续：命名会话跨调用复用协作历史（独立于主 Agent）；否则每次委派全新会话
      const key = options.persistent ? String(typed.session ?? "") : "";
      const sessionId = key
        ? `${ctx.run.sessionId}:sub:${key}`
        : `${ctx.run.sessionId}:${ctx.callId}`;

      if (options.background) {
        const tid = `t-${Math.random().toString(36).slice(2, 8)}`;
        const promise = runAndCollect(options.agent, task, typed, ctx, key, sessionId);
        tickets.set(tid, { promise, sessionId });
        void promise.catch(() => {}); // 收取前子任务失败不产生 unhandled rejection（收取时如实报告）
        return (
          `子任务已提交后台执行：ticketId=${tid}\n` +
          `期间可继续其他工作；完成后调用本工具传 {"wait": "${tid}"} 收取结论。`
        );
      }

      const { result, produced } = await runAndCollect(options.agent, task, typed, ctx, key, sessionId);
      return collectText(result, sessionId, produced);
    },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等待超时（${ms / 1000}s）`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
