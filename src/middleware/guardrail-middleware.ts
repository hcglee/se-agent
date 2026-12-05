/**
 * 护栏中间件（薄内核参考实现）：输入/输出护栏，证明"护栏 = 洋葱中间件"的端口表达力。
 * 刻意不引入一等 guardrail 抽象（哲学：能力经中间件引入，内核只认三个钩子）。
 *
 * - input：每次 run 的第一次 LLM 调用前检查本次 run 输入（oncePerRun 只查一次），
 *   拦截 → 短路产出固定拒绝响应（不发真实请求；run 正常 completed，output 为拒绝文案）
 * - output：每次 LLM 响应后检查响应文本，命中 → 响应替换为拒绝文案
 *   （无 toolCalls → ReAct 循环自然终止于拒绝文案；usage 保留用于计费口径）
 *
 * 工具级管控不用这里：用工具声明内的 permission（与工具内聚，denied 会生成语义化
 * tool 消息喂回模型；若在本中间件里摘除 calls 会破坏 tool 消息成对约束）。
 *
 * 与记忆中间件组合：本中间件建议放在数组更外层（先于记忆注入执行）。
 */
import type { LLMResponse } from "../core/types/llm.js";
import type { AgentMiddleware, LLMMiddleware } from "../core/types/middleware.js";
import { textContentOf } from "../core/types/content.js";
import { oncePerRun } from "./inject.js";

/** 护栏裁决：返回它 = 拦截；返回 void/undefined = 放行（与 ToolPermission 同款约定） */
export interface GuardrailDecision {
  action: "block";
  reason?: string;
}

export interface GuardrailOptions {
  /** 输入护栏：检查本次 run 输入（多模态取纯文本）；每次 run 检查一次 */
  input?: (input: string) => Promise<GuardrailDecision | void> | GuardrailDecision | void;
  /** 输出护栏：检查每次 LLM 响应文本 */
  output?: (output: string) => Promise<GuardrailDecision | void> | GuardrailDecision | void;
  /** 拦截时的固定回复文案（默认带 reason） */
  refusal?: (reason?: string) => string;
}

const defaultRefusal = (reason?: string) =>
  `抱歉，该请求已被安全护栏拦截${reason ? `：${reason}` : "（触发安全策略）"}。`;

export class GuardrailMiddleware implements AgentMiddleware {
  readonly name = "guardrail";
  private readonly refusal: (reason?: string) => string;
  private inputCheckedRuns = { runId: undefined as string | undefined }; // oncePerRun 状态（每次 run 查一次输入）

  constructor(private readonly options: GuardrailOptions) {
    this.refusal = options.refusal ?? defaultRefusal;
  }

  private refusalResponse(decision?: GuardrailDecision, usage?: LLMResponse["usage"]): LLMResponse {
    return {
      message: { role: "assistant", content: this.refusal(decision?.reason) },
      finishReason: "stop",
      ...(usage ? { usage } : {}),
    };
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    if (this.options.input && oncePerRun(scope.run.runId, this.inputCheckedRuns)) {
      const decision = await this.options.input(scope.run.input ?? "");
      if (decision) {
        scope.response = this.refusalResponse(decision); // 短路：洋葱不内传，不发真实请求
        return;
      }
    }
    await next();
    if (this.options.output && scope.response) {
      const decision = await this.options.output(textContentOf(scope.response.message.content));
      if (decision) scope.response = this.refusalResponse(decision, scope.response.usage);
    }
  };
}
