import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Bookmark, Settings } from '../../types/index';

const mockAssertReachable = vi.fn();
const mockExtractPage = vi.fn();
const mockAnalyzeWithAI = vi.fn();
const mockWriteBack = vi.fn();
const mockGetCategories = vi.fn();
const mockGetBookmarks = vi.fn();
const mockGetCategoryStats = vi.fn();
const mockGetAllTags = vi.fn();
const mockTagStorageGetAll = vi.fn();

vi.mock('../../core/ai', () => ({
  resolveActiveConcurrency: () => 2,
}));

vi.mock('../../services/ai/providers', () => ({
  isAIConfigured: () => true,
}));

vi.mock('../../utils/buildCategoryArchiveContext', () => ({
  buildCategoryArchiveContext: () => ({ categories: [], summary: '' }),
}));

vi.mock('../../core/storage/bookmarks', () => ({
  bookmarkStorage: {
    getBookmarks: (...args: unknown[]) => mockGetBookmarks(...args),
    getCategoryStats: (...args: unknown[]) => mockGetCategoryStats(...args),
  },
}));

vi.mock('../../core/storage/categories', () => ({
  categoryStorage: {
    getAll: (...args: unknown[]) => mockGetCategories(...args),
  },
}));

vi.mock('../../core/storage/tagStorage', () => ({
  tagStorage: {
    getAll: (...args: unknown[]) => mockTagStorageGetAll(...args),
  },
}));

vi.mock('../tagService', () => ({
  tagService: {
    getAllTags: (...args: unknown[]) => mockGetAllTags(...args),
  },
}));

vi.mock('../../utils/linkCheckBeforeArchive', () => {
  class BookmarkUnreachableError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'BookmarkUnreachableError';
    }
  }
  return {
    BookmarkUnreachableError,
    assertBookmarkReachableBeforeArchiveById: (...args: unknown[]) => mockAssertReachable(...args),
  };
});

vi.mock('../pageContentExtractionService', () => ({
  extractPageContentForAI: (...args: unknown[]) => mockExtractPage(...args),
}));

vi.mock('../../utils/bookmarkThumbnail', () => ({
  bookmarkNeedsPageScreenshot: () => false,
}));

vi.mock('../../utils/bookmarkAiEnrich', () => ({
  isWithinScreenshotCooldown: () => true,
  analyzeBookmarkWithAI: (...args: unknown[]) => mockAnalyzeWithAI(...args),
  writeBackEnrichResult: (...args: unknown[]) => mockWriteBack(...args),
}));

import { runEnrichPipeline } from '../enrichPipeline';
import { executeOrganizerTool } from './toolExecutor';

const makeBookmark = (id: string, url: string): Bookmark => ({
  id,
  title: `Title ${id}`,
  url,
  description: '',
  tagIds: [],
  status: 'active',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
});

const baseSettings: Settings = {
  theme: 'system',
  aiProcessingDelay: 0,
  aiProviders: [
    {
      id: 'default',
      name: 'test',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
    },
  ],
  aiActiveProviderId: 'default',
} as Settings;

