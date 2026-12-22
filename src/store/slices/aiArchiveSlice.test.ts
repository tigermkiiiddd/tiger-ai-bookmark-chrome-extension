import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Bookmark, Settings } from '../../types/index';

const mockEnsureReady = vi.fn();
const mockAnalyzeContent = vi.fn();
const mockEnrichBookmarkWithAI = vi.fn();
const mockAssertReachable = vi.fn();
const mockExtractPage = vi.fn();
const mockAnalyzeBookmarkWithAI = vi.fn();
const mockWriteBackEnrichResult = vi.fn();
const mockGetAllCategories = vi.fn();
const mockGetAllBookmarks = vi.fn();
const mockGetCategoryStats = vi.fn();
const mockGetAllTags = vi.fn();
const mockBatchUpdateBookmarks = vi.fn();
const mockSaveCheckpoint = vi.fn();
const mockClearCheckpoint = vi.fn();
const mockShowSuccess = vi.fn();
const mockShowError = vi.fn();
const mockShowInfo = vi.fn();
const mockScreenshotCancel = vi.fn();

vi.mock('../../core/ai', () => ({
  aiBridge: {
    ensureReady: (...args: unknown[]) => mockEnsureReady(...args),
    analyzeContent: (...args: unknown[]) => mockAnalyzeContent(...args),
  },
  resolveActiveConcurrency: () => 2,
}));

vi.mock('../../services/ai/providers', () => ({
  isAIConfigured: () => true,
}));

vi.mock('../../services/bookmark', () => ({
  bookmarkService: {
    batchUpdateBookmarks: (...args: unknown[]) => mockBatchUpdateBookmarks(...args),
  },
}));

vi.mock('../../services/screenshotService', () => ({
  screenshotService: {
    cancel: (...args: unknown[]) => mockScreenshotCancel(...args),
  },
}));

vi.mock('../actions/filterActions', () => ({
  mergeWithFilteredBookmarks: (state: Record<string, unknown>, patch: Record<string, unknown>) => ({ ...state, ...patch }),
}));

