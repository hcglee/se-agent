/**
 * 示例 08：会话持久化与跨进程恢复（SessionStore + JsonFileStore）。
 *
 * B 路线挂起（persist: true）的快照默认暂存在 Agent 实例内存里，进程重启即失。
 * 给 Agent 配置 store（本例 JsonFileStore：原子写 + patch 合并）后，挂起状态
 * （messages / data / step / pending）随 persist() 落盘——进程"重启"后 resumeRun
 * 从 store 取该会话最新的 paused 记录重建快照，恢复重放拿到外部数据。
 *
 * 本例用"全新 Agent 实例"模拟进程重启：内存快照为空，resumeRun 只能走 store 路线。
 *
 * 断言：
 * 1. run 以 paused 结束，且挂起状态确实落盘（status=paused、pending 批次与挂起点 id 一致）；
 * 2. "重启"后的新 Agent 实例能从 store 恢复重放，最终答案含审批结果（"通过"）；
 * 3. 恢复完成后 store 中不再有 paused 记录，新 completed 记录带 resumedFrom 溯源。
 *
 * 前置：
 *   SE_BASE_URL=https://api.siliconflow.cn/v1 \
 *   SE_API_KEY=sk-.. \
 *   SE_MODEL=Qwen/Qwen2.5-7B-Instruct \
 *   npm run demo:08
 */
import { rm } from "node:fs/promises";
import { z } from "zod";
import { createModel } from "../src/protocol/chat-provider.js";
import { silentLogger } from "../src/observability/logger.js";
import { createTool } from "../src/tools/zod-tool.js";
import { SEAgent } from "../src/runtime/agent.js";
import { JsonFileStore } from "../src/persistence/json-file-store.js";
import { ExternalInputRequiredEvent, RunResumedEvent } from "../src/core/types/events.js";
import type { AgentRunResult } from "../src/core/types/run.js";
import type { PendingApproval, PersistedRun } from "../src/core/types/storage.js";

const STORE_DIR = ".se-sessions-demo08";

function buildAgent(
  model: ReturnType<typeof createModel>,
  store: JsonFileStore,
): SEAgent {
  const approval = createTool({
    name: "request_approval",
    description: "提交订单审批，等待审批结果后返回（审批人可能长时间不在线）",
    schema: z.object({ orderId: z.string().describe("订单号") }),
    async execute({ orderId }, ctx) {
      ctx.run.emit("approval_required", { orderId }); // 恢复重放时会再发一次（需幂等）
      // B 路线持久化挂起：工具执行栈在此终结，run 结束于 paused；
      // 恢复重放时本调用从头执行，suspend 直接返回恢复数据
      const d = (await ctx.suspend({ orderId }, { persist: true })) as { approved: boolean };
      return d?.approved ? `订单 ${orderId} 审批通过` : `订单 ${orderId} 被拒绝`;
    },
  });
  return new SEAgent({
    name: "persist-across-process",
    systemPrompt: "订单必须先用 request_approval 工具提交审批，拿到审批结果后告诉用户。回答用中文。",
    model,
    tools: [approval],
    store, // 关键：挂起状态随 persist() 落盘，跨进程可恢复
    logger: silentLogger,
  });
}

async function main(): Promise<number> {
  const model = createModel({
    baseURL: process.env.SE_BASE_URL,
    apiKey: process.env.SE_API_KEY,
    model: process.env.SE_MODEL,
  });
  const store = new JsonFileStore(STORE_DIR);
  const sessionId = "cross-process-demo";

  try {
    // ---------- 阶段 1：发起审批 → 挂起 → paused（状态落盘） ----------
    const agent1 = buildAgent(model, store);
    let suspendId = "";
    let r1: AgentRunResult | undefined;
    for (let attempt = 1; attempt <= 3 && !suspendId; attempt++) {
      const run = agent1.run("帮我把订单 C300 提交审批", { sessionId });
      for await (const ev of run) {
        if (ev instanceof ExternalInputRequiredEvent && ev.persist) suspendId = ev.id;
      }
      r1 = await run;
      console.log(`阶段 1 第 ${attempt} 次尝试：${r1.status}`);
      if (r1.status === "paused" && suspendId) break;
    }
    if (r1?.status !== "paused" || !suspendId) {
      console.error("❌ 断言失败：run 未以 paused 结束", r1?.status);
      return 1;
    }

    // 断言 1：挂起状态已落盘（status=paused 且 pending 批次与挂起点 id 一致）
    const persisted1 = await store.load(sessionId);
    const pausedRecord = Object.values(persisted1?.runs ?? {}).find(
      (r): r is PersistedRun & { pending: PendingApproval } =>
        r.status === "paused" && Boolean(r.pending?.calls?.length),
    );
    if (!pausedRecord || pausedRecord.pending.calls[0].id !== suspendId) {
      console.error("❌ 断言失败：挂起批次未落盘或与挂起点 id 不一致");
      return 1;
    }
    const oldRunId = pausedRecord.runId;
    console.log(
      `✅ 挂起状态已落盘（${STORE_DIR}/ 下，runId ${oldRunId.slice(0, 8)}…，pending 1 个调用）`,
    );

    // ---------- 阶段 2："进程重启"——全新 Agent 实例（内存快照为空），从 store 恢复 ----------
    const agent2 = buildAgent(model, store);
    const run2 = agent2.resumeRun(sessionId, { [suspendId]: { approved: true } });
    let sawResumed = false;
    for await (const ev of run2) {
      if (ev instanceof RunResumedEvent) sawResumed = true;
    }
    const r2 = await run2;
    console.log(`阶段 2 恢复后输出: ${r2.output}`);
    if (!sawResumed) {
      console.error("❌ 断言失败：未观察到 run_resumed 事件");
      return 1;
    }
    if (r2.status !== "completed" || !(r2.output ?? "").includes("通过")) {
      console.error("❌ 断言失败：跨进程恢复重放未拿到审批结果", r2.status, r2.error?.message);
      return 1;
    }
    console.log("✅ 跨进程恢复重放成功（新 Agent 实例从 store 重建快照，拿到审批数据）");

    // 断言 2：旧挂起记录被消费删除，新 completed 记录带 resumedFrom 溯源
    const persisted2 = await store.load(sessionId);
    const stillPaused = Object.values(persisted2?.runs ?? {}).some((r) => r.status === "paused");
    const newRecord = persisted2?.runs[r2.runId];
    if (stillPaused || !newRecord || newRecord.resumedFrom !== oldRunId) {
      console.error("❌ 断言失败：旧挂起记录未消费或 resumedFrom 缺失");
      return 1;
    }
    console.log("✅ 旧挂起记录已消费删除，新 run 以 resumedFrom 留档");
    console.log(`当前存储会话列表: ${JSON.stringify(await store.list())}`);
    console.log("✅ 示例 08 通过（SessionStore 持久化 + 跨进程恢复重放）");
    return 0;
  } finally {
    await rm(STORE_DIR, { recursive: true, force: true });
  }
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error("示例 08 失败:", e);
  process.exit(1);
});
