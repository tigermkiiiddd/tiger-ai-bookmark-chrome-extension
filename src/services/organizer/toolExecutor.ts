/**
 * 智能整理 agent 的书签/分类工具执行器。
 * 标签类工具委托给 organizerTagTools，这里只实现书签与分类部分。
 * 所有写操作通过 emit 上报 OrganizerAction（含 undoData），撤销统一在 slice 层处理。
 */
import { TAG_TOOLS, executeTagTool, windowArgs } from '../organizerTagTools';
import { tagService } from '../tagService';
import { categoryService } from '../category';
import { tagStorage } from '../../core/storage/tagStorage';
import { bookmarkStorage } from '../../core/storage/bookmarks';
import { categoryStorage } from '../../core/storage/categories';
import { analyzeDuplicates } from '../deduplication';
import { buildTagPathByIdMap } from '../../utils/tagPath';
import {
  getCategoryScopeIds,
  formatCategoryTreeForAI,
  buildBookmarkCountMap,
  buildCategoryPathByIdMap,
  getDescendants,
} from '../../utils/categoryTreeBuilder';
import type { Bookmark, Category, Tag } from '../../types';
import type { OrganizerAction } from '../../types/organizer';
import { MAX_BATCH, MAX_DELETE_BATCH, MAX_ENRICH_BATCH, MAX_LIST_PAGE } from './constants';
import { assertEnrichConfigured, runEnrichPipeline } from '../enrichPipeline';
import { resolveCategoryByPath, resolveTagByPath, collectTagSubtreeIds } from './treePaths';
import { normalizeOverlapName, clusterNameOverlaps, type NameOverlapItem } from './overlapAnalysis';

function resolveBookmarks(args: Record<string, unknown>, state: any): Bookmark[] {
  const ids: string[] = Array.isArray(args.bookmarkIds) ? args.bookmarkIds.map(String) : [];
  const urls: string[] = Array.isArray(args.urls) ? args.urls.map((u) => String(u).trim().toLowerCase()) : [];
  if (ids.length === 0 && urls.length === 0) return [];
  const idSet = new Set(ids);
  const urlSet = new Set(urls);
  const all: Bookmark[] = state.bookmarks || [];
  return all.filter((b) => idSet.has(b.id) || (b.url && urlSet.has(b.url.trim().toLowerCase())));
}

function bookmarkLine(b: Bookmark, catPathMap: Map<string, string>, tagPathMap: Map<string, string>): string {
  const cat = b.categoryId ? catPathMap.get(b.categoryId) : undefined;
  const tags = (b.tagIds || []).map((id) => tagPathMap.get(id)).filter(Boolean).join(', ');
  return `[${b.id}] ${b.title || '(无标题)'} | ${b.url} | 分类: ${cat || '未分类'} | 标签: ${tags || '无'} | 评分: ${b.rating ? `${b.rating}星` : '无'}${b.isArchived ? ' | 已归档' : ''}`;
}

