/**
 * A2A（Agent2Agent）协议暴露侧：把本地 agent 挂上 HTTP，任何 A2A 客户端
 * （其他框架的 agent、命令行、另一个 se-agent 实例）都能发现并调用它。
 *
 * 定位：组合层适配器，零内核改动。A2A 是 agent 间互操作协议（发现 AgentCard、
 * 任务生命周期、Artifact），不是 LLM 线上协议——与 MCP 接入同级采用官方
 * @a2a-js/sdk，自研 LLM 协议层与内核保持零依赖。
 *
 * 映射契约（一次委派 = 一个 A2A task）：
 *   execute 开始        → publish task(WORKING)      （协议要求首事件必须是 task/message）
 *   run 结束 completed  → artifact(result 文本) + task(COMPLETED)
 *   run 结束 failed     → task(FAILED)
 *   run 结束 cancelled  → task(CANCELED)
 *   cancelTask          → abort 级联到 agent.run，由 execute 统一收尾发 CANCELED
 *
 * A2A 线上没有 token 级流式事件，se-agent 的 llm_text_delta 不逐条转发
 * （避免污染协议流）；最终输出整体作为 artifact 发布。
 */
import type net from "node:net";
import express from "express";
import { Role, TaskState } from "@a2a-js/sdk";
import type { AgentCard, AgentSkill, Artifact, Message, Part, TaskStatus } from "@a2a-js/sdk";
import {
  AgentEvent,
  DefaultRequestHandler,
  InMemoryTaskStore,
} from "@a2a-js/sdk/server";
import type { AgentExecutor, ExecutionEventBus, RequestContext } from "@a2a-js/sdk/server";
import {
  agentCardHandler,
  jsonRpcHandler,
  restHandler,
  UserBuilder,
} from "@a2a-js/sdk/server/express";
import type { AgentLike, AgentRunResult } from "../core/types/run.js";

// ---------- protobuf-es 构造糖 ----------
// SDK 的消息类型由 protobuf 生成：未设置的 optional 字段在 JSON 线上序列化时自动省略，
// 因此允许用断言构造「语义上可省」的字段（与官方 samples 的写法等价）。

/** 文本 Part（protobuf oneof：content.text） */
function textPart(text: string): Part {
  return { content: { $case: "text", value: text } } as Part;
}

/** TaskStatus 构造（message/timestamp 未设置即线上省略） */
function statusOf(state: TaskState, message?: string): TaskStatus {
  return {
    state,
    ...(message !== undefined ? { message: { messageId: `status-${crypto.randomUUID()}`, role: Role.ROLE_AGENT, parts: [textPart(message)] } as Message } : {}),
  } as TaskStatus;
}

/** 对外声明的一个技能（AgentCard.skills 项） */
export interface A2aSkillDescriptor {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  /** 示例指令（帮助客户端决定何时委派） */
  examples?: string[];
}

export interface ServeA2aOptions {
  /** 被暴露的 agent（SEAgent 满足 AgentLike；异构 agent 同样可挂） */
  agent: AgentLike;
  /** 技能清单（缺省按 agent 名生成一个通用技能项） */
  skills?: A2aSkillDescriptor[];
  /** AgentCard 元信息覆盖（name/description/version 等） */
  card?: Partial<Pick<AgentCard, "name" | "description" | "version" | "documentationUrl" | "iconUrl">>;
  /** 监听端口（默认 4126；传 0 用临时端口，示例/测试防冲突） */
  port?: number;
  /** 监听地址（默认 127.0.0.1；对外服务传 0.0.0.0） */
  host?: string;
  /** 同时挂 HTTP+JSON/REST 传输（默认 true；JSON-RPC 始终挂载） */
  rest?: boolean;
  /** executor 侧单次任务超时毫秒（默认 120000，0 = 不限时；超时按 cancelled 收场） */
  timeoutMs?: number;
}

