/**
 * 示例 19：前端可观测——Team / Org / Super-agent 执行过程的"全过程同步"到前端
 *
 * 结论先行：三个组合层的执行过程都可以零改造同步到前端——
 *  - 每层的执行过程本身就是一条完整事件流（team.events / org.events / sa.events）：
 *    内核 run 事件（逐 token 流式 delta、工具、终态）+ 层边界事件（team_turn_completed /
 *    org_delegation_completed / super_*）同流混排；成员/下属/Worker 的子 run 事件携带
 *    parentRunId 天然成树——前端拿到什么就展示什么，框架不需要新增任何"可观测面"；
 *  - 本示例只补"最后一公里"：零依赖 SSE 桥（node:http）+ 单页可视化（原生 JS，
 *    EventSource 消费事件流）。三个面板：Team 会议转写（逐轮发言 + 打字机流式）、
 *    Org 组织委派树（点名 → 汇报 → 汇总）、Super-agent 值班看板（触发 → 两级过滤 →
 *    工单状态机 → 汇报 / Mandate 复活）；底部全局事件树按 parentRunId 展示父子嵌套。
 *  - 离线模式（默认）用剧本假模型确定性回放（逐块流式），断言全过程可被事件还原；
 *    配置 SE_* 环境变量即真机模式（同一套前端，同一套事件流）。
 *
 * 运行：
 *   npm run demo:19            # 离线：跑三个场景 + 断言（事件还原执行过程）+ 退出
 *   npm run demo:19 -- serve   # 常驻：浏览器打开 http://localhost:4619，按钮可重放
 */
import { createServer } from "node:http";
import {
  createTeam,
  createOrg,
  createSuperAgent,
  SEAgent,
  BufferMemory,
  silentLogger,
  SECustomEvent,
  type TeamMember,
  type OrgMember,
} from "../src/index.js";
import { createModel } from "../src/protocol/chat-provider.js";
import type { LLMRequest, LLMResponse, Model } from "../src/core/types/llm.js";
import type { SEEvent } from "../src/core/types/events.js";
import { createMemoryMiddleware } from "../src/middleware/memory-middleware.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REAL = !!process.env.SE_BASE_URL;

// ---------- 离线件：分块流式的剧本假模型（前端打字机效果的数据源） ----------

function streamingFake(name: string, replies: string[], seen: { requests: LLMRequest[] }): Model {
  let i = 0;
  return {
    name,
    supportsStream: true,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      seen.requests.push({ ...request, messages: [...request.messages] });
      const reply = replies[Math.min(i++, replies.length - 1)];
      return { message: { role: "assistant", content: reply }, finishReason: "stop" };
    },
    async *stream(request: LLMRequest): AsyncGenerator<{ type: "text_delta"; delta: string }> {
      seen.requests.push({ ...request, messages: [...request.messages] });
      const reply = replies[Math.min(i++, replies.length - 1)];
      for (let j = 0; j < reply.length; j += 7) {
        await sleep(30); // 分块 + 微延迟：前端逐 token 渲染
        yield { type: "text_delta", delta: reply.slice(j, j + 7) };
      }
    },
  };
}

function realModel(name: string): Model {
  return createModel({
    baseURL: process.env.SE_BASE_URL!,
    apiKey: process.env.SE_API_KEY!,
    model: process.env.SE_MODEL!,
    name,
  });
}

function memberModel(name: string, replies: string[], seen: { requests: LLMRequest[] }): Model {
  return REAL ? realModel(name) : streamingFake(name, replies, seen);
}

/** SEAgent 成员（真流式，前端能看到逐 token 的子 run delta） */
function agentMember(name: string, role: string, replies: string[], seen: { requests: LLMRequest[] }): TeamMember {
  return {
    name,
    role,
    agent: new SEAgent({ name, systemPrompt: `你是${name}（${role}）。`, model: memberModel(name, replies, seen), logger: silentLogger }),
  };
}

// ---------- 场景 1（离线/真机）：Team——会议转写同步 ----------

