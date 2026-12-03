/**
 * 技能中间件（Step7 能力收敛）：AgentConfig.skills 只是本工厂的声明式糖。
 * - 工具注入：tools 声明 load_skill（Agent 装配期注册进 registry，执行走标准路径、事件齐全）
 * - 索引注入：每次 run 首次 LLM 调用时把技能索引追加进 system——索引常驻、正文按需
 */
import type { AgentMiddleware } from "../core/types/middleware.js";
import type { Skill } from "../core/types/skill.js";
import { createSkillTools, skillsGuide } from "../skills/skill.js";
import { appendToSystem, oncePerRun } from "./inject.js";

export function createSkillMiddleware(skills: Skill[]): AgentMiddleware {
  const guide = skillsGuide(skills);
  const last = { runId: undefined as string | undefined };
  return {
    name: "skills",
    tools: createSkillTools(skills),
    async onLLMCall(scope, next) {
      if (oncePerRun(scope.run.runId, last)) scope.request = appendToSystem(scope.request, guide);
      await next();
    },
  };
}
