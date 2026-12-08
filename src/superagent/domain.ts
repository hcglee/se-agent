/**
 * Super-agent 领域模型（DeepSeek《Super-agent 设计探索》2026-10-31 核心域的框架落地）。
 * 术语与官方原型 dsh-superagent-prototype（docs/001-domain.md）一一对应：
 * Source（部署侧）→ Trigger → Thread → Eval（gate + assessment 两级过滤）→ Decision →
 * Ticket（Mandate）→ Assignment → Worker → Report → Channel（Reply 写回）。
 * 纯数据 + 纯函数：线程/工单的活账本在 superagent.ts，本文件只定义契约与输入构造。
 */
import type { JsonSchemaObject } from "../core/types/llm.js";
import type { AgentRunResult } from "../core/types/run.js";

// ---------- 事件侧：Source → Trigger → Thread ----------

/** 授权强度：explicit = 程序 gate 明确授权（人员白名单语义）；inferred = 推断 */
export type Strength = "explicit" | "inferred";

/** Trigger：不可变外部事件（Source 推入；id 为幂等键，重复提交只入账一次） */
export interface Trigger {
  /** 幂等键；缺省自动生成 */
  id?: string;
  /** 来源名（Source 实例标识，如 "github"、"im-ops"） */
  source: string;
  /** 发起者标识（actor；policy.gate 按它判定资格与强度） */
  actor: string;
  /** 事件文本内容 */
  text: string;
  /** 归属 Thread 键（同一 IM 话题 / 同一 PR = 同一线程） */
  threadKey: string;
  /** 事件时间（毫秒；缺省入账时刻） */
  ts?: number;
  /** 透传元数据（审计用） */
  data?: unknown;
}

/** 去向（Disposition）：每个 Trigger 的最终处置，随 super_trigger_received 事件与 SubmitResult 落账 */
export type Disposition = "eval-queued" | "fanned-out" | "resumed" | "filtered";

/** submit 的同步回执（处理异步进行：落账与研判经 events / tickets() / evals() 观察） */
export interface SubmitResult {
  triggerId: string;
  status: "accepted" | "duplicate" | "filtered";
  disposition?: Disposition;
}

/**
 * 程序层 gate（两级过滤的第一级，官方 Gate 语义）：
 * false = 过滤（不入研判，只留痕）；true 等价 "explicit"；"inferred" = 进研判但强度低。
 */
export type GateFn = (trigger: Trigger) => boolean | Strength;

export interface Policy {
  /** 策略版本（进 Mandate，审计可溯） */
  version?: string;
  /** 程序 gate；缺省全员 explicit */
  gate?: GateFn;
}

// ---------- 研判侧：Eval → Decision ----------

export type DecisionKind = "accept" | "ignore";

/** 研判决定（模型层 assessment 的结构化输出，经 DECISION_SCHEMA 校验归一） */
export interface Decision {
  kind: DecisionKind;
  /** accept：交办 Worker 的自包含任务描述（Worker 看不到线程上下文，只看这段话） */
  task?: string;
  /** 一句话理由（审计） */
  reason?: string;
}

/** 一次研判的落账记录（复活语义的断言面：复活不产生新 Eval） */
export interface EvalRecord {
  id: string;
  threadKey: string;
  /** 本批研判的触发 id（批量合并语义：研判期间到达的触发并入下一批） */
  triggerIds: string[];
  decision: Decision;
  ts: number;
}

/** 研判决定 schema（结构化输出虚拟工具的参数约束） */
export const DECISION_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    decision: {
      type: "string",
      enum: ["accept", "ignore"],
      description: "accept=开立新工作；ignore=无需行动（寒暄/纯通知/重复信息/已结束话题的噪音）",
    },
    task: {
      type: "string",
      description: "decision=accept 时必填：给执行者的自包含任务描述（执行者看不到事件线程上下文，只看这段话），写清目标与期望产出",
    },
    reason: { type: "string", description: "一句话理由（审计）" },
  },
  required: ["decision"],
};

/** 研判输出归一：无效/缺 task 的 accept 诚实降级为 ignore（不崩、可审计） */
export function normalizeDecision(output: unknown, fallback: Decision): Decision {
  if (typeof output !== "object" || output === null) {
    return { ...fallback, reason: `研判输出无效：${String(output).slice(0, 120)}` };
  }
  const raw = output as Record<string, unknown>;
  const reason = typeof raw.reason === "string" ? raw.reason : undefined;
  const withReason = (d: Decision): Decision => (reason ? { ...d, reason } : d);
  if (raw.decision === "accept") {
    const task = typeof raw.task === "string" ? raw.task.trim() : "";
    if (!task) return withReason({ kind: "ignore", reason: "accept 缺少 task，按 ignore 落账" });
    return withReason({ kind: "accept", task });
  }
  if (raw.decision === "ignore") {
    // 自洽性自愈：schema 约定 task 仅在 accept 时填写——模型把枚举值判反（reason/task 语义
    // 都是"该开单"却选了 ignore）是弱模型常见手滑，此时按 accept 落账而非丢触发
    const task = typeof raw.task === "string" ? raw.task.trim() : "";
    if (task) return withReason({ kind: "accept", task });
    return withReason({ kind: "ignore" });
  }
  return { ...fallback, reason: `研判输出无效：decision=${String(raw.decision).slice(0, 40)}` };
}

