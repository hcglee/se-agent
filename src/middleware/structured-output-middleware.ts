/**
 * 结构化输出中间件（Step7 能力收敛收尾）：RunOptions.schema 只是本中间件的 run 级糖
 * （Runner 组装 new StructuredOutputMiddleware(schema)，显式用法直接挂进 middleware）。
 * 方案不变（AgentScope 式虚拟工具 + tool_choice 强制，不依赖各家 JSON mode），实现归位：
 * - 工具注入：tools 声明虚拟工具（terminates: true——命中即终止 run 的泛化协议）
 * - 请求注入：每次 LLM 调用附加虚拟工具 schema 并以 tool_choice 强制调用
 * - 解析捕获：onLLMCall 后段从响应提取虚拟工具参数（含 maxSteps force_answer 分支——
 *   该分支剥掉全部工具但中间件的 patch 会重新附加虚拟工具，解析路径统一）
 * - 结果回填：onRun 后段把解析结果 patch 进 result.structuredOutput
 * 命中终止由 Runner 的 terminates 协议处理：不执行工具、不回填 tool 消息、循环即止。
 */
import { SEError } from "../core/errors.js";
import type { JsonSchemaObject, LLMRequest, LLMResponse } from "../core/types/llm.js";
import type { Tool } from "../core/types/tool.js";
import type { AgentMiddleware, LLMMiddleware, RunMiddleware } from "../core/types/middleware.js";

/** 结构化输出虚拟工具名（对外协议面，与既有版本一致） */
export const STRUCTURED_TOOL = "generate_structured_response";

export class StructuredOutputMiddleware implements AgentMiddleware {
  readonly name = "structured-output";
  readonly tools: Tool[];
  private parsed: unknown;
  private readonly virtualTool: { name: string; description: string; parameters: JsonSchemaObject };

  constructor(schema: JsonSchemaObject) {
    this.virtualTool = {
      name: STRUCTURED_TOOL,
      description: "生成严格符合给定 JSON Schema 的结构化响应",
      parameters: schema,
    };
    this.tools = [
      {
        ...this.virtualTool,
        terminates: true,
        execute: async (args: Record<string, unknown>) => {
          return JSON.stringify(args ?? {}); // 参数即结果：Runner 终止协议下不会真正回填，兜底返回参数 JSON
        },
      },
    ];
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    scope.request = {
      ...scope.request,
      tools: [...(scope.request.tools ?? []), { ...this.virtualTool }],
      toolChoice: { type: "function", function: { name: STRUCTURED_TOOL } },
    } as LLMRequest;
    await next();
    const response: LLMResponse | undefined = scope.response;
    const call = response?.message.toolCalls?.find((c) => c.name === STRUCTURED_TOOL);
    if (!call) {
      throw new SEError(
        "模型未返回结构化输出（未调用 generate_structured_response）：服务商可能不支持 tool_choice 强制指定函数",
      );
    }
    this.parsed = parseStructured(call.arguments, this.virtualTool.parameters as JsonSchemaObject);
  };

  onRun: RunMiddleware = async (scope, next) => {
    await next();
    if (this.parsed !== undefined && scope.result) {
      scope.result = { ...scope.result, structuredOutput: this.parsed };
    }
  };
}

function parseStructured(raw: string, schema: JsonSchemaObject): unknown {
  let value: unknown;
  try {
    value = JSON.parse(raw || "{}");
  } catch (err) {
    throw new SEError(`结构化输出不是合法 JSON：${(err as Error).message}，原始参数：${raw.slice(0, 500)}`);
  }
  if (schema.type === "object" && (typeof value !== "object" || value === null || Array.isArray(value))) {
    throw new SEError(`结构化输出期望 object，实际：${JSON.stringify(value).slice(0, 200)}`);
  }
  return value;
}
