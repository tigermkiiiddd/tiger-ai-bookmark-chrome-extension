/** 命名重叠检测（分类/标签结构性冗余），纯函数 */

export interface NameOverlapItem {
  id: string;
  name: string;
  path: string;
  count: number;
}

export function normalizeOverlapName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_\-·•|/\\]+/g, '');
}

export function namesOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  return min >= 2 && (a.includes(b) || b.includes(a));
}

/** 贪心聚类：名称相同或互相包含（归一化后长度≥2）的项归为一组 */
export function clusterNameOverlaps(items: NameOverlapItem[]): NameOverlapItem[][] {
  const clusters: NameOverlapItem[][] = [];
  for (const item of items) {
    const norm = normalizeOverlapName(item.name);
    if (norm.length < 2) continue;
    const target = clusters.find((c) => c.some((m) => namesOverlap(norm, normalizeOverlapName(m.name))));
    if (target) target.push(item);
    else clusters.push([item]);
  }
  return clusters.filter((c) => c.length > 1);
}
