import { aiBridge } from '../../core/ai';
import { runEnrichPipeline } from '../../services/enrichPipeline';
import { screenshotService } from '../../services/screenshotService';
import { mergeWithFilteredBookmarks } from '../actions/filterActions';
import { tagService } from '../../services/tagService';
import { bookmarkStorage } from '../../core/storage/bookmarks';
import { categoryStorage } from '../../core/storage/categories';
import { checkpointManager } from '../../utils/CheckpointManager';
import { notificationManager } from '../../utils/NotificationManager';
import { buildCategoryArchiveContext } from '../../utils/buildCategoryArchiveContext';
import { applyAICategoryFromAnalysis as resolveCategoryIdFromAnalysis } from '../../utils/applyAICategoryFromAnalysis';
import {
  enrichBookmarkWithAI,
  ensureBookmarkThumbnail,
} from '../../utils/bookmarkAiEnrich';
import { PAGE_CAPTURE_PREVIEW_PATCH } from '../../utils/bookmarkThumbnail';
import { bookmarkNeedsAiArchiveRun } from '../../utils/aiArchive';

const CONCURRENT_STAGGER_MS = 500;
let activeArchiveAbort: AbortController | null = null;

export const aiArchiveInitialState = {
  enrichingBookmarkIds: [] as string[],
  aiArchiveProgress: {
    isActive: false,
    isPaused: false,
    current: 0,
    total: 0,
    currentBookmark: '',
    successCount: 0,
    failureCount: 0,
    skippedCount: 0,
    completedCount: 0,
    errors: [] as Array<{ bookmarkId: string; message: string; retryCount: number; timestamp: number }>,
    startTime: 0,
    estimatedTimeRemaining: 0,
    processedIds: [] as string[],
    succeededIds: [] as string[],
    skippedIds: [] as string[],
    processingBookmarkId: [] as string[],
    currentIndex: 0
  },
  batchScreenshotProgress: {
    isActive: false,
    isPaused: false,
    current: 0,
    total: 0,
    currentBookmark: '',
    successCount: 0,
    failureCount: 0,
    skippedCount: 0,
  },
  aiArchiveGroomingProgress: {
    isActive: false,
    processed: 0,
    total: 0,
    currentBookmark: '',
    errors: [] as Array<{ bookmarkId: string; message: string }>
  },
  lastBatchResult: null as import('../../types').BatchResult | null,
  showRecoveryModal: false,
  recoveryInfo: null as any,
};

async function applyAICategoryFromAnalysis(
  analysis: any,
  set: (partial: any) => void
): Promise<string | undefined> {
  const categoryId = await resolveCategoryIdFromAnalysis(analysis);
  if (categoryId) {
    const categories = await categoryStorage.getAll();
    set({ categories });
  }
  return categoryId;
}

