/** 可观测性契约：日志与事件总线接口（实现在 observability/）。 */
import type { SEEvent } from "./events.js";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface EventBus {
  /** 同步广播；单个 handler 异常被捕获并交给 logger，不打断主循环 */
  emit(event: SEEvent): void;
  /** 订阅指定类型事件，返回取消订阅函数 */
  on<K extends SEEvent["type"]>(
    type: K,
    handler: (event: Extract<SEEvent, { type: K }>) => void,
  ): () => void;
  /** 订阅全部事件，返回取消订阅函数 */
  onAny(handler: (event: SEEvent) => void): () => void;
}
