/**
 * JsonFileStore：SessionStore 的文件实现（一个会话一个 JSON 文件）。
 *
 * 保存语义按 SessionStore 契约为 patch 合并（防同会话多 run 并发写互相覆盖）：
 * - messages：patch 存在该 key 则整体替换（含清空为 []）
 * - runs：按 runId 合并，同 runId 整条替换（引擎每次落盘都写完整 PersistedRun，
 *   整条替换保证终态记录不残留过程字段如 pending）
 *
 * 写入为原子写：先写同目录临时文件再 rename（rename 同目录原子）——进程崩溃
 * 不会留下半截 JSON，读侧要么见到旧文件要么见到新文件。同会话的读改写用
 * 进程内锁串行化（读→改→写不能交错，否则丢更新）。
 *
 * 注意：原子写只保证单文件完整性；跨进程对同一会话并发写不做合并，一个存储
 * 目录建议只被一个进程使用。save 的 messages 是整体替换语义（配合 BufferMemory
 * 的"load → 增量 → 整体落盘"，跨实例/跨进程并发写同一会话会 last-writer-wins，
 * 需要更强保证请实现 SessionStore 接入 SQLite/CAS 存储）。本实现按"一个会话一个
 * JSON 文件"整文件读写——长会话高频写有读改写放大，run 记录用 maxRuns 控制膨胀，
 * 更高吞吐场景建议自实现 SessionStore。
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SEError } from "../core/errors.js";
import type { PersistedSession, SessionStore } from "../core/types/storage.js";

export class JsonFileStore implements SessionStore {
  /** 同会话串行锁（保存 / 删 run 都是读改写，需排队） */
  private locks = new Map<string, Promise<void>>();

  /**
   * @param dir 会话文件目录
   * @param options.maxRuns 每会话 run 记录保留上限（缺省保留全部）：超出时删除最旧的
   *   已终态 run（paused 永不删——挂起恢复依赖）。run 快照含完整 messages，长会话高频
   *   使用建议配置（如 50）控制文件膨胀。
   */
  constructor(private dir: string, private options: { maxRuns?: number } = {}) {}

  async save(patch: Parameters<SessionStore["save"]>[0]): Promise<void> {
    await this.withLock(patch.sessionId, async () => {
      const session =
        (await this.readSession(patch.sessionId)) ?? {
          sessionId: patch.sessionId,
          updatedAt: "",
          messages: [],
          runs: {},
        };
      if (patch.messages !== undefined) session.messages = patch.messages;
      if (patch.runs) session.runs = { ...session.runs, ...patch.runs };
      if (this.options.maxRuns !== undefined) this.applyRunRetention(session);
      session.updatedAt = patch.updatedAt ?? new Date().toISOString();
      await this.writeSession(session);
    });
  }

  /** runs 保留策略：超出上限删最旧的已终态 run（paused 保留——挂起恢复依赖） */
  private applyRunRetention(session: PersistedSession): void {
    const max = this.options.maxRuns!;
    const entries = Object.entries(session.runs);
    const overflow = entries.length - max;
    if (overflow <= 0) return;
    const droppable = entries
      .filter(([, r]) => r.status !== "paused")
      .sort((a, b) => (a[1].updatedAt ?? "").localeCompare(b[1].updatedAt ?? ""))
      .slice(0, overflow);
    for (const [id] of droppable) delete session.runs[id];
  }

  async load(sessionId: string): Promise<PersistedSession | null> {
    return this.readSession(sessionId);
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
      const session = await this.readSession(sessionId);
      if (!session || !(runId in session.runs)) return;
      delete session.runs[runId];
      await this.writeSession(session);
    });
  }

  async delete(sessionId: string): Promise<void> {
    await rm(this.fileOf(sessionId), { force: true });
  }

  // ---------- 内部 ----------

  /** encodeURIComponent 防路径注入（sessionId 是任意字符串，不能直接拼路径） */
  private fileOf(sessionId: string): string {
    return join(this.dir, `${encodeURIComponent(sessionId)}.json`);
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

  private async readSession(sessionId: string): Promise<PersistedSession | null> {
    let raw: string;
    try {
      raw = await readFile(this.fileOf(sessionId), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    try {
      return JSON.parse(raw) as PersistedSession;
    } catch (e) {
      throw new SEError(`会话文件损坏（${this.fileOf(sessionId)}）：${(e as Error).message}`);
    }
  }

  private async writeSession(session: PersistedSession): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    // 原子写：同目录临时文件 + rename（进程崩溃不留半截 JSON）
    const file = this.fileOf(session.sessionId);
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(session, null, 2));
    await rename(tmp, file);
  }
}
