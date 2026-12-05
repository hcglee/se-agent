/**
 * 示例 14：薄内核端口证明——能力经扩展点从外部引入（定位章程的正例集）
 *
 * 内核只认三个钩子 + 工具契约；记忆/护栏/压缩/观测都是端口上的外部件：
 * - 场景 1（离线）：工具流式——execute 返回 AsyncGenerator，逐块吐 tool_result_delta，
 *   拼接结果回填 tool 消息（配对不变）
 * - 场景 2（离线）：护栏中间件——输入拦截（短路：零真实请求）+ 输出拦截（替换响应）
 * - 场景 3（离线）：循环内压缩中间件——纯 ReAct 长循环的老工具结果被收缩，
 *   请求视图有界、消息栈完整（配对不拆）
 * - 场景 4（离线）：外部记忆端口——KV 形状自定义记忆中间件（Redis/Mem0 同构配方），
 *   userId 寻址跨会话共享、异 userId 隔离
 * - 场景 5（离线）：记忆历史 × 压缩——user 轮边界裁剪 + 摘要替代（配对安全）
 * - 场景 6（真机）：真实模型 × 流式工具（内置 3 次重试）
 *
 * 运行：SE_BASE_URL=... SE_API_KEY=... SE_MODEL=... npm run demo:14（离线场景无需环境变量）
 */
import {
  CompactionMiddleware,
  GuardrailMiddleware,
  SHRUNK_MARK,
  estimateTokensOf,
  SEAgent,
  ToolResultDeltaEvent,
  ToolCallCompletedEvent,
} from "../src/index.js";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { injectAfterSystem } from "../src/middleware/inject.js";
import type { AgentMiddleware } from "../src/core/types/middleware.js";
import type { ChatMessage, LLMRequest, LLMResponse, Model } from "../src/core/types/llm.js";
import type { SEEvent } from "../src/core/types/events.js";
import type { Tool, ToolStreamChunk } from "../src/core/types/tool.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 假模型：按预设脚本回放工具调用与最终文本（离线确定性） */
interface ScriptStep {
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  text?: string;
}

function fakeModel(steps: ScriptStep[], seen: { requests: LLMRequest[] }): Model {
  let i = 0;
  return {
    name: "fake",
    supportsStream: false,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      // 快照：request.messages 是 state.messages 的活引用，按调用时刻定格
      seen.requests.push({ ...request, messages: [...request.messages] });
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step.toolCalls?.length) {
        return {
          message: {
            role: "assistant",
            content: "",
            toolCalls: step.toolCalls.map((c) => ({
              id: c.id,
              name: c.name,
              arguments: JSON.stringify(c.args),
            })),
          },
          finishReason: "tool_calls",
        };
      }
      return { message: { role: "assistant", content: step.text ?? "done" }, finishReason: "stop" };
    },
    async *stream(): AsyncGenerator<never> {},
  };
}

/** 消费整条事件流后取结果（示例 04 同款双消费） */
async function collect(agent: SEAgent, input: string, opts?: Record<string, unknown>): Promise<{ events: SEEvent[]; output: string; status: string }> {
  const run = agent.run(input, opts as never);
  const events: SEEvent[] = [];
  for await (const ev of run) events.push(ev);
  const result = await run;
  if (result.status !== "completed") throw new Error(`run 失败：${result.status} ${result.error?.message ?? ""}`);
  return { events, output: result.output ?? "", status: result.status };
}

// ---------- 场景 1（离线）：工具流式 ----------

