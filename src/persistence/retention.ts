/**
 * 内置 run 记录保留策略（RunRetentionPolicy 参考实现）。
 * 框架缺省不配置 = 永不裁剪（全量保留，前端可从任意 run 回放）；此处仅提供最常用的
 * "保留最近 N 条"糖，其余策略（时间窗清理、归档后删除、按 agent/status 过滤……）
 * 由应用实现 RunRetentionPolicy 端口自行定义（见 core/types/storage.ts）。
 */
import type { RunRetentionPolicy } from "../core/types/storage.js";

export interface KeepLastRunsOptions {
  /** 是否保护 paused 记录（挂起恢复依赖），默认 true */
  keepPaused?: boolean;
}

/** 保留最近 max 条 run 记录（按 updatedAt 排序、最旧的先删）；paused 默认永不删 */
export function keepLastRuns(max: number, options: KeepLastRunsOptions = {}): RunRetentionPolicy {
  return {
    selectDrops(runs) {
      if (runs.length <= max) return [];
      const keepPaused = options.keepPaused !== false;
      const ordered = [...runs].sort((a, b) => (a.updatedAt ?? "").localeCompare(b.updatedAt ?? ""));
      const drops: string[] = [];
      let excess = runs.length - max;
      for (const run of ordered) {
        if (excess <= 0) break;
        if (keepPaused && run.status === "paused") continue;
        drops.push(run.runId);
        excess--;
      }
      return drops;
    },
  };
}