async function runTeamScene(broadcast: (layer: string, ev: SEEvent) => void): Promise<void> {
  const s1 = { requests: [] as LLMRequest[] };
  const s2 = { requests: [] as LLMRequest[] };
  const s3 = { requests: [] as LLMRequest[] };
  const members: TeamMember[] = [
    agentMember("产品经理", "需求", ["方案定位：面向中小团队的轻量版，Q3 上线。"], s1),
    agentMember("工程师", "技术", ["评估：架构复用现有内核，工期 6 周。"], s2),
    agentMember("评审员", "评审", ["结论：通过，按此执行。"], s3),
  ];
  const team = createTeam({
    name: "评审会",
    members,
    turnPolicy: { type: "round_robin" },
    stopWhen: (_t, round) => round >= 3,
    maxRounds: 5,
  });
  // 关键一行：执行过程 = 事件流。TeamRun 本身就是 async-iterable 的事件流（与 run 并行
  // 消费，不消费不影响运行），每个 SEEvent 直接推给前端——子 run 的 llm_text_delta
  // 携带 agentName，天然可归属到成员。
  const teamRun = team.run("评估新产品方向");
  const pump = (async () => {
    for await (const ev of teamRun) broadcast("team", ev);
  })().catch(() => {});
  const result = await teamRun;
  await pump;

  // 断言：前端拿到的事件流足以完整还原执行过程（转写、轮次、流式、终态）
  // （真机放宽措辞类断言——7B 级模型输出有随机性；离线剧本保持严格）
  assert(result.status === "completed", `Team 状态 ${result.status}`);
  assert(result.transcript.length === 3, `Team 转写 ${result.transcript.length}`);
  assert(REAL ? (result.output ?? "").length > 0 : (result.output ?? "").includes("结论"), `Team 输出 ${result.output?.slice(0, 40)}`);
  const turns = collected.filter((e) => e.layer === "team" && e.ev instanceof SECustomEvent && e.ev.name === "team_turn_completed");
  assert(turns.length === 3, `Team 轮次事件 ${turns.length}`);
  const deltas = collected.filter((e) => e.layer === "team" && (e.ev as { type?: string }).type === "llm_text_delta");
  assert(deltas.length >= 3, `Team 成员流式 delta ${deltas.length}`);
  console.log(`✅ 场景 1 Team：${result.transcript.length} 轮转写 + ${deltas.length} 个流式 delta 全部可还原（member delta 带 agentName 归属）`);
}

// ---------- 场景 2（离线/真机）：Org——委派树同步 ----------

async function runOrgScene(broadcast: (layer: string, ev: SEEvent) => void): Promise<void> {
  const sDept1 = { requests: [] as LLMRequest[] };
  const sDept2 = { requests: [] as LLMRequest[] };
  const managerSeen = { requests: [] as LLMRequest[] };
  const reports: OrgMember[] = [
    {
      name: "市场部",
      role: "需求调研",
      agent: new SEAgent({ name: "市场部", systemPrompt: "你是市场部。", model: memberModel("市场部", ["市场规模约 120 亿，竞品定价 199 元/年。"], sDept1), logger: silentLogger }),
    },
    {
      name: "研发部",
      role: "技术评估",
      agent: new SEAgent({ name: "研发部", systemPrompt: "你是研发部。", model: memberModel("研发部", ["技术方案可行，开发成本约 30 万。"], sDept2), logger: silentLogger }),
    },
  ];
  const manager = new SEAgent({
    name: "主管",
    systemPrompt: "你是主管。用 @部门名 点名委派（附一句话任务）；信息足够后输出以「综合结论」开头的最终答复。",
    model: REAL
      ? realModel("主管")
      : streamingFake("主管", [
          "@市场部 调研市场规模与竞品定价",
          "@研发部 评估技术方案与成本",
          "综合结论：市场约 120 亿、技术可行，建议立项。",
        ], managerSeen),
    logger: silentLogger,
  });
  const org = createOrg({ name: "公司", manager, reports, maxDelegations: 3 });
  // 同款一行：OrgRun 本身就是事件流（async-iterable + thenable）——主管与下属子 run
  // （parentRunId 成树）+ org_delegation_completed 边界事件混流出一条流
  const orgRun = org.run("做不做骑行配件产品？");
  const pump = (async () => {
    for await (const ev of orgRun) broadcast("org", ev);
  })().catch(() => {});
  const result = await orgRun;
  await pump;

  assert(result.status === "completed", `Org 状态 ${result.status}`);
  assert(
    REAL ? result.delegations.length >= 1 : result.delegations.map((d) => d.assignee).join(",") === "市场部,研发部",
    `Org 点名 ${result.delegations.map((d) => d.assignee)}`,
  );
  assert(REAL ? result.delegations.every((d) => d.report.length > 0) : result.output && result.output.includes("综合结论"), `Org 输出 ${result.output?.slice(0, 40)}`);
  const delegations = collected.filter((e) => e.layer === "org" && e.ev instanceof SECustomEvent && e.ev.name === "org_delegation_completed");
  assert(REAL ? delegations.length >= 1 : delegations.length === 2, `Org 委派事件 ${delegations.length}`);
  // 下属子 run 事件成树：parentRunId === 主管 runId（前端按此嵌套渲染）
  const subDeltas = collected.filter((e) => e.layer === "org" && (e.ev as { type?: string }).type === "llm_text_delta" && (e.ev as { agentName?: string }).agentName !== "主管");
  assert(subDeltas.length > 0 && subDeltas.every((e) => (e.ev as { parentRunId?: string }).parentRunId), `Org 下属事件未成树 ${subDeltas.length}`);
  console.log(`✅ 场景 2 Org：2 次委派 + ${subDeltas.length} 个下属流式 delta（parentRunId 全部成树）+ 汇总答复`);
}

