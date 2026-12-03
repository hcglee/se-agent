/**
 * 第二种编排策略：Plan-and-Execute——先规划后执行，适合多步骤任务（Step4）。
 *
 * 阶段机存在 state.data（全部 JSON-safe，随 PersistedRun 落盘，挂起恢复/跨进程恢复后
 * 从断点继续）：
 *   phase: "plan" → "execute" → "report"
 *   plan: string[]      规划出的步骤列表
 *   stepIndex: number   当前执行到第几步（0 起）
 *   results: string[]   每步的执行结果总结
 *
 * 规划阶段不带 tools（模型专注拆解，只输出 {"steps": [...]} JSON）；执行/汇报阶段带
 * 全部工具——每个步骤就是一次小型 ReAct 循环（可多轮工具调用），文字回复即该步结果。
 * 解析容忍杂质：提取首个 {...} 解析 steps；失败兜底按行拆步骤（去编号），保证循环永不卡死。
 */
import { textContentOf } from "../../core/types/content.js";
import type { ChatMessage } from "../../core/types/llm.js";
import type { ContentPart } from "../../core/types/content.js";
import type {
  AgentConfig,
  OrchestrationStrategy,
  StepOutcome,
  StrategyContext,
  StrategyDecision,
} from "../../core/types/run.js";

const PLAN_INSTRUCTION =
  "\n\n[工作流程（Plan-and-Execute）] 先把用户任务拆解为有序步骤计划：" +
  '规划阶段只输出一个 JSON（格式：{"steps": ["步骤1", "步骤2"]}），不要输出其他内容；' +
  "随后系统会逐步给出各步骤请你执行（可用工具，完成后用文字总结该步结果）；" +
  "全部步骤完成后综合所有结果给出面向用户的最终答案。";

const REPORT_PROMPT =
  "所有步骤已执行完成。请综合以上各步骤的结果，给出面向用户的最终答案（如无必要不要调用工具）。";

export class PlanExecuteStrategy implements OrchestrationStrategy {
  readonly name = "plan-execute";

  constructor(private config: AgentConfig) {}

  async begin(ctx: StrategyContext, input: string | ContentPart[]): Promise<void> {
    ctx.state.messages = [
      { role: "system", content: this.config.systemPrompt + PLAN_INSTRUCTION },
      { role: "user", content: input },
    ];
    ctx.state.data = { phase: "plan", plan: [], stepIndex: 0, results: [] };
  }

  async buildRequest(ctx: StrategyContext) {
    // 规划阶段不带 tools：模型专注拆解任务
    if (ctx.state.data.phase === "plan") {
      return { messages: ctx.state.messages, temperature: this.config.temperature };
    }
    return {
      messages: ctx.state.messages,
      tools: ctx.tools.schemas(),
      temperature: this.config.temperature,
    };
  }

  async afterStep(ctx: StrategyContext, outcome: StepOutcome): Promise<StrategyDecision> {
    const text = textContentOf(outcome.response.message.content);
    // 模型发了工具调用就先让 Runner 执行完，下一轮再推进阶段
    if (outcome.response.message.toolCalls?.length) return { done: false };
    const data = ctx.state.data;
    switch (data.phase) {
      case "plan": {
        const plan = this.parsePlan(text);
        data.plan = plan;
        data.stepIndex = 0;
        data.results = [];
        data.phase = "execute";
        ctx.state.messages.push({ role: "user", content: this.stepPrompt(plan[0], 0, plan.length) });
        return { done: false };
      }
      case "execute": {
        const plan = Array.isArray(data.plan) ? (data.plan as string[]) : [];
        const results = Array.isArray(data.results) ? (data.results as string[]) : [];
        results.push(text);
        data.results = results;
        const index = Number(data.stepIndex ?? 0) + 1;
        data.stepIndex = index;
        if (index < plan.length) {
          ctx.state.messages.push({
            role: "user",
            content: this.stepPrompt(plan[index], index, plan.length),
          });
          return { done: false };
        }
        data.phase = "report";
        ctx.state.messages.push({ role: "user", content: REPORT_PROMPT });
        return { done: false };
      }
      case "report":
        return { done: true, output: text };
      default:
        // data 损坏兜底：把当前回复直接作为最终输出（fail-open，不让 run 卡死）
        return { done: true, output: text };
    }
  }

  /** 解析规划 JSON（容忍前后缀杂质）；失败兜底按行拆步骤（去编号），永不返回空计划 */
  private parsePlan(text: string): string[] {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1)) as { steps?: unknown };
        const steps = Array.isArray(parsed.steps)
          ? parsed.steps.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : [];
        if (steps.length) return steps;
      } catch {
        // 落到行拆兜底
      }
    }
    const lines = text
      .split("\n")
      .map((l) => l.trim().replace(/^\d+[.、)）:：]\s*/, ""))
      .filter((l) => l.length > 0);
    return lines.length ? lines : [text.trim() || "完成用户任务"];
  }

  private stepPrompt(step: string, index: number, total: number): string {
    return `请执行计划第 ${index + 1}/${total} 步：${step}。可用工具；完成后用文字总结该步骤的结果。`;
  }
}
