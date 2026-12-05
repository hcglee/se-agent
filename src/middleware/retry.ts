import { CancelledError } from "../core/errors.js";
import type { AgentMiddleware, LLMMiddleware } from "../core/types/middleware.js";

export interface RetryOptions {
  /** 最大重试次数（不含首次），默认 2 */
  maxRetries?: number;
  /** 首次退避毫秒，指数增长，默认 300 */
  backoffMs?: number;
}

function isRetryable(e: unknown): boolean {
  if (e instanceof CancelledError) return false;
  const status = (e as { status?: number }).status;
  if (typeof status === "number") return status === 429 || status >= 500;
  // fetch 网络层失败在 undici 里表现为 TypeError("fetch failed")；
  // 不能对一切 TypeError 重试——编程 bug 也抛 TypeError
  return e instanceof TypeError && /fetch|network/i.test(e.message);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 内置重试中间件：指数退避，仅对网络类错误/429/5xx 重试，取消错误不重试 */
export class RetryMiddleware implements AgentMiddleware {
  readonly name = "retry";
  private readonly maxRetries: number;
  private readonly backoffMs: number;

  constructor(opts: RetryOptions = {}) {
    this.maxRetries = opts.maxRetries ?? 2;
    this.backoffMs = opts.backoffMs ?? 300;
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    let attempt = 0;
    while (true) {
      try {
        scope.error = undefined;
        await next();
        return;
      } catch (e) {
        if (attempt >= this.maxRetries || !isRetryable(e)) throw e;
        scope.error = e;
        attempt++;
        await sleep(this.backoffMs * 2 ** (attempt - 1));
      }
    }
  };
}
