/**
 * 技能中间件（Step7 能力收敛）："要加技能就是加一个中间件"——统一放进 config.middleware
 * 显式挂载，AgentConfig 无技能糖。
 * - 工具注入：tools 声明 load_skill（Agent 装配期注册进 registry，执行走标准路径、事件齐全）
 * - 索引注入：每次 run 首次 LLM 调用时把技能索引追加进 system——索引常驻、正文按需
 */
import type { AgentMiddleware, LLMMiddleware } from "../core/types/middleware.js";
import type { Tool } from "../core/types/tool.js";
import type { Skill } from "../core/types/skill.js";
import { createSkillTools, skillsGuide } from "../skills/skill.js";
import { appendToSystem, oncePerRun } from "./inject.js";

export class SkillMiddleware implements AgentMiddleware {
  readonly name = "skills";
  readonly tools: Tool[];
  private readonly guide: string;
  private last = { runId: undefined as string | undefined };

  constructor(skills: Skill[]) {
    this.guide = skillsGuide(skills);
    this.tools = createSkillTools(skills);
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    if (oncePerRun(scope.run.runId, this.last)) scope.request = appendToSystem(scope.request, this.guide);
    await next();
  };
}
