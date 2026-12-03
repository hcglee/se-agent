/**
 * InMemoryVectorStore：VectorStore 的内存参考实现——数组暴力检索 + 手写余弦相似度。
 * 千级条目内足够用；更大规模或需要持久化时实现 VectorStore 接入任意向量库，
 * snapshot/restore 即持久化钩子（普通对象结构，JSON 可序列化）。
 */
import { SEError } from "../../core/errors.js";
import type { VectorItem, VectorSearchHit, VectorStore } from "../../core/types/memory.js";
import { cosineSimilarity } from "./cosine.js";

export class InMemoryVectorStore implements VectorStore {
  private items: VectorItem[] = [];

  async add(items: VectorItem[]): Promise<void> {
    this.items.push(...items);
  }

  async query(vector: number[], k: number): Promise<VectorSearchHit[]> {
    return this.items
      .map((item) => ({ ...item, score: cosineSimilarity(vector, item.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, k));
  }

  size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items = [];
  }

  snapshot(): unknown {
    return structuredClone(this.items);
  }

  restore(data: unknown): void {
    if (!Array.isArray(data)) throw new SEError("InMemoryVectorStore.restore：数据格式不正确");
    this.items = structuredClone(data) as VectorItem[];
  }
}
