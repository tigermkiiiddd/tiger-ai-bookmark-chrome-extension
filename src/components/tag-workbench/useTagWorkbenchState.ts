import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useBookmarkStore } from '../../store';
import { tagService } from '../../services/tagService';
import { buildTagPathByIdMap } from '../../utils/tagPath';
import type { TagTreeNode } from '../../types';
import type { ViewTab } from './TagWorkbenchToolbar';

/**
 * 标签工作台共享状态：视图切换、选中标签、搜索、标签树构建与统计。
 * Page 与 Modal 两个容器共用，避免逻辑双份漂移。
 */
export function useTagWorkbenchState() {
  const tags = useBookmarkStore(s => s.tags);
  const bookmarks = useBookmarkStore(s => s.bookmarks);
  const categories = useBookmarkStore(s => s.categories);

  const [activeView, setActiveView] = useState<ViewTab>('tree');
  const [selectedTagId, setSelectedTagId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  // 搜索输入即时回显，树的过滤用低优先级值，避免大树每个键入字符都卡输入
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [tagTree, setTagTree] = useState<TagTreeNode[]>([]);

  useEffect(() => {
    tagService.getTagTree().then(setTagTree);
  }, [tags]);

  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    bookmarks.forEach(bookmark => {
      bookmark.tagIds?.forEach(tagId => {
        counts.set(tagId, (counts.get(tagId) || 0) + 1);
      });
    });
    return counts;
  }, [bookmarks]);

  // 统计（子树有书签 → 祖先也算已用）
  const stats = useMemo(() => {
    const usedIds = new Set<string>(bookmarks.flatMap(bookmark => bookmark.tagIds || []));
    const tagMap = new Map(tags.map(t => [t.id, t]));
    // 从每个直接引用的标签向上走，把所有祖先也标记为 used
    const allUsed = new Set(usedIds);
    for (const id of usedIds) {
      let cur = tagMap.get(id);
      while (cur?.parentId && !allUsed.has(cur.parentId)) {
        allUsed.add(cur.parentId);
        cur = tagMap.get(cur.parentId);
      }
    }
    const used = tags.filter(t => allUsed.has(t.id)).length;
    return { total: tags.length, used, unused: tags.length - used };
  }, [bookmarks, tags]);

  const tagPathMap = useMemo(() => buildTagPathByIdMap(tags), [tags]);
  const selectedTag = useMemo(
    () => tags.find(tag => tag.id === selectedTagId) || null,
    [selectedTagId, tags]
  );
  const selectedTagPath = selectedTag ? (tagPathMap.get(selectedTag.id) || selectedTag.name) : '';
  const selectedTagCount = selectedTagId ? (tagCounts.get(selectedTagId) || 0) : 0;
  const selectedChildCount = useMemo(() => {
    if (!selectedTagId) return 0;
    return tags.filter(tag => tag.parentId === selectedTagId).length;
  }, [selectedTagId, tags]);
  const selectedBookmarks = useMemo(() => {
    if (!selectedTagId) return [];
    // 评分高的排前面（未评分按 0），截断前先排，保证预览里是分数最高的一批
    return bookmarks
      .filter(bookmark => bookmark.tagIds?.includes(selectedTagId))
      .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
      .slice(0, 8);
  }, [bookmarks, selectedTagId]);

  const handleTagSelect = useCallback((tagId: string) => {
    setSelectedTagId(prev => prev === tagId ? null : tagId);
  }, []);

  const clearSelection = useCallback(() => setSelectedTagId(null), []);

  return {
    tags,
    bookmarks,
    categories,
    activeView,
    setActiveView,
    selectedTagId,
    searchQuery,
    setSearchQuery,
    deferredSearchQuery,
    tagTree,
    tagCounts,
    stats,
    tagPathMap,
    selectedTag,
    selectedTagPath,
    selectedTagCount,
    selectedChildCount,
    selectedBookmarks,
    handleTagSelect,
    clearSelection,
  };
}

export type TagWorkbenchState = ReturnType<typeof useTagWorkbenchState>;
