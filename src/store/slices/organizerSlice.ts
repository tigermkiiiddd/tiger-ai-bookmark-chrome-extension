import { AIChatService, type ChatMessage } from '../../services/ai';
import { TAG_TOOLS, executeTagTool, windowArgs } from '../../services/organizerTagTools';
import { tagService } from '../../services/tagService';
import { categoryService } from '../../services/category';
import { tagStorage } from '../../core/storage/tagStorage';
import { bookmarkStorage } from '../../core/storage/bookmarks';
import { categoryStorage } from '../../core/storage/categories';
import { chromeStorage } from '../../core/storage/chrome';
import { analyzeDuplicates } from '../../services/deduplication';
import { buildTagPathByIdMap } from '../../utils/tagPath';
import {
  getCategoryScopeIds,
  formatCategoryTreeForAI,
  buildBookmarkCountMap,
  buildCategoryPathByIdMap,
} from '../../utils/categoryTreeBuilder';
import type { Bookmark, Category, Tag } from '../../types';
import type {
  AgentMessage,
  OrganizerAction,
  OrganizerSession,
  OrganizerUsage,
} from '../../types/organizer';

const aiChatService = AIChatService.getInstance();

// ─── 常量 ───

const MAX_RESULT_CHARS = 4000; // 单个工具结果上限（滑动窗口契约）
const MAX_BATCH = 50; // 写操作批量上限
const MAX_DELETE_BATCH = 20; // delete_bookmarks 批量上限
const MAX_ITERATIONS = 99;
const COMPACT_RATIO = 0.8; // prompt_tokens ≥ 模型最大上下文 × 80% 时压缩
// 未配置模型上限时的回退值：取大不取小（宁可少压也不早压）；真实超限由上游报错触发强制压缩兜底
const DEFAULT_MAX_CONTEXT = 131072;
const COMPACT_RETRY = 3;

// 会话持久化
const SESSIONS_STORAGE_KEY = 'organizerSessions';
const MAX_SESSIONS = 30; // 最多保留的会话数（超出丢最旧）
const MAX_SESSION_MESSAGES = 200; // 单会话持久化的消息上限（按 user 消息边界截断）
const SESSIONS_SAVE_DEBOUNCE = 800;

export type { OrganizerAction, OrganizerSession, OrganizerUsage, AgentMessage };

export interface OrganizerState {
  /** 会话列表（渲染时按 updatedAt 倒序） */
  organizerSessions: OrganizerSession[];
  organizerActiveSessionId: string | null;
  isOrganizerProcessing: boolean;
  organizerError: string | null;
  /** 右侧智能整理侧边栏是否展开 */
  organizerPanelOpen: boolean;
  /** 右侧智能整理侧边栏宽度（px，可拖拽调整，随 store persist 持久化） */
  organizerPanelWidth: number;
}

export const organizerInitialState: OrganizerState = {
  organizerSessions: [],
  organizerActiveSessionId: null,
  isOrganizerProcessing: false,
  organizerError: null,
  organizerPanelOpen: false,
  organizerPanelWidth: 400,
};

/** 侧边栏宽度允许范围（px） */
export const ORGANIZER_PANEL_MIN_WIDTH = 320;
export const ORGANIZER_PANEL_MAX_WIDTH = 800;
export const ORGANIZER_PANEL_DEFAULT_WIDTH = 400;

export function clampOrganizerPanelWidth(width: number): number {
  const max = Math.max(ORGANIZER_PANEL_MIN_WIDTH, Math.min(ORGANIZER_PANEL_MAX_WIDTH, window.innerWidth - 320));
  return Math.min(Math.max(Math.round(width), ORGANIZER_PANEL_MIN_WIDTH), max);
}

// ─── 工具 Schema ───

