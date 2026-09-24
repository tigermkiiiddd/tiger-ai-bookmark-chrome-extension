/** 库统计快照：拼在 user 消息尾部（statsNote）与写工具返回尾部，system 保持纯静态 */
import { analyzeDuplicates } from '../deduplication';
import type { Bookmark } from '../../types';

export function buildLibraryStats(storeGet: () => any): string {
  const s = storeGet();
  const allBookmarks: Bookmark[] = s.bookmarks || [];
  const archivedCount = allBookmarks.filter((b) => b.isArchived).length;
  let dupGroups = 0;
  try {
    const analysis = analyzeDuplicates(allBookmarks.filter((b) => !b.isArchived));
    dupGroups = analysis.stats.groupsCount;
  } catch {
    /* 统计失败不阻断 */
  }
  return `书签 ${allBookmarks.length}（其中已归档 ${archivedCount}），分类 ${(s.categories || []).length}，标签 ${(s.tags || []).length}，重复/相似组 ${dupGroups}`;
}
