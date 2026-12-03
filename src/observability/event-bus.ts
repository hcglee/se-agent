import type { SEEvent } from "../core/types/events.js";
import type { EventBus, Logger } from "../core/types/observability.js";

type Handler = (event: SEEvent) => void;

/**
 * 同步事件总线实现。
 * - handler 必须是同步函数（异步 UI 请在 handler 内部入队）
 * - 单个 handler 异常被捕获并交给 logger，绝不打断主循环
 * - 不做层级 bus：子 Agent 共享同一实例，靠 runId/parentRunId 关联
 */
export class EventBusImpl implements EventBus {
  private typed = new Map<string, Set<Handler>>();
  private anyHandlers = new Set<Handler>();

  constructor(private logger?: Logger) {}

  emit(event: SEEvent): void {
    const handlers = this.typed.get(event.type);
    if (handlers) for (const h of handlers) this.safeCall(h, event);
    for (const h of this.anyHandlers) this.safeCall(h, event);
  }

  on<K extends SEEvent["type"]>(
    type: K,
    handler: (event: Extract<SEEvent, { type: K }>) => void,
  ): () => void {
    let set = this.typed.get(type);
    if (!set) {
      set = new Set();
      this.typed.set(type, set);
    }
    const wrapped = handler as Handler;
    set.add(wrapped);
    return () => set!.delete(wrapped);
  }

  onAny(handler: Handler): () => void {
    this.anyHandlers.add(handler);
    return () => this.anyHandlers.delete(handler);
  }

  private safeCall(h: Handler, event: SEEvent) {
    try {
      h(event);
    } catch (e) {
      this.logger?.error("事件处理器异常（已隔离，不影响主循环）", {
        eventType: event.type,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}
