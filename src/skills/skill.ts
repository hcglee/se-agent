/**
 * 技能实现：文件加载（Agent Skills 约定的 <dir>/<skill>/SKILL.md）+ 运行时注入。
 *
 * 机制 = "systemPrompt 索引 + load_skill 工具"两件套：
 * - skillsGuide：技能索引（name + description）追加进 systemPrompt，模型据此判断何时加载；
 * - createSkillTools：load_skill 工具，命中后把技能正文注入对话（未命中时回列可用技能，
 *   引导模型自我修正——错误不中断循环原则）。
 * 按需加载避免常驻上下文膨胀；与 createTaskTools/BackgroundTaskMiddleware 同款"提示词与工具
 * description 双重说明"模式（SEAgent 配置 skills 后自动接线）。
 */
import { readdir, readFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { SEError } from "../core/errors.js";
import type { Skill } from "../core/types/skill.js";
import type { Tool } from "../core/types/tool.js";

export const LOAD_SKILL_TOOL = "load_skill";

/**
 * 技能索引（追加到 systemPrompt 末尾）：模型按 description 判断何时 load_skill。
 */
export function skillsGuide(skills: Skill[]): string {
  return (
    "\n\n[技能] 完成下列相关任务时，先用 load_skill 工具加载对应技能，再严格按其指示执行：\n" +
    skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
  );
}

/** load_skill 工具：把技能正文注入对话；未命中时回列可用技能 */
export function createSkillTools(skills: Skill[]): Tool[] {
  if (!skills.length) return [];
  return [
    {
      name: LOAD_SKILL_TOOL,
      description: "加载指定技能的完整指示（SKILL.md 正文）。先加载，再严格按其指示完成任务。",
      parameters: {
        type: "object",
        properties: { name: { type: "string", description: "技能名（见系统提示中的技能索引）" } },
        required: ["name"],
      },
      async execute(args) {
        const name = String(args.name ?? "").trim();
        const skill = skills.find((s) => s.name === name);
        if (!skill) {
          return `未找到技能「${name}」。可用技能：${skills.map((s) => s.name).join("、")}`;
        }
        const files = skill.dir ? await listSkillFiles(skill.dir) : [];
        const body = skill.instructions.trim() || "（该技能无正文指示）";
        return files.length ? `${body}\n\n[附带文件] ${files.join("、")}` : body;
      },
    },
  ];
}

/**
 * 从目录加载技能：扫描 <dir>/<skill-name>/SKILL.md。
 * frontmatter 支持 name/description 等"键: 值"简单行（复杂 YAML 不解析）；name 缺省取目录名。
 */
export async function loadSkills(dir: string): Promise<Skill[]> {
  let entries: string[];
  try {
    entries = await readdir(dir, { withFileTypes: true }).then((es) =>
      es.filter((e) => e.isDirectory()).map((e) => e.name),
    );
  } catch (e) {
    throw new SEError(`技能目录不可读（${dir}）：${(e as Error).message}`);
  }
  const skills: Skill[] = [];
  for (const name of entries.sort()) {
    try {
      const raw = await readFile(join(dir, name, "SKILL.md"), "utf8");
      const { frontmatter, instructions } = parseSkillMd(raw);
      const skillName = String(frontmatter.name ?? "").trim() || name;
      skills.push({
        name: skillName,
        description: String(frontmatter.description ?? "").trim(),
        instructions,
        dir: join(dir, name),
      });
    } catch {
      // 无 SKILL.md 的子目录不是技能，跳过
    }
  }
  return skills;
}

// ---------- 内部 ----------

/** 列出技能目录的附带文件（递归、相对路径，SKILL.md 除外），供 load_skill 结果提示 */
async function listSkillFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name !== "SKILL.md") out.push(path);
    }
  }
  await walk("");
  return out.sort();
}

/** 解析 SKILL.md：--- frontmatter（简单键值）+ 正文 */
function parseSkillMd(raw: string): { frontmatter: Record<string, string>; instructions: string } {
  const trimmed = raw.replace(/^\uFEFF/, "").trimStart();
  if (!trimmed.startsWith("---")) return { frontmatter: {}, instructions: trimmed };
  const end = trimmed.indexOf("\n---", 3);
  if (end < 0) return { frontmatter: {}, instructions: trimmed };
  const frontmatter: Record<string, string> = {};
  for (const line of trimmed.slice(3, end).split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (key) frontmatter[key] = value;
  }
  const instructions = trimmed.slice(end + 4).trim();
  return { frontmatter, instructions };
}
