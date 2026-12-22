/**
 * 共享批量 AI 更新流水线 — 可达预筛 → 页面拉取（同域串行）→ AI 分析（错峰+退避）→ 串行写回。
 * UI 手动批量归档（aiArchiveSlice）与 Agent 工具（enrich_bookmarks）共用此唯一实现。
 */
import { resolveActiveConcurrency } from '../core/ai';
import { isAIConfigured } from './ai/providers';
import { buildCategoryArchiveContext } from '../utils/buildCategoryArchiveContext';
import { bookmarkStorage } from '../core/storage/bookmarks';
import { categoryStorage } from '../core/storage/categories';
import { tagService } from './tagService';
import {
  analyzeBookmarkWithAI,
  isWithinScreenshotCooldown,
  writeBackEnrichResult,
  type EnrichAnalysisResult,
} from '../utils/bookmarkAiEnrich';
import { bookmarkNeedsPageScreenshot } from '../utils/bookmarkThumbnail';
import {
  assertBookmarkReachableBeforeArchiveById,
  BookmarkUnreachableError,
} from '../utils/linkCheckBeforeArchive';
import { extractPageContentForAI } from './pageContentExtractionService';
import type { Bookmark, PageAnalysis, Settings } from '../types/index';

/** AI 段单个 worker 相邻请求的抖动幅度：interval × [0.8, 1.2)，避免固定节奏撞限流窗口 */
const INTERVAL_JITTER = 0.2;
/** 限流类失败的退避等待，退避后重试一次 */
const RATE_LIMIT_BACKOFF_MS = 15_000;
/** 段间无可认领任务且上游未结束时的工作轮询间隔 */
const STAGE_POLL_MS = 120;
/** 拉取段的背压上限：等待 AI 分析的成品积压超过 AI 并发 × 该值即暂停预取（控制 pageAnalysis/截图内存） */
const FETCH_BACKPRESSURE_FACTOR = 2;
/** 可达预筛段并发：默认 off 时只是读存储，strict 时是轻量 HTTP 探测 */
const REACH_CONCURRENCY = 2;
/** 拉取段并发：background 每请求自建独立窗口，可并行；并发窗口会抢焦点，
 * 截图偶发失败为非致命（沿用现有「截图失败继续 AI」语义），故取保守小值 */
const FETCH_CONCURRENCY = 3;

type EnrichStage = 'pending' | 'checked' | 'fetched' | 'analyzed' | 'done' | 'skipped' | 'failed';

interface EnrichJob {
  id: string;
  /** 输入顺序的原始快照：结果重排与 ✓/✗ 行展示用 */
  bookmark: Bookmark;
  stage: EnrichStage;
  inFlight: boolean;
  /** 可达段产物：校验通过后的书签快照 */
  checkedBookmark?: Bookmark;
  /** 拉取段产物：正文 + 可选截图 + 跳转后 URL */
  fetched?: {
    pageAnalysis?: PageAnalysis;
    screenshotDataUrl?: string;
    finalUrl?: string;
  };
  /** AI 段产物：写回段的完整输入 */
  analysisResult?: EnrichAnalysisResult;
  /** 写回段产物 */
  updates?: Partial<Bookmark>;
  reason?: string;
}

export interface EnrichPipelineOptions {
  signal?: AbortSignal;
  /** 暂停等待钩子：各阶段在认领下一条任务前等待 */
  waitIfPaused?: () => Promise<void>;
  /** 若为 true，BookmarkUnreachableError 归入 skipped（UI 批量归档语义）；否则归入 failed（Agent 明确报原因） */
  classifyUnreachableAsSkipped?: boolean;
  /** 可选覆盖 AI 发射间隔（ms） */
  sendIntervalMs?: number;
  /** 每本到达终态（成功/跳过/失败）时回调 */
  onProgress?: (done: number, total: number) => void;
  /** 当前正在流水线中处理的书签 ID 列表变化回调（供卡片 UI 展示转圈状态） */
  onActiveIdsChange?: (activeIds: string[]) => void;
  /** 单本进入终态时的实时回调（供 UI 批量队列更新卡片/进度/断点） */
  onItemSuccess?: (bookmark: Bookmark, updates: Partial<Bookmark>) => Promise<void> | void;
  onItemSkipped?: (bookmark: Bookmark, reason: string) => Promise<void> | void;
  onItemError?: (bookmark: Bookmark, reason: string) => Promise<void> | void;
}

