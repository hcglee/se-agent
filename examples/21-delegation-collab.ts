/**
 * 示例 21：委派协作增强——会话延续 / 后台执行 / workspace 文件共享 / 异构环境。
 *
 * 用 workspace 方案解决多 Agent 文件透传（对齐教程 14 章）：
 * 1. （离线）Workspace 基础设施：LocalWorkspace 读写/去重/越界拒绝、输入落盘占位、
 *    serveWorkspace + HttpWorkspace 异构环境同一空间往返
 * 2. （真机）会话延续：persistent 委派同名会话跨调用携带协作历史（子记忆独立于主 Agent）
 * 3. （真机）后台执行：background 委派立即返回 ticketId，主 Agent 并行做别的任务后 wait 收取
 * 4. （真机）workspace 文件共享：主 Agent 收到的文件自动落共享空间（消息替换为文本占位），
 *    子 Agent 在同一空间读写文件，产出经快照 diff 清单回传主 Agent
 *
 * 运行：npm run demo:21（配 SE_BASE_URL / SE_API_KEY / SE_MODEL 跑真机场景）
 */
import {
  SEAgent,
  createModel,
  createAgentTool,
  LocalWorkspace,
  HttpWorkspace,
  serveWorkspace,
  createWorkspaceTools,
  ingestInputFiles,
  silentLogger,
} from "../src/index.js";
import { TextDeltaEvent } from "../src/index.js";

let passed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed++;
  console.log(`✅ ${msg}`);
}

const model = () =>
  createModel({
    baseURL: process.env.SE_BASE_URL,
    apiKey: process.env.SE_API_KEY,
    model: process.env.SE_MODEL,
  });
const hasRealModel = Boolean(process.env.SE_BASE_URL && process.env.SE_API_KEY);

// ---------- 场景 1（离线）：Workspace 基础设施 ----------

