/**
 * JsonFileStore：SessionStore 的文件参考实现（runs 永不裁剪，全量可回放）。
 *
 * 存储布局——会话记忆与 run 记录分置，各自独立增量写：
 * - `<dir>/<enc(sessionId)>.json`：会话文件，只承载跨 run 的会话历史（messages，可被
 *   记忆压缩瘦身）与 updatedAt；
 * - `<dir>/runs/<enc(sessionId)>/<enc(runId)>.json`：单条 run 记录（完整 PersistedRun，
 *   含该 run 的消息栈全量快照）。
 *
 * 引擎每执行一步 persist 一次：只重写**本 run 自己**的文件，历史 run 与会话记忆零读改写
 * ——单步保存成本从 O(会话全部历史) 降到 O(本 run 快照)。run 记录缺省永不裁剪：前端可从
 * 任意 run 回放、翻看最早对话的原始历史；需要控制磁盘占用时配置 retention
 * （RunRetentionPolicy 端口，如 keepLastRuns 保留最近 N 条），策略由应用自定义，在本会话
 * 产生终态 run 时评估删除。
 *
 * 保存语义按 SessionStore 契约为 patch 合并（防同会话多 run 并发写互相覆盖）：
 * - messages：patch 存在该 key 则整体替换（含清空为 []）
 * - runs：按 runId 落独立文件，同 runId 整条替换（引擎每次落盘都写完整 PersistedRun，
 *   整条替换保证终态记录不残留过程字段如 pending）
 *
 * 写入为原子写：先写同目录临时文件再 rename（rename 同目录原子）——进程崩溃不会留下
 * 半截 JSON；同会话操作用进程内锁串行化。旧版单文件格式（会话文件内联 runs）在首次
 * load / save / deleteRun 时自动迁移为独立 run 文件（幂等，崩溃中断下次重做）。
 *
 * 注意：跨进程对同一会话并发写不做合并，一个存储目录建议只被一个进程使用；需要更强
 * 保证或更高吞吐请实现 SessionStore 接入 SQLite/CAS 存储。
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SEError } from "../core/errors.js";
import type { ChatMessage } from "../core/types/llm.js";
import { isTerminalRunStatus } from "../core/types/storage.js";
import type { PersistedRun, PersistedSession, RunRetentionPolicy, SessionStore } from "../core/types/storage.js";

/** 会话文件盘上形态（旧版含内联 runs，读入后即迁移拆分） */
interface SessionFile {
  sessionId?: string;
  updatedAt?: string;
  messages?: ChatMessage[];
  runs?: Record<string, PersistedRun>;
}

export class JsonFileStore implements SessionStore {
  /** 同会话操作串行锁（迁移 / 会话文件读改写不能交错，否则丢更新） */
  private locks = new Map<string, Promise<void>>();

  /**
   * @param dir 会话存储目录
   * @param options.retention 可选 run 记录保留策略（RunRetentionPolicy 端口，缺省永不
   *   裁剪）：本会话产生终态 run 落盘时评估要删除的 runId（如 keepLastRuns(n) 保留最近
   *   n 条）；删除 paused 记录会使挂起恢复失效，策略自行权衡。
   */
  constructor(private dir: string, private options: { retention?: RunRetentionPolicy } = {}) {}

  async save(patch: Parameters<SessionStore["save"]>[0]): Promise<void> {
    await this.withLock(patch.sessionId, async () => {
      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      // 旧格式先迁移（内联 runs 拆为独立文件），patch 再整条覆盖——同 runId 以新数据为准
      const existing = await this.migrateSessionFile(patch.sessionId);
      if (patch.runs) {
        for (const [runId, run] of Object.entries(patch.runs)) {
          await this.writeRun(patch.sessionId, runId, run);
        }
      }
      if (patch.messages !== undefined) {
        // 会话记忆整体替换（BufferMemory 的"load → 增量 → 整体落盘"契约）
        await this.writeSessionFile(patch.sessionId, { updatedAt, messages: patch.messages });
      } else if (patch.runs) {
        // 只落 runs 的 patch：确保会话文件存在并轻触 updatedAt（messages 保持不动）
        await this.writeSessionFile(patch.sessionId, { updatedAt, messages: existing?.messages ?? [] });
      }
      // 保留策略评估：仅当本次 patch 含终态 run 时触发（每 run 至多一次，不随步进高频评估）
      const patched = patch.runs ? Object.values(patch.runs) : [];
      if (this.options.retention && patched.some((r) => isTerminalRunStatus(r.status))) {
        const runs = await this.readRuns(patch.sessionId);
        const drops = new Set(await this.options.retention.selectDrops(runs, patch.sessionId));
        for (const runId of drops) await rm(this.runFileOf(patch.sessionId, runId), { force: true });
      }
    });
  }

