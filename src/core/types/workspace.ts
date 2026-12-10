/**
 * Workspace：主/子 Agent 共享的文件空间契约（多 Agent 协作文件透传的基础设施）。
 *
 * 设计（workspace 方案）：委派时"把文件传给子 Agent"不走消息内嵌 parts（纯文本模型 400、
 * 大文件挤上下文、产出难回传），而是主/子 Agent 读写**同一份文件空间**，消息里只有路径占位：
 * - 同环境：共享同一 Workspace 实例（LocalWorkspace 落同一目录）即同一空间；
 * - 异构环境：通过上层 Workspace 服务（serveWorkspace + HttpWorkspace）读写同一空间，
 *   抽象后仍是"同一空间"。
 *
 * 三个动作做成框架内建：输入落盘（runner boot）、委派共享（agent-tool）、产出回收（快照 diff）。
 */
export interface Workspace {
  /** 写入文件（bytes 或文本），返回相对路径（重名自动追加 -1/-2 后缀去重） */
  write(path: string, data: string | Uint8Array): Promise<string>;
  /** 读取文件（原始 bytes） */
  read(path: string): Promise<Uint8Array>;
  /** 列出文件（相对路径，排序；prefix 前缀过滤，可选） */
  list(prefix?: string): Promise<string[]>;
}
