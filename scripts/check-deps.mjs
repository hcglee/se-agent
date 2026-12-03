// se-agent 依赖方向守卫
// 1) 全项目禁止 import "openai"（LLM 线上协议自研）
// 2) runtime/** 只能被 runtime 自己引用
// 3) core/** 不允许 import core 之外的 src 模块
// 4) zod 只允许在 tools/zod-tool.ts 引入（工具定义唯一入口在适配文件中，防扩散到核心）
// 5) @modelcontextprotocol/sdk 只允许在 mcp/** 引入（MCP 适配器用官方实现；LLM 协议与内核仍零依赖）
// 6) @a2a-js/sdk 与 express 只允许在 a2a/** 引入（A2A 互操作适配器，官方实现，同规则 5）
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const violations = [];
for (const file of walk(SRC)) {
  const rel = file.slice(SRC.length + 1).split(sep).join("/");
  const code = readFileSync(file, "utf8");

  if (/from\s+["']openai["']/.test(code)) {
    violations.push(`${rel}: 禁止 import "openai"（se-agent 协议自研，零依赖）`);
  }
  if (/from\s+["']zod/.test(code) && rel !== "tools/zod-tool.ts") {
    violations.push(`${rel}: zod 只允许在 src/tools/zod-tool.ts（工具定义唯一入口）中引入`);
  }
  if (/from\s+["']@modelcontextprotocol\/sdk/.test(code) && !rel.startsWith("mcp/")) {
    violations.push(`${rel}: @modelcontextprotocol/sdk 只允许在 src/mcp/**（MCP 适配器）中引入`);
  }
  if (/from\s+["']@a2a-js\/sdk/.test(code) && !rel.startsWith("a2a/")) {
    violations.push(`${rel}: @a2a-js/sdk 只允许在 src/a2a/**（A2A 适配器）中引入`);
  }
  if (/from\s+["']express["']/.test(code) && !rel.startsWith("a2a/")) {
    violations.push(`${rel}: express 只允许在 src/a2a/**（A2A HTTP 托管）中引入`);
  }
  // index.ts 是公共出口收口，是唯一允许引用 runtime 的非 runtime 文件（其余一律禁止）
  if (!rel.startsWith("runtime/") && rel !== "index.ts" && /from\s+["'][^"']*\/runtime\//.test(code)) {
    violations.push(`${rel}: 非法 import runtime 模块（runtime 只能被 runtime 引用）`);
  }
  if (rel.startsWith("core/")) {
    const dir = rel.slice(0, rel.lastIndexOf("/"));
    for (const m of code.matchAll(/from\s+["'](\.\.\/[^"']+)["']/g)) {
      // 解析上级相对引用，逃出 core/ 才算违规（core/types → core/errors 属层内合法）
      const stack = [];
      for (const seg of `${dir}/${m[1]}`.split("/")) {
        if (seg === "." || seg === "") continue;
        if (seg === "..") stack.pop();
        else stack.push(seg);
      }
      if (!stack.join("/").startsWith("core")) {
        violations.push(`${rel}: core 不允许 import core 之外的模块（${m[1]}）`);
      }
    }
  }
}

if (violations.length) {
  console.error("依赖方向违规：");
  for (const v of violations) console.error("  - " + v);
  process.exit(1);
}
console.log("check:deps 通过：依赖方向符合 se-agent 分层约定");
