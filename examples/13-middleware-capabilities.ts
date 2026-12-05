/**
 * 示例 13：能力收敛——内置扩展都是中间件（Step7）
 *
 * 核心循环不变，加功能 = 写一个中间件 + 加载：
 * - 场景 1（离线）：TodoMiddleware——"要加 todo 模式就是加一个中间件"
 * - 场景 2（离线）：KnowledgeMiddleware——"要加知识库就是加一个中间件"
 * - 场景 3（离线）：收敛等价性回归——SkillMiddleware 显式挂载与记忆中间件同源
 *   （一切皆中间件：技能/后台任务等内置扩展统一 new XxxMiddleware(...) 挂载）
 * - 场景 4（真机）：todo + 知识库组合（内置 3 次重试）
 *
 * 运行：SE_BASE_URL=... SE_API_KEY=... SE_MODEL=... npm run demo:13（离线场景无需环境变量）
 */
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { SEAgent } from "../src/runtime/agent.js";
import { TodoMiddleware } from "../src/middleware/todo-middleware.js";
import { KnowledgeMiddleware } from "../src/middleware/knowledge-middleware.js";
import { SkillMiddleware } from "../src/middleware/skill-middleware.js";
import type { LLMRequest, LLMResponse, Model } from "../src/core/types/llm.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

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
      seen.requests.push(request);
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step.toolCalls?.length) {
        return {
          message: {
            role: "assistant",
            content: "",
            toolCalls: step.toolCalls.map((c) => ({
              ...c,
              type: "function" as const,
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

async function runWith(agent: SEAgent, input: string): Promise<string> {
  const r = await agent.run(input);
  if (r.status !== "completed" || !r.output) throw new Error(`run 失败：${r.status}`);
  return r.output;
}

function systemOf(request: LLMRequest): string {
  return String(request.messages.find((m) => m.role === "system")?.content ?? "");
}

async function scene1(): Promise<void> {
  const seen = { requests: [] as LLMRequest[] };
  const agent = new SEAgent({
    name: "todo-agent",
    systemPrompt: "你是任务助手。",
    model: fakeModel(
      [
        { toolCalls: [{ id: "c1", name: "todo_write", args: { content: "调研竞品" } }] },
        { toolCalls: [{ id: "c2", name: "todo_write", args: { content: "调研竞品", done: true } }] },
        { toolCalls: [{ id: "c3", name: "todo_list", args: {} }] },
        { text: "调研竞品已完成。" },
      ],
      seen,
    ),
    middleware: [new TodoMiddleware()],
    logger: silentLogger,
  });
  const out = await runWith(agent, "帮我跟踪调研竞品这件事");
  assert(seen.requests.length === 4, `场景 1 步数 ${seen.requests.length}`);
  // 指引动态注入：每次请求 system 都带当前清单（完成前 [ ]、完成后 [x]）
  assert(systemOf(seen.requests[0]).includes("[待办清单]"), "场景 1 清单未注入 system");
  assert(systemOf(seen.requests[3]).includes("[x] 调研竞品"), "场景 1 完成态未同步注入");
  assert(out.includes("调研竞品"), `场景 1 输出 ${out}`);
  // 工具经中间件 tools 声明注册（装配期进 registry），request.tools 自然包含
  assert(seen.requests[0].tools?.some((t) => t.name === "todo_write") === true, "场景 1 todo_write 未进 request.tools");
  console.log("✅ 场景 1（离线）TodoMiddleware：加 todo 模式 = 加一个中间件（清单动态注入 + 工具声明注册）");
}

async function scene2(): Promise<void> {
  const seen = { requests: [] as LLMRequest[] };
  const agent = new SEAgent({
    name: "kb-agent",
    systemPrompt: "你是客服。",
    model: fakeModel(
      [
        { toolCalls: [{ id: "c1", name: "knowledge_search", args: { query: "差旅报销上限" } }] },
        { text: "报销上限 8000 元。" },
      ],
      seen,
    ),
    middleware: [
      new KnowledgeMiddleware({
        documents: [
          "差旅报销制度：员工单次差旅报销上限为 8000 元，需在出差结束后 15 天内提交。",
          "考勤制度：迟到三次以上取消当月全勤奖。",
        ],
      }),
    ],
    logger: silentLogger,
  });
  const out = await runWith(agent, "我们公司差旅报销最多能报多少？");
  // RAG 自动注入：请求 system 带检索结果（依据用户输入）
  const system = systemOf(seen.requests[0]);
  assert(system.includes("[知识库检索") && system.includes("8000"), "场景 2 RAG 未注入 system");
  assert(system.includes("相关度"), "场景 2 检索块缺相关度标注");
  assert(out.includes("8000"), `场景 2 输出 ${out}`);
  console.log("✅ 场景 2（离线）KnowledgeMiddleware：加知识库 = 加一个中间件（RAG 自动注入 + knowledge_search 工具）");
}

async function scene3(): Promise<void> {
  // 收敛等价性：一切皆中间件——技能（SkillMiddleware）与记忆（记忆中间件）同源，
  // 统一 new XxxMiddleware(...) 放进 middleware 数组显式挂载，AgentConfig 无技能/记忆糖；
  // 自定义记忆同样只是写一个中间件（教程 09 章四段式配方的最小形态：本例零注入、只落账）
  const seen = { requests: [] as LLMRequest[] };
  let appended: string[] = [];
  const agent = new SEAgent({
    name: "sugar-agent",
    systemPrompt: "你是助手。",
    model: fakeModel(
      [
        { toolCalls: [{ id: "c1", name: "load_skill", args: { name: "weekly-report" } }] },
        { text: "周报格式已加载。" },
        { text: "仍记得上一轮。" },
      ],
      seen,
    ),
    middleware: [
      new SkillMiddleware([
        {
          name: "weekly-report",
          description: "周报撰写格式",
          instructions: "# 周报格式\n1. 本周完成\n2. 下周计划",
          dir: "/tmp/se-agent-demo-skills/weekly-report",
        },
      ]),
      {
        // 内联自定义记忆中间件：onRun 前段注入历史（本例省略）→ 后段用 scope.messages 落账，
        // finally 清理历史视图（本例无历史存储，无可清理）
        name: "recording-memory",
        onRun: async (scope, next) => {
          try {
            await next();
            if (scope.messages?.length) {
              appended = scope.messages.map((m) => `${m.role}:${String(m.content).slice(0, 30)}`);
            }
          } finally {
            // 配方纪律：run 收场必须清理本 run 的历史视图（histories 按 runId 隔离）
          }
        },
      },
    ],
    logger: silentLogger,
  });
  await runWith(agent, "第一轮输入（收敛回归）");
  // 记忆增量为真实对话轮次（user 输入 + assistant 回复，不含 system）
  assert(appended.some((m) => m.startsWith("user:")), `记忆增量缺 user 输入：${appended.join(",")}`);
  const out2 = await runWith(agent, "第二轮");
  assert(systemOf(seen.requests[2]).includes("load_skill") && systemOf(seen.requests[2]).includes("weekly-report"), "场景 3 技能索引未注入");
  assert(seen.requests[0].tools?.some((t) => t.name === "load_skill") === true, "场景 3 load_skill 未注册");
  assert(out2.includes("上一轮"), `场景 3 输出 ${out2}`);
  console.log("✅ 场景 3（离线）收敛等价性：SkillMiddleware 与自定义记忆中间件同源显式挂载（记忆增量含 user 输入）");
}

async function scene4(): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const agent = new SEAgent({
        name: "combo",
        systemPrompt:
          "你是运营助手。涉及数字计算必须调用知识库检索，禁止心算；完成用户交办的每个事项后用 todo_write 标记完成。",
        model: createModel({
          baseURL: process.env.SE_BASE_URL!,
          model: process.env.SE_MODEL!,
          apiKey: process.env.SE_API_KEY!,
        }),
        middleware: [
          new KnowledgeMiddleware({
            documents: ["差旅报销制度：员工单次差旅报销上限为 8000 元，需在出差结束后 15 天内提交。"],
          }),
          new TodoMiddleware(),
        ],
        logger: silentLogger,
        maxSteps: 8,
      });
      const started = Date.now();
      const out = await runWith(agent, "请查出我们公司差旅报销上限并用待办登记『查报销上限』标记完成，然后告诉我结论。");
      console.log(`（真机耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);
      assert(out.includes("8000"), `输出未含报销上限：${out}`);
      console.log("✅ 场景 4（真机）todo + 知识库组合：两个中间件在同一核心循环内协同");
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      console.log(`场景 4 第 ${attempt} 次尝试失败（7B 随机性），重试：${(e as Error).message.slice(0, 120)}`);
    }
  }
}

if (!process.env.SE_BASE_URL) {
  await scene1();
  await scene2();
  await scene3();
  console.log("（未配置 SE_* 环境变量，跳过真机场景 4）");
} else {
  await scene3();
  await scene4();
}
console.log("✅ 示例 13 通过（能力收敛：内置扩展都是中间件）");