// ---------- 场景 3（离线/真机）：Super-agent——值班看板同步 ----------

async function runSuperScene(broadcast: (layer: string, ev: SEEvent) => void): Promise<void> {
  const workerSeen = { requests: [] as LLMRequest[] };
  const worker = new SEAgent({
    name: "执行",
    systemPrompt: "你是执行工程师。处理交办任务后简要汇报。",
    model: memberModel(
      "执行",
      [
        "已定位：检索服务缓存雪崩，已重启并扩容。",
        "追加修复完成：缓存命中率恢复至 99%。",
      ],
      workerSeen,
    ),
    middleware: [createMemoryMiddleware(new BufferMemory())],
    logger: silentLogger,
  });
  const router = REAL
    ? new SEAgent({ name: "路由", systemPrompt: "你是值班路由，只研判分派不执行。", model: realModel("路由"), logger: silentLogger })
    : decisionRouter(workerSeen);
  const sa = createSuperAgent({
    name: "值班",
    router,
    worker,
    policy: { gate: (t) => t.source !== "ci" }, // CI 噪音源直接滤除（两级过滤的第一级）
  });
  // sa.events：Router/Worker 子 run 事件 + super_* 边界事件同流；close() 后自然收尾
  const pump = (async () => {
    for await (const ev of sa.events) broadcast("super", ev);
  })().catch(() => {});
  // 值班事件流：CI 噪音过滤 → 报障研判派工 → 活动工单线程后续事件订阅直通 → 追加消息复活
  sa.submit({ id: "m0", source: "ci", actor: "ci-bot", text: "夜间构建噪音：路径警告 47 条", threadKey: "ci-build" });
  sa.submit({ id: "m1", source: "gh", actor: "alice", text: "检索服务大量 5xx 报障，用户无法访问", threadKey: "gh-99" });
  for (let i = 0; i < 1000 && sa.tickets().every((k) => k.status !== "running"); i++) await sleep(10);
  sa.submit({ id: "m2", source: "gh", actor: "bot-deploy", text: "重新部署完成 v1.2.3", threadKey: "gh-99" }); // 订阅直通（不经 Router）
  await sa.waitIdle();
  sa.submit({ id: "m3", source: "gh", actor: "alice", text: "追加：缓存命中率仍为 0", threadKey: "gh-99" }); // Mandate 复活
  await sa.waitIdle();
  await sa.close();
  await pump.catch(() => {});

  const tickets = sa.tickets();
  const t1 = tickets.find((k) => k.threadKey === "gh-99")!;
  assert(REAL ? tickets.length >= 1 && (t1?.reports.length ?? 0) >= 1 : tickets.length === 1 && t1.reports.length === 2, `Super 工单/汇报 ${tickets.length}/${t1?.reports.length ?? 0}`);
  assert(REAL ? true : tickets.every((k) => k.status === "ended"), `Super 收场 ${tickets.map((k) => k.status)}`);
  const dispositions = collected
    .filter((e) => e.layer === "super" && e.ev instanceof SECustomEvent && e.ev.name === "super_trigger_received")
    .map((e) => ((e.ev as unknown as { payload: { disposition: string } }).payload.disposition));
  assert(
    REAL
      ? dispositions.includes("eval-queued")
      : dispositions.includes("eval-queued") && dispositions.includes("fanned-out") && dispositions.includes("resumed"),
    `Super 处置 ${dispositions.join(",")}`,
  );
  // 复活轮记忆接续：第二轮请求历史须含首轮汇报（BufferMemory 会话分桶；直通注入进的是
  // 运行中会话的内核 inject，不落请求记录，由处置事件 fanned-out 佐证直通路径已触发）
  if (!REAL) {
    assert(workerSeen.requests.some((r) => r.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("已定位"))), "Super 复活轮未接续首轮记忆");
  }
  console.log(`✅ 场景 3 Super-agent：处置序列 [${dispositions.join(", ")}]、工单两轮汇报全收场、复活续跑（Worker 流式可见）`);
}