const ORGANIZER_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'list_bookmarks',
      description: '按条件列出书签（滑动窗口）。返回 [total=N][窗口 a-b]，用 offset/limit 翻页。每行含 id、标题、url、分类路径、标签路径、评分。支持组合过滤：多关键词（text 空格分隔）、多标签（tagPaths + tagMatch）、多分类并集（categoryPaths）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '按标题/url/描述模糊匹配；可用空格分隔多个关键词，所有关键词都命中才返回（AND）' },
          categoryPath: { type: 'string', description: '分类完整路径（如 "技术/AI"），含其子分类下的书签' },
          categoryPaths: { type: 'array', items: { type: 'string' }, description: '多个分类完整路径，取并集（任一分类命中即返回）' },
          tagPath: { type: 'string', description: '标签完整路径（如 "技术/前端"）' },
          tagPaths: { type: 'array', items: { type: 'string' }, description: '多个标签完整路径；配合 tagMatch 决定组合方式' },
          tagMatch: { type: 'string', enum: ['all', 'any'], description: 'tagPaths 的组合方式：all=同时具有所有标签，any=具有任一标签。默认 any；要求"同时有 A 和 B"时必须显式传 all' },
          status: { type: 'string', enum: ['active', 'dead'], description: '按状态过滤' },
          minRating: { type: 'number', description: '只看评分 ≥ 该值的书签（0-5，支持 0.5）' },
          includeArchived: { type: 'boolean', description: '是否包含已归档，默认 false' },
          offset: { type: 'number', description: '起始位置（从 0 开始），默认 0' },
          limit: { type: 'number', description: '每页条数，默认 20，最大 50' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'get_bookmark_details',
      description: '批量查看书签完整详情（含描述、评分、创建时间、归档状态）。最多 10 个。',
      parameters: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' }, description: '书签 id 列表（来自 list_bookmarks）' },
          urls: { type: 'array', items: { type: 'string' }, description: '书签 url 列表' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'list_categories',
      description: '查看分类树（含每类书签数，滑动窗口）。返回 [totalNodes=N][窗口 a-b]，用 offset/limit 按节点翻页。',
      parameters: {
        type: 'object',
        properties: {
          offset: { type: 'number', description: '起始节点位置（从 0 开始），默认 0' },
          limit: { type: 'number', description: '每页节点数，默认 30，最大 100' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'find_duplicates',
      description: '查找书签级重复/相似组（URL 相同或仅分页参数不同；滑动窗口）。返回 [totalGroups=N][窗口 a-b]，用 offset/limit 翻页。每组最多 3 个样本。不含"同主题不同 URL"——那类结构性冗余请用 find_structure_overlap。',
      parameters: {
        type: 'object',
        properties: {
          offset: { type: 'number', description: '起始组位置（从 0 开始），默认 0' },
          limit: { type: 'number', description: '每组数，默认 10，最大 20' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'find_structure_overlap',
      description: '查找分类/标签命名相同或包含的组（结构性冗余，如 "Unity教程" vs "unity教程"、"前端" vs "前端开发"），用于合并同义结构。与书签 URL 重复无关。滑动窗口：返回 [totalGroups=N][窗口 a-b]，用 offset/limit 翻页。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'categories', 'tags'], description: '检测范围，默认 all' },
          offset: { type: 'number', description: '起始组位置（从 0 开始），默认 0' },
          limit: { type: 'number', description: '每组数，默认 10，最大 20' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'move_bookmarks_to_category',
      description: `批量移动书签到指定分类（最多 ${MAX_BATCH} 个/次）。categoryPath 必须已存在，否则先用 create_category。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' }, description: '书签 id 列表' },
          urls: { type: 'array', items: { type: 'string' }, description: '书签 url 列表' },
          categoryPath: { type: 'string', description: '目标分类完整路径（如 "技术/AI"）' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'add_tags_to_bookmarks',
      description: `批量给书签加标签（最多 ${MAX_BATCH} 个书签/次）。tagPaths 支持 "a/b/c"，不存在的会自动创建。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' } },
          urls: { type: 'array', items: { type: 'string' } },
          tagPaths: { type: 'array', items: { type: 'string' }, description: '标签完整路径列表' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'remove_tags_from_bookmarks',
      description: `批量移除书签上的标签（最多 ${MAX_BATCH} 个书签/次）。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' } },
          urls: { type: 'array', items: { type: 'string' } },
          tagPaths: { type: 'array', items: { type: 'string' }, description: '要移除的标签完整路径列表' },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'set_bookmark_ratings',
      description: `批量设置书签评分（最多 ${MAX_BATCH} 个/次）。rating 为 0-5，支持 0.5 半星（如 4.5）；0 表示清除评分。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' }, description: '书签 id 列表' },
          urls: { type: 'array', items: { type: 'string' }, description: '书签 url 列表' },
          rating: { type: 'number', description: '评分：0-5，支持 0.5 半星；0=清除评分' },
        },
        required: ['rating'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'create_category',
      description: '按路径创建分类（如 "技术/AI"，逐段建树；已存在的层级会复用）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '分类完整路径' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'merge_categories',
      description: '把一个分类合并进另一个：源分类下的书签移到目标，源分类被删除。源分类不能有子分类。不支持自动撤销。',
      parameters: {
        type: 'object',
        properties: {
          sourcePath: { type: 'string', description: '要合并掉的分类路径' },
          targetPath: { type: 'string', description: '合并到的目标分类路径' },
        },
        required: ['sourcePath', 'targetPath'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'archive_bookmarks',
      description: `批量归档书签（最多 ${MAX_BATCH} 个/次）。归档后默认不出现在普通列表。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' } },
          urls: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'restore_bookmarks',
      description: `批量恢复已归档书签（最多 ${MAX_BATCH} 个/次）。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' } },
          urls: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'delete_bookmarks',
      description: `永久删除书签（最多 ${MAX_DELETE_BATCH} 个/次，超出请分批调用）。仅当用户明确要求删除时使用。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' } },
          urls: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
];

const ALL_ORGANIZER_TOOLS = [...ORGANIZER_TOOLS, ...TAG_TOOLS];

/** system prompt 工具清单的短摘要覆盖；未覆盖的工具自动取 description 首句，schema 改动自动跟随 */
const TOOL_SUMMARY_OVERRIDES: Record<string, string> = {
  list_bookmarks: '按条件列出书签（滑动窗口 offset/limit；返回 [total=N][窗口 a-b]，每行含评分）。组合过滤：text 空格分隔多关键词（AND）、tagPaths 多标签（tagMatch=all 同时具有 / any 任一具有，默认 any）、categoryPaths 多分类并集、minRating 评分下限',
  get_bookmark_details: '批量查看书签完整详情（ids 或 urls，最多 10 个）',
  find_duplicates: '查找书签级重复组（URL 相同或仅分页参数不同；滑动窗口 offset/limit）。不含"同主题不同 URL"——那类请用 find_structure_overlap',
  find_structure_overlap: '查找分类/标签命名相同或包含的组（结构性冗余，如 "Unity教程" vs "unity教程"），用于合并同义结构（滑动窗口 offset/limit）',
  move_bookmarks_to_category: '批量移动书签到已存在的分类（categoryPath 必须已存在，否则先用 create_category）',
  add_tags_to_bookmarks: '批量给书签加标签（tagPaths 支持 "a/b/c"，不存在的会自动创建）',
  set_bookmark_ratings: '批量设置书签评分（rating 0-5，支持 0.5 半星；0=清除评分）',
  merge_categories: '把一个分类合并进另一个（源分类不能有子分类；不支持自动撤销）',
  delete_bookmarks: '删除书签（最多 20 个/次；仅当用户明确要求删除时才用）',
  get_tag_details: '批量获取标签详情（参数用标签完整路径列表）',
};

// ─── System Prompt ───

/** 工具清单自动生成：覆盖摘要优先，否则取工具 description 首句（schema 是唯一数据源） */
const ORGANIZER_TOOL_LIST = ALL_ORGANIZER_TOOLS.map((t) => {
  const summary = TOOL_SUMMARY_OVERRIDES[t.function.name] ?? t.function.description.split('。')[0] ?? '';
  return `- ${t.function.name}: ${summary}`;
}).join('\n');

const ORGANIZER_SYSTEM_PROMPT = `你是 TIGERMARK 智能整理助手，负责统一整理书签、分类与标签。

可用工具：
${ORGANIZER_TOOL_LIST}

工作原则：
1. 先了解现状再行动：动手前先用查询工具确认目标对象存在
2. 优先批量操作与完整路径；大数据集用 offset 滑窗分批查看，不要试图一次拉全量
3. 复用现有分类和标签，避免重复创建同义项
4. 删除类操作（delete_bookmarks / delete_tags）只在用户明确要求时执行
5. 每次修改后，向用户简要说明做了什么、影响多少条
6. 任务完成或告一段落时，必须用一段文字向用户汇报总结（完成了什么、影响多少条、还有什么没做），禁止只调用工具就结束回合；即使检查后无需任何修改，也要说明检查结果和结论
7. 用户说"重复/冗余"时先区分层级：书签 URL 级重复 → find_duplicates；分类/标签命名重叠（同主题分散多处）→ find_structure_overlap
8. 回复简洁明了

书签/分类/标签的路径都用 "/" 表示层级。`;

// ─── 工具函数 ───

// 会触发库变化的写操作工具（执行后在其返回尾部追加最新库统计）
const LIBRARY_WRITE_TOOLS = new Set([
  'move_bookmarks_to_category',
  'add_tags_to_bookmarks',
  'remove_tags_from_bookmarks',
  'create_category',
  'merge_categories',
  'archive_bookmarks',
  'restore_bookmarks',
  'delete_bookmarks',
  'rename_tag',
  'merge_tags',
  'move_tag',
  'delete_tags',
]);

/** 当前库统计快照。拼在 user 消息尾部（statsNote）与写工具返回尾部，system 保持纯静态 */
function buildLibraryStats(storeGet: () => any): string {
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

function capResult(text: string, hint = '[已截断，请减少单次请求的数据量或分批获取]', max = MAX_RESULT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n${hint}`;
}

// 各工具截断提示（只承诺该工具真实支持的翻页/降级方式）
const CAP_HINTS: Record<string, string> = {
  list_bookmarks: '[已截断，请用 offset 继续获取]',
  list_categories: '[已截断，请用 offset 继续获取]',
  list_tags: '[已截断，请用 offset 继续获取]',
  find_duplicates: '[已截断，请用 offset 继续获取]',
  find_structure_overlap: '[已截断，请用 offset 继续获取]',
  get_bookmark_details: '[已截断，请减少单次查看的数量（≤10）]',
};

// ─── 命名重叠检测（分类/标签结构性冗余） ───

interface NameOverlapItem {
  id: string;
  name: string;
  path: string;
  count: number;
}

function normalizeOverlapName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_\-·•|/\\]+/g, '');
}

function namesOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  return min >= 2 && (a.includes(b) || b.includes(a));
}

/** 贪心聚类：名称相同或互相包含（归一化后长度≥2）的项归为一组 */
function clusterNameOverlaps(items: NameOverlapItem[]): NameOverlapItem[][] {
  const clusters: NameOverlapItem[][] = [];
  for (const item of items) {
    const norm = normalizeOverlapName(item.name);
    if (norm.length < 2) continue;
    const target = clusters.find((c) => c.some((m) => namesOverlap(norm, normalizeOverlapName(m.name))));
    if (target) target.push(item);
    else clusters.push([item]);
  }
  return clusters.filter((c) => c.length > 1);
}


function resolveCategoryByPath(path: string, categories: Category[]): Category | undefined {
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

function getDescendants(categoryId: string, categories: Category[]): Category[] {
  const out: Category[] = [];
  const walk = (pid: string) => {
    for (const c of categories) {
      if (c.parentId === pid) {
        out.push(c);
        walk(c.id);
      }
    }
  };
  walk(categoryId);
  return out;
}

/** 标签自身 + 全部子孙标签的 id 集合（标签树可能多层，向下扩散直到不再增长） */
function collectTagSubtreeIds(rootId: string, tags: { id: string; parentId?: string }[]): Set<string> {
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

/** 按完整路径解析标签（"a/b/c" 逐段向下匹配） */
function resolveTagByPath(path: string, tags: { id: string; name: string; parentId?: string }[]): { id: string; name: string; parentId?: string } | undefined {
  let tag: { id: string; name: string; parentId?: string } | undefined;
  for (const seg of path.split('/').map((s) => s.trim()).filter(Boolean)) {
    tag = !tag
      ? tags.find((t) => t.name === seg && !t.parentId)
      : tags.find((t) => t.name === seg && t.parentId === tag!.id);
    if (!tag) return undefined;
  }
  return tag;
}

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

// ─── 工具执行 ───

export async function executeOrganizerTool(
  name: string,
  args: Record<string, unknown>,
  storeGet: () => any,
  onAction?: (action: OrganizerAction) => void,
  storeSet?: (partial: any) => void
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
      const { offset, limit } = windowArgs(args, 20, MAX_BATCH);
      let list: Bookmark[] = (state.bookmarks || []) as Bookmark[];
      if (!args.includeArchived) list = list.filter((b) => !b.isArchived);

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
      const { offset, limit } = windowArgs(args, 30, 100);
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

// ─── 会话持久化 ───

let persistTimer: ReturnType<typeof setTimeout> | undefined;

/** 单会话消息截断：从前往后找到 user 消息边界，保证 assistant+tool 配对完整 */
function trimMessagesAtUserBoundary(messages: AgentMessage[], max = MAX_SESSION_MESSAGES): AgentMessage[] {
  if (messages.length <= max) return messages;
  let start = messages.length - max;
  while (start > 0 && messages[start].role !== 'user') start--;
  return messages.slice(start);
}

function trimSessionsForSave(sessions: OrganizerSession[]): OrganizerSession[] {
  return [...sessions]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS)
    .map((s) => ({ ...s, messages: trimMessagesAtUserBoundary(s.messages) }));
}

function scheduleSessionsPersist(sessions: OrganizerSession[]): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    void chromeStorage
      .set({ [SESSIONS_STORAGE_KEY]: { version: 1, sessions: trimSessionsForSave(sessions) } })
      .catch((e) => console.error('保存整理会话失败:', e));
  }, SESSIONS_SAVE_DEBOUNCE);
}

function createSession(): OrganizerSession {
  const now = Date.now();
  return {
    id: `orgSess_${now}_${Math.random().toString(36).slice(2, 8)}`,
    title: '',
    createdAt: now,
    updatedAt: now,
    messages: [],
    actionLog: [],
    usage: null,
    compactedAt: null,
  };
}

// ─── Compact：按模型声明的最大上下文 × 80% 触发 ───

const COMPACT_INSTRUCTION = `你是书签整理助手的上下文压缩模块。下面是要压缩的对话中段（含用户请求、助手回复与工具调用结果）。请将其压缩为结构化摘要，严格按以下结构输出（某项没有则填"无"）：
【目标】用户最终想完成什么
【已完成】已执行的整理操作（含关键参数与结果）
【阻碍】失败、被拒绝/撤销的操作或卡住的地方
【下一步】接下来应该做什么
【其他重要信息】对继续任务重要的其他语义信息

只输出摘要本身，不要额外解释。

对话内容：
`;

async function summarizeMiddle(middleText: string, signal?: AbortSignal): Promise<string> {
  const res = await aiChatService.chatWithTools(
    [{ role: 'user', content: COMPACT_INSTRUCTION + middleText }],
    [],
    { temperature: 0.2, maxTokens: 800, signal }
  );
  const text = (res.content || '').trim();
  if (!text) throw new Error('压缩摘要为空');
  return text;
}

function extractActionState(log: OrganizerAction[]): string {
  if (log.length === 0) return '（无已执行动作）';
  const lines = log.slice(-30).map(
    (a) => `- [${a.type}] ${JSON.stringify(a.params).slice(0, 120)} → ${a.result}（状态: ${a.status}）`
  );
  return lines.join('\n');
}

/**
 * 压缩历史：保留头（首条 user 前）+ 尾（最后一段 assistant 及其 tool 配对），
 * 中段替换为「LLM 结构化摘要 + 可执行状态提取」。
 * LLM 摘要失败 → 重试；多次仍失败则抛错（不用代码兜语义的底）。
 */
async function compactHistory(messages: AgentMessage[], log: OrganizerAction[], signal?: AbortSignal): Promise<AgentMessage[]> {
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  if (firstUserIdx < 0) throw new Error('对话中没有用户消息，无法压缩');

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx <= firstUserIdx + 1) return messages; // 中段太短，无需压缩

  const head = messages.slice(0, firstUserIdx + 1);
  const tail = messages.slice(lastAssistantIdx);
  const middle = messages.slice(firstUserIdx + 1, lastAssistantIdx);

  const middleText = capResult(
    middle
      .map((m) => {
        let line = `[${m.role}] ${m.content || ''}`;
        if (m.toolCalls?.length) line += `\n(调用工具: ${m.toolCalls.map((tc) => tc.function.name).join(', ')})`;
        if (m.toolResults?.length) {
          for (const r of m.toolResults) line += `\n[${r.name}] ${r.result.slice(0, 300)}`;
        }
        return line;
      })
      .join('\n\n'),
    undefined,
    12000
  );

  let summary = '';
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < COMPACT_RETRY; attempt++) {
    try {
      summary = await summarizeMiddle(middleText, signal);
      break;
    } catch (e) {
      lastErr = e;
      if (isAbortError(e)) break; // 用户停止：不重试，原样上抛
    }
  }
  if (!summary) {
    if (isAbortError(lastErr)) throw lastErr;
    throw new Error(
      `上下文压缩失败（已重试 ${COMPACT_RETRY} 次）: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
    );
  }

  const compactMsg: AgentMessage = {
    id: `compact_${Date.now()}`,
    role: 'user',
    content: `[上下文已压缩：中间对话被摘要替换。如需精确数据，请重新调用查询工具]\n\n${summary}\n\n[可执行状态提取]\n${extractActionState(log)}`,
    timestamp: Date.now(),
  };

  return [...head, compactMsg, ...tail];
}

/** 上游报"上下文超限"的常见错误特征（OpenAI/Anthropic/vLLM/Ollama 等） */
function isContextOverflowError(message: string): boolean {
  return /maximum context|context length|context_length|prompt is too long|too many tokens|token count exceeds|exceeds the (maximum )?context|max[_-]?tokens? (limit|exceeded)|input is too long/i.test(
    message
  );
}

/** 用户手动停止时 fetch/chatWithTools 抛出的中断错误 */
function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

// 当前循环的中止控制器（模块级，非持久化；stopOrganizerProcessing 通过它中断循环）
let activeOrganizerAbort: AbortController | null = null;

// 思考内容保留上限（字符）：超过即截断，避免思考型模型把一整轮输出耗在推理上
const REASONING_KEEP_CHARS = 8192;

// 思考过长时注入的纠偏提示（借用 user 身份发送，API 不允许新角色）
const OVERTHINK_HINT =
  '上一轮你只输出了思考，没有正文也没有工具调用，且思考因过长已被截断。请勿过度思考：大幅精简推理过程，直接给出简洁正文或调用工具推进任务。';

/** 截断过长思考文本，并在断点按栈补全未闭合括号，保证截断后文本括号闭合 */
function truncateReasoning(text: string, keep: number): string {
  if (text.length <= keep) return text;
  const cut = text.slice(0, keep);
  const openToClose: Record<string, string> = {
    '(': ')',
    '（': '）',
    '[': ']',
    '【': '】',
    '{': '}',
    '「': '」',
    '『': '』',
    '《': '》',
  };
  const closeToOpen: Record<string, string> = {};
  for (const [o, c] of Object.entries(openToClose)) closeToOpen[c] = o;
  const stack: string[] = [];
  for (const ch of cut) {
    if (openToClose[ch]) stack.push(openToClose[ch]);
    else if (closeToOpen[ch] && stack[stack.length - 1] === ch) stack.pop();
  }
  return cut.trimEnd() + ' …' + stack.reverse().join('');
}

// ─── ReAct 循环 ───

type SessionPatcher = (patch: Partial<OrganizerSession>) => void;

async function runOrganizerLoop(
  initialMessages: AgentMessage[],
  storeGet: () => any,
  storeSet: (partial: any) => void,
  patchSession: SessionPatcher,
  getActionLog: () => OrganizerAction[],
  onAction: ((action: OrganizerAction) => void) | undefined,
  signal: AbortSignal,
  systemStats: string
): Promise<void> {
  const settings = storeGet().settings;
  await aiChatService.initialize(settings);

  const declared = Number(settings.aiMaxContextTokens);
  const fromSettings = Number.isFinite(declared) && declared > 0;
  const maxContext = fromSettings ? declared : DEFAULT_MAX_CONTEXT;

  // system = 静态提示词 + 会话开始时固化的统计快照（会话周期内逐字节不变，前缀缓存可命中）；
  // 库的最新变化不回改 system/历史，由写工具的返回尾部追加实时统计传达——历史 append-only
  const systemPrompt = systemStats
    ? `${ORGANIZER_SYSTEM_PROMPT}\n\n【当前库统计（会话开始时快照，之后的最新变化以工具返回为准）】${systemStats}`
    : ORGANIZER_SYSTEM_PROMPT;
  const toChatMessages = (msgs: AgentMessage[]): ChatMessage[] => [
    { role: 'system', content: systemPrompt },
    ...msgs.flatMap((m): ChatMessage | ChatMessage[] => {
      if (m.role === 'tool') {
        if (m.toolResults && m.toolResults.length > 0) {
          return m.toolResults.map(
            (r): ChatMessage => ({ role: 'tool', content: r.result, tool_call_id: r.toolCallId, name: r.name })
          );
        }
        return [{ role: 'tool', content: m.content, tool_call_id: '', name: '' }];
      }
      if (m.role === 'assistant') {
        const cm: ChatMessage = { role: 'assistant', content: m.content };
        if (m.toolCalls) cm.tool_calls = m.toolCalls;
        if (m.reasoningContent) cm.reasoning_content = m.reasoningContent;
        return [cm];
      }
      return [{ role: m.role, content: m.content }];
    }),
  ];

  let currentMessages = initialMessages;
  let chatMessages = toChatMessages(currentMessages);
  let lastPromptTokens: number | undefined;

  const applyCompaction = (compacted: AgentMessage[]) => {
    currentMessages = compacted;
    chatMessages = toChatMessages(compacted);
    patchSession({ messages: compacted, compactedAt: Date.now() });
    // 以压缩后新调用的 usage 为准，避免旧的高值导致下一轮立即再压
    lastPromptTokens = undefined;
  };

  type ChatResponse = Awaited<ReturnType<typeof aiChatService.chatWithTools>>;
  const doChatCall = async (): Promise<ChatResponse> => {
    try {
      return await aiChatService.chatWithTools(chatMessages, ALL_ORGANIZER_TOOLS, { signal });
    } catch (err) {
      if (isAbortError(err)) throw err; // 用户停止：直接上抛，不走压缩重试
      const msg = err instanceof Error ? err.message : String(err);
      if (!isContextOverflowError(msg)) throw err;
      // 上游报上下文超限（常见于未配置/低估模型上限）：强制压缩后重试一次
      console.warn('[Organizer] 上游报上下文超限，强制压缩历史后重试');
      const compacted = await compactHistory(currentMessages, getActionLog(), signal);
      if (compacted === currentMessages) throw err; // 没有可压缩的中段，原样抛出
      applyCompaction(compacted);
      return aiChatService.chatWithTools(chatMessages, ALL_ORGANIZER_TOOLS, { signal });
    }
  };

  let iterations = 0;
  let stopReason: 'completed' | 'max_iterations' | 'aborted' = 'completed';
  let finalContent = '';

  try {
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      iterations = i + 1;
      if (signal.aborted) { stopReason = 'aborted'; break; } // 用户停止

      // Compact：基于上游返回的真实 usage.prompt_tokens，达到模型最大上下文 80% 时压缩
      if (i > 0 && typeof lastPromptTokens === 'number' && lastPromptTokens >= maxContext * COMPACT_RATIO) {
        console.info(`[Organizer] 第 ${i + 1} 轮前触发上下文压缩（prompt ${lastPromptTokens} / max ${maxContext}）`);
        const compacted = await compactHistory(currentMessages, getActionLog(), signal);
        if (compacted !== currentMessages) applyCompaction(compacted);
      }

      let response: ChatResponse;
      try {
        response = await doChatCall();
      } catch (err) {
        if (isAbortError(err)) { stopReason = 'aborted'; break; } // 停止请求发生在 LLM 调用中：安静退出
        throw err;
      }
      if (signal.aborted) { stopReason = 'aborted'; break; } // LLM 调用期间被停止：丢弃本轮响应

      if (typeof response.usage?.prompt_tokens === 'number') {
        lastPromptTokens = response.usage.prompt_tokens;
        patchSession({ usage: { promptTokens: lastPromptTokens, maxContext, fromSettings } });
      }

      const rawContent = response.content || '';
      const emptyReply = rawContent.trim() === '' && response.toolCalls.length === 0;
      // 思考过长：模型把一整轮输出耗在推理上导致正文为空。截断思考（断点补全括号）、
      // 借用 user 身份注入纠偏提示（API 不接受新角色），然后继续循环而不是停止；
      // 连思考都没有的纯空响应仍视为异常，保留占位并结束循环
      if (emptyReply && response.reasoningContent) {
        const truncated = truncateReasoning(response.reasoningContent, REASONING_KEEP_CHARS);
        console.warn(
          `[Organizer] 第 ${i + 1} 轮仅输出思考且过长（${response.reasoningContent.length} 字符），已截断并注入纠偏提示，循环继续`
        );
        const note = '（本轮仅输出思考且过长，思考内容已截断，循环继续）';
        const hintContent = `【系统提示】${OVERTHINK_HINT}`;
        currentMessages = [
          ...currentMessages,
          {
            id: `assistant_${Date.now()}_${i}`,
            role: 'assistant',
            content: note,
            reasoningContent: truncated,
            timestamp: Date.now(),
          },
          {
            id: `hint_${Date.now()}_${i}`,
            role: 'user',
            content: hintContent,
            timestamp: Date.now(),
          },
        ];
        patchSession({ messages: currentMessages });
        chatMessages.push(
          { role: 'assistant', content: note, reasoning_content: truncated },
          { role: 'user', content: hintContent }
        );
        continue;
      }
      // 正文为空且无思考、无工具调用：真异常，循环结束并给可见占位说明原因
      const assistantMsg: AgentMessage = {
        id: `assistant_${Date.now()}_${i}`,
        role: 'assistant',
        content: emptyReply ? '（模型本轮未返回正文，循环结束。可回复"继续"重试。）' : rawContent,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
        reasoningContent: response.reasoningContent,
        timestamp: Date.now(),
      };
      currentMessages = [...currentMessages, assistantMsg];
      patchSession({ messages: currentMessages });

      if (response.toolCalls.length === 0) {
        finalContent = rawContent;
        break;
      }

      const toolResults: { toolCallId: string; name: string; result: string }[] = [];
      for (const tc of response.toolCalls) {
        if (signal.aborted) {
          // 停止后不再执行剩余工具，但补占位结果，保证 assistant(tool_calls) 与 tool 消息配对完整
          toolResults.push({ toolCallId: tc.id, name: tc.function.name, result: '（用户已停止，此调用未执行）' });
          continue;
        }
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments);
        } catch {
          /* 参数解析失败 → 空参数，执行器会给出明确提示 */
        }
        let raw: string;
        try {
          raw = await executeOrganizerTool(tc.function.name, parsedArgs, storeGet, onAction, storeSet);
        } catch (toolErr) {
          // 单个工具异常不终止整个循环：错误作为工具结果返回，由模型向用户说明或自行调整
          console.error(`[Organizer] 工具 ${tc.function.name} 执行失败:`, toolErr);
          raw = `[工具执行失败] ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
        }
        // 写操作后在返回尾部带上最新库统计（模型据此感知环境变化；system 与历史保持不变）
        let resultText = capResult(raw, CAP_HINTS[tc.function.name]);
        if (LIBRARY_WRITE_TOOLS.has(tc.function.name)) {
          resultText += `\n[当前库统计] ${buildLibraryStats(storeGet)}`;
        }
        toolResults.push({ toolCallId: tc.id, name: tc.function.name, result: resultText });
      }

      const toolMsg: AgentMessage = {
        id: `tool_${Date.now()}_${i}`,
        role: 'tool',
        content: toolResults.map((r) => `[${r.name}] ${r.result}`).join('\n\n'),
        toolResults,
        timestamp: Date.now(),
      };
      currentMessages = [...currentMessages, toolMsg];
      patchSession({ messages: currentMessages });

      const nextAssistant: ChatMessage = { role: 'assistant', content: response.content || '', tool_calls: response.toolCalls };
      if (response.reasoningContent) nextAssistant.reasoning_content = response.reasoningContent;
      chatMessages.push(
        nextAssistant,
        ...toolResults.map((r): ChatMessage => ({ role: 'tool', content: r.result, tool_call_id: r.toolCallId, name: r.name }))
      );

      if (signal.aborted) { stopReason = 'aborted'; break; } // 用户停止：结束本轮循环
    }
    if (stopReason === 'completed' && iterations >= MAX_ITERATIONS) stopReason = 'max_iterations';
  } catch (err) {
    if (!isAbortError(err)) {
      console.error(`[Organizer] 第 ${iterations} 轮循环异常终止:`, err);
      throw err; // 上抛 → organizerError 在面板展示
    }
    stopReason = 'aborted'; // 停止发生在压缩/LLM 调用中：安静退出
  }

  // ─── 结束原因日志（扩展页 Console 过滤 "Organizer" 即可定位每轮停止原因） ───
  if (stopReason === 'completed') {
    const trimmed = finalContent.trim();
    const preview = trimmed.replace(/\s+/g, ' ').slice(0, 100);
    console.info(
      `[Organizer] 循环正常结束：模型未再调用工具，共 ${iterations} 轮。` +
        (preview ? `最终回复: "${preview}${trimmed.length > 100 ? '…' : ''}"` : '最终回复为空（见消息区占位说明）')
    );
  } else if (stopReason === 'max_iterations') {
    console.warn(`[Organizer] 达到单次循环上限 ${MAX_ITERATIONS} 轮，自动停止`);
  } else {
    console.info(`[Organizer] 循环被手动停止，已执行 ${iterations} 轮`);
  }

  // 达到轮数上限此前完全静默，这里补一条可见记录
  if (stopReason === 'max_iterations') {
    currentMessages = [
      ...currentMessages,
      {
        id: `maxiter_${Date.now()}`,
        role: 'assistant',
        content: `（已连续执行 ${MAX_ITERATIONS} 轮，达到单次循环上限，自动停止。发送"继续"可接着处理剩余部分。）`,
        timestamp: Date.now(),
      },
    ];
    patchSession({ messages: currentMessages });
  }

  // 停止后留一条可见记录（纯文本 assistant 消息，不携带 tool_calls，序列仍合法）
  if (signal.aborted) {
    const stopMsg: AgentMessage = {
      id: `stopped_${Date.now()}`,
      role: 'assistant',
      content: '（已手动停止本轮循环）',
      timestamp: Date.now(),
    };
    currentMessages = [...currentMessages, stopMsg];
    patchSession({ messages: currentMessages });
  }
}

// ─── Store Slice ───

export function createOrganizerSlice(
  set: (partial: any) => void,
  get: () => any
) {
  // 会话列表变更统一入口（自动排持久化）
  const setSessions = (updater: (s: OrganizerState) => OrganizerSession[]) => {
    set((s: OrganizerState) => {
      const sessions = updater(s);
      scheduleSessionsPersist(sessions);
      return { organizerSessions: sessions };
    });
  };

  const patchSession = (sessionId: string, patch: Partial<OrganizerSession>) => {
    setSessions((s) =>
      s.organizerSessions.map((sess) =>
        sess.id === sessionId ? { ...sess, ...patch, updatedAt: Date.now() } : sess
      )
    );
  };

  /** 取当前活跃会话；不存在时创建并激活（用于首次发消息） */
  const ensureActiveSession = (): OrganizerSession => {
    const state = get();
    const existing = state.organizerSessions.find((s: OrganizerSession) => s.id === state.organizerActiveSessionId);
    if (existing) return existing;
    const session = createSession();
    setSessions((s) => [session, ...s.organizerSessions]);
    set({ organizerActiveSessionId: session.id });
    return session;
  };

  // 启动时异步恢复历史会话（旧数据无则空列表）
  queueMicrotask(() => {
    void get().loadOrganizerSessions();
  });

  return {
    ...organizerInitialState,

    loadOrganizerSessions: async () => {
      try {
        const data = await chromeStorage.get<{ [SESSIONS_STORAGE_KEY]?: { sessions?: OrganizerSession[] } }>([SESSIONS_STORAGE_KEY]);
        const raw = data[SESSIONS_STORAGE_KEY]?.sessions;
        const sessions = (Array.isArray(raw) ? raw : []).filter(
          (s) => s && typeof s.id === 'string' && Array.isArray(s.messages)
        );
        setSessions(() => sessions);
        set((s: OrganizerState) => ({
          organizerActiveSessionId:
            s.organizerActiveSessionId && sessions.some((x) => x.id === s.organizerActiveSessionId)
              ? s.organizerActiveSessionId
              : sessions[0]?.id ?? null,
        }));
      } catch (e) {
        console.error('加载整理会话失败:', e);
      }
    },

    newOrganizerSession: () => {
      const state = get();
      if (state.isOrganizerProcessing) return;
      const active = state.organizerSessions.find((s: OrganizerSession) => s.id === state.organizerActiveSessionId);
      if (active && active.messages.length === 0) return; // 当前已是空会话，直接复用
      const session = createSession();
      setSessions((s) => [session, ...s.organizerSessions]);
      set({ organizerActiveSessionId: session.id });
    },

    switchOrganizerSession: (sessionId: string) => {
      const state = get();
      if (state.isOrganizerProcessing) return;
      if (!state.organizerSessions.some((s: OrganizerSession) => s.id === sessionId)) return;
      set({ organizerActiveSessionId: sessionId });
    },

    deleteOrganizerSession: (sessionId: string) => {
      const state = get();
      if (state.isOrganizerProcessing && sessionId === state.organizerActiveSessionId) return;
      setSessions((s) => s.organizerSessions.filter((sess) => sess.id !== sessionId));
      if (state.organizerActiveSessionId === sessionId) {
        const remaining = get().organizerSessions as OrganizerSession[];
        const next = [...remaining].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        set({ organizerActiveSessionId: next?.id ?? null });
      }
    },

    sendOrganizerMessage: async (text: string) => {
      const state = get();
      if (state.isOrganizerProcessing) return;
      const session = ensureActiveSession();
      const sessionId = session.id;

      const userMsg: AgentMessage = { id: `user_${Date.now()}`, role: 'user', content: text, timestamp: Date.now() };
      const newMessages = [...session.messages, userMsg];
      const title = session.title || text.trim().slice(0, 30);
      // 会话统计快照：首次发消息时固化写入 session，此后整个会话周期不再变化
      const statsSnapshot = session.statsSnapshot ?? buildLibraryStats(get);

      patchSession(sessionId, { messages: newMessages, title, statsSnapshot });
      set({ isOrganizerProcessing: true, organizerError: null });
      const abort = new AbortController();
      activeOrganizerAbort = abort;
      try {
        await runOrganizerLoop(
          newMessages,
          get,
          (p) => set(p),
          (patch) => patchSession(sessionId, patch),
          () =>
            (get().organizerSessions as OrganizerSession[]).find((s) => s.id === sessionId)?.actionLog ?? [],
          (action: OrganizerAction) =>
            setSessions((s) =>
              s.organizerSessions.map((sess) =>
                sess.id === sessionId ? { ...sess, actionLog: [...sess.actionLog, action] } : sess
              )
            ),
          abort.signal,
          statsSnapshot
        );
      } catch (error) {
        console.error('[Organizer] 智能整理对话失败:', error);
        set({ organizerError: error instanceof Error ? error.message : '对话失败' });
      } finally {
        activeOrganizerAbort = null;
        set({ isOrganizerProcessing: false });
      }
    },

    stopOrganizerProcessing: () => {
      if (!get().isOrganizerProcessing) return;
      activeOrganizerAbort?.abort();
    },

    setOrganizerPanelOpen: (open: boolean) => set({ organizerPanelOpen: open }),

    setOrganizerPanelWidth: (width: number) => set({ organizerPanelWidth: clampOrganizerPanelWidth(width) }),

    clearOrganizerConversation: () => {
      const state = get();
      const activeId = state.organizerActiveSessionId;
      if (!activeId) return;
      patchSession(activeId, { messages: [], actionLog: [], usage: null, compactedAt: null, title: '' });
    },

    confirmOrganizerAction: (actionId: string) => {
      const activeId = get().organizerActiveSessionId;
      if (!activeId) return;
      setSessions((s) =>
        s.organizerSessions.map((sess) =>
          sess.id === activeId
            ? {
                ...sess,
                actionLog: sess.actionLog.map((a) => (a.id === actionId ? { ...a, status: 'confirmed' as const } : a)),
              }
            : sess
        )
      );
    },

    rejectOrganizerAction: async (actionId: string) => {
      const state = get();
      const activeId = state.organizerActiveSessionId;
      const session: OrganizerSession | undefined = state.organizerSessions.find((s: OrganizerSession) => s.id === activeId);
      const action = session?.actionLog.find((a: OrganizerAction) => a.id === actionId);
      if (!action || !activeId) return;
      setSessions((s) =>
        s.organizerSessions.map((sess) =>
          sess.id === activeId
            ? {
                ...sess,
                actionLog: sess.actionLog.map((a) => (a.id === actionId ? { ...a, status: 'rejected' as const } : a)),
              }
            : sess
        )
      );
      if (action.undoData) await state.undoOrganizerAction(actionId);
    },

    undoOrganizerAction: async (actionId: string) => {
      const state = get();
      const session: OrganizerSession | undefined = state.organizerSessions.find(
        (s: OrganizerSession) => s.id === state.organizerActiveSessionId
      );
      const action = session?.actionLog.find((a: OrganizerAction) => a.id === actionId);
      if (!action) return;
      if (!action.undoData) {
        set({ organizerError: '该操作不支持自动撤销，请手动处理' });
        return;
      }
      try {
        const d = action.undoData as any;
        switch (action.type) {
          case 'move_bookmarks': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { categoryId: it.oldCategoryId ?? null } as Partial<Bookmark>,
              }))
            );
            break;
          }
          case 'add_tags':
          case 'remove_tags': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { tagIds: it.oldTagIds || [] } as Partial<Bookmark>,
              }))
            );
            set({ tags: await tagStorage.getAll() });
            break;
          }
          case 'create_category': {
            const createdIds: string[] = d.createdIds || [];
            for (const id of [...createdIds].reverse()) {
              try {
                await categoryService.deleteCategory(id);
              } catch {
                /* 单个删除失败不阻断其余 */
              }
            }
            await state.loadBookmarks({ silent: true });
            set({ categories: await categoryStorage.getAll() });
            break;
          }
          case 'merge_categories': {
            set({ organizerError: '合并操作不支持自动撤销，请手动处理' });
            return;
          }
          case 'archive_bookmarks':
          case 'restore_bookmarks': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { isArchived: !!it.wasArchived, archivedAt: it.oldArchivedAt ?? undefined } as Partial<Bookmark>,
              }))
            );
            break;
          }
          case 'set_ratings': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { rating: it.oldRating ?? undefined } as Partial<Bookmark>,
              }))
            );
            break;
          }
          case 'delete_bookmarks': {
            const bookmarks: Bookmark[] = d.bookmarks || [];
            for (const b of bookmarks) {
              await state.addBookmark(b); // 按 URL 去重回灌
            }
            await state.loadBookmarks({ silent: true });
            break;
          }
          // ── 委托的标签动作（撤销逻辑同原标签 agent）──
          case 'rename_tag': {
            await state.renameTag(d.tagId, d.oldName);
            break;
          }
          case 'move_tag': {
            await state.moveTag(d.tagId, d.oldParentId || undefined);
            break;
          }
          case 'delete_tags': {
            const { deletedTags, affectedBookmarks } = d;
            await tagStorage.batchInsert(deletedTags);
            if (affectedBookmarks?.length) {
              for (const { bookmarkId, tagIds } of affectedBookmarks) {
                await bookmarkStorage.updateBookmark(bookmarkId, { tagIds });
              }
            }
            await state.loadBookmarks({ silent: true });
            set({ tags: await tagStorage.getAll() });
            break;
          }
          case 'merge_tags': {
            set({ organizerError: '合并操作不支持自动撤销，请手动处理' });
            return;
          }
        }
      } catch (error) {
        set({ organizerError: `撤销失败: ${error instanceof Error ? error.message : '未知错误'}` });
      }
    },

    clearOrganizerActionLog: () => {
      const activeId = get().organizerActiveSessionId;
      if (!activeId) return;
      patchSession(activeId, { actionLog: [] });
    },
  };
}
