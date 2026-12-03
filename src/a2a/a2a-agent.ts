/**
 * A2A 协议消费侧：把远端 A2A agent 包装成 AgentLike——远端 agent 进入委派树
 * 成为普通子节点（parentRunId 溯源、事件观测、abort 级联与原生子 agent 一致）。
 *
 * 定位：组合层适配器，基于 tools/foreign-agent.ts 的通用收敛机制实现
 * （任意 agent → 一个 handler 函数 → AgentLike）。与 createRemoteAgent 的关系：
 * 裸 HTTP POST 版适配"自己人"的任意 API；本版走标准 A2A 协议（AgentCard 发现、
 * JSON-RPC/REST 传输、task 生命周期），能接任何框架的 A2A server——LangGraph/
 * ADK/CrewAI/Microsoft Agent Framework 暴露的 agent 都能直接进 se-agent 委派树。
 *
 * 协议映射（一个 A2A task → 一次 handler 调用）：
 *   sendMessageStream（text task）→ 消费 task/statusUpdate/artifactUpdate/message
 *   artifact 最终 parts 文本为输出；无 artifact 时取 agent message 文本
 *   FAILED/CANCELED 无输出 → 失败；INPUT_REQUIRED → 已产出文本 + 提示
 *   abort → per-call signal + client.cancelTask（拿到 taskId 后）
 */
import { Role, TaskState } from "@a2a-js/sdk";
import type { CancelTaskRequest, Message, Part, SendMessageRequest } from "@a2a-js/sdk";
import { ClientFactory } from "@a2a-js/sdk/client";
import { SEError } from "../core/errors.js";
import type { EventBus } from "../core/types/observability.js";
import type { AgentLike } from "../core/types/run.js";
import { createForeignAgent } from "../tools/foreign-agent.js";

export interface A2aAgentOptions {
  /** 委派树节点名（缺省 "a2a-agent"；节点名构造时确定，建议显式传以对齐远端 AgentCard.name） */
  name?: string;
  /** 远端 A2A server 基地址（如 http://localhost:4126；card 从 /.well-known/agent-card.json 发现） */
  baseUrl: string;
  /** AgentCard 路径覆盖（默认 SDK 约定 /.well-known/agent-card.json） */
  cardPath?: string;
  /** 出站请求头（认证等；经 per-call serviceParameters 注入） */
  headers?: Record<string, string>;
  /** 调用超时毫秒（默认 120000；超时按 cancelled 收场） */
  timeoutMs?: number;
  /** 与父 Agent 相同的 EventBus 实例 */
  eventBus?: EventBus;
}

/**
 * 连接远端 A2A agent：
 *
 * ```ts
 * const remote = createA2aAgent({ baseUrl: "http://localhost:4126" });
 * org.join(remote);            // 远端 agent 成为组织树成员
 * ```
 */
export function createA2aAgent(options: A2aAgentOptions): AgentLike {
  return createForeignAgent({
    name: options.name ?? "a2a-agent",
    eventBus: options.eventBus,
    timeoutMs: options.timeoutMs,
    handler: async (task, { signal, context }) => {
      // 先发现 AgentCard（拿节点名）；连接本身走 createFromUrl（按 baseUrl 传输）
      const cardRes = await fetch(`${options.baseUrl.replace(/\/$/, "")}/.well-known/agent-card.json`, {
        headers: options.headers,
        signal,
      });
      if (!cardRes.ok) {
        throw new SEError(`A2A AgentCard 发现失败：HTTP ${cardRes.status}（${options.baseUrl}）`);
      }
      const card = (await cardRes.json()) as { name?: string };
      const agentName = options.name ?? card.name ?? "a2a-agent";

      const factory = new ClientFactory();
      const client = await factory.createFromUrl(options.baseUrl, options.cardPath);

      const message = {
        messageId: crypto.randomUUID(),
        role: Role.ROLE_USER,
        // Part 接口含 metadata/filename/mediaType 必填属性，线上 JSON 序列化会自动省略
        // undefined 字段——与官方 samples 一致，此处用 as 断言部分构造（同 a2a-server.ts）
        parts: [{ content: { $case: "text", value: task } } as Part],
        ...(context ? { metadata: context } : {}),
      } as Message;

      // abort 级联：拿到 taskId 后同步 cancelTask（ ForeignAgent 层还有超时/父取消兜底）
      let taskId: string | undefined;
      const onAbort = () => {
        if (taskId !== undefined) {
          client.cancelTask({ id: taskId } as CancelTaskRequest).catch(() => {});
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      let output = "";
      let seenFinal: "completed" | "failed" | "canceled" | "input-required" | undefined;
      try {
        for await (const res of client.sendMessageStream({ message } as SendMessageRequest, { signal })) {
          const p = res.payload;
          if (!p) continue;
          if (p.$case === "task") {
            taskId = p.value.id;
          } else if (p.$case === "artifactUpdate") {
            // 取最新 artifact 的文本（append 分片语义按整段覆盖）
            const text = partsToText(p.value.artifact?.parts ?? []);
            if (text) output = text;
          } else if (p.$case === "message") {
            if (p.value.role === Role.ROLE_AGENT) {
              const text = partsToText(p.value.parts);
              if (text) output = text;
            }
          } else if (p.$case === "statusUpdate") {
            taskId = taskId ?? p.value.taskId;
            const state = p.value.status?.state;
            if (state === TaskState.TASK_STATE_COMPLETED) seenFinal = "completed";
            else if (state === TaskState.TASK_STATE_FAILED) seenFinal = "failed";
            else if (state === TaskState.TASK_STATE_CANCELED) seenFinal = "canceled";
            else if (state === TaskState.TASK_STATE_INPUT_REQUIRED) seenFinal = "input-required";
            else if (state === TaskState.TASK_STATE_REJECTED) seenFinal = "failed";
            else if (state === TaskState.TASK_STATE_AUTH_REQUIRED) {
              throw new SEError(`远端 A2A agent ${agentName} 需要认证（AUTH_REQUIRED）`);
            }
          }
        }
      } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
      }

      if (!output) {
        if (seenFinal === "canceled") {
          throw new SEError(`远端 A2A agent ${agentName} 的任务被取消`);
        }
        if (seenFinal === "failed") {
          throw new SEError(`远端 A2A agent ${agentName} 执行失败`);
        }
        throw new SEError(`远端 A2A agent ${agentName} 未返回任何文本输出`);
      }
      if (seenFinal === "input-required") {
        output += "\n（远端 agent 要求补充输入，仅返回以上部分结果）";
      }
      return { output };
    },
  });
}

/** Part[] → 纯文本（与 server 侧同一取法） */
function partsToText(parts: Part[]): string {
  return parts
    .map((p) => (p.content?.$case === "text" ? p.content.value : ""))
    .filter((s) => s.length > 0)
    .join("\n");
}
