/**
 * MCP 演示用最小 stdio 服务器：JSON-RPC 2.0 按行收发（newline-delimited JSON）。
 * 覆盖客户端能力面：echo/add/slow/ping_status 工具、resources、prompts、progress 上报、
 * 主动 ping 探活、notifications/tools/list_changed 动态刷新。
 * 用法：node examples/mcp-demo-server.mjs
 */
import { createInterface } from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pongReceived = false; // 主动 ping（id=9001）是否收到回包
let bonusAdded = false; // 收到刷新标记后注入的动态工具

const tools = () => [
  {
    name: "echo",
    description: "原样返回输入文本（调试用）",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "要回显的文本" } },
      required: ["text"],
    },
  },
  {
    name: "add",
    description: "两数相加，返回和",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number", description: "第一个数" }, b: { type: "number", description: "第二个数" } },
      required: ["a", "b"],
    },
  },
  {
    name: "slow",
    description: "睡眠 800ms 后返回 done（取消传播测试用）",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ping_status",
    description: "返回服务器是否收到过 ping 的回包",
    inputSchema: { type: "object", properties: {} },
  },
  ...(bonusAdded
    ? [{ name: "bonus", description: "刷新后新增的动态工具", inputSchema: { type: "object", properties: {} } }]
    : []),
];

createInterface({ input: process.stdin }).on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return; // 非 JSON 行（日志）忽略
  }
  // 客户端回包（无 method）：记录 ping 的 pong
  if (msg.method === undefined && msg.id !== undefined) {
    if (msg.id === 9001 && msg.error === undefined) pongReceived = true;
    return;
  }
  switch (msg.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: "demo-echo", version: "1.0.0" },
        },
      });
      break;
    case "notifications/initialized":
      // 握手完成：主动 ping 探活（服务端请求，客户端应回包）
      send({ jsonrpc: "2.0", id: 9001, method: "ping", params: {} });
      break;
    case "ping":
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      break;
    case "notifications/cancelled":
      break; // 取消通知：记录由客户端断言（slow 不回结果）
    case "tools/list":
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: tools() } });
      break;
    case "resources/list":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          resources: [
            { uri: "demo://kb/faq", name: "faq", mimeType: "text/plain", description: "公司知识" },
          ],
        },
      });
      break;
    case "resources/read":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          contents: [{ uri: msg.params?.uri, mimeType: "text/plain", text: "远端知识：公司报销上限为 8000 元。" }],
        },
      });
      break;
    case "prompts/list":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          prompts: [
            { name: "greeting", description: "问候语模板", arguments: [{ name: "name", required: true }] },
          ],
        },
      });
      break;
    case "prompts/get":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          messages: [
            { role: "user", content: { type: "text", text: `向 ${msg.params?.arguments?.name ?? "朋友"} 打个招呼。` } },
          ],
        },
      });
      break;
    case "tools/call": {
      const { name, arguments: a } = msg.params ?? {};
      // SDK 把 progressToken 放在 params._meta.progressToken（自研协议旧位置在 params 根上）
      const progressToken = msg.params?.progressToken ?? msg.params?._meta?.progressToken;
      if (name === "echo") {
        if (a?.text === "___refresh___" && !bonusAdded) {
          bonusAdded = true;
          send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(a?.text ?? "") }] } });
      } else if (name === "add") {
        if (progressToken !== undefined) {
          // progress 上报：与结果响应间隔一个事件循环——真实远端两者间有网络 RTT，
          // 本地同 tick 连发会让 SDK 同步处理 result 并清理 progress handler，
          // 导致 progress 的异步分发永远丢失（竞态、chunk 边界随机）
          send({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { progressToken, progress: 50, total: 100, message: "计算中" },
          });
          await sleep(10);
        }
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: String(Number(a?.a) + Number(a?.b)) }] },
        });
      } else if (name === "slow") {
        await sleep(800);
        // 客户端已取消（notifications/cancelled 到达）则不回结果，避免悬挂调用方
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done" }] } });
      } else if (name === "ping_status") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `pong-received: ${pongReceived}` }] },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `未知工具: ${name}` }], isError: true },
        });
      }
      break;
    }
    default:
      if (msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `方法不存在: ${msg.method}` } });
      }
  }
});
