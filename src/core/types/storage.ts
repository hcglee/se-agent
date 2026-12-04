/** 持久化契约（参考实现见 persistence/；持久化只认框架自有 ChatMessage）。 */
import type { ChatMessage, JsonSchemaObject, ToolCall } from "./llm.js";
import type { RunStatus } from "./run.js";

/** HITL 挂起时等待决策的工具调用批次 */
export interface PendingApproval {
  calls: ToolCall[];
}

/** 可序列化的 run init 子集：跨进程恢复重建 EngineInit 用（context/vars 按 RunOptions 契约不落盘，恢复需重传） */
export interface PersistedRunInit {
  schema?: JsonSchemaObject;
  providerOptions?: Record<string, unknown>;
  streamOverride?: boolean;
  parallelOverride?: boolean;
  heartbeatOverride?: number;
  temperature?: number;
  maxTokens?: number;
  userId?: string;
}

export interface PersistedRun {
  runId: string;
  status: RunStatus;
  step: number;
  /** 本 run 的完整消息栈（恢复后原样续用） */
  messages: ChatMessage[];
  /** strategy scratchpad，必须 JSON-safe（否则恢复后丢字段） */
  data: Record<string, unknown>;
  pending?: PendingApproval;
  input?: string;
  output?: string;
  error?: string;
  agentName?: string;
  parentRunId?: string;
  depth?: number;
  /** 最近一次落盘时间（ISO 8601）：跨进程恢复时以此选"最新挂起" */
  updatedAt?: string;
  /** B 路线挂起时随状态落盘的 init 子集（恢复重放后继续循环需要） */
  init?: PersistedRunInit;
  /** 本次 run 由哪个挂起 run 恢复而来（恢复消费旧记录后留档溯源） */
  resumedFrom?: string;
}

export interface PersistedSession {
  sessionId: string;
  updatedAt: string;
  /** 跨 run 会话历史（BufferMemory 背书用，Step3） */
  messages: ChatMessage[];
  runs: Record<string, PersistedRun>;
}

/**
 * run 记录保留策略（端口）：决定本会话哪些 run 记录可以删除。
 * 框架缺省"永不裁剪"（历史全量保留，前端可从任意 run 回放）；需要控制磁盘占用时
 * 应用可提供自己的策略（保留最近 N 条 / 按时间窗清理 / 归档后删除等），内置参考
 * 实现见 persistence/retention.ts（keepLastRuns）。
 *
 * 触发时机：本会话产生终态 run 落盘时评估（每 run 至多一次，不随步进高频触发）。
 * 注意：删除 paused 记录会使挂起恢复失效——除非明确要放弃挂起 run，否则应保留。
 */
export interface RunRetentionPolicy {
  /**
   * 评估本会话哪些 run 记录可以删除。
   * @param runs 该会话当前**全部** run 记录（含刚落盘的终态 run；字段见 PersistedRun：
   *   status / updatedAt / messages / pending 等）
   * @param sessionId 所属会话——一个 store 服务多个会话，需要按会话定制清理时用
   * @returns 要删除的 runId 集合（空数组 = 全部保留），同步数组或 Promise 均可；
   *   返回不存在的 runId 会被安全忽略
   */
  selectDrops(runs: PersistedRun[], sessionId: string): string[] | Promise<string[]>;
}

/** run 是否已终态（running / paused 之外均为终态） */
export function isTerminalRunStatus(status: RunStatus): boolean {
  return status !== "running" && status !== "paused";
}

/**
 * 保存语义为**按 key 合并 patch**（防止同会话多 run 并发写互相覆盖）：
 * - messages：patch 中存在该 key 则整体替换（含清空为 []）
 * - runs：按 runId 合并
 */
export interface SessionStore {
  save(patch: {
    sessionId: string;
    updatedAt?: string;
    messages?: ChatMessage[];
    runs?: Record<string, PersistedRun>;
  }): Promise<void>;
  load(sessionId: string): Promise<PersistedSession | null>;
  list(): Promise<{ sessionId: string; updatedAt: string }[]>;
  /** 删除会话内的单个 run 记录（恢复重放消费旧挂起快照后清理用）；会话或记录不存在则空操作 */
  deleteRun(sessionId: string, runId: string): Promise<void>;
  delete(sessionId: string): Promise<void>;
}
