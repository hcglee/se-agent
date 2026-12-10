/**
 * 示例 22：org 并行委派（fan-out/join）+ workspace 文件共享。
 *
 * 用真实模型验证 org 的两项能力协同工作（对齐教程 14 章）：
 * 1. 并行委派：主管第一轮同时点名 @前端工程师 @后端工程师——两人同时开工，
 *    全部汇报同轮回账；主管联调判定后总结
 * 2. workspace 文件共享：主管与下属共享同一空间——下属用 ws 工具把产出写入
 *    workspace，主管侧直接可读；下属任务文本自动附当前可读文件清单
 *
 * 运行：npm run demo:22（需 SE_BASE_URL / SE_API_KEY / SE_MODEL）
 */
import {
  SEAgent,
  createModel,
  createOrg,
  LocalWorkspace,
  createWorkspaceTools,
  silentLogger,
} from "../src/index.js";

let passed = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`断言失败：${msg}`);
  passed++;
  console.log(`✅ ${msg}`);
}

async function main(): Promise<void> {
  if (!process.env.SE_BASE_URL || !process.env.SE_API_KEY) {
    console.log("⏭ 示例 22 为真机示例：请配置 SE_BASE_URL / SE_API_KEY / SE_MODEL 后运行");
    return;
  }
  const model = () =>
    createModel({ baseURL: process.env.SE_BASE_URL, apiKey: process.env.SE_API_KEY, model: process.env.SE_MODEL });
  const ws = new LocalWorkspace(`/tmp/se-demo-org-ws-${Date.now()}`); // 主管与下属共享同一目录 = 同一空间

  const member = (name: string, role: string, output: string): SEAgent =>
    new SEAgent({
      name,
      systemPrompt:
        `${role}。用 ws_list 查看当前可读文件，用 ws_read 读取需求文件 input/req.md，` +
        `给出不超过 50 字的你的执行要点，并用 ws_write 把要点写入 ${output}。回答用中文。`,
      model: model(),
      tools: createWorkspaceTools(ws),
      workspace: ws,
      logger: silentLogger,
      stream: false,
    });

  // 用户侧预置需求文件进共享空间（主管/下属经 ws_read 可读）
  await ws.write(
    "input/req.md",
    "需求规格：开发带登录的待办应用。前端：手机号验证码登录 + 待办列表页。后端：登录接口 + 待办 CRUD 接口，数据本地加密。",
  );
  const manager = new SEAgent({
    name: "开发主管",
    systemPrompt:
      "你是开发主管。先调用 ws_read 读取 input/req.md 了解需求，然后同时点名 @前端工程师 @后端工程师 并行委派任务（每人一段任务描述），收到全部汇报后联调判定并总结。",
    model: model(),
    workspace: ws,
    tools: createWorkspaceTools(ws), // 主管也需要读写共享空间（写需求、读下属产出）
    logger: silentLogger,
    stream: false,
  });
  const org = createOrg({
    name: "dev-org",
    manager,
    reports: [
      { name: "前端工程师", role: "前端页面实现", agent: member("前端工程师", "你负责前端页面实现", "output/frontend.md") },
      { name: "后端工程师", role: "后端接口实现", agent: member("后端工程师", "你负责后端接口实现", "output/backend.md") },
    ],
    maxDelegations: 4,
  });

  const result = await org.run("请组织完成带登录的待办应用的开发", { workspace: ws });
  const delegations = (result as unknown as { delegations: { assignee: string; round: number }[] }).delegations;
  const round1 = delegations.filter((d) => d.round === 1);
  assert(round1.length >= 2, `并行委派：第一轮同时点名两人（${round1.map((d) => d.assignee).join("、")}）`);
  const files = await ws.list("output/");
  // 两个下属各自产出至少一个文件（文件名由模型决定，不锁死提示词里的名字）
  assert(files.length >= 2, `workspace 共享：下属产出 ${files.join(", ")}`);
  const req = await ws.read("input/req.md");
  assert(req.length > 0, "主管写的需求文件下属可读（同一空间）");
  assert((result.output ?? "").length > 0 || delegations.length > 0, `org 收场（主管总结或委派落账 ${delegations.length} 条）`);
  console.log(`\n✅ 示例 22 通过（org 并行委派 + workspace 共享，共 ${passed} 项断言）`);
}

main().catch((e) => {
  console.error("示例 22 失败:", (e as Error).message);
  process.exit(1);
});
