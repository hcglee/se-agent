/**
 * prompt 注入助手：内置中间件共用的 system 消息追加逻辑。
 * 内置扩展（技能索引/后台指引/知识检索/todo 清单）都以此把"指引文本"送进请求层，
 * 而非改写 AgentConfig.systemPrompt——配置保持用户原样，注入职责归中间件。
 */
import type { ChatMessage, LLMRequest } from "../core/types/llm.js";

/** 追加文本到请求的 system 消息（无 system 或 content 非字符串则在开头补一条 system） */
export function appendToSystem(request: LLMRequest, text: string): LLMRequest {
  const messages: ChatMessage[] = [...request.messages];
  const idx = messages.findIndex((m) => m.role === "system");
  if (idx >= 0 && typeof messages[idx].content === "string") {
    messages[idx] = { ...messages[idx], content: `${messages[idx].content}${text}` };
    return { ...request, messages };
  }
  return { ...request, messages: [{ role: "system", content: text }, ...messages] };
}

/** 一次性注入守卫：同一 run 只注入一次（中间件闭包持有 runId 记录） */
export function oncePerRun(runId: string, last: { runId?: string }): boolean {
  if (last.runId === runId) return false;
  last.runId = runId;
  return true;
}

/**
 * 历史消息注入：垫在 system 之后、其余消息之前（Chat Completions 要求 system 居首——
 * assistant/user 出现在 system 之前会被部分服务商丢弃）。
 */
export function injectAfterSystem(request: LLMRequest, history: ChatMessage[]): LLMRequest {
  if (!history.length) return request;
  const messages = [...request.messages];
  const idx = messages.findIndex((m) => m.role === "system");
  const at = idx >= 0 ? idx + 1 : 0;
  messages.splice(at, 0, ...history);
  return { ...request, messages };
}