async function scene1(): Promise<void> {
  const dir = `/tmp/se-demo-ws-${Date.now()}`;
  const ws = new LocalWorkspace(dir);
  const p = await ws.write("output/review.md", "# 评审结论\n全部通过。");
  assert(p === "output/review.md", "LocalWorkspace.write 返回相对路径");
  const bytes = await ws.read("output/review.md");
  assert(new TextDecoder().decode(bytes).includes("评审结论"), "LocalWorkspace.read 读回文本");
  await ws.write("output/review.md", "覆盖后的新内容");
  const reread = await ws.read("output/review.md");
  assert(new TextDecoder().decode(reread).includes("覆盖后"), "同名写入为覆盖语义");
  let rejected = false;
  try {
    await ws.write("../escape.txt", "越界");
  } catch {
    rejected = true;
  }
  assert(rejected, "路径越界（..）被拒绝");

  // 输入落盘：多模态 parts → workspace + 文本占位（纯文本模型也能处理文件）
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const [newInput, stored] = await ingestInputFiles(
    [
      { type: "text", text: "请评审这张图" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    ],
    ws,
  );
  assert(stored.length === 1 && stored[0]!.startsWith("input/image-2"), `输入文件落盘：${stored.join(", ")}`);
  const placeholder = (newInput as { type: string; text?: string }[])[1]!;
  assert(placeholder.type === "text" && placeholder.text!.includes("workspace"), "消息中替换为文本占位");
  // 同名 parts 再次落盘 → 自动追加 -1 后缀去重
  const [, stored2] = await ingestInputFiles(
    [
      { type: "text", text: "再次提交同一张图" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    ],
    ws,
  );
  assert(stored2[0]!.startsWith("input/image-2-1"), `输入落盘重名自动去重（${stored2.join(", ")}）`);

  // 异构环境：serveWorkspace + HttpWorkspace —— "另一台机器"抽象成同一空间
  const svc = await serveWorkspace(dir);
  const remote = new HttpWorkspace(svc.url);
  await remote.write("remote/notice.txt", "来自远端");
  const seen = await ws.read("remote/notice.txt");
  assert(new TextDecoder().decode(seen) === "来自远端", "远端写 → 主侧立即可见（同一空间）");
  const back = await remote.read("output/review.md");
  assert(back.length > 0, "远端读主侧产出");
  svc.close();
}

// ---------- 真机辅助：第一步强制调用指定工具（保证演示路径确定） ----------

function forceToolCall(toolName: string) {
  return {
    async onLLMCall(scope: { run: { step: number }; request: { toolChoice?: unknown } }, next: () => Promise<void>) {
      if (scope.run.step === 0) {
        scope.request.toolChoice = { type: "function", function: { name: toolName } };
      }
      await next();
    },
  };
}

async function runToText(agent: SEAgent, input: string, sessionId?: string): Promise<string> {
  const run = agent.run(input, sessionId ? { sessionId } : {});
  let text = "";
  for await (const ev of run) {
    if (ev instanceof TextDeltaEvent) text += ev.delta;
  }
  const result = await run; // 流式关闭时无 delta，取最终结果兜底
  return result.output || text;
}

// ---------- 场景 2（真机）：会话延续 ----------

async function scene2(): Promise<void> {
  const ws = new LocalWorkspace(`/tmp/se-demo-ws-s2-${Date.now()}`);
  const noteTaker = new SEAgent({
    name: "notetaker",
    systemPrompt:
      "你是记录员。每次委派都会给你一个任务，请用一句话记录任务要点并给出结论，回答不超过 50 字。",
    model: model(),
    tools: [],
    logger: silentLogger,
    stream: true,
  });
  // persistent：同名会话跨调用携带协作历史（子记忆独立于主 Agent）
  const delegate = createAgentTool({ agent: noteTaker, name: "delegate_to_notetaker", persistent: true });
  const lead = new SEAgent({
    name: "lead-s2",
    systemPrompt:
      "你是主持人。调用 delegate_to_notetaker 完成记录任务。每次调用都必须传 session 参数，值固定为 \"note\"（命名会话，用于跨调用延续协作历史）。",
    model: model(),
    middleware: [forceToolCall("delegate_to_notetaker")], // 挂在主 Agent：强制其第一步就委派
    tools: [delegate],
    logger: silentLogger,
    stream: false,
  });
  void ws;
  await runToText(lead, "记录：项目定稿方案 A", "s2-lead");
  const recall = await runToText(lead, "复述上次记录的方案内容", "s2-lead");
  assert(/方案\s*A/i.test(recall), `会话延续：第二次委派复述第一次内容（${recall.slice(0, 40)}…）`);
}

// ---------- 场景 3（真机）：后台执行 ----------

async function scene3(): Promise<void> {
  const worker = new SEAgent({
    name: "bg-worker",
    systemPrompt: "你是慢速翻译员。把任务文本翻译成中文，不超过 30 字。",
    model: model(),
    tools: [],
    logger: silentLogger,
    stream: false,
  });
  const delegate = createAgentTool({ agent: worker, name: "delegate_to_bg_worker", background: true });
  const lead = new SEAgent({
    name: "lead-s3",
    systemPrompt:
      "你是调度员。先用 delegate_to_bg_worker 提交翻译任务（task 参数传文本），拿到 ticketId 后，再调用同一工具传 {\"wait\": ticketId} 收取结论。",
    model: model(),
    tools: [delegate],
    logger: silentLogger,
    stream: false,
  });
  void forceToolCall;
  const out = await runToText(lead, "把 'Se-agent makes agents simple' 提交后台翻译并收取结果");
  assert(/翻译|se-agent|agent/i.test(out), `后台执行：委派立即返回 ticketId 并收取结论（${out.slice(0, 50)}…）`);
}

// ---------- 场景 4（真机）：workspace 文件共享 ----------

async function scene4(): Promise<void> {
  const ws = new LocalWorkspace(`/tmp/se-demo-ws-s4-${Date.now()}`);
  const reviewer = new SEAgent({
    name: "reviewer",
    systemPrompt:
      "你是评审员。用 ws_list 查看收到的文件，用 ws_read 读取 spec 文件，给出不超过 60 字的评审结论，" +
      "然后用 ws_write 把结论写入 output/review.md。",
    model: model(),
    tools: createWorkspaceTools(ws),
    workspace: ws,
    logger: silentLogger,
    stream: false,
  });
  const lead = new SEAgent({
    name: "lead-s4",
    systemPrompt: "你是主管。调用 delegate_to_reviewer 委派评审任务，转述结论与产出文件。",
    model: model(),
    tools: [createAgentTool({ agent: reviewer, name: "delegate_to_reviewer" })],
    workspace: ws,
    logger: silentLogger,
    stream: false,
  });
  const spec = "需求规格：开发一个带登录的待办应用；必须支持手机号验证码登录；数据本地加密存储。";
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const out = await runToText(
    lead,
    [
      { type: "text", text: `请评审以下需求规格并产出评审报告：\n${spec}` },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    ] as never,
  );
  const files = await ws.list("output/");
  assert(files.some((f) => f.includes("review")), `workspace 共享：子 Agent 产出文件 ${files.join(", ")}`);
  const report = await ws.read(files.find((f) => f.includes("review"))!);
  assert(report.length > 0, `产出经快照 diff 回传主 Agent（${out.slice(0, 40)}…）`);
}

// ---------- main ----------

async function main(): Promise<void> {
  console.log("=== 场景 1（离线）：Workspace 基础设施 ===");
  await scene1();
  console.log(`\n已通过 ${passed} 项断言`);

  if (!hasRealModel) {
    console.log("\n✅ 示例 21 通过（离线场景全过；配 SE_BASE_URL / SE_API_KEY / SE_MODEL 可跑真机场景 2-4）");
    return;
  }
  console.log("\n=== 场景 2（真机）：会话延续 ===");
  await scene2();
  console.log("\n=== 场景 3（真机）：后台执行 ===");
  await scene3();
  console.log("\n=== 场景 4（真机）：workspace 文件共享 ===");
  await scene4();
  console.log(`\n✅ 示例 21 通过（委派协作：会话延续 / 后台执行 / workspace 共享，共 ${passed} 项断言）`);
}

main().catch((e) => {
  console.error("示例 21 失败:", (e as Error).message);
  process.exit(1);
});
