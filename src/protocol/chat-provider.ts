/**
 * Chat Completions 协议实现：手写 fetch + SSE，不依赖任何 SDK。
 * 用户不必直接接触本类——用 createModel({ baseURL, model, apiKey }) 获得 Model 对象。
 * baseURL 任配即可接入 DeepSeek / Qwen(DashScope 兼容模式) / GLM / Kimi / 豆包 / 硅基流动 等国产模型。
 */
import { CancelledError, ProtocolError, isAbortLike } from "../core/errors.js";
import type {
  FinishReason,
  LLMCallOptions,
  LLMRequest,
  LLMResponse,
  LLMStreamEvent,
  Model,
} from "../core/types/llm.js";
import {
  buildChatRequestBody,
  fromRawResponse,
  mapFinishReason,
  parseStreamChunk,
  type RawChunk,
} from "./chat-mapping.js";
import { parseSSEStream } from "./sse.js";

export interface ModelOptions {
  /** 服务根地址，如 https://api.siliconflow.cn/v1（内部拼 /chat/completions） */
  baseURL?: string;
  apiKey?: string;
  /** 模型名，如 deepseek-ai/DeepSeek-V3、Qwen/Qwen2.5-7B-Instruct */
  model?: string;
  /** 额外请求头（如 DashScope 的 X-DashScope-WorkSpace） */
  headers?: Record<string, string>;
  /** 流式是否请求 usage（stream_options.include_usage），默认 true；个别服务拒识时可关 */
  requestUsage?: boolean;
  /** 请求超时毫秒，默认 120000 */
  timeoutMs?: number;
  /** 展示名，默认取 model 名 */
  name?: string;
  /**
   * 服务商特有参数默认值（原样并入请求体顶层），如深度思考开关/强度：
   * Qwen3 `{ enable_thinking: true, thinking_budget: 4096 }`、
   * GLM/豆包 `{ thinking: { type: "enabled" } }`、OpenAI o 系列 `{ reasoning_effort: "high" }`。
   * 优先级：request.providerOptions（Run/Agent 级）> 本级默认。
   */
  providerOptions?: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 120_000;

function mergeSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => !!s);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const controller = new AbortController();
  for (const s of present) {
    if (s.aborted) {
      controller.abort(s.reason);
      return controller.signal;
    }
    s.addEventListener("abort", () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

export class ChatCompletionsProvider implements Model {
  readonly name: string;
  readonly supportsStream = true;
  private baseURL: string;
  private apiKey?: string;
  private model?: string;
  private headers: Record<string, string>;
  private requestUsage: boolean;
  private timeoutMs: number;
  private providerOptions?: Record<string, unknown>;

  constructor(opts: ModelOptions = {}) {
    this.baseURL = (opts.baseURL ?? process.env.SE_BASE_URL ?? "").replace(/\/+$/, "");
    this.apiKey = opts.apiKey ?? process.env.SE_API_KEY;
    this.model = opts.model ?? process.env.SE_MODEL;
    this.headers = opts.headers ?? {};
    this.requestUsage = opts.requestUsage ?? true;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.providerOptions = opts.providerOptions;
    this.name = opts.name ?? this.model ?? "model";
    if (!this.baseURL) {
      throw new ProtocolError("缺少 baseURL：请通过 options.baseURL 或环境变量 SE_BASE_URL 指定服务地址");
    }
  }

  private endpoint(): string {
    return `${this.baseURL}/chat/completions`;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  private async doFetch(
    body: Record<string, unknown>,
    callOpts?: LLMCallOptions,
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = mergeSignals(callOpts?.signal, timeoutSignal);
    let resp: Response;
    try {
      resp = await fetch(this.endpoint(), {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (isAbortLike(e)) {
        throw callOpts?.signal?.aborted
          ? new CancelledError()
          : new ProtocolError(`请求超时或被中止（timeoutMs=${this.timeoutMs}）`);
      }
      throw e instanceof Error ? e : new ProtocolError(`网络请求失败: ${String(e)}`);
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new ProtocolError(
        `服务返回 ${resp.status}: ${text.slice(0, 500) || resp.statusText}`,
        resp.status,
        text,
      );
    }
    return resp;
  }

  async complete(req: LLMRequest, callOpts?: LLMCallOptions): Promise<LLMResponse> {
    const resp = await this.doFetch(
      buildChatRequestBody(req, {
        stream: false,
        model: this.model,
        providerOptions: this.providerOptions,
      }),
      callOpts,
    );
    const json = (await resp.json()) as Parameters<typeof fromRawResponse>[0];
    return fromRawResponse(json, json);
  }

  async *stream(req: LLMRequest, callOpts?: LLMCallOptions): AsyncGenerator<LLMStreamEvent> {
    const resp = await this.doFetch(
      buildChatRequestBody(req, {
        stream: true,
        requestUsage: this.requestUsage,
        model: this.model,
        providerOptions: this.providerOptions,
      }),
      callOpts,
    );
    if (!resp.body) throw new ProtocolError("响应缺少 body，无法解析 SSE 流");

    let finishReason: FinishReason = "stop";
    let usage: LLMResponse["usage"];
    let sawFinish = false;

    try {
      for await (const data of parseSSEStream(resp.body, callOpts?.signal)) {
        if (callOpts?.signal?.aborted) throw new CancelledError();
        if (data === "[DONE]") break;
        let chunk: RawChunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue; // 忽略无法解析的坏块（部分服务会发心跳类 data）
        }
        const { events, usage: chunkUsage } = parseStreamChunk(chunk);
        for (const ev of events) yield ev;
        if (chunkUsage) usage = chunkUsage;
        const fr = chunk.choices?.[0]?.finish_reason;
        if (fr) {
          finishReason = mapFinishReason(fr);
          sawFinish = true;
        }
      }
    } catch (e) {
      if (callOpts?.signal?.aborted && isAbortLike(e)) throw new CancelledError();
      throw e;
    }
    if (callOpts?.signal?.aborted) throw new CancelledError();
    yield { type: "finish", reason: sawFinish ? finishReason : "stop", ...(usage ? { usage } : {}) };
  }
}

/**
 * 用户入口：传入 baseURL / 模型名 / apiKey，即得到可交互的 Model 对象。
 * Model 将回复数据按 Chat Completions 协议解析为事件（LLMStreamEvent）与 LLMResponse。
 */
export function createModel(opts: ModelOptions): Model {
  return new ChatCompletionsProvider(opts);
}