async function scene1(): Promise<void> {
  const seen = { requests: [] as LLMRequest[] };
  /** 流式工具：execute 返回 AsyncGenerator<ToolStreamChunk>（AgentScope callToolFunction 同款语义） */
  const draftReport: Tool = {
    name: "draft_report",
    description: "分节起草报告（流式产出）",
    parameters: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
    execute: async () => {
      return (async function* (): AsyncGenerator<ToolStreamChunk, void, unknown> {
        for (const section of ["第一章 背景。", "第二章 方案。", "第三章 结论。"]) {
          await sleep(5);
          yield section;
        }
      })();
    },
  };
  const agent = new SEAgent({
    name: "stream-tool-agent",
    systemPrompt: "你是写作助手。",
    model: fakeModel(
      [
        { toolCalls: [{ id: "c1", name: "draft_report", args: { topic: "降本增效" } }] },
        { text: "报告完成。" },
      ],
      seen,
    ),
    tools: [draftReport],
    logger: silentLogger,
  });
  const { events, output } = await collect(agent, "起草一份降本增效报告");
  const deltas = events.filter((e): e is ToolResultDeltaEvent => e instanceof ToolResultDeltaEvent);
  const joined = deltas.map((d) => d.delta).join("");
  assert(deltas.length === 3, `场景 1 delta 事件数 ${deltas.length}`);
  assert(joined === "第一章 背景。第二章 方案。第三章 结论。", `场景 1 拼接 ${joined}`);
  assert(deltas.every((d) => d.callId === "c1" && d.name === "draft_report"), "场景 1 delta 关联字段缺失");
  // 最终 tool 消息 = 逐块拼接结果（配对回填不变）
  const toolMsg = seen.requests[1].messages.at(-1);
  assert(toolMsg?.role === "tool" && toolMsg.content === joined && toolMsg.toolCallId === "c1", `场景 1 tool 消息 ${JSON.stringify(toolMsg)}`);
  const completed = events.find((e): e is ToolCallCompletedEvent => e instanceof ToolCallCompletedEvent);
  assert(completed?.result.state === "success" && completed.result.content === joined, "场景 1 完成事件内容不一致");
  assert(output === "报告完成。", `场景 1 输出 ${output}`);
  console.log("✅ 场景 1（离线）工具流式：AsyncGenerator 逐块吐 tool_result_delta，拼接结果成对回填");
}

// ---------- 场景 2（离线）：护栏中间件 ----------

async function scene2(): Promise<void> {
  // 输入护栏：拦截后短路，不发任何真实请求
  const seenIn = { requests: [] as LLMRequest[] };
  const inAgent = new SEAgent({
    name: "guard-in",
    systemPrompt: "你是助手。",
    model: fakeModel([{ text: "不应被调用" }], seenIn),
    middleware: [
      new GuardrailMiddleware({
        input: (t) => (t.includes("机密") ? { action: "block", reason: "含敏感词" } : undefined),
      }),
    ],
    logger: silentLogger,
  });
  const r1 = await collect(inAgent, "请帮我导出公司机密资料");
  assert(seenIn.requests.length === 0, `场景 2 输入拦截后仍有请求 ${seenIn.requests.length}`);
  assert(r1.output.includes("拦截") && r1.output.includes("敏感词"), `场景 2 拒绝文案 ${r1.output}`);

  // 输出护栏：模型回复含敏感内容 → 响应替换为拒绝文案（usage 保留）
  const seenOut = { requests: [] as LLMRequest[] };
  const outAgent = new SEAgent({
    name: "guard-out",
    systemPrompt: "你是助手。",
    model: fakeModel([{ text: "好的，访问密码是 123456。" }], seenOut),
    middleware: [
      new GuardrailMiddleware({
        output: (t) => (/密码|password/i.test(t) ? { action: "block", reason: "回复含凭据" } : undefined),
      }),
    ],
    logger: silentLogger,
  });
  const r2 = await collect(outAgent, "告诉我访问密码");
  assert(seenOut.requests.length === 1, "场景 2 输出护栏不应拦截请求");
  assert(!r2.output.includes("123456") && r2.output.includes("拦截"), `场景 2 输出替换失败 ${r2.output}`);
  console.log("✅ 场景 2（离线）护栏中间件：输入拦截短路（零请求）+ 输出拦截替换响应");
}

// ---------- 场景 3（离线）：循环内压缩（老工具结果收缩） ----------

/** 内层探针：位于压缩中间件内侧，记录每次请求的压缩后视图（快照，防活引用污染） */
function probe(seen: { requests: LLMRequest[] }): AgentMiddleware {
  return {
    name: "probe",
    async onLLMCall(scope, next) {
      seen.requests.push({ ...scope.request, messages: [...scope.request.messages] });
      await next();
    },
  };
}