describe('runEnrichPipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCategories.mockResolvedValue([]);
    mockGetBookmarks.mockResolvedValue([]);
    mockGetCategoryStats.mockResolvedValue({});
    mockGetAllTags.mockResolvedValue([]);
    mockTagStorageGetAll.mockResolvedValue([]);
  });

  it('四段并发流水线正常完成不死锁，并等效 AI 自动归档写入 setAiArchived=true', async () => {
    const b1 = makeBookmark('b1', 'https://a.example.com/1');
    const b2 = makeBookmark('b2', 'https://b.example.com/2');

    mockAssertReachable.mockImplementation(async (id: string) => (id === 'b1' ? b1 : b2));
    mockExtractPage.mockResolvedValue({
      pageAnalysis: { title: 'Doc', content: 'body text' },
      finalUrl: undefined,
      screenshotDataUrl: undefined,
    });
    mockAnalyzeWithAI.mockImplementation(async (bm: Bookmark) => ({
      analysis: {
        tags: ['技术/AI'],
        category: '技术/AI',
        summary: `summary ${bm.id}`,
        keywords: [],
      },
      pageLoadResult: { pageAnalysis: { title: 'Doc', content: 'body text' } },
      bookmarkForAnalysis: bm,
    }));
    mockWriteBack.mockResolvedValue({
      tagIds: ['t1'],
      categoryId: 'c1',
      isArchived: true,
      archivedAt: 1700000001000,
      aiGenerated: { summary: 'summary', tags: ['技术/AI'], category: '技术/AI', keywords: [] },
    });

    const progressUpdates: Array<[number, number]> = [];
    const activeSnapshots: string[][] = [];
    const result = await runEnrichPipeline([b1, b2], baseSettings, {
      onProgress: (done, total) => progressUpdates.push([done, total]),
      onActiveIdsChange: (ids) => activeSnapshots.push(ids),
    });

    expect(result.succeeded).toHaveLength(2);
    expect(result.failed).toHaveLength(0);
    expect(result.skippedCount).toBe(0);
    expect(progressUpdates).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(activeSnapshots.some((ids) => ids.length > 0)).toBe(true);
    expect(activeSnapshots[activeSnapshots.length - 1]).toEqual([]);

    expect(mockWriteBack).toHaveBeenCalledTimes(2);
    for (const call of mockWriteBack.mock.calls) {
      expect(call[1]).toEqual({ setAiArchived: true });
    }
  });

  it('单本失败时短路并不阻塞其余书签完成', async () => {
    const b1 = makeBookmark('b1', 'https://a.example.com/1');
    const b2 = makeBookmark('b2', 'https://b.example.com/2');

    mockAssertReachable.mockImplementation(async (id: string) => {
      if (id === 'b1') throw new Error('链接不可用（页面失效）');
      return b2;
    });
    mockExtractPage.mockResolvedValue({
      pageAnalysis: { title: 'Doc', content: 'body text' },
    });
    mockAnalyzeWithAI.mockImplementation(async (bm: Bookmark) => ({
      analysis: { tags: ['工具'], category: '效率', summary: 'ok', keywords: [] },
      pageLoadResult: { pageAnalysis: { title: 'Doc', content: 'body text' } },
      bookmarkForAnalysis: bm,
    }));
    mockWriteBack.mockResolvedValue({
      tagIds: ['t2'],
      categoryId: 'c2',
      isArchived: true,
    });

    const result = await runEnrichPipeline([b1, b2], baseSettings);

    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].id).toBe('b1');
    expect(result.failed[0].reason).toContain('链接不可用');
    expect(result.succeeded).toHaveLength(1);
    expect(result.succeeded[0].id).toBe('b2');
  });

  it('enrich_bookmarks 工具刷新分类/标签/统计并记录归档撤销信息', async () => {
    const b1 = makeBookmark('b1', 'https://a.example.com/1');
    mockAssertReachable.mockResolvedValue(b1);
    mockExtractPage.mockResolvedValue({
      pageAnalysis: { title: 'Doc', content: 'body text' },
    });
    mockAnalyzeWithAI.mockResolvedValue({
      analysis: { tags: ['技术/AI'], category: '技术/AI', summary: 'AI 摘要', keywords: [] },
      pageLoadResult: { pageAnalysis: { title: 'Doc', content: 'body text' } },
      bookmarkForAnalysis: b1,
    });
    mockWriteBack.mockResolvedValue({
      tagIds: ['t1'],
      categoryId: 'c_new',
      isArchived: true,
      aiGenerated: { tags: ['技术/AI'], category: '技术/AI', summary: 'AI 摘要', keywords: [] },
    });

    const newCat = { id: 'c_new', name: '技术/AI', parentId: null };
    const newTag = { id: 't1', name: '技术/AI', parentId: null };
    mockGetCategories
      .mockResolvedValueOnce([]) // cachedContext
      .mockResolvedValueOnce([newCat]); // post-enrich refresh
    mockTagStorageGetAll.mockResolvedValue([newTag]);
    mockGetCategoryStats.mockResolvedValue({ c_new: 1 });

    const loadBookmarks = vi.fn().mockResolvedValue(undefined);
    const storeSet = vi.fn();
    const onAction = vi.fn();
    const state = {
      bookmarks: [b1],
      categories: [],
      tags: [],
      settings: baseSettings,
      loadBookmarks,
    };

    const output = await executeOrganizerTool(
      'enrich_bookmarks',
      { bookmarkIds: ['b1'] },
      () => state,
      onAction,
      storeSet
    );

    expect(output).toContain('AI 更新完成（成功 1/1）');
    expect(output).toContain('分类 → 技术/AI');
    expect(output).toContain('标签 → 技术/AI');
    expect(storeSet).toHaveBeenCalledWith({
      categories: [newCat],
      tags: [newTag],
      categoryStats: { c_new: 1 },
    });
    expect(loadBookmarks).toHaveBeenCalledWith({ silent: true });
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'enrich_bookmarks',
        undoData: {
          items: [
            expect.objectContaining({
              id: 'b1',
              wasArchived: false,
              oldArchivedAt: null,
            }),
          ],
        },
      })
    );
  });
});
