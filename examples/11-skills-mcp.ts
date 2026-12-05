/**
 * 示例 11：Skill（技能包）与 MCP（Model Context Protocol 工具接入）。
 * 全部 import 来自 src/index.ts（公共出口）。
 *
 * 场景 1（离线）：MCP stdio——spawn examples/mcp-demo-server.mjs，createMcpTools 完成
 *   initialize / tools/list 握手，直调 echo 工具；
 * 场景 2（离线）：MCP Streamable HTTP——本地起最小 MCP HTTP 服务器，直调 add 工具；
 * 场景 3（离线）：技能加载与 load_skill——loadSkills 扫描 SKILL.md，命中带正文与附带文件，
 *   未命中回列可用技能；
 * 场景 4（离线）：SkillMiddleware 显式挂载——技能索引进 systemPrompt、load_skill 已注册，
 *   假模型加载技能后按格式作答；
 * 场景 5（真机）：技能 × MCP 组合——真模型先 load_skill 拿周报格式，再用 MCP add 工具
 *   算 7+6，按技能要求的格式输出周报（内置 3 次重试）。
 *
 * 前置（真机场景 5）：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:11
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import {
  SEAgent,
  SkillMiddleware,
  ToolCallStartedEvent,
  createMcpTools,
  createModel,
  createSkillTools,
  loadSkills,
  silentLogger,
} from "../src/index.js";
import type {
  LLMRequest,
  LLMResponse,
  LLMStreamEvent,
  Model,
  RunContext,
  Tool,
  ToolContext,
} from "../src/index.js";

const SERVER_PATH = new URL("./mcp-demo-server.mjs", import.meta.url).pathname;
const SKILLS_DIR = ".se-skills-demo11";

const REPORT_SKILL_MD = `---
name: report-style
description: 公司周报格式规范：以【周报】开头、含"本周要点"行
---

周报输出规范（必须严格遵守）：
1. 第一行以【周报】开头；
2. 第二行为"本周要点：<一句话总结>"；
3. 写明数字的数据来源。
`;

const REVIEW_SKILL_MD = `---
name: code-review
description: 审查代码变更时使用的检查清单
---

审查清单：1) 是否有测试；2) 是否处理错误路径；3) 是否更新相关文档。
`;

// ---------- 测试件 ----------

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

function stubRunCtx(sessionId: string): RunContext {
  return {
    runId: "offline",
    sessionId,
    agentName: "demo",
    step: 0,
    depth: 0,
    signal: new AbortController().signal,
    logger: silentLogger,
    emit: () => {},
    suspend: async () => undefined,
  };
}

function stubToolCtx(): ToolContext {
  return {
    run: stubRunCtx("tool-demo"),
    callId: "t1",
    signal: new AbortController().signal,
    suspend: async () => undefined,
  };
}

/** 可编程假模型：按调用序次返回预设响应（不支持流式，Runner 自动降级 complete） */
function makeFakeModel(next: (callIndex: number, request: LLMRequest) => LLMResponse): Model {
  let calls = 0;
  return {
    name: "fake-model",
    supportsStream: false,
    async complete(request) {
      return next(calls++, request);
    },
    async *stream(): AsyncGenerator<LLMStreamEvent> {},
  };
}

function textResponse(text: string): LLMResponse {
  return { message: { role: "assistant", content: text }, finishReason: "stop" };
}

function toolCallResponse(calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>): LLMResponse {
  return {
    message: {
      role: "assistant",
      content: null,
      toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) })),
    },
    finishReason: "tool_calls",
  };
}

/**
 * 最小 MCP Streamable HTTP 服务器（application/json 响应 + mcp-session-id 回传）。
 * 场景 2 附加验证：会话过期（expireAfter 次 非 initialize 请求后 404）→ 客户端自动重
 * init 重试；outputSchema 契约（structured 合规 / broken 违约）。
 */