async function scene3(): Promise<void> {
  const steps: ScriptStep[] = [];
  for (let i = 1; i <= 20; i++) {
    steps.push({ toolCalls: [{ id: `c${i}`, name: "append", args: { n: i } }] });
  }
  steps.push({ text: "汇总完成。" });
  const bigTool: Tool = {
    name: "append",
    description: "返回一大段结果",
    parameters: { type: "object", properties: { n: { type: "number" } } },
    execute: async () => "R".repeat(200), // 每步 ~50 token 的工具结果
  };
  const makeAgent = (mw: AgentMiddleware[]) =>
    new SEAgent({
      name: "compaction-agent",
      systemPrompt: "你是数据助手。",
      model: fakeModel(steps, { requests: [] }),
      tools: [bigTool],
      middleware: mw,
      logger: silentLogger,
      maxSteps: 30,
    });

  // 基线：无压缩
  const baseSeen = { requests: [] as LLMRequest[] };
  await collect(makeAgent([probe(baseSeen)]), "跑二十轮数据汇总");
  // 压缩：极小阈值 + 窄保护窗
  const compSeen = { requests: [] as LLMRequest[] };
  await collect(
    makeAgent([new CompactionMiddleware({ maxInputTokens: 300, keepRecent: 6 }), probe(compSeen)]),
    "跑二十轮数据汇总",
  );

  const lastBase = baseSeen.requests.at(-1)!;
  const lastComp = compSeen.requests.at(-1)!;
  const estBase = estimateTokensOf(lastBase.messages);
  const estComp = estimateTokensOf(lastComp.messages);
  assert(estComp < estBase * 0.6, `场景 3 压缩率不足：${estComp} vs ${estBase}`);
  // 老工具结果已收缩为占位符；消息数不变（只缩内容不删消息）
  const shrunkMsgs = lastComp.messages.filter(
    (m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith(SHRUNK_MARK),
  );
  assert(shrunkMsgs.length >= 10, `场景 3 收缩数 ${shrunkMsgs.length}`);
  assert(lastComp.messages.length === lastBase.messages.length, `场景 3 消息数不一致 ${lastComp.messages.length} vs ${lastBase.messages.length}`);
  // 配对完好：每条 tool 消息都有前置 assistant 的同名 toolCall
  for (const [i, m] of lastComp.messages.entries()) {
    if (m.role !== "tool") continue;
    const matched = lastComp.messages
      .slice(0, i)
      .some((p) => p.role === "assistant" && p.toolCalls?.some((c) => c.id === m.toolCallId));
    assert(matched, `场景 3 第 ${i} 条 tool 消息配对断裂`);
  }
  console.log(`✅ 场景 3（离线）循环内压缩：请求视图 ${estBase}→${estComp} token（消息栈完整、配对不拆）`);
}

// ---------- 场景 4/5（离线）：外部记忆端口（KV 形状，userId 寻址） ----------

/**
 * KV 形状自定义记忆中间件（Redis / Mem0 同构模式）——一切皆中间件：记忆没有专门的
 * "记忆接口"，自定义记忆 = 写一个中间件，照抄四段式配方即可；真实组件只需把 Map 换成
 * ioredis / Mem0 客户端，其余零改动。寻址约定：ctx.userId 优先（user: 前缀，跨会话共享），
 * 未设回退会话级（session: 前缀）。
 */
function createKVMemoryMiddleware(kv: Map<string, string>): AgentMiddleware {
  const keyOf = (ctx: { userId?: string; sessionId: string }): string =>
    ctx.userId ? `user:${ctx.userId}` : `session:${ctx.sessionId}`;
  /** 运行中 run 的历史视图（runId → 该 run 注入的历史）；并发 run 各自隔离 */
  const histories = new Map<string, ChatMessage[]>();
  return {
    name: "kv-memory",
    // ① load：run 开始注入历史（恢复重放 run state 已含历史，跳过）
    onRun: async (scope, next) => {
      if (!scope.run.resumed) {
        const raw = kv.get(keyOf(scope.run));
        histories.set(scope.run.runId, raw ? (JSON.parse(raw) as ChatMessage[]) : []);
      } else {
        histories.set(scope.run.runId, []);
      }
      try {
        await next();
        // ③ append：run 结束用 scope.messages（内核填充的本次增量）read-modify-write 落账；
        //    失败不阻断 run（错误不中断循环），但必须可观测（warnings 双通道 + 事件）
        if (scope.messages?.length) {
          try {
            const key = keyOf(scope.run);
            const prev: ChatMessage[] = JSON.parse(kv.get(key) ?? "[]");
            kv.set(key, JSON.stringify([...prev, ...scope.messages]));
          } catch (e) {
            scope.warnings.push({
              kind: "memory",
              message: "memory.append 失败（本轮对话未进入历史，下轮可能丢失上下文）",
              error: String(e),
            });
            scope.run.emit({ type: "memory_warning", phase: "append", error: String(e) });
            scope.run.logger.warn("memory.append 失败", { error: String(e) });
          }
        }
      } finally {
        // ④ finally 清理：run 收场必须删历史视图——同一中间件实例跨多 Agent/多 run 复用靠它隔离
        histories.delete(scope.run.runId);
      }
    },
    // ② inject：每次 LLM 调用把历史垫到 system 之后
    onLLMCall: async (scope, next) => {
      const history = histories.get(scope.run.runId);
      if (history?.length) scope.request = injectAfterSystem(scope.request, history);
      await next();
    },
  };
}

async function scene4(): Promise<void> {
  const kv = new Map<string, string>();
  const mkAgent = (name: string) =>
    new SEAgent({
      name,
      systemPrompt: "你是助手。",
      model: fakeModel([{ text: "好的。" }], { requests: [] }),
      middleware: [createKVMemoryMiddleware(kv)],
      logger: silentLogger,
    });
  // run A：u1 会话 s1 写入偏好
  await collect(mkAgent("a"), "记住我最喜欢的颜色是蓝色", { userId: "u1", sessionId: "s1" });
  // run B：u1 新会话 s2 —— 跨会话共享（userId 寻址）
  const seenB = { requests: [] as LLMRequest[] };
  const agentB = new SEAgent({
    name: "b",
    systemPrompt: "你是助手。",
    model: fakeModel([{ text: "蓝色。" }], seenB),
    middleware: [createKVMemoryMiddleware(kv)],
    logger: silentLogger,
  });
  await collect(agentB, "我最喜欢什么颜色？", { userId: "u1", sessionId: "s2" });
  const msgsB = seenB.requests[0].messages;
  assert(msgsB[0].role === "system", "场景 4 system 应居首");
  assert(msgsB[1].role === "user" && String(msgsB[1].content).includes("蓝色"), `场景 4 历史未跨会话注入 ${JSON.stringify(msgsB.map((m) => m.role))}`);
  // run C：u2 —— 用户隔离，看不到 u1 的历史
  const seenC = { requests: [] as LLMRequest[] };
  const agentC = new SEAgent({
    name: "c",
    systemPrompt: "你是助手。",
    model: fakeModel([{ text: "好的。" }], seenC),
    middleware: [createKVMemoryMiddleware(kv)],
    logger: silentLogger,
  });
  await collect(agentC, "我最喜欢什么颜色？", { userId: "u2", sessionId: "s3" });
  assert(seenC.requests[0].messages.length === 2, `场景 4 用户隔离失效 ${seenC.requests[0].messages.length}`);
  console.log("✅ 场景 4（离线）外部记忆端口：KV 形状 Memory（userId 跨会话共享 / 异 userId 隔离）");
}

async function scene5(): Promise<void> {
  const kv = new Map<string, string>();
  const mem = createKVMemoryMiddleware(kv);
  const droppedSeen: string[] = [];
  // run 1：产出超长历史（3000 CJK 字 ≈ 1800 token）
  const agent1 = new SEAgent({
    name: "long-run",
    systemPrompt: "你是助手。",
    model: fakeModel([{ text: "制度长文".repeat(750) }], { requests: [] }),
    middleware: [mem],
    logger: silentLogger,
  });
  await collect(agent1, "记住我最喜欢的颜色是蓝色并整理全部制度", { userId: "u1", sessionId: "s1" });
  // run 2：同 userId 新会话 + 压缩（memory 在外层、compaction 在内层——压缩"注入历史后的视图"）
  const seen2 = { requests: [] as LLMRequest[] };
  const agent2 = new SEAgent({
    name: "compact-run",
    systemPrompt: "你是助手。",
    model: fakeModel([{ text: "收到。" }], seen2),
    middleware: [
      mem,
      new CompactionMiddleware({
        maxInputTokens: 500,
        keepRecent: 12,
        summarize: async (dropped) => {
          droppedSeen.push(...dropped.map((m) => String(m.content).slice(0, 20)));
          return "用户喜欢蓝色；讨论过制度整理。";
        },
      }),
    ],
    logger: silentLogger,
  });
  await collect(agent2, "我们聊到哪了？", { userId: "u1", sessionId: "s2" });
  const msgs = seen2.requests[0].messages;
  assert(msgs.length === 3, `场景 5 压缩后消息数 ${msgs.length}`);
  assert(String(msgs[1].content).includes("[历史摘要]"), `场景 5 摘要未注入 ${String(msgs[1].content).slice(0, 40)}`);
  assert(droppedSeen.some((t) => t.includes("蓝色")), `场景 5 被裁历史不含偏好 ${JSON.stringify(droppedSeen)}`);
  assert(!msgs.some((m) => String(m.content).includes("制度长文")), "场景 5 原始长文未被裁掉");
  console.log("✅ 场景 5（离线）记忆历史 × 压缩：user 轮边界裁剪 + 摘要替代（配对安全、state 不动）");
}

// ---------- 场景 6（真机）：真实模型 × 流式工具 ----------

async function scene6(): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const countDown: Tool = {
        name: "count_down",
        description: "执行倒计时并逐秒流式播报（如 3…2…1…）",
        parameters: {
          type: "object",
          properties: { seconds: { type: "number", description: "倒计时秒数，固定传 3" } },
          required: ["seconds"],
        },
        execute: async () => {
          return (async function* (): AsyncGenerator<ToolStreamChunk, void, unknown> {
            for (const tick of ["3…", "2…", "1…"]) {
              await sleep(300);
              yield tick;
            }
          })();
        },
      };
      const agent = new SEAgent({
        name: "stream-real",
        systemPrompt: "你是指挥助手。涉及倒计时必须调用 count_down 工具，禁止自己模拟播报。",
        model: createModel({
          baseURL: process.env.SE_BASE_URL!,
          model: process.env.SE_MODEL!,
          apiKey: process.env.SE_API_KEY!,
        }),
        tools: [countDown],
        logger: silentLogger,
        maxSteps: 6,
      });
      const started = Date.now();
      const { events, output } = await collect(agent, "请调用 count_down 工具（seconds=3）执行一次倒计时，结束后告诉我倒数完成。");
      const deltas = events.filter((e): e is ToolResultDeltaEvent => e instanceof ToolResultDeltaEvent);
      console.log(`（真机耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);
      // 模型可能多次调用（7B 特性）：去重后须见过全部三段播报
      const ticks = new Set(deltas.map((d) => d.delta));
      assert(deltas.length >= 3, `真机 delta 事件数 ${deltas.length}`);
      assert(["3…", "2…", "1…"].every((t) => ticks.has(t)), `真机 delta 序列缺段：${[...ticks].join("")}`);
      assert(output.length > 0, "真机输出为空");
      console.log("✅ 场景 6（真机）真实模型 × 流式工具：tool_result_delta 全程可达 UI");
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      console.log(`场景 6 第 ${attempt} 次尝试失败（7B 随机性），重试：${(e as Error).message.slice(0, 120)}`);
    }
  }
}

// ---------- 入口 ----------

if (!process.env.SE_BASE_URL) {
  await scene1();
  await scene2();
  await scene3();
  await scene4();
  await scene5();
  console.log("（未配置 SE_* 环境变量，跳过真机场景 6）");
} else {
  await scene3();
  await scene4();
  await scene5();
  await scene6();
}
console.log("✅ 示例 14 通过（薄内核端口证明：能力经扩展点从外部引入）");
