/**
 * LLM 契约层：框架自有类型。任何线上协议细节（SSE/JSON 格式）只存在于 protocol/。
 * 换服务商 = createModel({ baseURL, model, apiKey }) 或自行实现 Model。
 */
import type { ContentPart } from "./content.js";

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  /** 线上格式的调用 id；回填 tool 消息时必须与 toolCallId 严格配对 */
  id: string;
  name: string;
  /** 保持线上格式的原始 JSON 串，由 ToolExecutor 统一解析 */
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  /**
   * 多模态核心：字符串或 parts 数组；协议层原样序列化，输出侧返回数组也原样保留。
   * null 仅出现在 assistant 携带 toolCalls 的响应中（Chat Completions 协议约定）。
   */
  content: string | ContentPart[] | null;
  /** 仅 assistant 消息 */
  toolCalls?: ToolCall[];
  /** 仅 tool 消息 */
  toolCallId?: string;
  name?: string;
}

export type JsonSchemaObject = {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  [k: string]: unknown;
};

export interface ToolSchema {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

/** tool_choice 透传（线上格式）：结构化输出用函数形式强制模型调用指定工具 */
export type ToolChoice = "none" | "auto" | "required" | { type: "function"; function: { name: string } };

export interface LLMRequest {
  /** 缺省时使用 Provider 配置的默认模型 */
  model?: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  toolChoice?: ToolChoice;
  /** 服务商特有参数透传（原样并入请求体顶层）：深度思考开关/强度等，如 { enable_thinking: false } */
  providerOptions?: Record<string, unknown>;
}

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "error";

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LLMResponse {
  message: ChatMessage;
  finishReason: FinishReason;
  usage?: TokenUsage;
  raw?: unknown;
}

/**
 * 流式事件（协议层产出）。流式 tool_call 的 id/name 通常只在首片出现，
 * 累积逻辑（按 index 建 Map）在 Runner 中统一处理。
 */
export type LLMStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "reasoning_delta"; delta: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argsDelta: string }
  /** assistant 输出多模态 part（文本以外的部分），Runner 累积进消息 content parts */
  | { type: "content_part"; part: ContentPart }
  | { type: "finish"; reason: FinishReason; usage?: TokenUsage }
  | { type: "error"; error: unknown };

export interface LLMCallOptions {
  signal?: AbortSignal;
}

/**
 * 用户面的模型抽象：createModel({ baseURL, model, apiKey }) 即得可交互的模型对象，
 * 它把回复数据按协议解析为 LLMStreamEvent / LLMResponse。
 * "Provider" 只是它的下层实现概念（如 ChatCompletionsProvider），上层一律依赖 Model。
 */
export interface Model {
  /** 展示名（默认取模型名），用于日志与事件 */
  readonly name: string;
  complete(req: LLMRequest, opts?: LLMCallOptions): Promise<LLMResponse>;
  /** 不支持流式时置 supportsStream=false，Runner 自动降级 complete 并告警一次 */
  stream(req: LLMRequest, opts?: LLMCallOptions): AsyncIterable<LLMStreamEvent>;
  readonly supportsStream?: boolean;
}
