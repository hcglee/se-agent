/**
 * 手写余弦相似度：InMemoryVectorStore 的检索内核（零依赖，Step3 参考实现）。
 * 换真实向量库时把 VectorStore 换成对应实现即可，本文件不再被引用。
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
