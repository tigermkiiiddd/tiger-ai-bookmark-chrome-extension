/** 分类/标签路径解析与子树集合（纯函数，供工具执行器与查询工具复用） */
import type { Category } from '../../types';

/** 按完整路径解析分类（"技术/AI" 逐段向下匹配） */
export function resolveCategoryByPath(path: string, categories: Category[]): Category | undefined {
  const trimmed = path.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('/')) {
    const segments = trimmed.split('/').map((s) => s.trim()).filter(Boolean);
    let parentId: string | null | undefined; // undefined = 根级（parentId === null）
    let result: Category | undefined;
    for (const seg of segments) {
      const match = categories.find(
        (c) => c.name === seg && (parentId === undefined ? c.parentId === null : c.parentId === parentId)
      );
      if (!match) return undefined;
      result = match;
      parentId = match.id;
    }
    return result;
  }
  return categories.find((c) => c.name === trimmed && c.parentId === null);
}

/** 按完整路径解析标签（"a/b/c" 逐段向下匹配） */
export function resolveTagByPath(path: string, tags: { id: string; name: string; parentId?: string }[]): { id: string; name: string; parentId?: string } | undefined {
  let tag: { id: string; name: string; parentId?: string } | undefined;
  for (const seg of path.split('/').map((s) => s.trim()).filter(Boolean)) {
    tag = !tag
      ? tags.find((t) => t.name === seg && !t.parentId)
      : tags.find((t) => t.name === seg && t.parentId === tag!.id);
    if (!tag) return undefined;
  }
  return tag;
}

/** 标签自身 + 全部子孙标签的 id 集合（标签树可能多层，向下扩散直到不再增长） */
export function collectTagSubtreeIds(rootId: string, tags: { id: string; parentId?: string }[]): Set<string> {
  const out = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of tags) {
      if (t.parentId && out.has(t.parentId) && !out.has(t.id)) {
        out.add(t.id);
        grew = true;
      }
    }
  }
  return out;
}
