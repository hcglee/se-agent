/**
 * Chat Completions 线上协议映射：框架类型 <-> 线上 JSON 双向转换 + 流式 delta 解析。
 * 本文件是线上 JSON 格式的唯一定义点（零 SDK 依赖），兼容 DeepSeek/Qwen/GLM/Kimi/豆包等国产模型。
 */
import type { ContentPart } from "../core/types/content.js";
import type {
  ChatMessage,
  FinishReason,
  LLMRequest,
  LLMResponse,
  LLMStreamEvent,
  TokenUsage,
  ToolSchema,
} from "../core/types/llm.js";

// ---------- 线上 JSON 类型（Raw 前缀，按 Chat Completions 规范手写，字段尽量宽松以兼容各厂商） ----------

export interface RawToolCall {
  id?: string;
  index?: number;
  type?: "function";
  function?: { name?: string; arguments?: string };
}

export interface RawDelta {
  content?: string | ContentPart[] | null;
  reasoning_content?: string | null;
  tool_calls?: RawToolCall[];
  [k: string]: unknown;
}

export interface RawMessage {
  role: string;
  content?: string | ContentPart[] | null;
  tool_calls?: RawToolCall[];
  tool_call_id?: string;
  name?: string;
  [k: string]: unknown;
}

export interface RawChoice {
  index?: number;
  delta?: RawDelta;
  message?: RawMessage;
  finish_reason?: string | null;
}

export interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface RawChunk {
  choices?: RawChoice[];
  usage?: RawUsage | null;
  [k: string]: unknown;
}

export interface RawResponse {
  choices?: RawChoice[];
  usage?: RawUsage | null;
  [k: string]: unknown;
}

// ---------- 请求侧：框架 -> 线上 JSON ----------

export function toRawMessages(messages: ChatMessage[]): RawMessage[] {
  return messages.map((m): RawMessage => {
    const base: RawMessage = { role: m.role, content: m.content };
    if (m.name !== undefined) base.name = m.name;
    if (m.toolCallId !== undefined) base.tool_call_id = m.toolCallId;
    if (m.toolCalls?.length) {
      base.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.name, arguments: tc.arguments },
      }));
    }
    return base;
  });
}

export function toRawTools(tools: ToolSchema[]): Array<{
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}> {
  return tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export function buildChatRequestBody(
  req: LLMRequest,
  opts: { stream: boolean; requestUsage?: boolean; model?: string; providerOptions?: Record<string, unknown> },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model ?? opts.model,
    messages: toRawMessages(req.messages),
    stream: opts.stream,
  };
  if (opts.stream && opts.requestUsage) body.stream_options = { include_usage: true };
  if (req.tools?.length) body.tools = toRawTools(req.tools);
  if (req.toolChoice !== undefined) body.tool_choice = req.toolChoice;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
  // 服务商特有参数：model 级默认在前，request 级覆盖在后
  if (opts.providerOptions) Object.assign(body, opts.providerOptions);
  if (req.providerOptions) Object.assign(body, req.providerOptions);
  return body;
}

// ---------- 响应侧：线上 JSON -> 框架 ----------

/**
 * finish_reason 归一化。各厂商取值不一（如 "eos"、"end_turn"），
 * 未知值保守归为 "stop"——循环是否执行工具以响应中的 toolCalls 为准，不依赖此字符串。
 */
export function mapFinishReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "tool_calls":
      return "tool_calls";
    case "length":
    case "max_tokens":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      // stop / function_call / eos / end_turn / undefined / 其他
      return "stop";
  }
}

function mapUsage(u: RawUsage | null | undefined): TokenUsage | undefined {
  if (!u) return undefined;
  return {
    promptTokens: u.prompt_tokens ?? 0,
    completionTokens: u.completion_tokens ?? 0,
    totalTokens: u.total_tokens ?? 0,
  };
}

function parseRawToolCalls(calls: RawToolCall[] | undefined) {
  return (calls ?? []).flatMap((tc) =>
    tc.function?.name
      ? [
          {
            id: tc.id ?? `call_${tc.index ?? 0}`,
            name: tc.function.name,
            arguments: tc.function.arguments ?? "",
          },
        ]
      : [],
  );
}

/** 非流式响应转换（content 为 parts 数组时原样保留 = 多模态输出） */
export function fromRawResponse(resp: RawResponse, raw?: unknown): LLMResponse {
  const choice = resp.choices?.[0];
  const msg = choice?.message;
  const content: string | ContentPart[] | null =
    typeof msg?.content === "string"
      ? msg.content
      : Array.isArray(msg?.content)
        ? (msg.content as ContentPart[])
        : msg?.content == null
          ? null
          : String(msg.content);
  return {
    message: {
      role: "assistant",
      content,
      toolCalls: parseRawToolCalls(msg?.tool_calls),
    },
    finishReason: mapFinishReason(choice?.finish_reason),
    usage: mapUsage(resp.usage),
    raw: raw ?? resp,
  };
}

/**
 * 流式 chunk -> 协议事件（不含 finish：finish/usage 由 Provider 在流末尾统一产出，
 * 兼容 finish_reason 与 usage 分属两个 chunk 的服务商）。
 */
export function parseStreamChunk(chunk: RawChunk): {
  events: Array<Exclude<LLMStreamEvent, { type: "finish" }>>;
  usage?: TokenUsage;
} {
  const events: Array<Exclude<LLMStreamEvent, { type: "finish" }>> = [];
  const choice = chunk.choices?.[0];
  if (!choice) return { events, usage: mapUsage(chunk.usage) };
  const delta: RawDelta = choice.delta ?? {};

  if (delta.reasoning_content) {
    events.push({ type: "reasoning_delta", delta: delta.reasoning_content });
  }
  if (typeof delta.content === "string") {
    if (delta.content) events.push({ type: "text_delta", delta: delta.content });
  } else if (Array.isArray(delta.content)) {
    // 少数兼容服务以 parts 数组流式输出：text part 转 text_delta，其余转 content_part
    for (const part of delta.content) {
      if (part.type === "text") {
        // TextPart.text 为 string；厂商扩展 part 可能混入 text 字段，做一次类型收敛
        const t = typeof part.text === "string" ? part.text : "";
        if (t) events.push({ type: "text_delta", delta: t });
      } else {
        events.push({ type: "content_part", part });
      }
    }
  }
  if (delta.tool_calls?.length) {
    delta.tool_calls.forEach((tc, i) => {
      events.push({
        type: "tool_call_delta",
        index: tc.index ?? i,
        id: tc.id ?? undefined,
        name: tc.function?.name ?? undefined,
        argsDelta: tc.function?.arguments ?? "",
      });
    });
  }
  return { events, usage: mapUsage(chunk.usage) };
}
