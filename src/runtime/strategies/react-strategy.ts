/** 默认编排策略：ReAct（Reason → Action(tool_calls) → Observation → 循环）。 */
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

export class ReActStrategy implements OrchestrationStrategy {
  readonly name = "react";

  constructor(private config: AgentConfig) {}

  private renderInstructions(vars?: Record<string, string>): string {
    let text = this.config.systemPrompt;
    for (const [k, v] of Object.entries(vars ?? {})) {
      text = text.split(`{{${k}}}`).join(v);
    }
    return text;
  }

  async begin(ctx: StrategyContext, input: string | ContentPart[]): Promise<void> {
    ctx.state.messages = [
      { role: "system", content: this.renderInstructions(ctx.run.vars) },
      { role: "user", content: input },
    ];
  }

  async buildRequest(ctx: StrategyContext) {
    // 模型名由 config.model（Model 对象）持有；如需 per-request 覆盖可在此设置 request.model
    return {
      messages: ctx.state.messages,
      tools: ctx.tools.schemas(),
      temperature: this.config.temperature,
    };
  }

  async afterStep(_ctx: StrategyContext, outcome: StepOutcome): Promise<StrategyDecision> {
    // 是否进入工具执行以 toolCalls 为准，不依赖 finishReason 字符串（国产兼容层取值不一）
    if (outcome.response.message.toolCalls?.length) return { done: false };
    return { done: true, output: textContentOf(outcome.response.message.content) };
  }
}
