/**
 * 示例 15：OTel 导出中间件——零依赖 OTLP/HTTP(JSON) Exporter（观测端口证明）
 *
 * 薄内核哲学：框架只保证"一切皆事件"，任何观测后端都在端口外接入。本示例用
 * onRun / onLLMCall / onActing 三钩子造 span（run 为根、LLM 调用与工具批次为其子 span），
 * run 结束时按 OTLP/HTTP JSON 规范 POST 给采集器——零第三方依赖；接真实 OTel
 * Collector 只需 OTLP_ENDPOINT 指过去（默认指向本示例内置的最小采集器做离线验证）。
 *
 * 场景（全离线）：内置最小采集器 + 两次 run（含工具调用），断言 span 数量、
 * trace 关联（同一 run 的全部 span 同 traceId）、父子关系（子 span 的 parent = run span）。
 *
 * 运行：npm run demo:15；真实后端：OTLP_ENDPOINT=http://collector:4318/v1/traces npm run demo:15
 */
import http from "node:http";
import type net from "node:net";
import { SEAgent } from "../src/index.js";
import { silentLogger } from "../src/observability/logger.js";
import type { AgentMiddleware } from "../src/core/types/middleware.js";
import type { LLMRequest, LLMResponse, Model } from "../src/core/types/llm.js";
import type { Tool } from "../src/core/types/tool.js";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

