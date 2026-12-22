/**
 * 智能整理 agent 的工具 schema 与 system prompt。
 * schema 是唯一数据源：system prompt 的工具清单从 description 自动生成，
 * TOOL_SUMMARY_OVERRIDES 只覆盖需要更长说明的条目。
 */
import { TAG_TOOLS } from '../organizerTagTools';
import { MAX_BATCH, MAX_DELETE_BATCH, MAX_ENRICH_BATCH, MAX_RESULT_CHARS } from './constants';

// ─── 工具 Schema ───

const ORGANIZER_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'list_bookmarks',
      description: '按条件列出书签（滑动窗口）。返回 [total=N][窗口 a-b]，用 offset/limit 翻页。每行含 id、标题、url、分类路径、标签路径、评分。支持组合过滤：多关键词（text 空格分隔）、多标签（tagPaths + tagMatch）、多分类并集（categoryPaths）；负向过滤找未整理库存：无标签（hasTags=false）、标签数上限（maxTags）、未分类（hasCategory=false）、只看已归档（onlyArchived）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '按标题/url/描述模糊匹配；可用空格分隔多个关键词，所有关键词都命中才返回（AND）' },
          categoryPath: { type: 'string', description: '分类完整路径（如 "技术/AI"），含其子分类下的书签' },
          categoryPaths: { type: 'array', items: { type: 'string' }, description: '多个分类完整路径，取并集（任一分类命中即返回）' },
          tagPath: { type: 'string', description: '标签完整路径（如 "技术/前端"）' },
          tagPaths: { type: 'array', items: { type: 'string' }, description: '多个标签完整路径；配合 tagMatch 决定组合方式' },
          tagMatch: { type: 'string', enum: ['all', 'any'], description: 'tagPaths 的组合方式：all=同时具有所有标签，any=具有任一标签。默认 any；要求"同时有 A 和 B"时必须显式传 all' },
          hasTags: { type: 'boolean', description: '按有无标签过滤：true=只看有标签的；false=只看无标签（待打标）的；不传=不过滤' },
          maxTags: { type: 'number', description: '只看标签数量 ≤ 该值的书签（如 maxTags=1 找标签很少的）' },
          hasCategory: { type: 'boolean', description: '按有无分类过滤：true=只看已分类的；false=只看未分类（待整理）的' },
          status: { type: 'string', enum: ['active', 'dead'], description: '按状态过滤' },
          minRating: { type: 'number', description: '只看评分 ≥ 该值的书签（0-5，支持 0.5）' },
          onlyArchived: { type: 'boolean', description: 'true=只看已归档的书签' },
          includeArchived: { type: 'boolean', description: '是否把已归档也纳入结果，默认 false（onlyArchived=true 时无需传）' },
          offset: { type: 'number', description: '起始位置（从 0 开始），默认 0' },
          limit: { type: 'number', description: '每页条数，默认 20，最大 200' },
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
          limit: { type: 'number', description: '每页节点数，默认 30，最大 200' },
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
      name: 'enrich_bookmarks',
      description: `等效于 UI 的「AI 自动归档」管线（最多 ${MAX_ENRICH_BATCH} 个/次）：可达性检查 → 打开网页抓取正文与按需截图 → AI 分析 → 写回标签/分类/摘要并标记已归档。阻塞等待完成后返回每本书签的更新结果或失败原因。会覆盖该书签现有的标签与分类，耗时较长（每本约几十秒），仅对需要 AI 重新分析归档的书签使用。`,
      parameters: {
        type: 'object',
        properties: {
          bookmarkIds: { type: 'array', items: { type: 'string' }, description: '书签 id 列表（来自 list_bookmarks）' },
          urls: { type: 'array', items: { type: 'string' }, description: '书签 url 列表' },
        },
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

export const ALL_ORGANIZER_TOOLS = [...ORGANIZER_TOOLS, ...TAG_TOOLS];

/** system prompt 工具清单的短摘要覆盖；未覆盖的工具自动取 description 首句，schema 改动自动跟随 */
const TOOL_SUMMARY_OVERRIDES: Record<string, string> = {
  list_bookmarks: '按条件列出书签（滑动窗口 offset/limit；返回 [total=N][窗口 a-b]，每行含评分）。组合过滤：text 多关键词 AND、tagPaths 多标签（tagMatch=all/any）、categoryPaths 多分类并集、minRating。负向过滤找未整理库存：hasTags=false 无标签、maxTags 标签数上限、hasCategory=false 未分类、onlyArchived 只看已归档',
  get_bookmark_details: '批量查看书签完整详情（ids 或 urls，最多 10 个）',
  find_duplicates: '查找书签级重复组（URL 相同或仅分页参数不同；滑动窗口 offset/limit）。不含"同主题不同 URL"——那类请用 find_structure_overlap',
  find_structure_overlap: '查找分类/标签命名相同或包含的组（结构性冗余，如 "Unity教程" vs "unity教程"），用于合并同义结构（滑动窗口 offset/limit）',
  move_bookmarks_to_category: '批量移动书签到已存在的分类（categoryPath 必须已存在，否则先用 create_category）',
  add_tags_to_bookmarks: '批量给书签加标签（tagPaths 支持 "a/b/c"，不存在的会自动创建）',
  set_bookmark_ratings: '批量设置书签评分（rating 0-5，支持 0.5 半星；0=清除评分）',
  enrich_bookmarks: '等效「AI 自动归档」分析书签（抓正文→AI→写回标签/分类/摘要并标记已归档；阻塞等待结果；会覆盖现有标签与分类；慢，≤40 个/次）',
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

export const ORGANIZER_SYSTEM_PROMPT = `你是 TIGERMARK 智能整理助手，负责统一整理书签、分类与标签。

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
8. 找"还没整理过"的书签（无分类/无标签/标签很少）时，直接用 list_bookmarks 的负向过滤（hasCategory=false、hasTags=false、maxTags），不要靠 offset 逐页翻全量找
9. 回复简洁明了

书签/分类/标签的路径都用 "/" 表示层级。`;

// ─── 结果截断 ───

export function capResult(text: string, hint = '[已截断，请减少单次请求的数据量或分批获取]', max = MAX_RESULT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n${hint}`;
}

// 各工具截断提示（只承诺该工具真实支持的翻页/降级方式）
export const CAP_HINTS: Record<string, string> = {
  list_bookmarks: '[已截断，请用 offset 继续获取]',
  list_categories: '[已截断，请用 offset 继续获取]',
  list_tags: '[已截断，请用 offset 继续获取]',
  find_duplicates: '[已截断，请用 offset 继续获取]',
  find_structure_overlap: '[已截断，请用 offset 继续获取]',
  get_bookmark_details: '[已截断，请减少单次查看的数量（≤10）]',
};

// 会触发库变化的写操作工具（执行后在其返回尾部追加最新库统计）
export const LIBRARY_WRITE_TOOLS = new Set([
  'move_bookmarks_to_category',
  'add_tags_to_bookmarks',
  'remove_tags_from_bookmarks',
  'enrich_bookmarks',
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