/** Router 研判输入：职责声明 + 事件批次 + 线程工单史 + 授权说明 + 输出格式约束 */
export function buildAssessmentInput(args: {
  saName: string;
  threadKey: string;
  batch: readonly Trigger[];
  tickets: readonly Ticket[];
  policyVersion: string;
}): string {
  const events = args.batch
    .map((t) => `${new Date(t.ts ?? 0).toISOString()} ${t.actor}@${t.source}：${t.text}`)
    .join("\n");
  const mine = args.tickets.filter((k) => k.threadKey === args.threadKey);
  const ticketLines = mine.length
    ? mine
        .map((k) => {
          const last = k.reports[k.reports.length - 1];
          return `- #${k.id}（${k.status === "running" ? "进行中" : "已结束"}）任务：${k.task}${
            last ? `；最近汇报：${last.status}：${last.summary.slice(0, 120)}` : ""
          }`;
        })
        .join("\n")
    : "-（本线程暂无工单）";
  return [
    `你是「${args.saName}」的常驻路由会话（Router）。你只研判事件线程并决定是否开立工作，绝不执行具体工作。`,
    "",
    `【线程 ${args.threadKey} 待研判事件（${args.batch.length} 条）】`,
    events,
    "",
    "【本线程工单】",
    ticketLines,
    "",
    `【授权】当前策略版本 ${args.policyVersion}；事件发起者已经过程序 gate 初筛。`,
    "",
    "请研判并输出决定：",
    '- "accept"：需要开立新工作（已有工单未覆盖的实质请求/缺陷/任务）。task 必填：给执行者的自包含任务描述（执行者看不到线程上下文，只看这段话）。',
    '- "ignore"：无需行动（寒暄、纯通知、重复信息、已结束话题的噪音）。',
  ].join("\n");
}

// ---------- 执行侧：Ticket / Mandate / Report ----------

/** Mandate：accept 授予的授权凭据（复活已结束工单的依据） */
export interface Mandate {
  policyVersion: string;
  strength: Strength;
  /** 受理依据的触发发起者 */
  actor: string;
  source: string;
}

export type TicketStatus = "running" | "ended";

/** 工单收场原因：completed=Worker ready；dropped=Worker 判定无需处理；stopped=人员叫停；closed=关停级联 */
export type TicketEndReason = "completed" | "dropped" | "stopped" | "closed";

/** 工单：授权工作单元（Ticket + Mandate + 订阅 + 汇报/输入落账） */
export interface Ticket {
  id: string;
  threadKey: string;
  /** 交办任务（自包含） */
  task: string;
  mandate: Mandate;
  status: TicketStatus;
  createdAt: number;
  endedAt?: number;
  endReason?: TicketEndReason;
  /** 订阅的线程键（出生线程；后续事件直通扇出到本工单） */
  subscriptions: string[];
  /** 结构化汇报落账（每轮 Worker run 一条） */
  reports: Report[];
  /** 直通入箱的线程消息（Worker 无活动会话时暂存，随下次投递进会话） */
  inputs: string[];
}

export type ReportStatus = "progress" | "ready" | "blocked" | "failed" | "dropped";

/** Worker 结构化汇报（官方 Report 语义：progress/ready/blocked/failed/dropped，waiting 归入 blocked） */
export interface Report {
  status: ReportStatus;
  summary: string;
  /** blocked：等待人的问题 */
  question?: string;
}

/** run 收场 → 缺省汇报（Worker 无结构化输出时的诚实降级） */
export function deriveReport(result: AgentRunResult): Report {
  switch (result.status) {
    case "completed":
      return { status: "ready", summary: result.output || "（Worker 未产出内容）" };
    case "paused":
      return {
        status: "blocked",
        summary: result.output || "等待人工决策",
        ...(result.output ? { question: result.output } : {}),
      };
    case "max_steps":
      return {
        status: "blocked",
        summary: result.output || "达到步数上限，需人工介入",
        ...(result.output ? { question: result.output } : {}),
      };
    case "failed":
      return { status: "failed", summary: result.error ? `${result.error.name}: ${result.error.message}` : "执行失败" };
    default: // cancelled 及其他：按无需处理收场
      return { status: "dropped", summary: result.output || "执行被取消" };
  }
}

// ---------- 交互侧：Channel（Reply 写回） ----------

export type ReplyKind = "ack" | "result" | "question" | "note";

/** Channel 写回：Super-agent 对外统一发声（Worker 从不直接对外——官方语义） */
export interface Reply {
  kind: ReplyKind;
  threadKey: string;
  ticketId?: string;
  triggerId?: string;
  text: string;
}

/** 直通注入/投递的线程消息格式（Worker 会话里的一致形状） */
export function formatTrigger(t: Trigger): string {
  return `【线程 ${t.threadKey}】${t.actor}@${t.source}：${t.text}`;
}