/** 最小 OTLP 采集器：收 POST /v1/traces 返回 200 并留存请求体（真实部署换成 OTel Collector） */
function startCollector(): Promise<{ url: string; bodies: () => string[]; close: () => Promise<void> }> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      bodies.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  return new Promise((resolve) => {
    server.once("listening", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1/traces`,
        bodies: () => bodies,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// ---------- OTLP 造 span 原语（零依赖） ----------

const hex = (n: number): string =>
  [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const nowNano = (): string => (BigInt(Date.now()) * 1_000_000n).toString();

interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number; // 1 INTERNAL / 3 CLIENT
  startNs: string;
  endNs: string;
  attrs: Array<{ key: string; value: { stringValue: string } }>;
}

/** OTel 导出中间件：run = 根 span；每次 LLM 调用 / 工具批次为其子 span；run 结束整批导出 */
function createOtlpExporter(endpoint: string, sink?: (body: string) => void): AgentMiddleware {
  const spans: Span[] = [];
  const runSpans = new Map<string, Span>(); // runId → 根 span
  return {
    name: "otlp-exporter",
    async onRun(scope, next) {
      const root: Span = {
        traceId: scope.run.runId.replaceAll("-", ""),
        spanId: hex(8),
        name: `agent.run:${scope.run.agentName}`,
        kind: 1,
        startNs: nowNano(),
        endNs: "",
        attrs: [{ key: "se.run.input", value: { stringValue: String(scope.input).slice(0, 200) } }],
      };
      runSpans.set(scope.run.runId, root);
      spans.push(root);
      await next();
      root.endNs = nowNano();
      const body = JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: [{ key: "service.name", value: { stringValue: "se-agent-demo" } }] },
            scopeSpans: [{ scope: { name: "se-agent-otlp" }, spans }],
          },
        ],
      });
      sink?.(body);
      await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    },
    async onLLMCall(scope, next) {
      const parent = runSpans.get(scope.run.runId)!;
      const span: Span = {
        traceId: parent.traceId,
        spanId: hex(8),
        parentSpanId: parent.spanId,
        name: "llm.call",
        kind: 3,
        startNs: nowNano(),
        endNs: "",
        attrs: [{ key: "se.llm.model", value: { stringValue: scope.request.model ?? "?" } }],
      };
      spans.push(span);
      await next();
      span.endNs = nowNano();
      span.attrs.push({
        key: "se.llm.tool_calls",
        value: { stringValue: String(scope.response?.message.toolCalls?.length ?? 0) },
      });
    },
    async onActing(scope, next) {
      const parent = runSpans.get(scope.run.runId)!;
      const span: Span = {
        traceId: parent.traceId,
        spanId: hex(8),
        parentSpanId: parent.spanId,
        name: `tools.batch:${scope.calls.map((c) => c.name).join(",")}`,
        kind: 1,
        startNs: nowNano(),
        endNs: "",
        attrs: [],
      };
      spans.push(span);
      await next();
      span.endNs = nowNano();
    },
  };
}

// ---------- 离线假模型（同示例 13） ----------

interface ScriptStep {
  toolCalls?: Array<{ id: string; name: string }>;
  text?: string;
}

function fakeModel(steps: ScriptStep[]): Model {
  let i = 0;
  return {
    name: "fake",
    supportsStream: false,
    async complete(_request: LLMRequest): Promise<LLMResponse> {
      const step = steps[Math.min(i++, steps.length - 1)];
      if (step.toolCalls?.length) {
        return {
          message: {
            role: "assistant",
            content: "",
            toolCalls: step.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: "{}" })),
          },
          finishReason: "tool_calls",
        };
      }
      return { message: { role: "assistant", content: step.text ?? "done" }, finishReason: "stop" };
    },
    async *stream(): AsyncGenerator<never> {},
  };
}

const calculator: Tool = {
  name: "calculator",
  description: "计算两个数的和",
  parameters: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
  },
  execute: async (args: { a: number; b: number }) => String(args.a + args.b),
};

// ---------- 场景（全离线） ----------

const local = await startCollector();
const useLocal = !process.env.OTLP_ENDPOINT;
const endpoint = useLocal ? local.url : process.env.OTLP_ENDPOINT!;
const received: string[] = [];

const mkAgent = () =>
  new SEAgent({
    name: "otel-demo",
    systemPrompt: "你是计算助手。",
    model: fakeModel([
      { toolCalls: [{ id: "c1", name: "calculator" }] },
      { text: "结果是 4。" },
    ]),
    tools: [calculator],
    middleware: [createOtlpExporter(endpoint, (b) => received.push(b))],
    logger: silentLogger,
  });

for (const q of ["算一下 2+2", "再算一次 2+2"]) {
  const result = await mkAgent().run(q);
  assert(result.status === "completed", `run 失败：${result.status}`);
}

// 离线对账：从采集器收到的 OTLP 请求体解析 span，验证 trace 关联与父子关系
if (useLocal) {
  const parsed = local.bodies().flatMap((b) => JSON.parse(b).resourceSpans) as Array<{
    scopeSpans: Array<{ spans: Span[] }>;
  }>;
  const spans = parsed.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
  const runSpans = spans.filter((s) => s.name.startsWith("agent.run"));
  const llmSpans = spans.filter((s) => s.name === "llm.call");
  const toolSpans = spans.filter((s) => s.name.startsWith("tools.batch"));
  assert(runSpans.length === 2, `run span 数 ${runSpans.length}`);
  assert(llmSpans.length === 4, `llm span 数 ${llmSpans.length}`); // 2 run × 2 步
  assert(toolSpans.length === 2, `tool span 数 ${toolSpans.length}`);
  for (const root of runSpans) {
    const children = spans.filter((s) => s.traceId === root.traceId && s !== root);
    assert(children.length === 3, `trace ${root.traceId} 子 span 数 ${children.length}`);
    assert(children.every((s) => s.parentSpanId === root.spanId), `trace ${root.traceId} 父子关系断裂`);
    assert(root.endNs !== "" && children.every((s) => s.endNs !== ""), "span 未闭合");
  }
  await local.close();
  console.log(`✅ 示例 15 通过（零依赖 OTLP exporter：${spans.length} 个 span 全部关联正确，采集器收到 ${local.bodies().length} 批）`);
} else {
  console.log(`✅ 示例 15 通过（已导出 ${received.length} 批 span 到 ${endpoint}，断言由后端完成）`);
}
