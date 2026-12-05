/**
 * 记忆中间件（Step7 能力收敛）：跨 run 历史与落账收敛为中间件，Runner 不再感知 memory。
 * 语义取舍（LangGraph summarization 同款）：记忆进"请求层"而非状态层——state.messages
 * 只含本次 run（持久化/策略视图不受影响），历史由中间件在每次请求注入到 user 消息之前。
 *
 * - load：run 开始（onRun 前段）取历史；恢复重放 run（ctx.resumed）state 已含历史，跳过
 * - 注入：每次 LLM 调用都把历史垫在本次消息之前（state 不含历史，注入须逐步进行）
 * - append：run 结束（onRun 后段）用 RunScope.messages（内核填充的本次增量）落账；
 *   失败只告警不阻断 run（错误不中断循环原则）
 *
 * 并发安全：历史视图按 runId 隔离（组合层常态 = 同一 Agent 实例并发多会话，
 * team/org/super-agent 皆是）——并发 run 各自注入各自的会话历史，互不串扰。
 */
import type { ChatMessage } from "../core/types/llm.js";
import type { Memory } from "../core/types/memory.js";
import type { AgentMiddleware, LLMMiddleware, RunMiddleware } from "../core/types/middleware.js";
import { injectAfterSystem } from "./inject.js";

export class MemoryMiddleware implements AgentMiddleware {
  readonly name = "memory";
  /** 运行中 run 的历史视图（runId → 该 run 的会话历史）；run 收场即清理 */
  private histories = new Map<string, ChatMessage[]>();

  constructor(private readonly memory: Memory) {}

  onRun: RunMiddleware = async (scope, next) => {
    if (!scope.run.resumed) {
      this.histories.set(scope.run.runId, await this.memory.load(scope.run));
    } else {
      this.histories.set(scope.run.runId, []);
    }
    try {
      await next();
      if (scope.messages?.length) {
        try {
          await this.memory.append(scope.run, scope.messages);
        } catch (e) {
          // 记忆落账失败：run 不失败（错误不中断循环），但必须可观测——
          // memory_warning 类型化事件 + scope.warnings（随 AgentRunResult.warnings 透出）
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
      this.histories.delete(scope.run.runId);
    }
  };

  onLLMCall: LLMMiddleware = async (scope, next) => {
    const history = this.histories.get(scope.run.runId);
    if (history?.length) {
      scope.request = injectAfterSystem(scope.request, history);
    }
    await next();
  };
}