export function createAIArchiveSlice(
  set: (partial: any) => void,
  get: () => any
) {
  const applyEnrichUpdatesToStore = async (id: string, updates: Record<string, unknown>) => {
    const currentState = get();
    const updatedBookmarks = currentState.bookmarks.map((b: { id: string }) =>
      b.id === id
        ? { ...b, ...updates, updatedAt: (updates.updatedAt as number | undefined) ?? Date.now() }
        : b
    );
    set(mergeWithFilteredBookmarks(get(), { bookmarks: updatedBookmarks }));

    if (updates.categoryId !== undefined) {
      const [categories, categoryStats] = await Promise.all([
        categoryStorage.getAll(),
        bookmarkStorage.getCategoryStats(),
      ]);
      set(mergeWithFilteredBookmarks(get(), {
        categories,
        categoryStats,
        bookmarks: get().bookmarks,
      }));
    }

    if (updates.tagIds !== undefined) {
      await get().loadTags();
    }
  };

  return {
    analyzeWithAI: async (url: string, content?: string) => {
      const { settings, tags } = get();
      const categoryContext = buildCategoryArchiveContext(get());
      return await aiBridge.analyzeContent(settings, content || url, url, undefined, categoryContext, tags);
    },

    autoTagBookmark: async (id: string, content: string, url: string) => {
      set({ error: null });
      try {
        const { settings, bookmarks } = get();

        let bookmark = bookmarks.find((b: any) => b.id === id);
        if (!bookmark) {
          await get().loadBookmarks();
          bookmark = get().bookmarks.find((b: any) => b.id === id);
        }

        let imagePreviewUrl: string | undefined;
        if (bookmark) {
          const withThumbnail = await ensureBookmarkThumbnail(bookmark);
          imagePreviewUrl = withThumbnail.imagePreviewUrl;
        }

        const { tags } = get();
        const categoryContext = buildCategoryArchiveContext(get());
        const tagCounts = await tagService.getTagCounts();
        console.debug('🤖 AI归档开始:', { id, content: content?.substring(0, 100), url });

        const result = await aiBridge.analyzeContent(settings, content, url, undefined, categoryContext, tags, tagCounts);

        console.debug('🤖 AI分析结果:', {
          tags: result.tags,
          category: result.category,
          categoryDecision: result.categoryDecision,
          categoryReason: result.categoryReason,
          keywords: result.keywords,
          summary: result.summary?.substring(0, 100)
        });

        const categoryId = await applyAICategoryFromAnalysis(result, set);

        const tagIds = await tagService.ensureTagIds(result.tags);
        await get().loadTags();
        await get().updateBookmark(id, {
          tagIds,
          categoryId,
          aiGenerated: result,
          ...(imagePreviewUrl
            ? { imagePreviewUrl, ...PAGE_CAPTURE_PREVIEW_PATCH }
            : {}),
        });

        console.debug('🤖 书签更新完成:', { id, categoryId: get().bookmarks.find((b: any) => b.id === id)?.categoryId });
      } catch (error) {
        console.error('🤖 AI归档失败:', error);
        set({ error: error instanceof Error ? error.message : 'AI分析失败' });
      }
    },

    batchAIArchiveBookmarks: async (ids: string[]) => {
      const { settings, bookmarks } = get();

      const startTime = Date.now();
      const byId = new Map(bookmarks.map((b: any) => [b.id, b] as [string, any]));
      const allSelectedBookmarks = ids
        .map(id => byId.get(id))
        .filter((b): b is any => !!b);
      const bookmarksToProcess = allSelectedBookmarks.filter((b: any) =>
        bookmarkNeedsAiArchiveRun(b)
      );
      const skippedCount = allSelectedBookmarks.length - bookmarksToProcess.length;

      set({
        error: null,
        aiArchiveProgress: {
          isActive: true,
          isPaused: false,
          current: 0,
          total: bookmarksToProcess.length,
          currentBookmark: '',
          successCount: 0,
          failureCount: 0,
          skippedCount,
          completedCount: 0,
          errors: [],
          startTime,
          estimatedTimeRemaining: 0,
          processedIds: [],
          succeededIds: [],
          skippedIds: [],
          processingBookmarkId: [],
          currentIndex: 0
        },
        lastBatchResult: null,
      });

      if (bookmarksToProcess.length === 0) {
        set({
          lastBatchResult: {
            total: allSelectedBookmarks.length,
            successCount: 0,
            failureCount: 0,
            skippedCount: skippedCount,
            errors: [],
          },
          aiArchiveProgress: {
            isActive: false,
            isPaused: false,
            current: 0,
            total: 0,
            currentBookmark: '',
            successCount: 0,
            failureCount: 0,
            skippedCount: 0,
            completedCount: 0,
            errors: [],
            startTime: 0,
            estimatedTimeRemaining: 0,
            processedIds: [],
            succeededIds: [],
            skippedIds: [],
            processingBookmarkId: [],
            currentIndex: 0
          },
          selectedBookmarks: [],
        });
        return;
      }

      try {
        await aiBridge.ensureReady(settings);

        if (!get().aiArchiveProgress?.isActive) {
          return;
        }

        await get().processArchiveQueue(bookmarksToProcess);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'An unexpected error occurred during batch processing.';
        console.error('Batch AI archiving failed:', error);
        set({
          error: message,
          aiArchiveProgress: {
            ...get().aiArchiveProgress!,
            isActive: false,
            failureCount: get().aiArchiveProgress!.failureCount + 1
          },
        });
      }
    },

    processArchiveQueue: async (bookmarksToProcess: any[]) => {
      const state = get();
      const { settings } = state;

      const sessionId = `archive_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      checkpointManager.setSessionId(sessionId);

      let successCount = 0;
      let failureCount = 0;
      let skippedCount = 0;
      const errors: any[] = [];
      const succeededIds: string[] = [];
      const skippedIds: string[] = [];
      const processedIds: string[] = [];
      const settledIdSet = new Set<string>();
      let processingIds: string[] = [];
      const startTime = Date.now();
      let lastProgressFlush = 0;
      const PROGRESS_THROTTLE_MS = 500;

      const batchIdSet = new Set<string>(bookmarksToProcess.map((b: any) => b.id));
      const syncEnrichingIds = (activeIds: string[]) => {
        processingIds = activeIds;
        set((s: any) => {
          const prev: string[] = Array.isArray(s.enrichingBookmarkIds) ? s.enrichingBookmarkIds : [];
          const others = prev.filter((id) => !batchIdSet.has(id));
          return { enrichingBookmarkIds: [...others, ...activeIds] };
        });
      };

      const flushProgressStats = (force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressFlush < PROGRESS_THROTTLE_MS) return;
        lastProgressFlush = now;
        const completed = successCount + failureCount + skippedCount;
        set({
          aiArchiveProgress: {
            ...get().aiArchiveProgress!,
            processingBookmarkId: [...processingIds],
            successCount,
            failureCount,
            skippedCount,
            completedCount: completed,
            current: completed,
            errors,
            succeededIds,
            skippedIds,
            processedIds,
            estimatedTimeRemaining: completed > 0
              ? Math.round(((now - startTime) / completed) * (bookmarksToProcess.length - completed) / 1000)
              : 0,
          },
        });
      };

      const maybeSaveCheckpoint = async () => {
        const completed = successCount + failureCount + skippedCount;
        if (completed === 0 || completed % 10 !== 0) return;
        const remaining = bookmarksToProcess.filter((b: any) => !settledIdSet.has(b.id));
        await checkpointManager.saveCheckpoint({
          sessionId,
          currentIndex: completed,
          totalBookmarks: bookmarksToProcess.length,
          bookmarkQueue: remaining,
          successCount,
          failureCount,
          skippedCount,
          failedBookmarks: errors,
          startTime,
          isPaused: false,
        });
      };

      const runnable: any[] = [];
      for (const bookmark of bookmarksToProcess) {
        if (!bookmarkNeedsAiArchiveRun(bookmark)) {
          skippedCount++;
          skippedIds.push(bookmark.id);
          processedIds.push(bookmark.id);
          settledIdSet.add(bookmark.id);
        } else {
          runnable.push(bookmark);
        }
      }
      if (skippedCount > 0) {
        flushProgressStats(true);
      }

      const abort = new AbortController();
      activeArchiveAbort = abort;

      try {
        if (runnable.length > 0) {
          await runEnrichPipeline(runnable, settings, {
            signal: abort.signal,
            classifyUnreachableAsSkipped: true,
            sendIntervalMs: settings.aiProcessingDelay === 0 ? 0 : CONCURRENT_STAGGER_MS,
            waitIfPaused: async () => {
              while (get().aiArchiveProgress?.isPaused && get().aiArchiveProgress?.isActive) {
                await new Promise((r) => setTimeout(r, 200));
              }
            },
            onActiveIdsChange: (activeIds) => {
              syncEnrichingIds(activeIds);
              flushProgressStats();
            },
            onItemSuccess: async (bookmark, updates) => {
              if (!get().aiArchiveProgress?.isActive || abort.signal.aborted) return;
              await applyEnrichUpdatesToStore(bookmark.id, updates as Record<string, unknown>);
              successCount++;
              succeededIds.push(bookmark.id);
              processedIds.push(bookmark.id);
              settledIdSet.add(bookmark.id);
              flushProgressStats(true);
              await maybeSaveCheckpoint();
            },
            onItemSkipped: async (bookmark, reason) => {
              if (!get().aiArchiveProgress?.isActive || abort.signal.aborted) return;
              console.warn(`跳过不可达链接: ${bookmark.title}`, reason);
              skippedCount++;
              skippedIds.push(bookmark.id);
              processedIds.push(bookmark.id);
              settledIdSet.add(bookmark.id);
              flushProgressStats(true);
              await maybeSaveCheckpoint();
            },
            onItemError: async (bookmark, reason) => {
              if (!get().aiArchiveProgress?.isActive || abort.signal.aborted) return;
              console.error(`处理书签失败: ${bookmark.title}`, reason);
              failureCount++;
              processedIds.push(bookmark.id);
              settledIdSet.add(bookmark.id);
              errors.push({
                bookmarkId: bookmark.id,
                bookmarkTitle: bookmark.title,
                message: reason || '未知错误',
                timestamp: Date.now(),
                retryCount: 0,
              });
              flushProgressStats(true);
              await maybeSaveCheckpoint();
            },
          });
        }

        if (!get().aiArchiveProgress?.isActive || abort.signal.aborted) return;

        const duration = Date.now() - startTime;
        const finalResult = {
          total: bookmarksToProcess.length,
          successCount,
          failureCount,
          skippedCount,
          errors,
          duration,
        };

        syncEnrichingIds([]);
        set({
          aiArchiveProgress: {
            ...get().aiArchiveProgress!,
            isActive: false,
            processingBookmarkId: [],
            current: bookmarksToProcess.length,
            successCount,
            failureCount,
            skippedCount,
            completedCount: successCount + failureCount + skippedCount,
            errors,
          },
          lastBatchResult: finalResult,
          selectedBookmarks: [],
        });

        await checkpointManager.clearCheckpoint();

        if (successCount > 0) {
          notificationManager.showSuccess(
            '批量归档完成',
            `成功处理 ${successCount} 个书签${failureCount > 0 ? `，失败 ${failureCount} 个` : ''}`
          );
        } else if (failureCount > 0) {
          notificationManager.showError(
            '批量归档失败',
            `处理失败 ${failureCount} 个书签`
          );
        }

        await Promise.all([
          get().loadBookmarks({ silent: true }),
          get().loadCategories(),
        ]);
      } catch (error) {
        console.error('批量归档过程中发生错误:', error);
        syncEnrichingIds([]);

        set({
          aiArchiveProgress: {
            ...get().aiArchiveProgress!,
            isActive: false,
            processingBookmarkId: [],
            failureCount: failureCount + 1,
          },
          error: error instanceof Error ? error.message : '批量归档过程中发生未知错误',
        });

        notificationManager.showError(
          '批量归档错误',
          error instanceof Error ? error.message : '处理过程中发生未知错误'
        );

        throw error;
      } finally {
        if (activeArchiveAbort === abort) {
          activeArchiveAbort = null;
        }
      }
    },

    aiArchiveBookmark: async (id: string, cachedContext?: any) => {
      let bookmark = get().bookmarks.find((b: any) => b.id === id);

      if (!bookmark) {
        await get().loadBookmarks();
        bookmark = get().bookmarks.find((b: any) => b.id === id);
      }

      if (!bookmark) {
        throw new Error(`书签不存在: ${id}`);
      }

      set((s: any) => ({
        enrichingBookmarkIds: s.enrichingBookmarkIds?.includes(id)
          ? s.enrichingBookmarkIds
          : [...(s.enrichingBookmarkIds || []), id],
      }));

      try {
        const updates = await enrichBookmarkWithAI(id, {
          setAiArchived: true,
          cachedContext,
        });

        await applyEnrichUpdatesToStore(id, updates as Record<string, unknown>);

        return updates;
      } catch (error) {
        console.error('AI归档书签失败:', error);
        throw error;
      } finally {
        set((s: any) => ({
          enrichingBookmarkIds: (s.enrichingBookmarkIds || []).filter((x: string) => x !== id),
        }));
      }
    },

    startAutoArchive: async () => {
      const state = get();
      const visible = state.getFilteredBookmarks();
      const unprocessedBookmarks = visible.filter((bookmark: any) =>
        bookmarkNeedsAiArchiveRun(bookmark)
      );

      if (unprocessedBookmarks.length === 0) {
        notificationManager.showInfo('没有需要归档的书签', '当前列表中的书签均已归档或链接失效');
        return;
      }

      const bookmarkIds = unprocessedBookmarks.map((b: any) => b.id);
      await get().batchAIArchiveBookmarks(bookmarkIds);
    },

    pauseArchive: () => {
      const state = get();
      if (state.aiArchiveProgress?.isActive) {
        set({
          aiArchiveProgress: {
            ...state.aiArchiveProgress!,
            isPaused: true
          }
        });
      }
    },

    resumeArchive: async () => {
      const state = get();
      if (state.aiArchiveProgress?.isPaused) {
        const hasActiveQueue = state.aiArchiveProgress.isActive;
        set({
          aiArchiveProgress: {
            ...state.aiArchiveProgress!,
            isPaused: false
          }
        });

        if (hasActiveQueue) {
          return;
        }

        try {
          const checkpoint = await checkpointManager.loadCheckpoint();
          if (checkpoint && checkpoint.bookmarkQueue.length > 0) {
            await get().processArchiveQueue(checkpoint.bookmarkQueue);
          }
        } catch (error) {
          console.error('恢复归档处理失败:', error);
          set({
            error: error instanceof Error ? error.message : '恢复处理失败',
            aiArchiveProgress: {
              ...state.aiArchiveProgress!,
              isActive: false,
              isPaused: false
            }
          });
        }
      }
    },

    cancelArchive: async () => {
      const state = get();
      if (state.aiArchiveProgress?.isActive) {
        activeArchiveAbort?.abort();
        screenshotService.cancel();
        await checkpointManager.clearCheckpoint();

        set({
          enrichingBookmarkIds: [],
          aiArchiveProgress: {
            isActive: false,
            isPaused: false,
            current: 0,
            total: 0,
            currentBookmark: '',
            successCount: 0,
            failureCount: 0,
            skippedCount: 0,
            completedCount: 0,
            errors: [],
            startTime: 0,
            estimatedTimeRemaining: 0,
            processedIds: [],
            succeededIds: [],
            skippedIds: [],
            processingBookmarkId: [],
            currentIndex: 0
          },
          isLoading: false,
          selectedBookmarks: []
        });

        notificationManager.showInfo('归档已取消', '批量归档处理已被用户取消');
      }
    },

    checkForRecovery: async () => {
      try {
        const hasCheckpoint = await checkpointManager.hasValidCheckpoint();
        if (hasCheckpoint) {
          const recoveryInfo = await checkpointManager.getRecoveryInfo();
          if (recoveryInfo) {
            set({ recoveryInfo, showRecoveryModal: true });
            return true;
          }
        }
        return false;
      } catch (error) {
        console.error('检查恢复状态失败:', error);
        return false;
      }
    },

    showRecoveryDialog: () => {
      set({ showRecoveryModal: true });
    },

    recoverFromCheckpoint: async () => {
      try {
        const checkpoint = await checkpointManager.loadCheckpoint();
        if (!checkpoint) {
          notificationManager.showError('未找到有效的检查点数据', '请重新开始归档');
          return;
        }

        checkpointManager.setSessionId(checkpoint.sessionId);

        set({
          aiArchiveProgress: {
            isActive: true,
            isPaused: checkpoint.isPaused,
            current: checkpoint.currentIndex,
            total: checkpoint.totalBookmarks,
            currentBookmark: '',
            successCount: checkpoint.successCount,
            failureCount: checkpoint.failureCount,
            skippedCount: checkpoint.skippedCount,
            completedCount: checkpoint.successCount + checkpoint.failureCount + checkpoint.skippedCount,
            errors: checkpoint.failedBookmarks.map((fb: any) => ({
              bookmarkId: fb.bookmarkId,
              message: fb.message,
              retryCount: fb.retryCount || 0,
              timestamp: fb.timestamp || Date.now()
            })),
            startTime: checkpoint.startTime,
            estimatedTimeRemaining: 0,
            processedIds: [],
            succeededIds: [],
            skippedIds: [],
            processingBookmarkId: [],
            currentIndex: checkpoint.currentIndex
          },
          showRecoveryModal: false,
          recoveryInfo: null,
        });

        if (checkpoint.bookmarkQueue.length > 0) {
          notificationManager.showSuccess('恢复处理进度', `剩余 ${checkpoint.bookmarkQueue.length} 个书签`);
          await get().processArchiveQueue(checkpoint.bookmarkQueue);
        } else {
          set({
            aiArchiveProgress: {
              ...get().aiArchiveProgress!,
              isActive: false,
            },
            lastBatchResult: {
              total: checkpoint.totalBookmarks,
              successCount: checkpoint.successCount,
              failureCount: checkpoint.failureCount,
              skippedCount: checkpoint.skippedCount,
              errors: checkpoint.failedBookmarks.map((fb: any) => ({
                bookmarkId: fb.bookmarkId,
                message: fb.message
              })),
              duration: Date.now() - checkpoint.startTime,
            },
          });
          await checkpointManager.clearCheckpoint();
          notificationManager.showSuccess('批量归档已完成', '所有书签已成功归档');
        }
      } catch (error) {
        console.error('恢复检查点失败:', error);
        notificationManager.showError('恢复处理失败', '请重新开始归档');
        set({ showRecoveryModal: false, recoveryInfo: null });
      }
    },

    clearCheckpoint: async () => {
      try {
        await checkpointManager.clearCheckpoint();
        set({ showRecoveryModal: false, recoveryInfo: null });
        notificationManager.showSuccess('检查点已清除', '归档状态已重置');
      } catch (error) {
        console.error('清除检查点失败:', error);
        notificationManager.showError('清除检查点失败', '请手动重试');
      }
    },

    calculateEstimatedTime: (currentIndex: number, total: number) => {
      const state = get();
      const progress = state.aiArchiveProgress;
      if (!progress || currentIndex === 0) return 0;

      const elapsed = Date.now() - progress.startTime;
      const avgTimePerItem = elapsed / currentIndex;
      const remaining = total - currentIndex;
      return Math.round(remaining * avgTimePerItem / 1000);
    },
  };
}
