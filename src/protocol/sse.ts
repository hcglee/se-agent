/**
 * 通用 SSE 流解析器（手写，不依赖任何 SDK）。
 * 兼容性处理：CRLF、跨 chunk 缓冲、`data:` 无空格、多行 data 拼接、注释行(`:`开头)、[DONE] 由调用方处理。
 */
import { CancelledError } from "../core/errors.js";

/** 提取一个 SSE 事件块中的 data 字段（多行 data 按 SSE 规范用 \n 拼接） */
function extractDataField(block: string): string | null {
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) continue; // 注释/心跳
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  return dataLines.length ? dataLines.join("\n") : null;
}

export async function* parseSSEStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      if (signal?.aborted) throw new CancelledError();
      const { done, value } = await reader.read();
      if (done) break;
      // CRLF 归一化只处理新增文本（已消费部分不含 \r\n）；跨 chunk 边界的 "\r" + "\n" 单独处理
      let incoming = decoder.decode(value, { stream: true });
      if (buf.endsWith("\r") && incoming.startsWith("\n")) {
        buf = buf.slice(0, -1);
        incoming = incoming.slice(1);
      }
      buf += incoming.replace(/\r\n/g, "\n");
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = extractDataField(block);
        if (data !== null) yield data;
      }
    }
    // 收尾：处理未以空行结束的最后一块
    const tail = decoder.decode();
    if (tail) buf += tail.replace(/\r\n/g, "\n");
    if (buf.trim()) {
      const data = extractDataField(buf);
      if (data !== null) yield data;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 流已关闭 */
    }
  }
}