/** 剧本研判 Router（离线确定性；真机模式走真实模型 + 结构化研判） */
function decisionRouter(seen: { requests: LLMRequest[] }): SEAgent {
  const script = [
    { decision: "accept", task: "修复检索服务 5xx 报障" },
    { decision: "accept", task: "追加修复缓存命中率问题" },
  ];
  let i = 0;
  const model: Model = {
    name: "fake-router",
    supportsStream: false,
    async complete(request: LLMRequest): Promise<LLMResponse> {
      seen.requests.push({ ...request, messages: [...request.messages] });
      const d = script[Math.min(i++, script.length - 1)];
      return {
        message: {
          role: "assistant",
          content: null,
          toolCalls: [{ id: `d-${i}`, name: "generate_structured_response", arguments: JSON.stringify(d) }],
        },
        finishReason: "tool_calls",
      };
    },
    async *stream(): AsyncGenerator<never> {},
  };
  return new SEAgent({ name: "路由", systemPrompt: "你是值班路由。", model, logger: silentLogger });
}

// ---------- SSE 桥：事件流 → text/event-stream（零依赖 node:http） ----------

interface CollectedEvent {
  layer: string;
  ev: SEEvent;
}

const collected: CollectedEvent[] = [];
const clients = new Set<import("node:http").ServerResponse>();

function broadcast(layer: string, ev: SEEvent): void {
  collected.push({ layer, ev });
  const line = `data: ${JSON.stringify({ layer, ev })}\n\n`;
  for (const res of clients) res.write(line);
}

function sseHandler(res: import("node:http").ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(": connected\n\n");
  clients.add(res);
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15000);
  res.on("close", () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
}

// ---------- 入口：离线模式跑场景 + 断言退出；serve 模式常驻供浏览器打开 ----------

async function main(): Promise<void> {
  const serve = process.argv.includes("serve");
  if (!serve) {
    await withRetry("Team", () => runTeamScene(broadcast));
    await withRetry("Org", () => runOrgScene(broadcast));
    await withRetry("Super-agent", () => runSuperScene(broadcast));
    console.log("✅ 示例 19 通过（前端可观测：事件流即前端数据面，SSE 桥 + 单页可视化；npm run demo:19 -- serve 打开 http://localhost:4619）");
    return;
  }

  const port = Number(process.env.OBS_PORT ?? 4619);
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
      return;
    }
    if (url === "/sse") {
      sseHandler(res);
      // 首个客户端连上即自动回放一轮三个场景（之后可用按钮重放）
      if (!autoRan) {
        autoRan = true;
        void replayAll();
      }
      return;
    }
    const layer = url.match(/^\/run\/(team|org|super)$/)?.[1];
    if (layer && req.method === "POST") {
      void replayOne(layer);
      res.writeHead(202);
      res.end("accepted");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  server.listen(port, () => {
    console.log(`前端可观测演示已启动：http://localhost:${port}（Ctrl-C 退出）`);
    console.log("（离线剧本模式；配置 SE_* 环境变量后重启即真机模式，同一套前端与事件流）");
  });
}

