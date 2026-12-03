import type { LogLevel, Logger } from "../core/types/observability.js";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

/** 默认日志实现，按 AGENT_LOG_LEVEL 环境变量过滤（默认 info） */
export class ConsoleLogger implements Logger {
  private threshold: number;

  constructor(level?: LogLevel) {
    const env = (process.env.AGENT_LOG_LEVEL ?? "") as LogLevel;
    this.threshold = LEVELS[level ?? (env in LEVELS ? env : "info")];
  }

  private log(level: Exclude<LogLevel, "silent">, msg: string, meta?: Record<string, unknown>) {
    if (LEVELS[level] < this.threshold) return;
    const metaStr = meta && Object.keys(meta).length ? " " + JSON.stringify(meta) : "";
    const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${msg}${metaStr}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  debug(msg: string, meta?: Record<string, unknown>) { this.log("debug", msg, meta); }
  info(msg: string, meta?: Record<string, unknown>) { this.log("info", msg, meta); }
  warn(msg: string, meta?: Record<string, unknown>) { this.log("warn", msg, meta); }
  error(msg: string, meta?: Record<string, unknown>) { this.log("error", msg, meta); }
}

/** 静默日志（示例/测试用） */
export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
