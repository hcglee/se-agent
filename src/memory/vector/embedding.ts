/**
 * 哈希 embedding：离线确定性的文本向量化（无需 embedding API，同一段文本永远得到同一向量）。
 *
 * 做法：分词（ASCII 词 + CJK 单字 + CJK 相邻二元组）→ FNV-1a 哈希落桶（符号交替减碰撞偏置）
 * → 词频累加 → L2 归一化。质量是"演示级"，胜在零成本可复现；真实 RAG 请注入 embedding 服务——
 * KnowledgeMiddleware / createKnowledgeSearchTool 都接受自定义 embed 函数，同一知识库必须共用同一
 * embed（同一向量空间），换模型时两处一起换。
 */
export function hashEmbedding(text: string, dim = 256): number[] {
  const vec = new Array<number>(dim).fill(0);
  for (const token of tokenize(text)) {
    const h = fnv1a(token);
    vec[h % dim] += (h & 0x8000_0000) === 0 ? 1 : -1;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  const root = Math.sqrt(norm);
  return root > 0 ? vec.map((v) => v / root) : vec;
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (const m of lower.matchAll(/[a-z0-9]+/g)) out.push(m[0]);
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    for (let i = 0; i < run.length; i++) {
      out.push(run[i]); // 单字
      if (i + 1 < run.length) out.push(run[i] + run[i + 1]); // 相邻二元组
    }
  }
  return out;
}

function fnv1a(str: string): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x0100_0193);
  }
  return h >>> 0;
}
