/**
 * Agent Team（智能体团队）：多成员围绕共享转写本（黑板）多轮协作的编排层。
 *
 * 主流框架语义对照（指导语义而非实现）：
 * - AutoGen GroupChat：speaker 选择（round_robin / selector(LLM) / auto）+ max_round +
 *   多种终止条件 → 本层 turnPolicy + stopWhen + maxRounds；
 * - CrewAI：role/goal/backstory 成员档案 + sequential/hierarchical 流程 → 本层成员
 *   档案（name/role 进发言上下文）+ 轮转/选人两种流程；
 * - LangGraph supervisor/swarm：图模式（定位章程排斥）→ 只借鉴"主持人选人"语义；
 * - AgentScope MsgHub：广播黑板 → 本层共享转写本（每位成员发言后全员可见）。
 *
 * 与内核的关系（定位章程）：Team 是**组合层外部组件**——只用 AnyAgent 契约驱动成员、
 * 只用既有事件类型汇报，**零内核改动**。成员是任意 AnyAgent（SEAgent 结构性满足、
 * createForeignAgent 包装的异构 agent 也行）；成员 run 携带 parentRunId=team runId，
 * 与团队共用 EventBus 即可还原"团队 → 成员"的委派树；团队自身实现 AnyAgent，
 * 可被 createTeamTool 包装成工具（supervisor 模式），也可直接嵌套进另一个团队。
 *
 * 协作流程：任务 → 反复「选人（turnPolicy）→ 成员带着档案与会议记录发言（一次完整
 * AnyAgent.run，token 级事件转发进团队流）→ 追加转写本 → 终止判定（stopWhen /
 * maxRounds）」→ TeamRunResult{ output=末位发言, transcript, status }。
 * 团队级事件：run_started / custom(team_turn_completed) / 终态；成员级事件原样转发。
 *
 * workspace 联动（对齐 se-agent-py 23-workspace）：RunOptions.workspace 存在时，
 * team 输入中的文件 parts 落入共享 workspace（成员输入附「收到的文件」清单；文件不进
 * 消息——统一走共享 workspace；落盘失败降级记入 warnings 不中断），成员 run 继承同一
 * workspace（主/成员同空间读写）。
 */
import { SEError, toErrorSummary } from "../core/errors.js";
import { textContentOf } from "../core/types/content.js";
import type { ContentPart } from "../core/types/content.js";
import type { ChatMessage, Model } from "../core/types/llm.js";
import {
  RunCancelledEvent,
  RunCompletedEvent,
  RunFailedEvent,
  RunStartedEvent,
  SECustomEvent,
} from "../core/types/events.js";
import type { SEEvent, SEEventBase } from "../core/types/events.js";
import type { TokenUsage } from "../core/types/llm.js";
import type { EventBus } from "../core/types/observability.js";
import type { AnyAgent, AgentRun, AgentRunResult, RunInput, RunOptions, RunStatus, RunWarning } from "../core/types/run.js";
import { createAgentTool } from "../tools/agent-tool.js";
import { ingestInputFiles, splitInputFiles } from "../tools/workspace.js";
import type { Tool } from "../core/types/tool.js";
import { addUsage, EventChannel, pumpAgent } from "./channel.js";

// ---------- 契约 ----------

/** 团队成员：档案（name/role 进发言上下文与主持人视野）+ 执行体（任意 AnyAgent） */
export interface TeamMember {
  /** 成员名（会议记录署名、选人应答的匹配键；团队内必须唯一） */
  name: string;
  /** 职责说明（role/goal 合一，CrewAI 语义）：进成员发言上下文与主持人选人提示词 */
  role: string;
  /** 执行体：SEAgent 结构性满足；createForeignAgent/createRemoteAgent 包装的异构 agent 亦可 */
  agent: AnyAgent;
}

/** 转写本条目：一次发言的落账 */
export interface TurnRecord {
  speaker: string;
  role: string;
  /** 该次成员 run 的最终输出（未完成时为语义化占位文案） */
  content: string;
  /** 发言轮次（1 起计） */
  round: number;
  /** 成员 run 的收场状态（completed/failed/…） */
  status: RunStatus;
}

