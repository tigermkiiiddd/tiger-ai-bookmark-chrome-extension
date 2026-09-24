import type { Tag } from '../../types/index';
import { tagService } from '../../services/tagService';
import { tagStorage } from '../../core/storage/tagStorage';
import { bookmarkStorage } from '../../core/storage/bookmarks';
import { mergeWithFilteredBookmarks } from './filterActions';
import { preserveIdentities } from '../../utils/identityCache';

export function createTagActions(
  set: (partial: any) => void,
  get: () => any
) {
  return {
    loadTags: async () => {
      try {
        const tags = await tagService.getAllTags();
        const stableTags = preserveIdentities(get().tags, tags);
        set(mergeWithFilteredBookmarks(get(), { tags: stableTags }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '加载标签失败' });
      }
    },

    createTag: async (name: string, color?: string) => {
      try {
        const tag = await tagService.createTag(name, color);
        const state = get();
        // 服务端同名去重可能返回已存在的标签，此时不重复追加
        const tags = state.tags.some((t: Tag) => t.id === tag.id)
          ? state.tags
          : [...state.tags, tag];
        set(mergeWithFilteredBookmarks(get(), { tags }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '添加标签失败' });
      }
    },

    updateTag: async (tagId: string, updates: Partial<Tag>) => {
      try {
        const updated = await tagService.updateTag(tagId, updates);
        if (!updated) throw new Error('标签不存在');
        const state = get();
        set(mergeWithFilteredBookmarks(get(), {
          tags: state.tags.map((t: Tag) => t.id === tagId ? updated : t),
        }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '更新标签失败' });
        throw error;
      }
    },

    deleteTag: async (id: string) => {
      try {
        // deleteMany 连同子孙标签一起删除，返回全部被删 id
        const deletedIds = await tagStorage.deleteMany([id]);
        const idSet = new Set(deletedIds);

        const state = get();
        let changed = false;
        const updatedBookmarks = state.bookmarks.map((b: any) => {
          const cleaned = (b.tagIds || []).filter((tid: string) => !idSet.has(tid));
          if (cleaned.length !== (b.tagIds || []).length) {
            changed = true;
            return { ...b, tagIds: cleaned };
          }
          return b;
        });
        if (changed) await bookmarkStorage.importBookmarks(updatedBookmarks);

        const updatedTagStats = { ...state.tagStats };
        for (const tid of idSet) {
          delete updatedTagStats[tid];
        }
        set(mergeWithFilteredBookmarks(get(), {
          tags: state.tags.filter((tag: Tag) => !idSet.has(tag.id)),
          bookmarks: updatedBookmarks,
          tagStats: updatedTagStats,
        }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '删除标签失败' });
      }
    },

    renameTag: async (id: string, newName: string) => {
      try {
        const updated = await tagService.renameTag(id, newName);
        if (!updated) throw new Error('标签不存在');
        const state = get();
        set(mergeWithFilteredBookmarks(get(), {
          tags: state.tags.map((t: Tag) => t.id === id ? updated : t),
        }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '重命名标签失败' });
        throw error;
      }
    },

    moveTag: async (id: string, parentId?: string) => {
      try {
        const updated = await tagService.moveTag(id, parentId);
        if (!updated) throw new Error('标签不存在');
        const state = get();
        set(mergeWithFilteredBookmarks(get(), {
          tags: state.tags.map((t: Tag) => t.id === id ? updated : t),
        }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '移动标签失败' });
        throw error;
      }
    },

    cleanupOrphanedTagRefs: async () => {
      try {
        const count = await tagService.cleanupOrphanedTagRefs();
        await get().loadBookmarks();
        return count;
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '清理残留标签引用失败' });
        throw error;
      }
    },

    mergeDuplicateTags: async () => {
      try {
        const result = await tagService.mergeSameParentDuplicates();
        await get().loadTags();
        await get().loadBookmarks();
        return result;
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '合并重复标签失败' });
        throw error;
      }
    },

    mergeTags: async (sourceTagIds: string[], targetTagId: string) => {
      try {
        const state = get();
        for (const bookmark of state.bookmarks) {
          const hasSource = bookmark.tagIds?.some((tid: string) => sourceTagIds.includes(tid));
          if (hasSource) {
            const newTagIds = [...new Set(
              (bookmark.tagIds || [])
                .filter((tid: string) => !sourceTagIds.includes(tid))
                .concat(targetTagId)
            )];
            await get().updateBookmark(bookmark.id, { tagIds: newTagIds });
          }
        }
        await tagStorage.deleteMany(sourceTagIds);
        await tagService.cleanupUnusedTags();
        await get().loadTags();
        await get().loadBookmarks();
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '合并标签失败' });
        throw error;
      }
    },

    deleteTags: async (tagIds: string[]) => {
      try {
        if (tagIds.length === 0) return;

        const deletedIds = await tagStorage.deleteMany(tagIds);
        const idSet = new Set(deletedIds);

        const state = get();
        let changed = false;
        const updatedBookmarks = state.bookmarks.map((b: any) => {
          const cleaned = (b.tagIds || []).filter((tid: string) => !idSet.has(tid));
          if (cleaned.length !== (b.tagIds || []).length) {
            changed = true;
            return { ...b, tagIds: cleaned };
          }
          return b;
        });
        if (changed) await bookmarkStorage.importBookmarks(updatedBookmarks);

        const updatedTagStats = { ...state.tagStats };
        for (const tid of idSet) {
          delete updatedTagStats[tid];
        }

        set(mergeWithFilteredBookmarks(get(), {
          tags: state.tags.filter((t: Tag) => !idSet.has(t.id)),
          bookmarks: updatedBookmarks,
          tagStats: updatedTagStats,
        }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '批量删除标签失败' });
        throw error;
      }
    },
  };
}
