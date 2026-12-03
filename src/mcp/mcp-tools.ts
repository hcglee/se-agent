/**
 * MCP 接入：官方 @modelcontextprotocol/sdk 客户端 + 薄适配层。
 *
 * 依赖边界（check:deps 规则 5）：@modelcontextprotocol/sdk 只允许在本目录引入。
 * 依赖策略：立身之本（LLM 线上协议、内核）零依赖自研不变；外围集成
 * 适配器用官方 SDK——传输/握手/探活/取消/进度等协议机制交 SDK（规范追踪跟着走），
 * 本层只做两件事：远端工具 → 框架 Tool 的转换、SDK 能力面 → McpToolsBundle 稳定 API。
 *
 * 能力映射：
 * - ping 探活回包 / 取消传播（signal → notifications/cancelled）/ progress 上报
 *   （onprogress → progressToken 自动注入）/ 会话管理（mcp-session-id）：SDK 内置
 * - notifications/tools/list_changed → 自动刷新：存量工具原地更新（registry 身份
 *   稳定）、新增/删除经 onToolsChanged 回调（删除配 registry.unregister）
 * - 会话过期/断连（HTTP 404 等）：重连一次后重试原请求（404 表示请求未被执行，安全）
 * - 只读方法（list/read/get）传输级失败重试一次；tools/call 仅会话级错误重试；
 *   服务端 JSON-RPC 错误（McpError）永不重试——工具级失败走错误 tool 消息喂回模型
 * - outputSchema 契约检查（声明了却未返回 structuredContent 报错）+ annotations 透传
 * - resources/prompts：bundle 方法收敛（list/read/get，跟随分页）；resourceTool
 *   开关注册 mcp_read_resource 工具，让模型按需读远端资源（知识源用法）
 */