/** 选人上下文（custom 策略与 stopWhen 共享的决策视野） */
export interface TurnSelectContext {
  /** 团队任务（team.run 的输入） */
  task: string;
  members: readonly TeamMember[];
  transcript: readonly TurnRecord[];
  /** 即将进行的轮次（1 起计） */
  round: number;
  /** 团队 abort 信号：选人逻辑（如内部再调 LLM）应尊重 */
  signal: AbortSignal;
}

/**
 * 发言策略（AutoGen speaker selection 的收敛）：
 * - round_robin：按成员声明顺序轮转（确定性，成本最低）；
 * - selector：由主持人模型（Model）依据成员档案 + 会议记录选出下一位发言者，
 *   应答解析失败/调用异常时回退 round_robin（会议不因主持人失误中断）；
 * - custom：自定义选人函数（返回成员 name，未知名字按团队失败收场）。
 */
export type TurnPolicy =
  | { type: "round_robin" }
  | { type: "selector"; model: Model }
  | { type: "custom"; select: (ctx: TurnSelectContext) => Promise<string> | string };

/** 终止谓词：每轮发言落账后判定；true = 会议结束（AutoGen termination 的函数式收敛） */
export type StopWhen = (
  transcript: readonly TurnRecord[],
  round: number,
) => Promise<boolean> | boolean;

export interface TeamOptions {
  /** 团队名（事件 agentName / 工具名派生） */
  name: string;
  /** 成员 ≥1，name 必须唯一（会议记录署名与选人匹配键） */
  members: TeamMember[];
  turnPolicy: TurnPolicy;
  /** 终止谓词（缺省：开完 maxRounds 或被 abort） */
  stopWhen?: StopWhen;
  /** 最大发言轮数（每轮一位成员发言一次；达到即按 max_steps 收场）。默认 8 */
  maxRounds?: number;
  /** 与成员共享的 EventBus：团队事件与成员事件据此汇聚成委派树 */
  eventBus?: EventBus;
  /** 会议总时长上限毫秒（0 = 不限时，默认 0）；超时按 cancelled 收场并级联取消当前成员 run */
  timeoutMs?: number;
}

/** TeamRunResult：AgentRunResult + 会议转写本 */
export interface TeamRunResult extends AgentRunResult {
  /** 完整转写本（黑板落账）；cancelled 时为已发生的部分 */
  transcript: TurnRecord[];
}