function startLocalMcpHttpServer(opts: { expireAfter?: number } = {}): Promise<{
  url: string;
  initCount: () => number;
  close: () => Promise<void>;
}> {
  const expireAfter = opts.expireAfter ?? Number.POSITIVE_INFINITY;
  const sessions = new Map<string, number>(); // sessionId → 非 initialize 请求计数
  let inits = 0;
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      let msg: {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (msg.method === "initialize") {
        inits++;
        const sid = crypto.randomUUID();
        sessions.set(sid, 0);
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "demo-http", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      const sid = String(req.headers["mcp-session-id"] ?? "");
      const count = (sessions.get(sid) ?? 0) + 1;
      sessions.set(sid, count);
      if (count > expireAfter) {
        sessions.delete(sid); // 会话过期：本次请求未被执行，客户端重 init 后重试安全
        res.writeHead(404);
        res.end();
        return;
      }
      const reply = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      };
      if (msg.method === "tools/list") {
        reply({
          tools: [
            {
              name: "add",
              description: "两数相加，返回和",
              inputSchema: {
                type: "object",
                properties: { a: { type: "number" }, b: { type: "number" } },
                required: ["a", "b"],
              },
            },
            {
              name: "structured",
              description: "返回结构化结果",
              inputSchema: { type: "object", properties: {} },
              outputSchema: { type: "object", properties: { value: { type: "number" } } },
            },
            {
              name: "broken",
              description: "声明了 outputSchema 但违约（契约检查用）",
              inputSchema: { type: "object", properties: {} },
              outputSchema: { type: "object", properties: { value: { type: "number" } } },
            },
          ],
        });
      } else if (msg.method === "tools/call") {
        const { name, arguments: a } = msg.params ?? {};
        if (name === "structured") {
          reply({ content: [{ type: "text", text: "ok" }], structuredContent: { value: 5 } });
        } else if (name === "broken") {
          reply({ content: [{ type: "text", text: "bad" }] }); // 有 outputSchema 却无 structuredContent
        } else if (name === "add") {
          reply({ content: [{ type: "text", text: String(Number(a?.a) + Number(a?.b)) }] });
        } else {
          reply({ content: [{ type: "text", text: "未知工具" }] });
        }
      } else if (msg.id !== undefined) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "方法不存在" } }));
      } else {
        res.writeHead(202);
        res.end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  return new Promise((resolve) => {
    server.once("listening", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/mcp`,
        initCount: () => inits,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** 轮询等待条件成立（事件通知类断言用） */
async function waitUntil(cond: () => boolean, timeoutMs = 5000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("等待超时");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// ---------- 场景 ----------

async function makeSkillsDir(): Promise<void> {
  await mkdir(`${SKILLS_DIR}/report-style/data`, { recursive: true });
  await writeFile(`${SKILLS_DIR}/report-style/SKILL.md`, REPORT_SKILL_MD);
  await writeFile(`${SKILLS_DIR}/report-style/data/template.txt`, "本周要点：\n- \n风险：\n");
  await mkdir(`${SKILLS_DIR}/code-review`, { recursive: true });
  await writeFile(`${SKILLS_DIR}/code-review/SKILL.md`, REVIEW_SKILL_MD);
}

async function scene1(): Promise<void> {
  const progressEvents: Array<{ tool: string; progress: number }> = [];
  const addedNames: string[] = [];
  const bundle = await createMcpTools({
    type: "stdio",
    command: process.execPath,
    args: [SERVER_PATH],
    onProgress: (p) => progressEvents.push({ tool: p.tool, progress: p.progress }),
    onToolsChanged: ({ added }) => addedNames.push(...added.map((t) => t.name)),
  });
  try {
    assert(bundle.serverInfo.name === "demo-echo", `场景 1 握手 serverInfo=${JSON.stringify(bundle.serverInfo)}`);
    assert(
      bundle.capabilities.tools && bundle.capabilities.resources && bundle.capabilities.prompts,
      `场景 1 能力面 ${JSON.stringify(bundle.capabilities)}`,
    );
    const names = bundle.tools.map((t) => t.name).sort();
    assert(names.join(",") === "add,echo,ping_status,slow", `场景 1 工具列表 ${names.join(",")}`);
    const echo = bundle.tools.find((t) => t.name === "echo");
    assert(echo, "场景 1 缺 echo 工具");
    const out = await echo!.execute({ text: "hello-se-agent" }, stubToolCtx());
    assert(typeof out === "string" && out === "hello-se-agent", `场景 1 echo 输出 ${JSON.stringify(out)}`);
    assert((echo as Tool & { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint === true, "场景 1 annotations 未透传");
    // ping 探活：SDK 客户端自动回包 → 服务器记录 pong-received
    const pingStatus = bundle.tools.find((t) => t.name === "ping_status");
    const pong = await pingStatus!.execute({}, stubToolCtx());
    assert(typeof pong === "string" && pong === "pong-received: true", `场景 1 ping 回包 ${JSON.stringify(pong)}`);
    // progress 上报：add 调用触发 notifications/progress → onProgress
    const add = bundle.tools.find((t) => t.name === "add");
    const sum = await add!.execute({ a: 2, b: 3 }, stubToolCtx());
    assert(typeof sum === "string" && sum === "5", `场景 1 add 输出 ${JSON.stringify(sum)}`);
    await waitUntil(() => progressEvents.length > 0);
    assert(progressEvents.some((p) => p.tool === "add" && p.progress === 50), `场景 1 progress ${JSON.stringify(progressEvents)}`);
    // resources / prompts：bundle 方法收敛
    const resources = await bundle.listResources();
    assert(resources.some((r) => r.uri === "demo://kb/faq"), `场景 1 resources ${JSON.stringify(resources)}`);
    const kb = await bundle.readResource("demo://kb/faq");
    assert(kb.includes("8000"), `场景 1 readResource ${kb}`);
    const greeting = await bundle.getPrompt("greeting", { name: "小明" });
    assert(greeting.includes("小明"), `场景 1 getPrompt ${greeting}`);
    // tools/list_changed 动态刷新：echo "___refresh___" 触发服务器推送 → bonus 出现
    await echo!.execute({ text: "___refresh___" }, stubToolCtx());
    await waitUntil(() => bundle.tools.some((t) => t.name === "bonus"));
    assert(addedNames.includes("bonus"), "场景 1 onToolsChanged 未回调");
    // 取消传播：slow 调用中途 abort → 请求失败且 notifications/cancelled 已发
    const slow = bundle.tools.find((t) => t.name === "slow");
    const ctrl = new AbortController();
    const cancelCtx = { ...stubToolCtx(), signal: ctrl.signal };
    const cancelled = slow!.execute({}, cancelCtx).then(
      () => false,
      (e: Error) => /取消|abort/i.test(e.message),
    );
    setTimeout(() => ctrl.abort(), 100);
    assert(await cancelled, "场景 1 取消传播失败");
    console.log(
      `✅ 场景 1（离线）MCP stdio 全能力：握手+能力面、ping 自动回包、progress 上报、` +
        `annotations 透传、list_changed 动态刷新（+${addedNames.join(",")}）、resources/prompts、取消传播`,
    );
  } finally {
    await bundle.close();
  }
}

async function scene2(): Promise<void> {
  const server = await startLocalMcpHttpServer({ expireAfter: 2 });
  try {
    const bundle = await createMcpTools({ type: "http", url: server.url });
    try {
      assert(bundle.serverInfo.name === "demo-http", `场景 2 握手 serverInfo=${JSON.stringify(bundle.serverInfo)}`);
      const add = bundle.tools.find((t) => t.name === "add");
      assert(add, "场景 2 缺 add 工具");
      // 会话过期：initialized+tools/list 之后 tools/call 触发 404 → 自动重 init → 重试成功
      const out = await add!.execute({ a: 2, b: 3 }, stubToolCtx());
      assert(typeof out === "string" && out === "5", `场景 2 add 输出 ${JSON.stringify(out)}`);
      assert(server.initCount() === 2, `场景 2 未自动重 init（initCount=${server.initCount()}）`);
      // outputSchema 契约：structured 合规返回 { content, data }；broken 违约报 SEError
      const structured = bundle.tools.find((t) => t.name === "structured");
      const structuredOut = await structured!.execute({}, stubToolCtx());
      assert(
        typeof structuredOut === "object" &&
          (structuredOut as { content?: string; data?: unknown }).content === "ok" &&
          JSON.stringify((structuredOut as { data?: unknown }).data) === '{"value":5}',
        `场景 2 structured 输出 ${JSON.stringify(structuredOut)}`,
      );
      const broken = bundle.tools.find((t) => t.name === "broken");
      const failed = await broken!.execute({}, stubToolCtx()).then(
        () => false,
        (e: Error) => e.message.includes("outputSchema"),
      );
      assert(failed, "场景 2 outputSchema 契约检查未生效");
      console.log(`✅ 场景 2（离线）MCP Streamable HTTP：会话过期自动重 init（initCount=2）、add 直调、outputSchema 契约检查`);
    } finally {
      await bundle.close();
    }
  } finally {
    await server.close();
  }
}

async function scene3(): Promise<void> {
  const skills = await loadSkills(SKILLS_DIR);
  assert(skills.length === 2, `场景 3 技能数 ${skills.length}`);
  const names = skills.map((s) => s.name).sort().join(",");
  assert(names === "code-review,report-style", `场景 3 技能名 ${names}`);
  assert(skills.find((s) => s.name === "report-style")?.description.includes("周报"), "场景 3 description 解析失败");
  const [tool] = createSkillTools(skills);
  assert(tool.name === "load_skill", `场景 3 工具名 ${tool.name}`);
  const loaded = await tool.execute({ name: "report-style" }, stubToolCtx());
  assert(
    typeof loaded === "string" &&
      loaded.includes("【周报】") &&
      loaded.includes("[附带文件]") &&
      loaded.includes("template.txt"),
    `场景 3 加载结果 ${JSON.stringify(loaded)}`,
  );
  const miss = await tool.execute({ name: "nope" }, stubToolCtx());
  assert(
    typeof miss === "string" && miss.includes("report-style") && miss.includes("code-review"),
    `场景 3 未命中回列 ${JSON.stringify(miss)}`,
  );
  console.log("✅ 场景 3（离线）技能加载与 load_skill：正文 + 附带文件注入；未命中回列可用技能");
}

async function scene4(): Promise<void> {
  const skills = await loadSkills(SKILLS_DIR);
  let sawIndex = false;
  let sawInstructions = false;
  const model = makeFakeModel((i, request) => {
    if (i === 0) {
      const system = request.messages.find((m) => m.role === "system");
      sawIndex =
        typeof system?.content === "string" &&
        system.content.includes("[技能]") &&
        system.content.includes("report-style");
      return toolCallResponse([{ id: "c1", name: "load_skill", args: { name: "report-style" } }]);
    }
    const toolMsg = [...request.messages].reverse().find((m) => m.role === "tool");
    sawInstructions = typeof toolMsg?.content === "string" && toolMsg.content.includes("【周报】");
    return textResponse("【周报】\n本周要点：一切正常。");
  });
  const agent = new SEAgent({
    name: "skill-demo",
    systemPrompt: "你是助手。",
    model,
    middleware: [new SkillMiddleware(skills)],
    logger: silentLogger,
  });
  const result = await agent.run("写一句周报。");
  assert(result.status === "completed", `场景 4 终态 ${result.status}`);
  assert(sawIndex, "场景 4 systemPrompt 未注入技能索引");
  assert(sawInstructions, "场景 4 load_skill 结果未进入对话");
  assert((result.output ?? "").includes("【周报】"), `场景 4 输出 ${result.output}`);
  console.log("✅ 场景 4（离线）SkillMiddleware 显式挂载：索引进 systemPrompt，正文经 load_skill 注入");
}

async function scene5(model: Model): Promise<boolean> {
  const skills = await loadSkills(SKILLS_DIR);
  const mcp = await createMcpTools({ type: "stdio", command: process.execPath, args: [SERVER_PATH] });
  try {
    const agent = new SEAgent({
      name: "skill-mcp-demo",
      systemPrompt:
        "你按用户要求完成任务；涉及周报格式时先加载周报技能；任何算术必须调用 add 工具完成，禁止心算。回答用中文。",
      model,
      tools: mcp.tools,
      middleware: [new SkillMiddleware(skills)],
      logger: silentLogger,
      stream: false,
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      let usedAdd = false;
      let loadedSkill = false;
      const run = agent.run(
        "写一句本周周报：本周完成的代码提交数请用 add 工具计算 1789+2341 得出，格式遵守周报技能。",
        { sessionId: `skill-mcp-${attempt}` },
      );
      for await (const ev of run) {
        if (ev instanceof ToolCallStartedEvent && ev.call.name === "add") usedAdd = true;
        if (ev instanceof ToolCallStartedEvent && ev.call.name === "load_skill") loadedSkill = true;
      }
      const result = await run;
      const output = result.output ?? "";
      console.log(
        `第 ${attempt} 次尝试：[${result.status}] ${output.slice(0, 100)}${usedAdd ? "（用了 MCP add）" : ""}${loadedSkill ? "（加载了技能）" : ""}`,
      );
      if (result.status === "completed" && output.includes("【周报】") && output.includes("4130")) {
        console.log(`✅ 场景 5（真机）技能 × MCP：周报格式合规、计算结果 4130 正确${usedAdd ? "（经 MCP add）" : ""}`);
        return true;
      }
      console.log("…重试（7B 模型输出有随机性）");
    }
    console.error("❌ 场景 5 断言失败：周报格式 / 计算结果未达标");
    return false;
  } finally {
    await mcp.close();
  }
}

async function main(): Promise<number> {
  await mkdir(SKILLS_DIR, { recursive: true });
  try {
    await makeSkillsDir();
    await scene1();
    await scene2();
    await scene3();
    await scene4();
    const baseURL = process.env.SE_BASE_URL;
    const apiKey = process.env.SE_API_KEY;
    if (!baseURL || !apiKey) {
      console.log("⏭ 未配置 SE_BASE_URL / SE_API_KEY，跳过真机场景 5");
      return 0;
    }
    const model = createModel({ baseURL, apiKey, model: process.env.SE_MODEL });
    if (!(await scene5(model))) return 1;
    console.log("✅ 示例 11 通过（MCP stdio/HTTP 接入 + 技能加载 + 技能×MCP 真机组合）");
    return 0;
  } finally {
    await rm(SKILLS_DIR, { recursive: true, force: true });
  }
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 11 失败:", e);
  process.exit(1);
});
