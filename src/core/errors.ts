/** se-agent 全部错误的基类。 */
export class SEError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SEError";
  }
}

/** 运行被取消（外部 abort）。 */
export class CancelledError extends SEError {
  constructor(reason?: string) {
    super(reason ?? "运行已取消");
    this.name = "CancelledError";
  }
}

/** 超过最大步数仍未产出最终答案。 */
export class MaxStepsError extends SEError {
  constructor(public readonly maxSteps: number) {
    super(`超过最大步数 ${maxSteps}，任务未完成`);
    this.name = "MaxStepsError";
  }
}

/** Chat Completions 协议层错误（HTTP 状态/响应体不合法等）。 */
export class ProtocolError extends SEError {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly body?: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

/**
 * 错误 → 可序列化摘要（失败事件统一载体）：保留协议层结构化信息（status/body），
 * 按状态码启发 retryable（429/5xx）。业务侧按字段分类展示（检查密钥/稍后重试/
 * 检查网络），无需解析 message 文本；跨 IPC/JSON 后字段完整。
 */
export function toErrorSummary(e: Error): import("./types/events.js").ErrorSummary {
  const status = e instanceof ProtocolError ? e.status : undefined;
  const body = e instanceof ProtocolError ? e.body : undefined;
  const retryable = status !== undefined ? status === 429 || status >= 500 : undefined;
  return {
    name: e.name,
    message: e.message,
    ...(status !== undefined ? { status } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(body ? { body: body.slice(0, 500) } : {}),
  };
}

/** 判断异常是否为 Abort/Timeout 类（fetch 被信号中止、请求超时） */
export function isAbortLike(e: unknown): boolean {
  return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
}

/** 内核内部信号：工具调用 ctx.suspend({ persist: true }) 持久化挂起时沿执行栈抛出，由执行器捕获转为挂起批次 */
export class PauseSignal extends SEError {
  constructor(public readonly suspendId: string) {
    super(`挂起（persist: ${suspendId}）`);
    this.name = "PauseSignal";
  }
}