/** Team 的运行句柄：AgentRun 全语义（独立声明使 await 直得 TeamRunResult）+ transcript 只读视图 */
export interface TeamRun extends AsyncIterable<SEEvent> {
  readonly runId: string;
  /** 进行中的转写本快照（发言一轮落一轮，无需等终态） */
  readonly transcript: readonly TurnRecord[];
  abort(reason?: string): void;
  interrupt(reason?: string): void;
  inject(content: string | ContentPart[] | ChatMessage): void;
  resume(id: string, data: unknown): void;
  then<TResult1 = TeamRunResult, TResult2 = never>(
    onfulfilled?: ((value: TeamRunResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2>;
}

/** Team 本体：AnyAgent——可 createTeamTool 包装成工具（supervisor），可嵌套进其他团队 */
export interface TeamLike extends AnyAgent {
  run(input: RunInput, opts?: RunOptions): TeamRun;
}

// ---------- 工厂 ----------

/**
 * 创建智能体团队。零内核依赖：成员经 AnyAgent 驱动，团队自身也是 AnyAgent。
 * 事件树上，团队是成员的父节点（成员 run 的 parentRunId=团队 runId），团队也可
 * 作为子节点挂进更大的委派树（createTeamTool / 直接 team.run(input, {parentRunId})）。
 */
export function createTeam(options: TeamOptions): TeamLike {
  if (!options.members.length) throw new SEError(`团队 ${options.name} 至少需要一名成员`);
  const names = new Set<string>();
  for (const m of options.members) {
    if (names.has(m.name)) throw new SEError(`团队 ${options.name} 成员名重复：${m.name}（署名与选人依赖唯一名）`);
    names.add(m.name);
  }
  const maxRounds = options.maxRounds ?? 8;
  return {
    name: options.name,
    run(input: RunInput, runOpts?: RunOptions): TeamRun {
      return new TeamRunImpl(options, maxRounds, input, runOpts ?? {});
    },
  };
}

/**
 * 团队 → 工具（supervisor 模式）：复用 createAgentTool 的全部委派语义
 * （parentRunId 成树 / abort 级联 / depth 防递归 / 挂起恢复指引），零新机制。
 */
export function createTeamTool(
  team: TeamLike,
  opts?: { name?: string; description?: string; maxDepth?: number },
): Tool {
  return createAgentTool({
    agent: team,
    ...(opts?.name ? { name: opts.name } : {}),
    ...(opts?.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
    description:
      opts?.description ??
      `把任务交给多智能体团队「${team.name}」协作完成：成员按发言策略多轮讨论，产出团队最终结论。传入自包含的任务描述（团队成员看不到当前对话）。`,
  });
}

// ---------- 发言上下文组装 ----------

/** 转写本序列化（喂给成员与主持人的唯一格式） */
function serializeTranscript(transcript: readonly TurnRecord[]): string {
  if (!transcript.length) return "（会议刚开始，尚无发言）";
  return transcript.map((t) => `[第${t.round}轮] ${t.speaker}（${t.role}）：${t.content}`).join("\n");
}

/** 成员发言输入：档案声明 + 任务（含 workspace 收到文件清单，文件不进消息）+ 会议记录 + 发言要求（对 AnyAgent 的最小假设：只传字符串） */
function memberInput(task: string, member: TeamMember, transcript: readonly TurnRecord[]): string {
  return [
    `你是多智能体团队中的成员「${member.name}」（${member.role}），正在参加一次团队会议。`,
    "",
    `【团队任务】\n${task}`,
    "",
    `【会议记录】\n${serializeTranscript(transcript)}`,
    "",
    "请以你的角色就任务发言：贡献你的职责范围内的观点、回应其他成员、推动任务前进。直接输出发言内容，不要复述会议记录，不要输出与发言无关的说明。",
  ].join("\n");
}

/** 主持人选人提示词：成员档案 + 会议记录 + 任务 → 只输出一个名字 */
function selectorPrompt(teamName: string, task: string, members: readonly TeamMember[], transcript: readonly TurnRecord[]): string {
  const roster = members.map((m) => `- ${m.name}（${m.role}）`).join("\n");
  return [
    `你是团队会议「${teamName}」的主持人，负责决定下一位发言人。`,
    "",
    `【团队任务】\n${task}`,
    "",
    `【参会成员】\n${roster}`,
    "",
    `【会议记录】\n${serializeTranscript(transcript)}`,
    "",
    `从参会成员中选出下一位最合适的发言人（考虑职责匹配与讨论进展）。只输出该成员的名字，不要输出任何其他内容。`,
  ].join("\n");
}

// ---------- 内部：TeamRun 实现 ----------

class TeamRunImpl implements TeamRun {
  readonly runId = crypto.randomUUID();
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private abortListener?: () => void;
  private channel = new EventChannel();
  private promise: Promise<TeamRunResult>;
  private readonly ledger: TurnRecord[] = [];
  /** 非致命告警（workspace 落盘失败等降级场景）：随 TeamRunResult.warnings 透出 */
  private readonly warnings: RunWarning[] = [];

  constructor(
    private options: TeamOptions,
    private maxRounds: number,
    input: RunInput,
    runOpts: RunOptions,
  ) {
    const base: SEEventBase = {
      ts: Date.now(),
      runId: this.runId,
      parentRunId: runOpts.parentRunId,
      agentName: options.name,
      sessionId: runOpts.sessionId ?? "team",
    };
    const bus = options.eventBus;
    const emit = (ev: SEEvent) => {
      bus?.emit(ev);
      this.channel.push(ev);
    };
    // 外部 signal（父 abort 级联）：父取消/超时 → 本会议取消
    if (runOpts.signal) {
      const ext = runOpts.signal;
      this.abortListener = () => this.controller.abort(ext.reason);
      ext.addEventListener("abort", this.abortListener, { once: true });
    }
    if (options.timeoutMs && options.timeoutMs > 0) {
      this.timer = setTimeout(() => this.abort(`超时（${options.timeoutMs}ms）`), options.timeoutMs);
    }
    emit(new RunStartedEvent(base, { type: "run_started", input: textContentOf(input) }));
    this.promise = this.execute(input, runOpts, base, emit);
  }

  get transcript(): readonly TurnRecord[] {
    return this.ledger;
  }

  abort(reason?: string): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason);
  }

  /** 会议无挂起机制：优雅中断降级为取消（与异构 agent 同语义） */
  interrupt(reason?: string): void {
    this.abort(reason ?? "interrupted");
  }

  inject(): void {
    // 会议不接受插话：忽略（成员输入由转写本组装，插话无处可去）
  }

  resume(): void {
    // 会议无挂起点：忽略
  }

  then<TResult1 = TeamRunResult, TResult2 = never>(
    onfulfilled?: ((value: TeamRunResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.promise.then(onfulfilled, onrejected);
  }

  [Symbol.asyncIterator](): AsyncIterator<SEEvent> {
    return this.channel[Symbol.asyncIterator]();
  }

  // ---------- 会议主循环 ----------

  private async execute(
    input: RunInput,
    runOpts: RunOptions,
    base: SEEventBase,
    emit: (ev: SEEvent) => void,
  ): Promise<TeamRunResult> {
    const members = this.options.members;
    const signal = this.controller.signal;
    let usage: TokenUsage | undefined;
    // 输入文件落共享 workspace（主/成员在同一空间读写；文件不进消息——统一走共享 workspace）：
    // 无 workspace 时仅保留文本；落盘失败降级为纯文本任务并记入 warnings，不中断会议
    const ws = runOpts.workspace;
    let task: string;
    if (typeof input === "string") {
      task = input;
    } else {
      const [textPart, fileParts] = splitInputFiles(input);
      task = textPart;
      if (ws && fileParts.length) {
        try {
          const [, stored] = await ingestInputFiles(input, ws);
          if (stored.length) {
            task =
              `${textPart}\n\n【收到的文件（已存入共享 workspace，可用 ws 工具读取）】\n` +
              stored.map((p) => `- ${p}`).join("\n");
          }
        } catch (e) {
          this.warnings.push({
            kind: "workspace",
            message: `输入文件落 workspace 失败：${(e as Error).message}`,
            error: String(e),
          });
        }
      }
    }
    try {
      for (let round = 1; round <= this.maxRounds; round++) {
        if (signal.aborted) return this.settle(base, emit, "cancelled", usage);

        // 1) 选人（round_robin / selector / custom）
        const speaker = await this.selectSpeaker({ task, members, transcript: [...this.ledger], round, signal });

        // 2) 成员发言：一次完整 AnyAgent.run——事件成树（parentRunId）、abort 级联（signal）、
        //    depth 递增（嵌套防护）、context 透传全部经 RunOptions 原生达成
        const member = members.find((m) => m.name === speaker);
        if (!member) throw new SEError(`发言策略返回了未知成员：${speaker}（可用：${members.map((m) => m.name).join("、")}）`);
        const memberRun = member.agent.run(memberInput(task, member, this.ledger), {
          parentRunId: this.runId,
          sessionId: `${base.sessionId}:${round}-${member.name}`,
          depth: (runOpts.depth ?? 0) + 1,
          signal,
          ...(runOpts.context ? { context: runOpts.context } : {}),
          // workspace 共享：成员与团队在同一空间读写文件
          ...(ws ? { workspace: ws } : {}),
        });
        // turn 级流式：成员的 token 级事件原样转发进团队事件流（不影响成员运行）
        const pump = pumpAgent(memberRun, this.channel);
        const result = await memberRun;
        await pump;
        usage = addUsage(usage, result.usage);
        if (signal.aborted) return this.settle(base, emit, "cancelled", usage);

        // 3) 落账 + 轮次边界事件
        const content =
          result.status === "completed"
            ? result.output || "（成员未产出内容）"
            : `（发言未完成：${result.status}${result.error ? `：${result.error.message}` : ""}）`;
        const record: TurnRecord = { speaker: member.name, role: member.role, content, round, status: result.status };
        this.ledger.push(record);
        emit(
          new SECustomEvent(base, {
            type: "custom",
            name: "team_turn_completed",
            payload: { round, speaker: member.name, role: member.role, content, memberStatus: result.status },
          }),
        );

        // 4) 终止判定
        if (this.options.stopWhen && (await this.options.stopWhen(this.ledger, round))) {
          return this.settle(base, emit, "completed", usage);
        }
      }
      // maxRounds 用尽：诚实收场（不用 completed 冒充达成共识）
      return this.settle(base, emit, "max_steps", usage);
    } catch (e) {
      const err = e instanceof Error ? e : new SEError(String(e));
      if (signal.aborted) return this.settle(base, emit, "cancelled", usage);
      return this.settle(base, emit, "failed", usage, err);
    }
  }

  /** 选人：三种策略统一收敛到一个名字 */
  private async selectSpeaker(ctx: TurnSelectContext): Promise<string> {
    const policy = this.options.turnPolicy;
    const fallback = ctx.members[(ctx.round - 1) % ctx.members.length].name;
    if (policy.type === "round_robin") return fallback;
    if (policy.type === "custom") {
      const picked = await policy.select(ctx);
      if (!ctx.members.some((m) => m.name === picked)) {
        throw new SEError(`custom 选人返回了未知成员：${picked}（可用：${ctx.members.map((m) => m.name).join("、")}）`);
      }
      return picked;
    }
    // selector：主持人模型选人；应答不含任何成员名/调用异常时回退轮转（会议不因主持人失误中断）
    if (this.controller.signal.aborted) return fallback;
    const prompt = selectorPrompt(this.options.name, ctx.task, ctx.members, ctx.transcript);
    try {
      const res = await policy.model.complete(
        { messages: [{ role: "user", content: prompt }], temperature: 0, maxTokens: 16 },
        { signal: this.controller.signal },
      );
      const reply = textContentOf(res.message.content);
      const hit = ctx.members.find((m) => reply.includes(m.name));
      return hit?.name ?? fallback; // 解析不出成员名：回退轮转（会议不因主持人失误中断）
    } catch {
      return fallback; // 主持人调用异常：回退轮转（abort 场景由主循环收场）
    }
  }

  // ---------- 收场 ----------

  /** 统一收场：发终态事件 + 关闭队列 + 产出 TeamRunResult */
  private settle(base: SEEventBase, emit: (ev: SEEvent) => void, status: RunStatus, usage?: TokenUsage, error?: Error): TeamRunResult {
    if (status === "completed" || status === "max_steps") {
      // max_steps 也是正常收场（预算用尽）：以 run_completed 报告产出，status 诚实标注
      emit(new RunCompletedEvent(base, { type: "run_completed", output: this.lastContent(), steps: this.ledger.length, ...(usage ? { usage } : {}) }));
    } else if (status === "cancelled") {
      const reason = typeof this.controller.signal.reason === "string" ? this.controller.signal.reason : undefined;
      emit(new RunCancelledEvent(base, { type: "run_cancelled", reason }));
    } else if (status === "failed" && error) {
      emit(new RunFailedEvent(base, { type: "run_failed", error: toErrorSummary(error) }));
    }
    this.finish();
    return {
      runId: this.runId,
      status,
      ...(status === "completed" || status === "max_steps" ? { output: this.lastContent() } : {}),
      ...(error ? { error } : {}),
      steps: this.ledger.length,
      ...(usage ? { usage } : {}),
      ...(this.warnings.length ? { warnings: [...this.warnings] } : {}),
      transcript: [...this.ledger],
    };
  }

  private lastContent(): string {
    return this.ledger.at(-1)?.content ?? "";
  }

  private finish(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.abortListener) this.controller.signal.removeEventListener("abort", this.abortListener);
    this.channel.close();
  }
}
