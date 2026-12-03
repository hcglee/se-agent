/**
 * 多模态内容部件：input 侧为协议标准三类 + 自定义透传；
 * output 侧（assistant 返回 parts 数组）也用同一类型原样保留。
 */
export interface TextPart {
  type: "text";
  text: string;
}

export interface ImageUrlPart {
  type: "image_url";
  /** http(s):// 或 data:<mime>;base64,xxx */
  image_url: { url: string; detail?: "auto" | "low" | "high" };
}

export interface InputAudioPart {
  type: "input_audio";
  input_audio: { data: string; format: "wav" | "mp3" };
}

/** 各厂商扩展 part 透传（如 video_url、file 等），协议层不做语义解释 */
export interface CustomPart {
  type: string;
  [k: string]: unknown;
}

export type ContentPart = TextPart | ImageUrlPart | InputAudioPart | CustomPart;

/** 提取多模态内容中的纯文本（null 安全）：用于日志、记忆检索、事件字段等只关心文本的场景 */
export function textContentOf(content: string | ContentPart[] | null): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p.type === "text" ? p.text : "")).join("");
  return "";
}