import type { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type {
  CallToolResult,
  GetPromptResult,
  Tool as McpToolDef,
} from "@modelcontextprotocol/sdk/types.js";
import { SEError } from "../core/errors.js";
import type { Tool } from "../core/types/tool.js";

export type McpServerOptions =
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http"; url: string; headers?: Record<string, string> };

export type McpToolsOptions = McpServerOptions & {
  /** 工具名前缀（防与本地工具/其他服务器工具重名），如 "calc_" → calc_add */
  prefix?: string;
  /** 单次工具调用超时毫秒（默认 60000；list 类固定 30000） */
  timeoutMs?: number;
  /** tools/call 进度回调（SDK 收到 notifications/progress 时触发） */
  onProgress?: (p: { tool: string; progress: number; total?: number; message?: string }) => void;
  /** 服务器支持 resources 时注册 mcp_read_resource 工具，让模型按需读远端资源（默认 false） */
  resourceTool?: boolean;
  /** 工具集合变化回调（tools/list_changed 自动刷新后触发；removed 需配 registry.unregister） */
  onToolsChanged?: (change: { added: Tool[]; removed: Tool[]; tools: Tool[] }) => void;
  /** stdio 子进程 stderr 行回调（服务器日志观察用） */
  stderr?: (line: string) => void;
};

export interface McpResourceInfo {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptInfo {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpToolsBundle {
  serverInfo: { name?: string; version?: string };
  /** 服务器能力面（来自 initialize 结果） */
  capabilities: { tools: boolean; resources: boolean; prompts: boolean };
  /** 当前工具集合（tools/list_changed 自动刷新原地更新；新增/删除经 onToolsChanged） */
  tools: Tool[];
  /** 手动刷新（一般无需调用：list_changed 通知会自动刷新） */
  refresh(): Promise<{ added: Tool[]; removed: Tool[]; tools: Tool[] }>;
  listResources(): Promise<McpResourceInfo[]>;
  /** 读远端资源：文本内容拼接（blob 以占位符表示） */
  readResource(uri: string): Promise<string>;
  listPrompts(): Promise<McpPromptInfo[]>;
  /** 取提示词模板并渲染为文本（"role: 内容"逐行拼接，可直接拼进 systemPrompt） */
  getPrompt(name: string, args?: Record<string, string>): Promise<string>;
  /** 关闭底层连接（进程退出前调用） */
  close(): Promise<void>;
}

export async function createMcpTools(options: McpToolsOptions): Promise<McpToolsBundle> {
  const prefix = options.prefix ?? "";
  const cells = new Map<string, { tool: Tool; def: McpToolDef }>();
  let client: Client | undefined; // connect() 赋值；会话级错误时经 reconnect() 重建
  /** 闭包内取当前连接（未连接即抛错，替代到处写非空断言） */
  const current = (): Client => {
    if (!client) throw new SEError("MCP 连接未初始化");
    return client;
  };
  /** 会话级/传输级错误（请求未被执行，重试安全）：404（StreamableHTTPError 的 code 属性）/
   *  session / 连接关闭 */
  const isSessionError = (e: unknown): boolean => {
    if (e instanceof McpError) return false;
    const msg = String((e as Error)?.message ?? "");
    const code = (e as { code?: unknown } | null)?.code;
    return code === 404 || /404|session|closed|not initialized|aborted before/i.test(msg);
  };
  const bundle: McpToolsBundle = {
    serverInfo: {},
    capabilities: { tools: false, resources: false, prompts: false },
    tools: [],
    refresh: () => doRefresh(),
    listResources: () => listResources(),
    readResource,
    listPrompts: () => listPrompts(),
    getPrompt,
    close: () => current().close(),
  };

  try {
    client = await connect();
    // 协议层错误（如 progress token 未知、解析失败）默认静默——经 stderr 回调可见，便于排查
    client.onerror = (e) => options.stderr?.(String((e as Error)?.message ?? e));
    bundle.serverInfo = client.getServerVersion() ?? {};
    const caps = client.getServerCapabilities();
    bundle.capabilities = {
      tools: Boolean(caps?.tools),
      resources: Boolean(caps?.resources),
      prompts: Boolean(caps?.prompts),
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      void doRefresh().catch(() => {}); // 刷新失败保持现状（下次变更/手动 refresh 再试）
    });
    for (const def of await listDefs()) {
      const tool = buildTool(def, prefix);
      cells.set(def.name, { tool, def });
      bundle.tools.push(tool);
    }
    if (options.resourceTool && bundle.capabilities.resources) {
      bundle.tools.push(buildResourceTool(bundle));
    }
    return bundle;
  } catch (e) {
    if (client) await client.close().catch(() => {});
    throw e;
  }

  // ---------- 以下为闭包内实现 ----------

  async function connect(): Promise<Client> {
    const c = new Client({ name: "se-agent", version: "0.1.0" });
    if (options.type === "stdio") {
      const transport = new StdioClientTransport({
        command: options.command,
        ...(options.args?.length ? { args: options.args } : {}),
        env: { ...process.env, ...(options.env ?? {}) } as Record<string, string>,
        ...(options.stderr ? { stderr: "pipe" as const } : {}),
      });
      await c.connect(transport);
      if (options.stderr) {
        const err = transport.stderr as Readable | null;
        err?.setEncoding("utf8");
        err?.on("data", (chunk: string) => options.stderr?.(chunk.trim()));
      }
    } else {
      const transport = new StreamableHTTPClientTransport(new URL(options.url), {
        ...(options.headers ? { requestInit: { headers: options.headers } } : {}),
      });
      await c.connect(transport);
    }
    c.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      void doRefresh().catch(() => {});
    });
    return c;
  }

  /** 会话过期/断连 → 关闭旧 client 并重建（新连接 = 重新 initialize） */
  async function reconnect(): Promise<void> {
    await current().close().catch(() => {});
    client = await connect();
  }

  /** 只读请求：会话错误重连后重试、其他传输级错误重试一次；McpError（服务端明确拒绝）不重试 */

  async function listDefs(): Promise<McpToolDef[]> {
    const defs: McpToolDef[] = [];
    let cursor: string | undefined;
    do {
      const page = await readRequest(() =>
        current().listTools(cursor ? { cursor } : {}, { timeout: 30000 }),
      );
      defs.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor);
    return defs;
  }

  /** 只读请求：会话错误重连后重试、其他传输级错误重试一次；McpError（服务端明确拒绝）不重试 */
  async function readRequest<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof McpError) throw e;
      if (isSessionError(e)) await reconnect();
      return fn();
    }
  }

  async function doRefresh(): Promise<{ added: Tool[]; removed: Tool[]; tools: Tool[] }> {
    const added: Tool[] = [];
    const removed: Tool[] = [];
    const seen = new Set<string>();
    for (const def of await listDefs()) {
      seen.add(def.name);
      const cell = cells.get(def.name);
      if (cell) {
        cell.def = def; // execute 闭包经 cell 读 def → 原地生效
        syncTool(cell.tool, def, prefix);
      } else {
        const tool = buildTool(def, prefix);
        cells.set(def.name, { tool, def });
        bundle.tools.push(tool);
        added.push(tool);
      }
    }
    for (const [name, cell] of [...cells]) {
      if (!seen.has(name)) {
        cells.delete(name);
        const idx = bundle.tools.indexOf(cell.tool);
        if (idx >= 0) bundle.tools.splice(idx, 1);
        removed.push(cell.tool);
      }
    }
    options.onToolsChanged?.({ added, removed, tools: [...bundle.tools] });
    return { added, removed, tools: [...bundle.tools] };
  }

  function buildTool(def: McpToolDef, prefix: string): Tool {
    const cell = { def }; // 闭包经 cell 读 def：refresh 原地更新后 execute 即用新定义
    const tool: Tool = {
      name: `${prefix}${cell.def.name}`,
      description: cell.def.description ?? `MCP 工具 ${cell.def.name}`,
      parameters: schemaOf(cell.def) as Tool["parameters"],
      async execute(args, ctx) {
        const result = (await callWithReconnect(() =>
          current().callTool(
            { name: cell.def.name, arguments: args ?? {} },
            undefined,
            {
              timeout: options.timeoutMs ?? 60000,
              ...(ctx?.signal ? { signal: ctx.signal } : {}),
              ...(options.onProgress
                ? {
                    onprogress: (p: { progress: number; total?: number; message?: string }) =>
                      options.onProgress?.({
                        tool: cell.def.name,
                        progress: p.progress,
                        ...(p.total !== undefined ? { total: p.total } : {}),
                        ...(p.message !== undefined ? { message: p.message } : {}),
                      }),
                  }
                : {}),
            },
          ),
        )) as CallToolResult;
        if (cell.def.outputSchema && result.structuredContent === undefined) {
          throw new SEError(`MCP 工具 ${cell.def.name} 声明了 outputSchema 但未返回 structuredContent`);
        }
        const text = textOf(result);
        if (result.isError) throw new SEError(text || "MCP 工具执行失败");
        const content = text || "(工具未返回内容)";
        return result.structuredContent !== undefined
          ? { content, data: result.structuredContent }
          : content;
      },
    };
    syncTool(tool, def, prefix);
    return tool;
  }

  /** tools/call：仅会话级错误重试（请求未执行过）；取消原样抛出（ToolExecutor 转错误消息） */
  async function callWithReconnect<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof McpError || !isSessionError(e)) throw e;
      await reconnect();
      return fn();
    }
  }

  async function listResources(): Promise<McpResourceInfo[]> {
    const out: McpResourceInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await readRequest(() =>
        current().listResources(cursor ? { cursor } : {}, { timeout: 30000 }),
      );
      out.push(
        ...(page.resources ?? []).map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        })),
      );
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  async function readResource(uri: string): Promise<string> {
    const result = await readRequest(() => current().readResource({ uri }, { timeout: 30000 }));
    const text = (result.contents ?? [])
      .map((c) =>
        "text" in c
          ? c.text
          : "blob" in c
            ? `[二进制资源 ${((c.blob.length * 3) / 4) | 0} 字节，mimeType=${c.mimeType ?? "未知"}]`
            : "",
      )
      .join("\n")
      .trim();
    if (!text) throw new SEError(`远端资源无文本内容：${uri}`);
    return text;
  }

  async function listPrompts(): Promise<McpPromptInfo[]> {
    const out: McpPromptInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await readRequest(() =>
        current().listPrompts(cursor ? { cursor } : {}, { timeout: 30000 }),
      );
      out.push(
        ...(page.prompts ?? []).map((p) => ({
          name: p.name,
          description: p.description,
          arguments: p.arguments,
        })),
      );
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  async function getPrompt(name: string, args?: Record<string, string>): Promise<string> {
    const result: GetPromptResult = await readRequest(() =>
      current().getPrompt({ name, ...(args ? { arguments: args } : {}) }, { timeout: 30000 }),
    );
    const lines = (result.messages ?? []).map(
      (m) => `${m.role}: ${(m.content as { text?: string }).text ?? "[非文本内容]"}`,
    );
    if (!lines.length) throw new SEError(`远端提示词无内容：${name}`);
    return lines.join("\n\n");
  }
}

// ---------- 内部 ----------

function syncTool(tool: Tool, def: McpToolDef, prefix: string): void {
  tool.description = def.description ?? `MCP 工具 ${def.name}`;
  tool.parameters = schemaOf(def) as Tool["parameters"];
  if (def.annotations) (tool as Tool & { annotations?: unknown }).annotations = def.annotations;
}

function schemaOf(def: McpToolDef): Record<string, unknown> {
  const schema = def.inputSchema as Record<string, unknown> | undefined;
  return schema && schema.type === "object" ? schema : { type: "object" };
}

function buildResourceTool(bundle: McpToolsBundle): Tool {
  return {
    name: "mcp_read_resource",
    description: "读取 MCP 服务器提供的远端资源（知识文档等），传入资源 URI 返回文本内容",
    parameters: {
      type: "object",
      properties: { uri: { type: "string", description: "资源 URI（经资源列表或说明获得）" } },
      required: ["uri"],
    },
    async execute(args) {
      return bundle.readResource(String(args.uri ?? ""));
    },
  };
}

function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .map((c) => ("text" in c ? c.text : `[非文本内容: ${c.type}]`))
    .join("\n")
    .trim();
}