let busy = false;
let autoRan = false;

/** 示例统一约定：真机端点输出有随机性，场景级 3 次重试（离线确定性也走同一包装，幂等无副作用） */
async function withRetry(name: string, fn: () => Promise<void>): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await fn();
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      console.log(`（${name} 第 ${attempt} 次失败，重试：${String((e as Error).message ?? e).slice(0, 120)}）`);
    }
  }
}

async function replayOne(layer: string): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    if (layer === "team") await withRetry("Team", () => runTeamScene(broadcast));
    else if (layer === "org") await withRetry("Org", () => runOrgScene(broadcast));
    else if (layer === "super") await withRetry("Super-agent", () => runSuperScene(broadcast));
  } catch (e) {
    console.error(`场景 ${layer} 失败：`, e);
  } finally {
    busy = false;
  }
}

async function replayAll(): Promise<void> {
  for (const layer of ["team", "org", "super"]) {
    await replayOne(layer);
    await sleep(300);
  }
}

// ---------- 单页前端（原生 JS + EventSource；无构建、无依赖） ----------

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<title>se-agent · 组合层执行过程可视化</title>
<style>
  :root { color-scheme: dark; --bg:#0f1115; --card:#171a21; --line:#262b36; --txt:#e8eaf0; --dim:#9aa3b5;
    --green:#4ade80; --blue:#60a5fa; --amber:#fbbf24; --gray:#6b7280; --violet:#a78bfa; }
  * { box-sizing: border-box; margin: 0; }
  body { background: var(--bg); color: var(--txt); font: 14px/1.6 "PingFang SC","Microsoft YaHei",sans-serif; padding: 18px; }
  header { display: flex; align-items: center; gap: 14px; margin-bottom: 14px; }
  h1 { font-size: 17px; font-weight: 600; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--gray); }
  .dot.on { background: var(--green); box-shadow: 0 0 8px var(--green); }
  button { background: var(--card); border: 1px solid var(--line); color: var(--txt); border-radius: 8px;
    padding: 6px 14px; cursor: pointer; font-size: 13px; }
  button:hover { border-color: var(--blue); }
  .grid { display: grid; grid-template-columns: 1fr 1fr 1.2fr; gap: 12px; }
  .panel { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px; min-height: 340px; }
  .panel h2 { font-size: 13px; color: var(--dim); font-weight: 600; margin-bottom: 10px; letter-spacing: .04em; }
  .turn { border-left: 3px solid var(--blue); padding: 6px 10px; margin: 8px 0; background: #1d2230; border-radius: 0 8px 8px 0; }
  .turn.b { border-color: var(--violet); } .turn.c { border-color: var(--amber); }
  .who { font-size: 12px; color: var(--dim); } .who b { color: var(--txt); }
  .dcard { border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; margin: 8px 0; background: #1d2230; }
  .chip { display: inline-block; font-size: 11px; padding: 1px 8px; border-radius: 99px; margin-right: 6px; }
  .chip.accept { background: #14532d; color: var(--green); } .chip.filtered { background: #374151; color: var(--gray); }
  .chip.inject { background: #1e3a5f; color: var(--blue); } .chip.resumed { background: #4c1d95; color: var(--violet); }
  .chip.eval-queued { background: #713f12; color: var(--amber); }
  .chip.open { background: #1e3a5f; color: var(--blue); } .chip.running { background: #713f12; color: var(--amber); }
  .chip.ready { background: #14532d; color: var(--green); } .chip.ended { background: #374151; color: var(--dim); }
  .revive { color: var(--violet); font-size: 11px; }
  .typing { color: var(--blue); font-size: 12px; min-height: 16px; }
  .tree { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px; margin-top: 12px; max-height: 300px; overflow-y: auto; }
  .node { padding: 1px 0 1px 18px; border-left: 1px dashed var(--line); margin-left: 4px; font-size: 12.5px; }
  .node.root { border: none; margin: 0; padding-left: 0; }
  .tag { color: var(--dim); font-size: 11px; margin-right: 6px; }
  .ok { color: var(--green); } .stream { color: var(--blue); }
  .empty { color: var(--gray); font-size: 12px; padding: 20px 0; text-align: center; }
</style></head><body>
<header>
  <h1>se-agent · 组合层执行过程可视化</h1>
  <div class="dot" id="dot"></div><span id="conn" style="color:var(--dim);font-size:12px">未连接</span>
  <span style="flex:1"></span>
  <button onclick="run('team')">重放 Team</button><button onclick="run('org')">重放 Org</button><button onclick="run('super')">重放 Super-agent</button>
</header>
<div class="grid">
  <div class="panel"><h2>TEAM · 会议转写（逐轮流式）</h2><div id="team"><div class="empty">等待事件流…</div></div><div class="typing" id="team-live"></div></div>
  <div class="panel"><h2>ORG · 组织委派树</h2><div id="org"><div class="empty">等待事件流…</div></div><div class="typing" id="org-live"></div></div>
  <div class="panel"><h2>SUPER-AGENT · 值班看板</h2><div id="super"><div class="empty">等待事件流…</div></div><div class="typing" id="super-live"></div></div>
</div>
<div class="tree"><h2 style="font-size:13px;color:var(--dim);margin-bottom:8px">全局事件树（parentRunId 嵌套 + 逐 token 流式）</h2><div id="tree"></div></div>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;" }[c]));
const es = new EventSource("/sse");
es.onopen = () => { $("dot").classList.add("on"); $("conn").textContent = "已连接（首个连接自动回放一轮）"; };
es.onerror = () => { $("dot").classList.remove("on"); $("conn").textContent = "连接断开，重连中…"; };

const live = { team: "", org: "", super: "" };
const runs = new Map(); // runId -> {agent, parent, text, output, layer}
const tickets = new Map(); // ticketId -> {status, reports, threadKey, revived}

function panel(id, html) { $(id).innerHTML = html || $(id).innerHTML; }
function addTeam(t) {
  const cls = t.speaker.includes("工程师") ? "b" : t.speaker.includes("评审员") ? "c" : "";
  panel("team", ($("team").querySelector(".empty") ? "" : $("team").innerHTML) +
    '<div class="turn '+cls+'"><div class="who"><b>第 '+t.round+' 轮 · '+esc(t.speaker)+'</b>（'+esc(t.role)+'）</div>'+esc(t.content)+'</div>');
}
function addOrgCard(d) {
  panel("org", ($("org").querySelector(".empty") ? "" : $("org").innerHTML) +
    '<div class="dcard"><span class="chip accept">委派 第'+d.round+'轮</span><b>'+esc(d.assignee)+'</b><div class="who">任务：'+esc(d.task)+'</div><div>汇报：'+esc(d.report)+'</div></div>');
}
function addOrgSummary(text) {
  panel("org", $("org").innerHTML + '<div class="dcard" style="border-color:var(--green)"><span class="chip accept">汇总</span>'+esc(text)+'</div>');
}
function ticketCard(t) {
  const tk = tickets.get(t.ticketId) ?? { status:"open", reports:[], threadKey:t.threadKey, revived:false };
  const rep = tk.reports.map((r) => '<div style="font-size:12px;color:var(--dim)">▸ '+esc(r.summary ?? r.result ?? JSON.stringify(r).slice(0,120))+'</div>').join("");
  const chip = '<span class="chip '+tk.status+'">'+tk.status+'</span>' + (tk.revived ? '<span class="revive">⟲ Mandate 复活</span>' : "");
  return '<div class="dcard" id="tk-'+esc(t.ticketId)+'"><b>工单 '+esc(t.ticketId)+'</b> '+chip+'<div class="who">线程 '+esc(t.threadKey)+' · 任务：'+esc(t.task ?? "")+'</div>'+rep+'</div>';
}
function refreshSuper() {
  panel("super", [...tickets.values()].length ? [...tickets.entries()].map(([id, tk]) =>
    '<div class="dcard"><span class="chip '+tk.status+'">'+tk.status+'</span><b>工单 '+id+'</b>'+(tk.revived?'<span class="revive"> ⟲ Mandate 复活</span>':"")+
    '<div class="who">线程 '+esc(tk.threadKey)+'</div>'+tk.reports.map((r)=>'<div style="font-size:12.5px">▸ '+esc(r)+'</div>').join("")+'</div>').join("")
    : '<div class="empty">等待事件流…</div>');
}
function renderTree() {
  const byId = [...runs.entries()];
  const roots = byId.filter(([,n]) => !n.parent);
  const html = roots.map(([id]) => nodeHtml(id)).join("") || '<div class="empty">等待事件流…</div>';
  $("tree").innerHTML = html;
  function nodeHtml(id) {
    const n = runs.get(id);
    const kids = byId.filter(([,k]) => k.parent === id);
    const stream = n.text ? '<span class="stream">'+esc(n.text.slice(-160))+'</span>' : "";
    const out = n.output ? ' <span class="ok">✔</span> <span style="color:var(--dim)">'+esc(n.output.slice(0,120))+'</span>' : "";
    return '<div class="node '+(n.parent?"":"root")+'"><span class="tag">'+esc(n.agent)+'</span>'+stream+out+
      (kids.length ? kids.map(([cid]) => nodeHtml(cid)).join("") : "")+'</div>';
  }
}
es.onmessage = (m) => {
  if (!m.data || m.data[0] !== "{") return;
  let msg; try { msg = JSON.parse(m.data); } catch { return; }
  const { layer, ev } = msg;
  if (!ev) return;
  // 全局事件树
  if (ev.type === "run_started") { runs.set(ev.runId, { agent: ev.agentName, parent: ev.parentRunId, text: "", layer }); renderTree(); }
  else if (ev.type === "llm_text_delta") {
    const n = runs.get(ev.runId); if (n) { n.text += ev.delta; renderTree(); }
    const key = layer; if (ev.agentName !== "路由") { live[key] = (live[key] || "") + ev.delta;
      $("team-live").textContent = layer==="team" ? live.team.slice(-160) : "";
      $("org-live").textContent = layer==="org" ? live.org.slice(-160) : "";
      $("super-live").textContent = layer==="super" ? live.super.slice(-160) : ""; }
  }
  else if (ev.type === "run_completed") { const n = runs.get(ev.runId); if (n) { n.output = ev.output; } renderTree(); }
  else if (ev.type === "custom") {
    const p = ev.payload ?? {};
    if (ev.name === "team_turn_completed") { addTeam(p); $("team-live").textContent = ""; live.team=""; }
    if (ev.name === "org_delegation_completed") { addOrgCard(p); }
    if (ev.name === "super_trigger_received") { /* 处置徽章进树即可 */ }
    if (ev.name === "super_ticket_created") { tickets.set(p.ticket?.id ?? p.id, { status:"open", reports:[], threadKey:p.ticket?.threadKey ?? p.threadKey ?? "", revived:false }); refreshSuper(); }
    if (ev.name === "super_worker_started") {
      const id = p.ticketId; const tk = tickets.get(id);
      if (tk) { if (tk.status === "ended") tk.revived = true; tk.status = "running"; refreshSuper(); }
    }
    if (ev.name === "super_worker_report") {
      const tk = tickets.get(p.ticketId); if (tk) { tk.reports.push(p.report?.summary ?? p.report?.result ?? JSON.stringify(p.report).slice(0,120)); tk.status = "ready"; refreshSuper(); }
    }
    if (ev.name === "super_ticket_ended") {
      const tk = tickets.get(p.ticket?.id ?? p.id); if (tk) { tk.status = "ended"; refreshSuper(); }
    }
    renderTree();
  }
};
function run(layer) { fetch("/run/" + layer, { method: "POST" }); }
</script></body></html>`;

await main();