  async load(sessionId: string): Promise<PersistedSession | null> {
    return this.withLock(sessionId, async () => {
      const file = await this.migrateSessionFile(sessionId);
      const runs = await this.readRuns(sessionId);
      if (!file && runs.length === 0) return null;
      return {
        sessionId,
        updatedAt: file?.updatedAt ?? "",
        messages: file?.messages ?? [],
        runs: Object.fromEntries(runs.map((r) => [r.runId, r])),
      };
    });
  }

  async list(): Promise<{ sessionId: string; updatedAt: string }[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const out: { sessionId: string; updatedAt: string }[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = await readFile(join(this.dir, name), "utf8");
        const session = JSON.parse(raw) as PersistedSession;
        out.push({ sessionId: session.sessionId, updatedAt: session.updatedAt });
      } catch {
        // 单个损坏文件不影响整体列表
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async deleteRun(sessionId: string, runId: string): Promise<void> {
    await this.withLock(sessionId, async () => {
      await this.migrateSessionFile(sessionId); // 兼容旧格式：内联记录先拆出再删
      await rm(this.runFileOf(sessionId, runId), { force: true });
    });
  }

  async delete(sessionId: string): Promise<void> {
    await Promise.all([
      rm(this.fileOf(sessionId), { force: true }),
      rm(this.runsDirOf(sessionId), { recursive: true, force: true }),
    ]);
  }

  // ---------- 内部 ----------

  /** encodeURIComponent 防路径注入（sessionId / runId 是任意字符串，不能直接拼路径） */
  private fileOf(sessionId: string): string {
    return join(this.dir, `${encodeURIComponent(sessionId)}.json`);
  }

  private runsDirOf(sessionId: string): string {
    return join(this.dir, "runs", encodeURIComponent(sessionId));
  }

  private runFileOf(sessionId: string, runId: string): string {
    return join(this.runsDirOf(sessionId), `${encodeURIComponent(runId)}.json`);
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const task = prev.then(fn, fn);
    this.locks.set(
      key,
      task.then(
        () => undefined,
        () => undefined,
      ),
    );
    return task;
  }

  /**
   * 读会话文件；旧格式（内联 runs）迁移为独立 run 文件并把会话文件改写为纯记忆文件。
   * 返回会话文件承载的 messages / updatedAt（文件不存在返回 null）。
   */
  private async migrateSessionFile(
    sessionId: string,
  ): Promise<{ messages: ChatMessage[]; updatedAt: string } | null> {
    let raw: string | null;
    try {
      raw = await readFile(this.fileOf(sessionId), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") raw = null;
      else throw e;
    }
    if (raw === null) return null;
    let file: SessionFile;
    try {
      file = JSON.parse(raw) as SessionFile;
    } catch (e) {
      throw new SEError(`会话文件损坏（${this.fileOf(sessionId)}）：${(e as Error).message}`);
    }
    const messages = file.messages ?? [];
    const updatedAt = file.updatedAt ?? "";
    if (file.runs !== undefined) {
      for (const [runId, run] of Object.entries(file.runs)) await this.writeRun(sessionId, runId, run);
      await this.writeSessionFile(sessionId, { updatedAt, messages }); // 摘掉内联 runs
    }
    return { messages, updatedAt };
  }

  /** 读全部 run 文件（每条独立成档，历史记录只增不改） */
  private async readRuns(sessionId: string): Promise<PersistedRun[]> {
    let names: string[];
    try {
      names = await readdir(this.runsDirOf(sessionId));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const runs: PersistedRun[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = join(this.runsDirOf(sessionId), name);
      try {
        runs.push(JSON.parse(await readFile(file, "utf8")) as PersistedRun);
      } catch (e) {
        throw new SEError(`run 记录损坏（${file}）：${(e as Error).message}`);
      }
    }
    return runs;
  }

  private async writeRun(sessionId: string, runId: string, run: PersistedRun): Promise<void> {
    await this.writeJsonAtomic(this.runFileOf(sessionId, runId), run);
  }

  private async writeSessionFile(
    sessionId: string,
    data: { updatedAt: string; messages: ChatMessage[] },
  ): Promise<void> {
    await this.writeJsonAtomic(this.fileOf(sessionId), { sessionId, ...data });
  }

  /** 原子写：同目录临时文件 + rename（进程崩溃不留半截 JSON） */
  private async writeJsonAtomic(file: string, value: unknown): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, file);
  }
}