vi.mock('../../services/tagService', () => ({
  tagService: {
    getAllTags: (...args: unknown[]) => mockGetAllTags(...args),
    getTagCounts: vi.fn().mockResolvedValue(new Map()),
    ensureTagIds: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../../core/storage/bookmarks', () => ({
  bookmarkStorage: {
    getBookmarks: (...args: unknown[]) => mockGetAllBookmarks(...args),
    getCategoryStats: (...args: unknown[]) => mockGetCategoryStats(...args),
  },
}));

vi.mock('../../core/storage/categories', () => ({
  categoryStorage: {
    getAll: (...args: unknown[]) => mockGetAllCategories(...args),
  },
}));

vi.mock('../../utils/CheckpointManager', () => ({
  checkpointManager: {
    setSessionId: vi.fn(),
    saveCheckpoint: (...args: unknown[]) => mockSaveCheckpoint(...args),
    clearCheckpoint: (...args: unknown[]) => mockClearCheckpoint(...args),
    loadCheckpoint: vi.fn(),
    hasValidCheckpoint: vi.fn().mockResolvedValue(false),
    getRecoveryInfo: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock('../../utils/NotificationManager', () => ({
  notificationManager: {
    showSuccess: (...args: unknown[]) => mockShowSuccess(...args),
    showError: (...args: unknown[]) => mockShowError(...args),
    showInfo: (...args: unknown[]) => mockShowInfo(...args),
  },
}));

vi.mock('../../utils/buildCategoryArchiveContext', () => ({
  buildCategoryArchiveContext: () => ({ categories: [], summary: '' }),
}));

vi.mock('../../utils/applyAICategoryFromAnalysis', () => ({
  applyAICategoryFromAnalysis: vi.fn().mockResolvedValue('c1'),
}));

vi.mock('../../utils/bookmarkAiEnrich', () => ({
  enrichBookmarkWithAI: (...args: unknown[]) => mockEnrichBookmarkWithAI(...args),
  ensureBookmarkThumbnail: vi.fn(async (b: Bookmark) => b),
  isWithinScreenshotCooldown: () => true,
  analyzeBookmarkWithAI: (...args: unknown[]) => mockAnalyzeBookmarkWithAI(...args),
  writeBackEnrichResult: (...args: unknown[]) => mockWriteBackEnrichResult(...args),
}));

vi.mock('../../utils/bookmarkThumbnail', () => ({
  PAGE_CAPTURE_PREVIEW_PATCH: { imagePreviewKind: 'page_capture' },
  bookmarkNeedsPageScreenshot: () => false,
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

vi.mock('../../services/pageContentExtractionService', () => ({
  extractPageContentForAI: (...args: unknown[]) => mockExtractPage(...args),
}));

import { aiArchiveInitialState, createAIArchiveSlice } from './aiArchiveSlice';
import { BookmarkUnreachableError } from '../../utils/linkCheckBeforeArchive';

const makeBookmark = (id: string, overrides: Partial<Bookmark> = {}): Bookmark => ({
  id,
  title: `Title ${id}`,
  url: `https://${id}.example.com`,
  description: '',
  tagIds: [],
  status: 'active',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  ...overrides,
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

function createTestStore(initialBookmarks: Bookmark[]) {
  type TestStoreState = typeof aiArchiveInitialState & ReturnType<typeof createAIArchiveSlice> & {
    bookmarks: Bookmark[];
    filteredBookmarks: Bookmark[];
    categories: unknown[];
    tags: unknown[];
    categoryStats: Record<string, number>;
    selectedBookmarks: string[];
    settings: Settings;
    error: string | null;
    isLoading: boolean;
    loadBookmarks: ReturnType<typeof vi.fn>;
    loadCategories: ReturnType<typeof vi.fn>;
    loadTags: ReturnType<typeof vi.fn>;
    updateBookmark: ReturnType<typeof vi.fn>;
    getFilteredBookmarks: () => Bookmark[];
  };

  let state: TestStoreState;

  const set = (partial: Partial<TestStoreState> | ((s: TestStoreState) => Partial<TestStoreState>)) => {
    const patch = typeof partial === 'function' ? partial(state) : partial;
    state = { ...state, ...patch };
  };
  const get = () => state;

  state = {
    ...aiArchiveInitialState,
    bookmarks: initialBookmarks,
    filteredBookmarks: initialBookmarks,
    categories: [],
    tags: [],
    categoryStats: {},
    selectedBookmarks: initialBookmarks.map((b) => b.id),
    settings: baseSettings,
    error: null,
    isLoading: false,
    loadBookmarks: vi.fn().mockResolvedValue(undefined),
    loadCategories: vi.fn().mockResolvedValue(undefined),
    loadTags: vi.fn().mockResolvedValue(undefined),
    updateBookmark: vi.fn().mockResolvedValue(undefined),
    getFilteredBookmarks: () => state.filteredBookmarks,
    ...createAIArchiveSlice(set, get),
  };

  return { getState: get, setState: set };
}

describe('aiArchiveSlice 手动 AI 归档体验契约', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnsureReady.mockResolvedValue(undefined);
    mockGetAllCategories.mockResolvedValue([{ id: 'c1', name: '技术', parentId: null }]);
    mockGetAllBookmarks.mockResolvedValue([]);
    mockGetCategoryStats.mockResolvedValue({ c1: 1 });
    mockGetAllTags.mockResolvedValue([{ id: 't1', name: 'AI', parentId: null }]);
    mockBatchUpdateBookmarks.mockResolvedValue(undefined);
    mockSaveCheckpoint.mockResolvedValue(undefined);
    mockClearCheckpoint.mockResolvedValue(undefined);
  });

  it('aiArchiveBookmark 单本归档期间维护 enrichingBookmarkIds 并在完成后更新书签与分类统计', async () => {
    const b1 = makeBookmark('b1');
    const store = createTestStore([b1]);
    let observedActiveDuringRun: string[] = [];

    mockEnrichBookmarkWithAI.mockImplementation(async () => {
      observedActiveDuringRun = [...store.getState().enrichingBookmarkIds];
      return {
        tagIds: ['t1'],
        categoryId: 'c1',
        isArchived: true,
        archivedAt: 1700000001000,
        aiGenerated: { summary: 'ok', tags: ['AI'], category: '技术', keywords: [] },
      };
    });

    const updates = await store.getState().aiArchiveBookmark('b1');

    expect(observedActiveDuringRun).toEqual(['b1']);
    expect(store.getState().enrichingBookmarkIds).toEqual([]);
    expect(updates.isArchived).toBe(true);
    expect(store.getState().bookmarks[0]).toMatchObject({
      id: 'b1',
      tagIds: ['t1'],
      categoryId: 'c1',
      isArchived: true,
    });
    expect(store.getState().categories).toEqual([{ id: 'c1', name: '技术', parentId: null }]);
    expect(store.getState().categoryStats).toEqual({ c1: 1 });
    expect(store.getState().loadTags).toHaveBeenCalled();
  });

  it('aiArchiveBookmark 失败时也会清理 enrichingBookmarkIds 并上抛错误', async () => {
    const b1 = makeBookmark('b1');
    const store = createTestStore([b1]);
    mockEnrichBookmarkWithAI.mockRejectedValue(new Error('网络失败'));

    await expect(store.getState().aiArchiveBookmark('b1')).rejects.toThrow('网络失败');
    expect(store.getState().enrichingBookmarkIds).toEqual([]);
  });

  it('batchAIArchiveBookmarks 过滤已归档与死链，全部跳过时直接收尾', async () => {
    const archived = makeBookmark('b_arch', { isArchived: true });
    const dead = makeBookmark('b_dead', { status: 'dead' });
    const store = createTestStore([archived, dead]);

    await store.getState().batchAIArchiveBookmarks(['b_arch', 'b_dead']);

    expect(store.getState().aiArchiveProgress.isActive).toBe(false);
    expect(store.getState().lastBatchResult).toEqual({
      total: 2,
      successCount: 0,
      failureCount: 0,
      skippedCount: 2,
      errors: [],
    });
    expect(store.getState().selectedBookmarks).toEqual([]);
    expect(mockEnsureReady).not.toHaveBeenCalled();
  });

  it('batchAIArchiveBookmarks 正确区分成功、不可达跳过与普通失败并汇总通知', async () => {
    const bOk = makeBookmark('b_ok');
    const bSkip = makeBookmark('b_skip');
    const bErr = makeBookmark('b_err');
    const store = createTestStore([bOk, bSkip, bErr]);

    mockAssertReachable.mockImplementation(async (id: string) => {
      if (id === 'b_skip') throw new BookmarkUnreachableError('404 页面不存在');
      if (id === 'b_err') throw new Error('模型响应超时');
      return id === 'b_ok' ? bOk : bErr;
    });
    mockExtractPage.mockResolvedValue({ pageAnalysis: { title: 'Doc', content: 'body' } });
    mockAnalyzeBookmarkWithAI.mockResolvedValue({
      analysis: { tags: ['AI'], category: '技术', summary: 'ok', keywords: [] },
      pageLoadResult: { pageAnalysis: { title: 'Doc', content: 'body' } },
      bookmarkForAnalysis: bOk,
    });
    mockWriteBackEnrichResult.mockResolvedValue({
      tagIds: ['t1'],
      categoryId: 'c1',
      isArchived: true,
      archivedAt: 1700000002000,
    });
    mockEnrichBookmarkWithAI.mockImplementation(async (id: string) => {
      if (id === 'b_skip') throw new BookmarkUnreachableError('404 页面不存在');
      if (id === 'b_err') throw new Error('模型响应超时');
      return {
        tagIds: ['t1'],
        categoryId: 'c1',
        isArchived: true,
        archivedAt: 1700000002000,
      };
    });

    await store.getState().batchAIArchiveBookmarks(['b_ok', 'b_skip', 'b_err']);

    const progress = store.getState().aiArchiveProgress;
    expect(progress.isActive).toBe(false);
    expect(progress.processingBookmarkId).toEqual([]);
    expect(progress.successCount).toBe(1);
    expect(progress.skippedCount).toBe(1);
    expect(progress.failureCount).toBe(1);
    expect(progress.succeededIds).toEqual(['b_ok']);
    expect(progress.skippedIds).toEqual(['b_skip']);
    expect(progress.errors).toHaveLength(1);
    expect(progress.errors[0]).toMatchObject({
      bookmarkId: 'b_err',
      message: '模型响应超时',
    });

    expect(store.getState().enrichingBookmarkIds).toEqual([]);
    expect(store.getState().selectedBookmarks).toEqual([]);
    expect(store.getState().lastBatchResult).toMatchObject({
      total: 3,
      successCount: 1,
      failureCount: 1,
      skippedCount: 1,
    });
    expect(mockClearCheckpoint).toHaveBeenCalled();
    expect(mockShowSuccess).toHaveBeenCalled();
    expect(store.getState().loadBookmarks).toHaveBeenCalledWith({ silent: true });
    expect(store.getState().loadCategories).toHaveBeenCalled();
  });

  it('startAutoArchive 无待处理书签时弹出 info 提示', async () => {
    const store = createTestStore([makeBookmark('b1', { isArchived: true })]);
    await store.getState().startAutoArchive();
    expect(mockShowInfo).toHaveBeenCalled();
    expect(mockEnsureReady).not.toHaveBeenCalled();
  });

  it('pauseArchive 与 resumeArchive 支持暂停等待与继续完成队列', async () => {
    const b1 = makeBookmark('b1');
    const b2 = makeBookmark('b2');
    const store = createTestStore([b1, b2]);

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    let startedSecond = false;

    mockAssertReachable.mockImplementation(async (id: string) => {
      if (id === 'b1') return b1;
      startedSecond = true;
      return b2;
    });
    mockExtractPage.mockImplementation(async (url: string) => {
      if (url.includes('b1')) await firstGate;
      return { pageAnalysis: { title: 'Doc', content: 'body' } };
    });
    mockAnalyzeBookmarkWithAI.mockImplementation(async (bm: Bookmark) => ({
      analysis: { tags: ['AI'], category: '技术', summary: 'ok', keywords: [] },
      pageLoadResult: { pageAnalysis: { title: 'Doc', content: 'body' } },
      bookmarkForAnalysis: bm,
    }));
    mockWriteBackEnrichResult.mockResolvedValue({
      tagIds: ['t1'],
      categoryId: 'c1',
      isArchived: true,
    });
    mockEnrichBookmarkWithAI.mockImplementation(async (id: string) => {
      if (id === 'b1') await firstGate;
      else startedSecond = true;
      return { tagIds: ['t1'], categoryId: 'c1', isArchived: true };
    });

    const batchPromise = store.getState().batchAIArchiveBookmarks(['b1', 'b2']);
    await new Promise((r) => setTimeout(r, 20));
    store.getState().pauseArchive();
    expect(store.getState().aiArchiveProgress.isPaused).toBe(true);

    releaseFirst();
    await new Promise((r) => setTimeout(r, 100));
    expect(store.getState().aiArchiveProgress.isActive).toBe(true);

    await store.getState().resumeArchive();
    await batchPromise;
    expect(startedSecond).toBe(true);
    expect(store.getState().aiArchiveProgress.successCount).toBe(2);
    expect(store.getState().aiArchiveProgress.isActive).toBe(false);
  });

  it('cancelArchive 清理进度、checkpoint、取消截图并重置 enrichingBookmarkIds', async () => {
    const store = createTestStore([makeBookmark('b1')]);
    store.setState({
      enrichingBookmarkIds: ['b1'],
      aiArchiveProgress: {
        ...store.getState().aiArchiveProgress,
        isActive: true,
        processingBookmarkId: ['b1'],
      },
    });

    await store.getState().cancelArchive();

    expect(mockScreenshotCancel).toHaveBeenCalled();
    expect(mockClearCheckpoint).toHaveBeenCalled();
    expect(store.getState().aiArchiveProgress.isActive).toBe(false);
    expect(store.getState().aiArchiveProgress.processingBookmarkId).toEqual([]);
    expect(store.getState().enrichingBookmarkIds).toEqual([]);
    expect(mockShowInfo).toHaveBeenCalled();
  });
});