export interface EnrichPipelineResult {
  succeeded: { id: string; bookmark: Bookmark; updates: Partial<Bookmark> }[];
  skipped: { id: string; bookmark: Bookmark; reason: string }[];
  failed: { id: string; bookmark: Bookmark; reason: string }[];
  /** 手动停止后未处理的书签数 */
  skippedCount: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b429\b|rate.?limit|too many requests|限流|请求过于频繁/i.test(msg);
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 限流退避后的单次重试包装：首次失败若是限流类错误，等待后重试一次 */
async function withRateLimitRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (signal?.aborted || isAbortError(err) || !isRateLimitError(err)) throw err;
    console.warn('[EnrichPipeline] 触发限流，退避后重试一次:', err);
    await sleep(RATE_LIMIT_BACKOFF_MS);
    if (signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    return fn();
  }
}

/**
 * 通用段驱动：concurrency 个 worker 反复认领处于 claimStage 的任务执行，
 * 完成推进到 doneStage，单本失败标 failed/skipped 并短路（不进后续段）。
 * 无可认领任务时：上游未结束则轮询等待，上游已结束且无余量则该 worker 退出。
 */
async function runStage(
  jobs: EnrichJob[],
  spec: {
    claimStage: EnrichStage;
    doneStage: EnrichStage;
    concurrency: number;
    run: (job: EnrichJob) => Promise<void>;
  },
  opts: {
    upstreamClosed: () => boolean;
    signal?: AbortSignal;
    waitIfPaused?: () => Promise<void>;
    classifyUnreachableAsSkipped?: boolean;
    onTerminal: (job: EnrichJob) => Promise<void>;
  }
): Promise<void> {
  const worker = async (): Promise<void> => {
    for (;;) {
      if (opts.signal?.aborted) return;
      if (opts.waitIfPaused) {
        await opts.waitIfPaused();
        if (opts.signal?.aborted) return;
      }
      // 认领即置 inFlight：同步扫描，单线程下无竞争
      const job = jobs.find((j) => !j.inFlight && j.stage === spec.claimStage);
      if (!job) {
        if (opts.upstreamClosed()) return;
        await sleep(STAGE_POLL_MS);
        continue;
      }
      job.inFlight = true;
      try {
        await spec.run(job);
        if (!opts.signal?.aborted && job.stage !== 'failed' && job.stage !== 'skipped') {
          job.stage = spec.doneStage;
        }
      } catch (err) {
        if (opts.classifyUnreachableAsSkipped && err instanceof BookmarkUnreachableError) {
          job.stage = 'skipped';
          job.reason = err.message;
        } else {
          job.stage = 'failed';
          job.reason = err instanceof Error ? err.message : String(err);
        }
      } finally {
        job.inFlight = false;
        if (job.stage === 'done' || job.stage === 'skipped' || job.stage === 'failed') {
          await opts.onTerminal(job);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: spec.concurrency }, () => worker()));
}

/**
 * 执行批量 AI 更新流水线。调用方保证书签非空、AI 已配置；
 * settings 由调用方读取一次传入（整批共享，含发射间隔与并发声明）。
 */
export async function runEnrichPipeline(
  bookmarks: Bookmark[],
  settings: Settings,
  options: EnrichPipelineOptions = {}
): Promise<EnrichPipelineResult> {
  const signal = options.signal;
  const jobs: EnrichJob[] = bookmarks.map((bookmark) => ({
    id: bookmark.id,
    bookmark,
    stage: 'pending',
    inFlight: false,
  }));

  let settled = 0;
  const startedIds = new Set<string>();
  const notifyActiveIds = () => {
    if (!options.onActiveIdsChange) return;
    const active = jobs
      .filter(
        (j) =>
          startedIds.has(j.id) &&
          j.stage !== 'done' &&
          j.stage !== 'skipped' &&
          j.stage !== 'failed'
      )
      .map((j) => j.id);
    options.onActiveIdsChange(active);
  };

  const onTerminal = async (job: EnrichJob) => {
    if (job.stage === 'done' && job.updates) {
      await options.onItemSuccess?.(job.bookmark, job.updates);
    } else if (job.stage === 'skipped') {
      await options.onItemSkipped?.(job.bookmark, job.reason ?? '');
    } else if (job.stage === 'failed') {
      await options.onItemError?.(job.bookmark, job.reason ?? '未知错误');
    }
    settled += 1;
    notifyActiveIds();
    options.onProgress?.(settled, jobs.length);
  };

  // 整批共享：生效并发 + 发射间隔 + 分类/标签上下文
  const aiConcurrency = resolveActiveConcurrency(settings);
  const sendIntervalMs = options.sendIntervalMs ?? settings.aiProcessingDelay ?? 3000;
  const [categories, allBookmarks, existingTags] = await Promise.all([
    categoryStorage.getAll(),
    bookmarkStorage.getBookmarks(),
    tagService.getAllTags(),
  ]);
  const cachedContext = {
    categories,
    bookmarks: allBookmarks,
    categoryContext: buildCategoryArchiveContext({ categories, bookmarks: allBookmarks }),
    existingTags,
  };

  let reachClosed = false;
  let fetchClosed = false;
  let analyzeClosed = false;

  // ── 段 1：可达预筛（默认 off 时近零成本；strict 死链在此短路，不占拉取与 AI 配额） ──
  const reachStage = runStage(
    jobs,
    {
      claimStage: 'pending',
      doneStage: 'checked',
      concurrency: REACH_CONCURRENCY,
      run: async (job) => {
        startedIds.add(job.id);
        notifyActiveIds();
        job.checkedBookmark = await assertBookmarkReachableBeforeArchiveById(job.id, settings);
      },
    },
    {
      upstreamClosed: () => true,
      signal,
      waitIfPaused: options.waitIfPaused,
      classifyUnreachableAsSkipped: options.classifyUnreachableAsSkipped,
      onTerminal,
    }
  ).finally(() => {
    reachClosed = true;
  });

  // ── 段 2：页面拉取（同域串行防同一站点并发轰炸；跨域并行；截图按需） ──
  const hostChains = new Map<string, Promise<void>>();
  const waitForFetchBackpressure = async (): Promise<void> => {
    while (
      !signal?.aborted &&
      !analyzeClosed &&
      jobs.filter((j) => j.stage === 'fetched').length >= aiConcurrency * FETCH_BACKPRESSURE_FACTOR
    ) {
      await sleep(STAGE_POLL_MS);
    }
  };
  const fetchStage = runStage(
    jobs,
    {
      claimStage: 'checked',
      doneStage: 'fetched',
      concurrency: FETCH_CONCURRENCY,
      run: async (job) => {
        await waitForFetchBackpressure();
        if (signal?.aborted) return;
        const bookmark = job.checkedBookmark!;
        const captureScreenshot =
          bookmarkNeedsPageScreenshot(bookmark) && !isWithinScreenshotCooldown(bookmark);
        // 同域锁链：同一 hostname 的拉取串行排队，跨域不受影响
        const host = safeHost(bookmark.url) || job.id;
        const prev = hostChains.get(host) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        hostChains.set(host, prev.then(() => gate));
        await prev;
        try {
          if (signal?.aborted) return;
          job.fetched = await extractPageContentForAI(bookmark.url, { captureScreenshot });
        } finally {
          release();
        }
      },
    },
    {
      upstreamClosed: () => reachClosed,
      signal,
      waitIfPaused: options.waitIfPaused,
      classifyUnreachableAsSkipped: options.classifyUnreachableAsSkipped,
      onTerminal,
    }
  ).finally(() => {
    fetchClosed = true;
  });

  // ── 段 3：AI 分析（并发 = 端点声明；每次发射间隔+抖动错峰；限流退避重试一次） ──
  const analyzeStage = runStage(
    jobs,
    {
      claimStage: 'fetched',
      doneStage: 'analyzed',
      concurrency: aiConcurrency,
      run: async (job) => {
        const bookmark = job.checkedBookmark!;
        const preFetchedData = {
          pageAnalysis: job.fetched!.pageAnalysis!,
          screenshotDataUrl: job.fetched!.screenshotDataUrl,
          finalUrl: job.fetched!.finalUrl,
        };
        if (sendIntervalMs > 0) {
          // 发射间隔 + 抖动：真实节奏 ≈ 每 interval 进 aiConcurrency 本，而非瞬时齐发
          await sleep(sendIntervalMs * (1 - INTERVAL_JITTER + 2 * INTERVAL_JITTER * Math.random()));
        }
        if (signal?.aborted) return;
        job.analysisResult = await withRateLimitRetry(
          () => analyzeBookmarkWithAI(bookmark, { preFetchedData, cachedContext, settings }),
          signal
        );
      },
    },
    {
      upstreamClosed: () => fetchClosed,
      signal,
      waitIfPaused: options.waitIfPaused,
      classifyUnreachableAsSkipped: options.classifyUnreachableAsSkipped,
      onTerminal,
    }
  ).finally(() => {
    analyzeClosed = true;
  });

  // ── 段 4：串行写回（单 worker：ensureTagIds 并发会建重名标签；同步写入已归档标记） ──
  const writeStage = runStage(
    jobs,
    {
      claimStage: 'analyzed',
      doneStage: 'done',
      concurrency: 1,
      run: async (job) => {
        job.updates = await writeBackEnrichResult(job.analysisResult!, { setAiArchived: true });
      },
    },
    {
      upstreamClosed: () => analyzeClosed,
      signal,
      waitIfPaused: options.waitIfPaused,
      classifyUnreachableAsSkipped: options.classifyUnreachableAsSkipped,
      onTerminal,
    }
  );

  try {
    await Promise.all([reachStage, fetchStage, analyzeStage, writeStage]);
  } finally {
    options.onActiveIdsChange?.([]);
  }

  // ── 汇总：按输入顺序重排；停止后未达终态的计为 skipped ──
  const succeeded: EnrichPipelineResult['succeeded'] = [];
  const skipped: EnrichPipelineResult['skipped'] = [];
  const failed: EnrichPipelineResult['failed'] = [];
  let skippedCount = 0;
  for (const job of jobs) {
    if (job.stage === 'done' && job.updates) {
      succeeded.push({ id: job.id, bookmark: job.bookmark, updates: job.updates });
    } else if (job.stage === 'skipped') {
      skipped.push({ id: job.id, bookmark: job.bookmark, reason: job.reason ?? '' });
    } else if (job.stage === 'failed') {
      failed.push({ id: job.id, bookmark: job.bookmark, reason: job.reason ?? '未知错误' });
    } else {
      skippedCount += 1;
    }
  }
  return { succeeded, skipped, failed, skippedCount };
}

/** 批量 AI 更新的前置检查：AI 未配置时给出与单本入口一致的报错 */
export function assertEnrichConfigured(settings: Settings): void {
  if (!isAIConfigured(settings)) {
    throw new Error('请在设置中配置 AI API 密钥');
  }
}
