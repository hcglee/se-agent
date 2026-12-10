/**
 * Workspace 实现：多 Agent 共享文件空间（workspace 方案，对齐 se-agent-py 23-workspace）。
 *
 * - LocalWorkspace：本地目录空间（同环境共享实例 = 同一目录）；
 * - HttpWorkspace：远端空间客户端（异构环境，REST 三条：PUT /files/{path}、
 *   GET /files/{path}、GET /files?prefix=xxx）；
 * - serveWorkspace：零依赖参考服务（node:http），返回句柄可 close()；
 * - createWorkspaceTools：ws_list / ws_read / ws_write 三件套（注册给需要读写空间的 Agent）；
 * - ingestInputFiles：run 输入中的多模态 parts 落盘 + 文本占位替换（runner / team / org 共用）；
 * - splitInputFiles：输入拆解（纯文本 / 文件 parts），供 team / org 落盘前的分离。
 *
 * 只依赖 Node 内置模块（fs/http），远端客户端用全局 fetch。
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Workspace } from "../core/types/workspace.js";
import type { ContentPart } from "../core/types/content.js";
import type { Tool } from "../core/types/tool.js";

const SAFE_PATH = /^[\w.\-/一-鿿]+$/;

/** 路径安全化：拒绝越界（..）与绝对路径，统一相对路径。 */
function safeJoin(root: string, path: string): string {
  const clean = (path ?? "").trim().replace(/^\/+/, "");
  if (!clean || !SAFE_PATH.test(clean) || clean.split("/").includes("..")) {
    throw new Error(`非法的 workspace 路径：${JSON.stringify(path)}`);
  }
  const full = join(root, clean);
  const rootAbs = root.endsWith(sep) ? root : root + sep;
  if (!full.startsWith(rootAbs)) throw new Error(`路径越界：${path}`);
  return full;
}

/** 本地目录 workspace（同环境共享：主/子 Agent 用同一实例即同一目录）。 */
export class LocalWorkspace implements Workspace {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true });
  }
  async write(path: string, data: string | Uint8Array): Promise<string> {
    const full = safeJoin(this.root, path);
    mkdirSync(full.slice(0, full.lastIndexOf(sep)) || this.root, { recursive: true });
    writeFileSync(full, data);
    return path.replace(/\\/g, "/");
  }
  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(safeJoin(this.root, path)));
  }
  async list(prefix = ""): Promise<string[]> {
    const out: string[] = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, name.name);
        if (name.isDirectory()) walk(full);
        else out.push(relative(this.root, full).replace(/\\/g, "/"));
      }
    };
    walk(this.root);
    out.sort();
    const p = (prefix ?? "").replace(/^\/+|\/+$/g, "");
    return p ? out.filter((f) => f.startsWith(p)) : out;
  }
}

