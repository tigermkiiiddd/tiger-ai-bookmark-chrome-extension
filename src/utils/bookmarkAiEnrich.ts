import { bookmarkStorage } from '../core/storage/bookmarks.js';
import { settingsStorage } from '../core/storage/settings.js';
import { aiBridge, isAIConfigured } from '../core/ai/index.js';
import { extractPageContentForAI } from '../services/pageContentExtractionService.js';
import { screenshotService } from '../services/screenshotService.js';
import { tagService } from '../services/tagService.js';
import { categoryStorage } from '../core/storage/categories.js';
import type { AIAnalysisResult, Bookmark, PageAnalysis, Settings } from '../types/index.js';
import { applyAICategoryFromAnalysis } from './applyAICategoryFromAnalysis.js';
import { buildCategoryArchiveContext } from './buildCategoryArchiveContext.js';
import {
  bookmarkNeedsPageScreenshot,
  PAGE_CAPTURE_PREVIEW_PATCH,
} from './bookmarkThumbnail.js';
import { assertBookmarkReachableBeforeArchiveById } from './linkCheckBeforeArchive.js';
import {
  isBookmarkArchived,
  markBookmarkArchivedPatch
} from './bookmarkArchive.js';
import {
  applyBookmarkUrlRewriteFromFinalUrl,
  isLikelyTemporaryRedirectUrl,
} from '../services/linkChecker/urlRewrite.js';

const SCREENSHOT_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

export function isWithinScreenshotCooldown(bookmark: Bookmark): boolean {
  if (!bookmark.imagePreviewUpdatedAt) return false;
  return Date.now() - bookmark.imagePreviewUpdatedAt < SCREENSHOT_COOLDOWN_MS;
}

/**
 * 无整页缩略图（或仅为 favicon/logo/og 占位）时打开目标页截图
 * 30 天内已更新过的跳过，避免重复截图
 */
export async function ensureBookmarkThumbnail(
  bookmark: Bookmark,
  options: { required?: boolean } = {}
): Promise<Bookmark> {
  if (!bookmarkNeedsPageScreenshot(bookmark)) {
    return bookmark;
  }

  if (isWithinScreenshotCooldown(bookmark)) {
    return bookmark;
  }

  try {
    const { dataUrl, seoData, finalUrl } = await screenshotService.captureOne(bookmark);
    if (!dataUrl) {
      if (options.required) {
        throw new Error('截图失败：未返回页面截图');
      }
      return bookmark;
    }

    // 若页面发生跳转且最终 URL 不是临时页，自动更新书签地址
    let updatedBookmark = bookmark;
    if (finalUrl && !isLikelyTemporaryRedirectUrl(finalUrl)) {
      const rewriteResult = await applyBookmarkUrlRewriteFromFinalUrl(bookmark.id, bookmark.url, finalUrl);
      if (rewriteResult.updated && rewriteResult.newUrl) {
        const fresh = await bookmarkStorage.getBookmarkById(bookmark.id);
        if (fresh) updatedBookmark = fresh;
      }
    }

    const patch: Partial<Bookmark> = {
      imagePreviewUrl: dataUrl,
      imagePreviewUpdatedAt: Date.now(),
      status: updatedBookmark.status === 'dead' ? 'active' : updatedBookmark.status,
      ...PAGE_CAPTURE_PREVIEW_PATCH,
      ...(isBookmarkArchived(updatedBookmark) ? markBookmarkArchivedPatch() : {}),
    };
    if (seoData?.description && !updatedBookmark.description) {
      patch.description = seoData.description;
    }
    if (seoData?.favicon && !updatedBookmark.favicon) {
      patch.favicon = seoData.favicon;
    }
    await bookmarkStorage.updateBookmark(bookmark.id, patch);
    return { ...updatedBookmark, ...patch };
  } catch (error) {
    if (options.required) {
      throw error;
    }
    console.warn('[ensureBookmarkThumbnail] 截图失败，继续 AI 分析:', bookmark.url, error);
    return bookmark;
  }
}

export interface EnrichBookmarkOptions {
  /** 是否标记为 AI 已归档（Popup 后台添加为 false） */
  setAiArchived?: boolean;
  /** 批量归档时预构建的上下文，避免每个书签重复读全量数据 */
  cachedContext?: {
    categories: any[];
    bookmarks: Bookmark[];
    categoryContext: any;
    existingTags: any[];
  };
  /** 后台环境可直接传入页面加载器，保证正文提取和可选截图复用同一个窗口 */
  loadPageForAI?: (
    bookmark: Bookmark,
    options: { captureScreenshot: boolean }
  ) => Promise<{ pageAnalysis?: PageAnalysis; finalUrl?: string; screenshotDataUrl?: string }>;
  /** Popup 等环境已提取的页面数据，传入后跳过窗口加载 */
  preFetchedData?: {
    pageAnalysis: PageAnalysis;
    screenshotDataUrl?: string;
    finalUrl?: string;
  };
  /**
   * 已由调用方加载并完成可达性校验的书签快照：传入后跳过
   * assertBookmarkReachableBeforeArchiveById（批量流水线的预筛段已做过）。
   * 传入即视为已校验，调用方对其真实性负责。
   */
  targetBookmark?: Bookmark;
  /** 共享的设置快照，缺省时内部读取（批量场景由调用方读一次传入） */
  settings?: Settings;
}

/** 分析阶段产物：写回段的完整输入（任务信封里 ③ 的形状） */
export interface EnrichAnalysisResult {
  analysis: AIAnalysisResult;
  pageLoadResult: { pageAnalysis?: PageAnalysis; finalUrl?: string; screenshotDataUrl?: string };
  /** 分析所用的书签快照，写回段据此做 URL rewrite 与状态判定 */
  bookmarkForAnalysis: Bookmark;
}

