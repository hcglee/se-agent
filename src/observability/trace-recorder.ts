import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SEEvent } from "../core/types/events.js";
import type { EventBus } from "../core/types/observability.js";

/** 按 attach 的总线收集全部事件，可 dump 为 JSON（多 Agent 委派树靠 parentRunId 还原） */
export class TraceRecorder {
  private events: SEEvent[] = [];
  private unsubscribe?: () => void;

  attach(bus: EventBus): () => void {
    this.unsubscribe?.();
    this.unsubscribe = bus.onAny((e) => this.events.push(e));
    return this.unsubscribe;
  }

  all(): SEEvent[] {
    return [...this.events];
  }

  async dump(filePath: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    let payload: string;
    try {
      payload = JSON.stringify(
        { recordedAt: new Date().toISOString(), count: this.events.length, events: this.events },
        null,
        2,
      );
    } catch {
      payload = JSON.stringify({
        recordedAt: new Date().toISOString(),
        count: this.events.length,
        note: "部分事件含不可序列化字段",
      });
    }
    await writeFile(filePath, payload, "utf8");
  }
}