export async function executeOrganizerTool(
  name: string,
  args: Record<string, unknown>,
  storeGet: () => any,
  onAction?: (action: OrganizerAction) => void,
  storeSet?: (partial: any) => void,
  signal?: AbortSignal
): Promise<string> {
  // 标签工具 → 委托给标签工具执行器（撤销逻辑在 slice 层统一处理）
  if (TAG_TOOLS.some((t) => t.function.name === name)) {
    return executeTagTool(name, args, storeGet, onAction);
  }

  const state = storeGet();
  const now = Date.now();
  const actionId = `orgAct_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const emit = (type: OrganizerAction['type'], params: Record<string, unknown>, result: string, undoData?: Record<string, unknown>) => {
    onAction?.({ id: actionId, type, params, result, timestamp: now, status: 'executed', undoData });
  };

  switch (name) {
    // ── 读 ──
    case 'list_bookmarks': {
      const { offset, limit } = windowArgs(args, 20, MAX_LIST_PAGE);
      let list: Bookmark[] = (state.bookmarks || []) as Bookmark[];
      if (args.onlyArchived === true) {
        list = list.filter((b) => !!b.isArchived);
      } else if (!args.includeArchived) {
        list = list.filter((b) => !b.isArchived);
      }

      const text = String(args.text || '').trim().toLowerCase();
      if (text) {
        const words = text.split(/\s+/).filter(Boolean);
        list = list.filter((b) => {
          const hay = `${b.title || ''}\n${b.url || ''}\n${b.description || ''}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        });
      }
      const categories: Category[] = state.categories || [];
      const catPaths = [
        ...(args.categoryPath ? [String(args.categoryPath)] : []),
        ...(Array.isArray(args.categoryPaths) ? args.categoryPaths.map(String) : []),
      ];
      if (catPaths.length > 0) {
        const scope = new Set<string>();
        for (const p of catPaths) {
          const cat = resolveCategoryByPath(p, categories);
          if (!cat) return `未找到分类 "${p}"，可先用 create_category 创建`;
          getCategoryScopeIds(cat.id, categories).forEach((id) => scope.add(id));
        }
        list = list.filter((b) => b.categoryId && scope.has(b.categoryId));
      }
      const tagPathList = [
        ...(args.tagPath ? [String(args.tagPath)] : []),
        ...(Array.isArray(args.tagPaths) ? args.tagPaths.map(String) : []),
      ];
      if (tagPathList.length > 0) {
        const tags: any[] = state.tags || [];
        const sets: Set<string>[] = [];
        const missing: string[] = [];
        for (const p of tagPathList) {
          const tag = resolveTagByPath(p, tags);
          if (!tag) missing.push(p);
          else sets.push(collectTagSubtreeIds(tag.id, tags));
        }
        if (missing.length > 0) return `未找到标签 ${missing.map((m) => `"${m}"`).join('、')}`;
        if (args.tagMatch === 'all') {
          list = list.filter((b) => {
            const ids = new Set(b.tagIds || []);
            return sets.every((set) => {
              for (const id of set) if (ids.has(id)) return true;
              return false;
            });
          });
        } else {
          const union = new Set<string>();
          sets.forEach((set) => set.forEach((id) => union.add(id)));
          list = list.filter((b) => (b.tagIds || []).some((id) => union.has(id)));
        }
      }
      if (args.status === 'active' || args.status === 'dead') {
        list = list.filter((b) => b.status === args.status);
      }
      const minRating = Number(args.minRating);
      if (Number.isFinite(minRating) && minRating > 0) {
        list = list.filter((b) => (b.rating ?? 0) >= minRating);
      }
      if (args.hasTags === true) list = list.filter((b) => (b.tagIds || []).length > 0);
      else if (args.hasTags === false) list = list.filter((b) => (b.tagIds || []).length === 0);
      const maxTags = Number(args.maxTags);
      if (Number.isFinite(maxTags) && maxTags >= 0) {
        list = list.filter((b) => (b.tagIds || []).length <= maxTags);
      }
      if (args.hasCategory === true) list = list.filter((b) => !!b.categoryId);
      else if (args.hasCategory === false) list = list.filter((b) => !b.categoryId);

      const catPathMap = buildCategoryPathByIdMap(categories);
      const tagPathMap = buildTagPathByIdMap(state.tags || []);
      const total = list.length;
      const slice = list.slice(offset, offset + limit);
      const lines = slice.map((b) => bookmarkLine(b, catPathMap, tagPathMap));
      return `[total=${total}][窗口 ${offset + 1}-${Math.min(offset + limit, total)}]\n${lines.join('\n') || '(空)'}`;
    }

    case 'get_bookmark_details': {
      const ids: string[] = Array.isArray(args.ids) ? args.ids.map(String).slice(0, 10) : [];
      const urls: string[] = Array.isArray(args.urls) ? args.urls.map((u) => String(u).trim().toLowerCase()).slice(0, 10) : [];
      if (ids.length === 0 && urls.length === 0) return '请提供 ids 或 urls（最多 10 个）';
      const idSet = new Set(ids);
      const urlSet = new Set(urls);
      const all: Bookmark[] = state.bookmarks || [];
      const found = all.filter((b) => idSet.has(b.id) || (b.url && urlSet.has(b.url.trim().toLowerCase())));
      if (found.length === 0) return '未找到对应书签';
      const catPathMap = buildCategoryPathByIdMap(state.categories || []);
      const tagPathMap = buildTagPathByIdMap(state.tags || []);
      const lines = found.map((b) => {
        const cat = b.categoryId ? catPathMap.get(b.categoryId) : undefined;
        const tags = (b.tagIds || []).map((id) => tagPathMap.get(id)).filter(Boolean).join(', ');
        return `[${b.id}] ${b.title || '(无标题)'}\n  url: ${b.url}\n  描述: ${b.description || '无'}\n  分类: ${cat || '未分类'} | 标签: ${tags || '无'}\n  评分: ${b.rating ? `${b.rating}星` : '未评分'} | 状态: ${b.status}${b.isArchived ? '（已归档）' : ''} | 创建于: ${new Date(b.createdAt).toLocaleDateString()}`;
      });
      return lines.join('\n\n');
    }

    case 'list_categories': {
      const categories: Category[] = state.categories || [];
      if (categories.length === 0) return '(暂无分类)';
      const countMap = buildBookmarkCountMap((state.bookmarks || []) as Bookmark[]);
      const lines = formatCategoryTreeForAI(categories, countMap).split('\n').filter(Boolean);
      const { offset, limit } = windowArgs(args, 30, MAX_LIST_PAGE);
      const total = lines.length;
      const slice = lines.slice(offset, offset + limit);
      return `[totalNodes=${total}][窗口 ${offset + 1}-${Math.min(offset + limit, total)}]\n${slice.join('\n')}`;
    }

    case 'find_structure_overlap': {
      const scope = String(args.scope || 'all');
      const { offset, limit } = windowArgs(args, 10, 20);
      const categories: Category[] = state.categories || [];
      const tags: Tag[] = state.tags || [];
      const bookmarks = (state.bookmarks || []) as Bookmark[];

      const catCount = new Map<string, number>();
      bookmarks.forEach((b) => {
        if (b.categoryId) catCount.set(b.categoryId, (catCount.get(b.categoryId) || 0) + 1);
      });
      const tagCount = new Map<string, number>();
      bookmarks.forEach((b) => {
        (b.tagIds || []).forEach((tid) => tagCount.set(tid, (tagCount.get(tid) || 0) + 1));
      });

      const catPathMap = buildCategoryPathByIdMap(categories);
      const tagPathMap = buildTagPathByIdMap(tags);

      interface LabeledGroup { label: '分类' | '标签'; group: NameOverlapItem[] }
      const allGroups: LabeledGroup[] = [];
      if (scope !== 'tags' && categories.length > 0) {
        const items: NameOverlapItem[] = categories.map((c) => ({
          id: c.id,
          name: c.name,
          path: catPathMap.get(c.id) || c.name,
          count: catCount.get(c.id) || 0,
        }));
        clusterNameOverlaps(items).forEach((g) => allGroups.push({ label: '分类', group: g }));
      }
      if (scope !== 'categories' && tags.length > 0) {
        const items: NameOverlapItem[] = tags.map((tg) => ({
          id: tg.id,
          name: tg.name,
          path: tagPathMap.get(tg.id) || tg.name,
          count: tagCount.get(tg.id) || 0,
        }));
        clusterNameOverlaps(items).forEach((g) => allGroups.push({ label: '标签', group: g }));
      }
      if (allGroups.length === 0) return '未发现分类/标签命名重叠（名称相同或包含的组）';

      const total = allGroups.length;
      const slice = allGroups.slice(offset, offset + limit);
      const lines = slice.map(({ label, group }, i) => {
        const items = group.map((it) => `   - ${it.path} (${it.count}书签)`).join('\n');
        return `${offset + i + 1}. [${label}] "${normalizeOverlapName(group[0].name)}":\n${items}`;
      });
      return `[totalGroups=${total}][窗口 ${offset + 1}-${Math.min(offset + limit, total)}]\n${lines.join('\n\n')}`;
    }

    case 'find_duplicates': {
      const { offset, limit } = windowArgs(args, 10, 20);
      const active = ((state.bookmarks || []) as Bookmark[]).filter((b) => !b.isArchived);
      const analysis = analyzeDuplicates(active);
      const groups = [...analysis.exactGroups, ...analysis.similarGroups];
      const total = groups.length;
      if (total === 0) return '未发现重复/相似书签';
      const slice = groups.slice(offset, offset + limit);
      const lines = slice.map((g) => {
        const samples = g.bookmarks.slice(0, 3).map((b) => `[${b.id}] ${b.title || '(无标题)'} | ${b.url}`).join('\n    ');
        const more = g.bookmarks.length > 3 ? `\n    …还有 ${g.bookmarks.length - 3} 条` : '';
        return `${g.type === 'exact' ? '[完全重复]' : '[相似]'} (${g.bookmarks.length} 条)\n    ${samples}${more}`;
      });
      return `[totalGroups=${total}][窗口 ${offset + 1}-${Math.min(offset + limit, total)}]\n${lines.join('\n\n')}`;
    }

    // ── 写：书签 ──
    case 'move_bookmarks_to_category': {
      const bookmarks = resolveBookmarks(args, state);
      if (bookmarks.length === 0) return '未找到对应书签，请先用 list_bookmarks 确认';
      if (bookmarks.length > MAX_BATCH) return `一次最多移动 ${MAX_BATCH} 个，当前 ${bookmarks.length} 个，请分批调用`;
      const categories: Category[] = state.categories || [];
      const target = resolveCategoryByPath(String(args.categoryPath || ''), categories);
      if (!target) return `未找到分类 "${args.categoryPath}"，可先用 create_category 创建`;

      const items = bookmarks.map((b) => ({ id: b.id, oldCategoryId: b.categoryId ?? null }));
      await state.updateBookmarksBatch(
        items.map((it) => ({ id: it.id, patch: { categoryId: target.id } as Partial<Bookmark> }))
      );
      const result = `已将 ${bookmarks.length} 个书签移到分类 "${target.name}"`;
      emit('move_bookmarks', { count: bookmarks.length, categoryPath: String(args.categoryPath) }, result, { items });
      return result;
    }

    case 'add_tags_to_bookmarks': {
      const bookmarks = resolveBookmarks(args, state);
      if (bookmarks.length === 0) return '未找到对应书签，请先用 list_bookmarks 确认';
      if (bookmarks.length > MAX_BATCH) return `一次最多处理 ${MAX_BATCH} 个，当前 ${bookmarks.length} 个，请分批调用`;
      const tagPaths: string[] = Array.isArray(args.tagPaths) ? args.tagPaths.map((p) => String(p).trim()).filter(Boolean) : [];
      if (tagPaths.length === 0) return '请提供 tagPaths（如 ["技术/前端"]）';

      const newTagIds = await tagService.ensureTagIds(tagPaths); // 直接写 tagStorage → 刷新 store
      storeSet?.({ tags: await tagStorage.getAll() });

      const items = bookmarks.map((b) => ({ id: b.id, oldTagIds: [...(b.tagIds || [])] }));
      for (const b of bookmarks) {
        const merged = Array.from(new Set([...(b.tagIds || []), ...newTagIds]));
        await bookmarkStorage.updateBookmark(b.id, { tagIds: merged });
      }
      await state.loadBookmarks({ silent: true });
      const result = `已给 ${bookmarks.length} 个书签添加标签：${tagPaths.join(', ')}`;
      emit('add_tags', { count: bookmarks.length, tagPaths }, result, { items });
      return result;
    }

    case 'remove_tags_from_bookmarks': {
      const bookmarks = resolveBookmarks(args, state);
      if (bookmarks.length === 0) return '未找到对应书签，请先用 list_bookmarks 确认';
      if (bookmarks.length > MAX_BATCH) return `一次最多处理 ${MAX_BATCH} 个，当前 ${bookmarks.length} 个，请分批调用`;
      const tagPaths: string[] = Array.isArray(args.tagPaths) ? args.tagPaths.map((p) => String(p).trim()).filter(Boolean) : [];
      if (tagPaths.length === 0) return '请提供 tagPaths';

      const tags: any[] = state.tags || [];
      const targetIds = new Set<string>();
      for (const path of tagPaths) {
        const segs = path.split('/').map((s) => s.trim()).filter(Boolean);
        let tag: any | undefined;
        for (const seg of segs) {
          if (!tag) {
            tag = tags.find((t) => t.name === seg && !t.parentId);
          } else {
            tag = tags.find((t) => t.name === seg && t.parentId === tag.id);
          }
        }
        if (tag) targetIds.add(tag.id);
      }
      if (targetIds.size === 0) return `未找到标签：${tagPaths.join(', ')}`;

      const items = bookmarks.map((b) => ({ id: b.id, oldTagIds: [...(b.tagIds || [])] }));
      for (const b of bookmarks) {
        const kept = (b.tagIds || []).filter((id) => !targetIds.has(id));
        await bookmarkStorage.updateBookmark(b.id, { tagIds: kept });
      }
      await state.loadBookmarks({ silent: true });
      const result = `已从 ${bookmarks.length} 个书签移除标签：${tagPaths.join(', ')}`;
      emit('remove_tags', { count: bookmarks.length, tagPaths }, result, { items });
      return result;
    }

    case 'set_bookmark_ratings': {
      const bookmarks = resolveBookmarks(args, state);
      if (bookmarks.length === 0) return '未找到对应书签，请先用 list_bookmarks 确认';
      if (bookmarks.length > MAX_BATCH) return `一次最多处理 ${MAX_BATCH} 个，当前 ${bookmarks.length} 个，请分批调用`;
      const rating = Number(args.rating);
      // 评分体系为半星制（StarRating 0.5 步进）：只接受 0-5 内 0.5 的整数倍
      if (!Number.isInteger(rating * 2) || rating < 0 || rating > 5) return 'rating 必须是 0-5 内 0.5 的整数倍（如 4.5；0=清除评分）';

      const items = bookmarks.map((b) => ({ id: b.id, oldRating: b.rating ?? null }));
      await state.updateBookmarksBatch(
        items.map((it) => ({ id: it.id, patch: { rating: rating > 0 ? rating : undefined } as Partial<Bookmark> }))
      );
      const result = rating > 0
        ? `已把 ${bookmarks.length} 个书签评为 ${rating} 星`
        : `已清除 ${bookmarks.length} 个书签的评分`;
      emit('set_ratings', { count: bookmarks.length, rating }, result, { items });
      return result;
    }

    case 'enrich_bookmarks': {
      const bookmarks = resolveBookmarks(args, state);
      if (bookmarks.length === 0) return '未找到对应书签，请先用 list_bookmarks 确认';
      if (bookmarks.length > MAX_ENRICH_BATCH) return `一次最多触发 ${MAX_ENRICH_BATCH} 个书签的 AI 更新，当前 ${bookmarks.length} 个，请分批调用`;

      const items = bookmarks.map((b) => ({
        id: b.id,
        oldTagIds: [...(b.tagIds || [])],
        oldCategoryId: b.categoryId ?? null,
        oldAiGenerated: b.aiGenerated,
        wasArchived: !!b.isArchived,
        oldArchivedAt: b.archivedAt ?? null,
      }));

      assertEnrichConfigured(state.settings);
      const batchIdSet = new Set(bookmarks.map((b) => b.id));
      const syncEnrichingIds = (activeIds: string[]) => {
        const current = storeGet().enrichingBookmarkIds;
        const others = Array.isArray(current)
          ? current.filter((id: string) => !batchIdSet.has(id))
          : [];
        storeSet?.({ enrichingBookmarkIds: [...others, ...activeIds] });
      };

      // 四段流水线：可达预筛 → 拉取（同域串行）→ AI（按端点声明并发+错峰）→ 串行写回
      let pipelineResult;
      try {
        pipelineResult = await runEnrichPipeline(bookmarks, state.settings, {
          signal,
          onActiveIdsChange: syncEnrichingIds,
        });
      } finally {
        syncEnrichingIds([]);
      }
      const { succeeded, failed, skippedCount } = pipelineResult;

      // enrich 直接写 storage 且可能新建标签与分类：刷新 tags/categories/stats 后再格式化
      const [freshCategories, freshTags, freshStats] = await Promise.all([
        categoryStorage.getAll(),
        tagStorage.getAll(),
        bookmarkStorage.getCategoryStats(),
      ]);
      storeSet?.({
        categories: freshCategories,
        tags: freshTags,
        categoryStats: freshStats,
      });
      await state.loadBookmarks({ silent: true });

      const catPathMap = buildCategoryPathByIdMap(freshCategories);
      const tagPathMap = buildTagPathByIdMap(freshTags);
      const lines = succeeded.map(({ bookmark, updates }) => {
        const tags = (updates.tagIds || []).map((id) => tagPathMap.get(id)).filter(Boolean).join(', ');
        const cat = updates.categoryId ? catPathMap.get(updates.categoryId) : undefined;
        const desc = typeof updates.aiGenerated?.summary === 'string' && updates.aiGenerated.summary
          ? `；摘要：${updates.aiGenerated.summary.slice(0, 60)}`
          : '';
        return `✓ [${bookmark.id}] ${bookmark.title || bookmark.url}：分类 → ${cat || '未分类'}；标签 → ${tags || '无'}${desc}`;
      });
      lines.push(...failed.map(({ bookmark, reason }) => `✗ [${bookmark.id}] ${bookmark.title || bookmark.url}：${reason}`));
      if (skippedCount > 0) lines.push(`（用户已停止，剩余 ${skippedCount} 本未处理）`);
      const summary = `AI 更新完成（成功 ${succeeded.length}/${bookmarks.length}）`;
      // 撤销只回滚成功修改过的书签；失败书签未被改动
      const undoItems = items.filter((it) => succeeded.some(({ id }) => id === it.id));
      emit('enrich_bookmarks', { count: bookmarks.length, succeeded: succeeded.length }, `${summary}：\n${lines.join('\n')}`, { items: undoItems });
      return `${summary}：\n${lines.join('\n')}`;
    }

    case 'create_category': {
      const path = String(args.path || '').trim();
      if (!path) return '请提供 path（如 "技术/AI"）';
      const segments = path.split('/').map((s) => s.trim()).filter(Boolean);
      let parentId: string | null = null;
      let currentId: string | undefined;
      const createdIds: string[] = [];

      for (const seg of segments) {
        const st = storeGet();
        const existing = (st.categories as Category[]).find((c) => c.name === seg && c.parentId === parentId);
        if (existing) {
          currentId = existing.id;
          parentId = existing.id;
          continue;
        }
        if (parentId === null) {
          currentId = await st.createCategory(seg);
        } else {
          await st.createSubCategory(parentId, seg);
          const after = (storeGet().categories as Category[]).find((c) => c.name === seg && c.parentId === parentId);
          if (!after) return `创建子分类 "${seg}" 失败`;
          currentId = after.id;
        }
        if (!currentId) return `创建分类 "${seg}" 失败`;
        createdIds.push(currentId);
        parentId = currentId;
      }

      const result = `已确保分类存在: "${path}"${createdIds.length ? `（新建 ${createdIds.length} 级）` : '（复用已有）'}`;
      if (createdIds.length > 0) {
        emit('create_category', { path }, result, { createdIds });
      }
      return result;
    }

    case 'merge_categories': {
      const sourcePath = String(args.sourcePath || '').trim();
      const targetPath = String(args.targetPath || '').trim();
      if (!sourcePath || !targetPath) return '请提供 sourcePath 和 targetPath';
      const categories: Category[] = state.categories || [];
      const source = resolveCategoryByPath(sourcePath, categories);
      const target = resolveCategoryByPath(targetPath, categories);
      if (!source) return `未找到源分类 "${sourcePath}"`;
      if (!target) return `未找到目标分类 "${targetPath}"，可先用 create_category 创建`;
      if (source.id === target.id) return '源与目标是同一分类';

      const descendants = getDescendants(source.id, categories).map((d) => d.id);
      if (descendants.includes(target.id)) return '目标分类在源分类的子树内，不能合并';
      const children = categories.filter((c) => c.parentId === source.id);
      if (children.length > 0) return `源分类含子分类（${children.map((c) => c.name).join(', ')}），请先移动子分类再合并`;

      await categoryService.mergeCategories(source.id, target.id); // 直接写 storage → 刷新 store
      await state.loadBookmarks({ silent: true });
      storeSet?.({ categories: await categoryStorage.getAll() });
      const result = `已把 "${sourcePath}" 合并进 "${targetPath}"（源分类已删除，此操作不支持自动撤销）`;
      emit('merge_categories', { sourcePath, targetPath }, result);
      return result;
    }

    case 'archive_bookmarks': {
      const bookmarks = resolveBookmarks(args, state).filter((b) => !b.isArchived);
      if (bookmarks.length === 0) return '未找到可归档的书签（可能已全部归档）';
      if (bookmarks.length > MAX_BATCH) return `一次最多处理 ${MAX_BATCH} 个，当前 ${bookmarks.length} 个，请分批调用`;
      const items = bookmarks.map((b) => ({ id: b.id, wasArchived: !!b.isArchived, oldArchivedAt: b.archivedAt ?? null }));
      await state.updateBookmarksBatch(
        items.map((it) => ({ id: it.id, patch: { isArchived: true, archivedAt: Date.now() } as Partial<Bookmark> }))
      );
      const result = `已归档 ${bookmarks.length} 个书签`;
      emit('archive_bookmarks', { count: bookmarks.length }, result, { items });
      return result;
    }

    case 'restore_bookmarks': {
      const all: Bookmark[] = state.bookmarks || [];
      const targets = resolveBookmarks(args, state).filter((b) => b.isArchived);
      if (targets.length === 0) return `未找到已归档的书签（库中共 ${all.length} 个书签，请确认 ids/urls）`;
      if (targets.length > MAX_BATCH) return `一次最多处理 ${MAX_BATCH} 个，当前 ${targets.length} 个，请分批调用`;
      const items = targets.map((b) => ({ id: b.id, wasArchived: !!b.isArchived, oldArchivedAt: b.archivedAt ?? null }));
      await state.updateBookmarksBatch(
        items.map((it) => ({ id: it.id, patch: { isArchived: false, archivedAt: undefined } as Partial<Bookmark> }))
      );
      const result = `已恢复 ${targets.length} 个书签`;
      emit('restore_bookmarks', { count: targets.length }, result, { items });
      return result;
    }

    case 'delete_bookmarks': {
      const bookmarks = resolveBookmarks(args, state);
      if (bookmarks.length === 0) return '未找到对应书签，请先用 list_bookmarks 确认';
      if (bookmarks.length > MAX_DELETE_BATCH) return `一次最多删除 ${MAX_DELETE_BATCH} 个，当前 ${bookmarks.length} 个，请分批调用`;
      const ids = bookmarks.map((b) => b.id);
      await state.batchDeleteBookmarks(ids);
      const result = `已删除 ${bookmarks.length} 个书签（拒绝可自动恢复）`;
      emit('delete_bookmarks', { count: bookmarks.length }, result, { bookmarks });
      return result;
    }

    default:
      return `未知工具: ${name}`;
  }
}
