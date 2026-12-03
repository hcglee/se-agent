/**
 * superagent 层内部件：与 team/channel.ts 同源的最小复制品（组合层平级互不 import 的章程约定，
 * 故不上移公共件也不跨层引用；若未来第三处需要，再收敛为共享件）。
 * - EventChannel：AsyncIterable 的队列 + 等待者双通道（不消费不影响运行）
 * - pumpAgent：把成员 run 的事件原样转发进通道（转发不改变其运行）
 * - addUsage：token 用量跨 run 累加（缺省字段按 0 计）
 */
import type { SEEvent } from "../core/types/events.js";
import type { TokenUsage } from "../core/types/llm.js";
import type { AgentRun } from "../core/types/run.js";

export class EventChannel {
  private queue: SEEvent[] = [];
  private waiters: Array<(r: IteratorResult<SEEvent>) => void> = [];
  private closed = false;

  push(ev: SEEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: ev, done: false });
    else this.queue.push(ev);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let waiter = this.waiters.shift();
    while (waiter) {
      waiter({ value: undefined, done: true });
      waiter = this.waiters.shift();
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SEEvent> {
    return {
      next: (): Promise<IteratorResult<SEEvent>> => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** Router/Worker run 事件 → 通道转发（消费不影响对方运行；迭代异常不拖垮实体，结果以 await run 为准） */
export async function pumpAgent(run: AgentRun, channel: EventChannel): Promise<void> {
  try {
    for await (const ev of run) channel.push(ev);
  } catch {
    // 结果以 await run 为准
  }
}

/** token 用量累加（缺省字段按 0 计） */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}