/** serveA2a 的句柄：card 可直接喂给 createA2aAgent / 任意 A2A 客户端 */
export interface A2aServer {
  /** 实际监听端口 */
  port: number;
  /** AgentCard 中声明的对外 URL */
  url: string;
  /** 发布的 AgentCard（ discoveries / 直连 card 均可用） */
  card: AgentCard;
  /** 关闭 HTTP server（等待连接排空） */
  close(): Promise<void>;
}

/** 默认端口：避开常用 dev 端口（3000/4173 等） */
const DEFAULT_PORT = 4126;
/** 默认单任务超时，与 createRemoteAgent 对齐 */
const DEFAULT_TIMEOUT_MS = 120000;

/**
 * 把本地 agent 挂为 A2A server：
 *
 * ```ts
 * const server = await serveA2a({ agent: workerAgent, skills: [{ id: "translate", name: "翻译", description: "..." }] });
 * // 任何 A2A 客户端都可 http://localhost:4126 发现并调用
 * await server.close();
 * ```
 */
export async function serveA2a(options: ServeA2aOptions): Promise<A2aServer> {
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? "127.0.0.1";

  // 先监听再构建 card：port 0（临时端口，示例/测试防冲突）时实际端口只有 listen 后可知
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  const http = app.listen(port, host);
  await new Promise<void>((resolve, reject) => {
    http.once("listening", resolve);
    http.once("error", reject);
  });
  const actualPort = port === 0 ? (http.address() as net.AddressInfo).port : port;
  const url = `http://${host === "0.0.0.0" ? "localhost" : host}:${actualPort}/`;
  const name = options.card?.name ?? options.agent.name;

  const card: AgentCard = {
    name,
    description: options.card?.description ?? `${name}（se-agent 暴露的 A2A agent）`,
    version: options.card?.version ?? "1.0.0",
    supportedInterfaces: [
      { url, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0" },
      // REST 传输同端点（路径 /v1/*）：REST handler 挂载时才声明，客户端按此选择传输
      ...(options.rest !== false
        ? [{ url, protocolBinding: "HTTP+JSON", tenant: "", protocolVersion: "1.0" }]
        : []),
    ],
    provider: undefined,
    capabilities: { streaming: true, extensions: [] },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: toSkills(name, options.skills),
    signatures: [],
    ...(options.card?.documentationUrl !== undefined ? { documentationUrl: options.card.documentationUrl } : {}),
    ...(options.card?.iconUrl !== undefined ? { iconUrl: options.card.iconUrl } : {}),
  };

  // 单一 DefaultRequestHandler 同时服务 JSON-RPC 与 REST 两条传输（任务存储共享）
  const requestHandler = new DefaultRequestHandler(
    card,
    new InMemoryTaskStore(),
    new AgentAdapter(options.agent, options.timeoutMs),
  );
  // 各 handler 均为子路由，需按 SDK 约定挂载：
  // AgentCard 发现端点（v1.0 约定 /.well-known/agent-card.json）
  app.use("/.well-known/agent-card.json", agentCardHandler({ agentCardProvider: () => Promise.resolve(card) }));
  // JSON-RPC 传输（必挂）：v1.0 约定端点 = 接口 URL（即 base url）
  app.use("/", jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication }));
  if (options.rest !== false) {
    // HTTP+JSON/REST 传输（默认挂载）：路径 /v1/*，与 JSON-RPC 共享同一 requestHandler（任务存储共享）
    app.use("/", restHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication }));
  }

  return {
    port: actualPort,
    url,
    card,
    close: () =>
      new Promise((resolve) => {
        http.closeIdleConnections?.(); // 客户端连接池的空闲 keep-alive 连接不阻塞关停
        http.close(() => resolve());
      }),
  };
}

// ---------- AgentExecutor 适配器：AgentLike → A2A task 生命周期 ----------

/** 在途 run 登记项：cancelTask 由此级联 abort */
interface ActiveRun {
  controller: AbortController;
  run: PromiseLike<AgentRunResult>;
  contextId: string;
  timer?: NodeJS.Timeout;
}

