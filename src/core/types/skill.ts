/**
 * 技能契约：可复用的指令包（实现与文件加载见 skills/，参照 Anthropic Agent Skills 约定）。
 * 一个 Skill = 索引元数据（name/description，进 systemPrompt 供模型按需发现）
 * + 正文（instructions，load_skill 时才注入对话——按需加载，不占常驻上下文）。
 */
export interface Skill {
  /** 技能名（load_skill 的定位键；文件加载时默认取 SKILL.md frontmatter） */
  name: string;
  /** 一句话描述：模型据此判断何时加载该技能 */
  description: string;
  /** 技能正文（SKILL.md 除 frontmatter 外的内容）：模型加载后按其指示执行 */
  instructions: string;
  /** 技能目录（可选）：load_skill 时列出附带文件（脚本/参考资料），供配套文件工具使用 */
  dir?: string;
}