function buildAIContentFromPageAnalysis(bookmark: Bookmark, pageAnalysis?: PageAnalysis): string {
  const pageContent = pageAnalysis?.content?.trim();
  if (!pageContent) {
    throw new Error(`无法提取网页正文，跳过 AI 归档：${bookmark.title || bookmark.url}`);
  }

  const parts = [
    pageAnalysis?.title || bookmark.title,
    pageContent,
    bookmark.description,
    bookmark.url,
  ];

  return parts
    .filter((part): part is string => !!part && part.trim().length > 0)
    .join('\n\n')
    .trim();
}

/**
 * 分析阶段：页面加载/正文提取与上下文准备并行，正文到位后调 AI。
 * 不做可达性校验、不写存储——由调用方（enrichBookmarkWithAI 或批量流水线）编排。
 */
export async function analyzeBookmarkWithAI(
  bookmark: Bookmark,
  options: EnrichBookmarkOptions = {}
): Promise<EnrichAnalysisResult> {
  const { cachedContext, loadPageForAI, settings: settingsSnapshot } = options;
  const settings = settingsSnapshot ?? (await settingsStorage.getSettings());

  if (!isAIConfigured(settings)) {
    throw new Error('请在设置中配置 AI API 密钥');
  }

  const captureScreenshot =
    !!options.preFetchedData?.screenshotDataUrl
      ? false
      : (bookmarkNeedsPageScreenshot(bookmark) &&
        !isWithinScreenshotCooldown(bookmark));

  const pageLoadTask: Promise<{ pageAnalysis?: PageAnalysis; finalUrl?: string; screenshotDataUrl?: string }> =
    options.preFetchedData
      ? Promise.resolve(options.preFetchedData)
      : loadPageForAI
        ? loadPageForAI(bookmark, { captureScreenshot })
        : extractPageContentForAI(bookmark.url, { captureScreenshot });

  const [pageLoadResult, analysis] = await Promise.all([
    pageLoadTask,
    (async () => {
      let categoryContext: any;
      let existingTags: any[];

      if (cachedContext) {
        categoryContext = cachedContext.categoryContext;
        existingTags = cachedContext.existingTags;
      } else {
        const categories = await categoryStorage.getAll();
        const bookmarks = await bookmarkStorage.getBookmarks();
        categoryContext = buildCategoryArchiveContext({ categories, bookmarks });
        existingTags = await tagService.getAllTags();
      }

      const pageLoadResult = await pageLoadTask;
      const content = buildAIContentFromPageAnalysis(bookmark, pageLoadResult.pageAnalysis);
      const tagCounts = await tagService.getTagCounts();
      return await aiBridge.analyzeContent(
        settings,
        content,
        bookmark.url,
        undefined,
        categoryContext,
        existingTags,
        tagCounts
      );
    })(),
  ]);

  return { analysis, pageLoadResult, bookmarkForAnalysis: bookmark };
}

/**
 * 写回阶段：分类应用、标签建立、URL rewrite 与书签更新。
 * 批量流水线中以单 worker 串行调用本函数，避免 ensureTagIds 并发建重名标签。
 */
export async function writeBackEnrichResult(
  { analysis, pageLoadResult, bookmarkForAnalysis }: EnrichAnalysisResult,
  options: { setAiArchived?: boolean } = {}
): Promise<Partial<Bookmark>> {
  const categoryId = await applyAICategoryFromAnalysis(analysis);

  const tagIds = await tagService.ensureTagIds(analysis.tags || []);
  let bookmarkAfterPageLoad = bookmarkForAnalysis;
  if (pageLoadResult.finalUrl && !isLikelyTemporaryRedirectUrl(pageLoadResult.finalUrl)) {
    const rewriteResult = await applyBookmarkUrlRewriteFromFinalUrl(
      bookmarkForAnalysis.id,
      bookmarkForAnalysis.url,
      pageLoadResult.finalUrl
    );
    if (rewriteResult.updated) {
      const fresh = await bookmarkStorage.getBookmarkById(bookmarkForAnalysis.id);
      if (fresh) bookmarkAfterPageLoad = fresh;
    }
  }

  const updates: Partial<Bookmark> = {
    tagIds,
    categoryId,
    aiGenerated: analysis,
    updatedAt: Date.now(),
    ...(bookmarkAfterPageLoad.status === 'dead' ? { status: 'active' as const } : {}),
  };

  if (options.setAiArchived) {
    Object.assign(updates, markBookmarkArchivedPatch());
  }

  if (pageLoadResult.screenshotDataUrl) {
    updates.imagePreviewUrl = pageLoadResult.screenshotDataUrl;
    updates.imagePreviewUpdatedAt = Date.now();
    updates.imagePreviewKind = 'page_capture';
  }

  await bookmarkStorage.updateBookmark(bookmarkForAnalysis.id, updates);
  return updates;
}

/**
 * 对已有书签执行 AI 分析并写回（与 store.aiArchiveBookmark 内核一致）。
 * 单本入口 = 预筛（加载+可达性校验）→ 分析 → 写回；批量流水线拆段调用前两个导出函数。
 */
export async function enrichBookmarkWithAI(
  bookmarkId: string,
  options: EnrichBookmarkOptions = {}
): Promise<Partial<Bookmark>> {
  const { setAiArchived = false, targetBookmark, settings: settingsSnapshot } = options;

  const settings = settingsSnapshot ?? (await settingsStorage.getSettings());
  const bookmarkForAnalysis = targetBookmark ?? await assertBookmarkReachableBeforeArchiveById(
    bookmarkId,
    settings
  );

  const result = await analyzeBookmarkWithAI(bookmarkForAnalysis, { ...options, settings });
  return writeBackEnrichResult(result, { setAiArchived });
}