/**
 * SEAgent（或任意 AgentLike）→ A2A AgentExecutor。
 * 职责：取用户消息文本 → 起 run → 按 run 终态发布 task 生命周期事件。
 */
class AgentAdapter implements AgentExecutor {
  private active = new Map<string, ActiveRun>();

  constructor(
    private agent: AgentLike,
    private timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  async execute(requestContext: RequestContext, eventBus: ExecutionEventBus): Promise<void> {
    const taskId = requestContext.taskId;
    const contextId = requestContext.contextId;
    const input = partsToText(requestContext.userMessage.parts);

    // 协议硬性要求：首个事件必须是 task 或 message
    eventBus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: statusOf(TaskState.TASK_STATE_WORKING),
        artifacts: [],
        history: [],
        metadata: undefined,
      }),
    );

    const controller = new AbortController();
    const run = this.agent.run(input, {
      signal: controller.signal,
      sessionId: `a2a:${contextId}`,
    });
    const entry: ActiveRun = { controller, run, contextId };
    if (this.timeoutMs > 0) {
      entry.timer = setTimeout(() => controller.abort(`超时（${this.timeoutMs}ms）`), this.timeoutMs);
    }
    this.active.set(taskId, entry);

    let result: AgentRunResult;
    try {
      result = await run;
    } finally {
      if (entry.timer) clearTimeout(entry.timer);
      this.active.delete(taskId);
    }

    const state =
      result.status === "completed"
        ? TaskState.TASK_STATE_COMPLETED
        : result.status === "cancelled"
          ? TaskState.TASK_STATE_CANCELED
          : TaskState.TASK_STATE_FAILED;

    if (result.status === "completed" && result.output !== undefined) {
      const artifact: Artifact = {
        artifactId: `artifact-${taskId}`,
        name: "result",
        description: `${this.agent.name} 的最终输出`,
        parts: [textPart(result.output)],
        extensions: [],
        metadata: undefined,
      };
      eventBus.publish(AgentEvent.artifactUpdate({ taskId, contextId, artifact, append: false, lastChunk: true, metadata: undefined }));
    }

    eventBus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: statusOf(state),
        metadata: undefined,
      }),
    );
    eventBus.finished();
  }

  /**
   * 取消：在途 run 只 abort（execute 收尾统一发 CANCELED，避免双发）；
   * 尚未登记（execute 未启动）则直接按 CANCELED 收场。
   */
  async cancelTask(taskId: string, eventBus: ExecutionEventBus): Promise<void> {
    const entry = this.active.get(taskId);
    if (!entry) {
      eventBus.publish(
        AgentEvent.task({
          id: taskId,
          contextId: taskId,
          status: statusOf(TaskState.TASK_STATE_CANCELED),
          artifacts: [],
          history: [],
          metadata: undefined,
        }),
      );
      eventBus.finished();
      return;
    }
    entry.controller.abort("cancelled");
  }
}

// ---------- helpers ----------

/** skills 缺省生成：一个与 agent 同名的通用技能 */
function toSkills(name: string, skills?: A2aSkillDescriptor[]): AgentSkill[] {
  if (skills?.length) {
    return skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      tags: s.tags ?? [],
      examples: s.examples ?? [],
      inputModes: ["text/plain"],
      outputModes: ["text/plain"],
      securityRequirements: [],
    }));
  }
  return [
    {
      id: "delegate",
      name: name,
      description: `把任务委派给 ${name}，返回其最终输出`,
      tags: ["agent"],
      examples: [],
      inputModes: ["text/plain"],
      outputModes: ["text/plain"],
      securityRequirements: [],
    },
  ];
}

/** Part[] → 纯文本（取 text oneof，其余 part 忽略） */
function partsToText(parts: Part[]): string {
  return parts
    .map((p) => (p.content?.$case === "text" ? p.content.value : ""))
    .filter((s) => s.length > 0)
    .join("\n");
}