/** 远端 workspace 客户端（异构环境：与主 Agent 通过上层 Workspace 服务共享同一空间）。 */
export class HttpWorkspace implements Workspace {
  constructor(
    readonly baseURL: string,
    private timeoutMs = 15_000,
  ) {}
  private url(path: string, query = ""): string {
    return `${this.baseURL.replace(/\/+$/, "")}/files/${path.replace(/^\/+/, "")}${query}`;
  }
  async write(path: string, data: string | Uint8Array): Promise<string> {
    const body = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const res = await fetch(this.url(path), {
      method: "PUT",
      body: body as BodyInit,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`workspace 写入失败：HTTP ${res.status}`);
    return path;
  }
  async read(path: string): Promise<Uint8Array> {
    const res = await fetch(this.url(path), { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`workspace 读取失败：HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  async list(prefix = ""): Promise<string[]> {
    const q = prefix ? `?prefix=${encodeURIComponent(prefix)}` : "";
    const res = await fetch(this.url("", q), { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`workspace 列表失败：HTTP ${res.status}`);
    return (await res.json()) as string[];
  }
}

export interface WorkspaceServer {
  server: Server;
  /** 服务地址（自动分配端口时为实际端口） */
  url: string;
  close(): void;
}

/** 启动上层 Workspace 服务（零依赖参考实现）；异构环境共享同一空间的背书。 */
export async function serveWorkspace(root: string, host = "127.0.0.1", port = 0): Promise<WorkspaceServer> {
  const ws = new LocalWorkspace(root);
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const reply = (code: number, body: string | Uint8Array, type = "application/octet-stream"): void => {
      const data = typeof body === "string" ? new TextEncoder().encode(body) : body;
      res.writeHead(code, { "content-type": type, "content-length": data.length });
      res.end(data);
    };
    try {
      if (req.method === "PUT" && url.pathname.startsWith("/files/")) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of req) chunks.push(chunk as Uint8Array);
        const saved = await ws.write(
          decodeURIComponent(url.pathname.slice("/files/".length)),
          chunks.length === 1 ? chunks[0]! : concat(chunks),
        );
        reply(200, saved, "text/plain");
      } else if (req.method === "GET" && url.pathname === "/files") {
        reply(200, JSON.stringify(await ws.list(url.searchParams.get("prefix") ?? "")), "application/json");
      } else if (req.method === "GET" && url.pathname.startsWith("/files/")) {
        const data = await ws.read(decodeURIComponent(url.pathname.slice("/files/".length)));
        reply(200, data);
      } else {
        reply(404, "not found", "text/plain");
      }
    } catch (e) {
      reply(400, String((e as Error).message ?? e), "text/plain");
    }
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const actual = (server.address() as { port: number }).port;
  return {
    server,
    url: `http://${host}:${actual}`,
    close: () => server.close(),
  };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------- run 输入文件落 workspace（runner / team / org 共用） ----------

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function decodeDataUrl(url: string): { data: Uint8Array; ext: string } {
  const comma = url.indexOf(",");
  if (!url.startsWith("data:") || comma < 0) throw new Error("无效的 data URL");
  const mime = url.slice(5, comma).split(";")[0] || "application/octet-stream";
  const data = new Uint8Array(Buffer.from(url.slice(comma + 1), "base64"));
  return { data, ext: MIME_EXT[mime] ?? mime.split("/")[1] ?? "bin" };
}

/** workspace 内去重：重名追加 -1/-2 后缀。 */
async function uniquePath(ws: Workspace, path: string): Promise<string> {
  const existing = new Set(await ws.list());
  const dot = path.lastIndexOf(".");
  const stem = dot > 0 ? path.slice(0, dot) : path;
  const ext = dot > 0 ? path.slice(dot) : "";
  let candidate = path;
  for (let i = 1; existing.has(candidate); i++) candidate = `${stem}-${i}${ext}`;
  return candidate;
}

function placeholder(path: string, source = ""): ContentPart {
  let text = `[文件] ${path}（已存入 workspace，可用 ws_read 读取）`;
  if (source) text += `；原始来源：${source}`;
  return { type: "text", text };
}

/**
 * 把 run 输入中的非文本 content parts 落入 workspace，替换为文本占位。
 * data URL 直接解码写入；http(s) 外链尽力下载（失败占位注明原始 URL，不中断运行）。
 * 返回 (新输入, 已写入的路径列表)。input 为 string 或 ws 缺失时原样返回。
 */
export async function ingestInputFiles(
  input: string | ContentPart[],
  ws: Workspace | undefined,
): Promise<[string | ContentPart[], string[]]> {
  if (!ws || typeof input === "string" || !Array.isArray(input)) return [input, []];
  const out: ContentPart[] = [];
  const stored: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const part = input[i]!;
    if (part.type === "text") {
      out.push(part);
      continue;
    }
    let data: Uint8Array | undefined;
    let name = "";
    let source = "";
    try {
      if (part.type === "image_url") {
        const p = part as { image_url?: { url?: string } };
        const url = p.image_url?.url ?? "";
        if (url.startsWith("data:")) {
          const decoded = decodeDataUrl(url);
          data = decoded.data;
          name = `image-${i + 1}.${decoded.ext}`;
        } else if (url.startsWith("http://") || url.startsWith("https://")) {
          source = url;
          const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          data = new Uint8Array(await res.arrayBuffer());
          name = `image-${i + 1}.${url.split(".").pop()?.slice(0, 5) || "bin"}`;
        }
      } else if (part.type === "input_audio") {
        const p = part as { input_audio?: { data?: string } };
        const audio = p.input_audio?.data ?? "";
        if (audio.startsWith("data:")) {
          const decoded = decodeDataUrl(audio);
          data = decoded.data;
          name = `audio-${i + 1}.${decoded.ext}`;
        }
      } else if ("text" in part && part.text != null) {
        data = new TextEncoder().encode(String(part.text));
        name = `file-${i + 1}.txt`;
      }
      if (data != null) {
        const path = await ws.write(await uniquePath(ws, `input/${name || `file-${i + 1}`}`), data);
        stored.push(path);
        out.push(placeholder(path, source));
        continue;
      }
    } catch {
      source = source || name || part.type;
    }
    out.push(placeholder(`（未能存入 workspace：${name || part.type}）`, source));
  }
  return [out, stored];
}

/** 把 run 输入拆成 (纯文本, 文件 parts)。string 原样返回；数组中 text 合并、其余视为文件。 */
export function splitInputFiles(input: string | ContentPart[]): [string, ContentPart[]] {
  if (typeof input === "string") return [input, []];
  if (!Array.isArray(input)) return [String(input ?? ""), []];
  const texts: string[] = [];
  const files: ContentPart[] = [];
  for (const part of input) {
    if (part.type === "text") texts.push(typeof part.text === "string" ? part.text : "");
    else files.push(part);
  }
  return [texts.filter(Boolean).join("\n"), files];
}

// ---------- 给 Agent 的 workspace 读写工具三件套 ----------

/** 生成 ws_list / ws_read / ws_write 三个工具，注册给需要读写共享空间的 Agent。 */
export function createWorkspaceTools(ws: Workspace): Tool[] {
  return [
    {
      name: "ws_list",
      description: "列出共享 workspace 中的文件（相对路径）",
      parallel: true,
      parameters: {
        type: "object",
        properties: { prefix: { type: "string", description: "路径前缀过滤，可选" } },
        required: [],
      },
      async execute(args) {
        const files = await ws.list(String((args as { prefix?: string }).prefix ?? ""));
        return files.length ? files.join("\n") : "(workspace 为空)";
      },
    },
    {
      name: "ws_read",
      description: "读取共享 workspace 中指定路径的文件内容（文本）",
      parallel: true,
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "workspace 内相对路径" } },
        required: ["path"],
      },
      async execute(args) {
        const path = String((args as { path: string }).path);
        return new TextDecoder("utf-8", { fatal: false }).decode(await ws.read(path));
      },
    },
    {
      name: "ws_write",
      description: "把文本内容写入共享 workspace（产出文件给主 Agent/协作者）",
      parallel: true,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "workspace 内相对路径（如 output/review.md）" },
          content: { type: "string", description: "文件文本内容" },
        },
        required: ["path", "content"],
      },
      async execute(args) {
        const a = args as { path: string; content: string };
        return `已写入 workspace：${await ws.write(a.path, a.content)}`;
      },
    },
  ];
}
