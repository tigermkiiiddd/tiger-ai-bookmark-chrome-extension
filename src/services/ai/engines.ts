/**
 * AI 引擎层 — OpenAI Chat Completions 兼容实现（原 services/ai.ts）。
 * AIService：内容分析/标签建议（结构化输出 + 模式降级）；AIChatService：多轮对话 + 工具调用。
 * 多供应商解析与路由见 src/core/ai（桥接层），调用方请经由 aiBridge 访问，不要直接初始化引擎。
 */
import type { AIAnalysisResult, PageAnalysis, CategoryArchiveContext, Tag } from '../../types/index.js';
import { formatCategoryTreeForAI, formatTaxonomyRulesForAI, normalizeCategoryPath } from '../../utils/categoryTreeBuilder.js';
import { tryGetUiLanguage } from '../../i18n/index.js';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_MAX_OUTPUT_TOKENS,
  THINKING_BUDGET_RATIO,
  unreachableMessage,
  isLocalBaseUrl,
  isOpenCodeBaseUrl,
  newUniqueId,
} from './config.js';
import type {
  AIConfig,
  JSONSchema,
  StructuredMode,
  StructuredOutputConfig,
  TagSuggestion,
} from './config.js';

export type { AIConfig, TagSuggestion } from './config.js';

type OutputLanguage = string;
const PERSONA_TARGET_LENGTH = 30;
const CATEGORY_REASON_TARGET_LENGTH = 40;

/**
 * 请求头：基础认证之外，OpenCode Zen/Go（opencode.ai）自 2026-09-05 起强制要求
 * x-opencode-session（稳定的每会话 ID）等头，缺失会被网关拒绝（404）。
 * User-Agent 为浏览器受限头无法自定义；网关仅将剩余头用于路由与统计，可缺省。
 */
function buildRequestHeaders(baseUrl: string, apiKey: string, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
  };
  if (isOpenCodeBaseUrl(baseUrl)) {
    headers['x-opencode-session'] = sessionId || newUniqueId('ses');
    headers['x-opencode-request'] = newUniqueId('req');
    headers['x-opencode-client'] = 'chrome-extension';
  }
  return headers;
}

/** 读取错误响应体：先文本再尝试 JSON（body 只能读一次），非 JSON 也保留片段供诊断 */
async function readHttpErrorDetail(res: Response): Promise<string> {
  let raw = '';
  try { raw = await res.text(); } catch { /* ignore */ }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const d = JSON.parse(trimmed);
    const msg = d?.error?.message ?? d?.message ?? (typeof d?.error === 'string' ? d.error : undefined);
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
    return trimmed.slice(0, 400);
  } catch { /* 非 JSON（HTML/纯文本） */ }
  return trimmed.replace(/\s+/g, ' ').slice(0, 200);
}

/** 状态码 + 上游详情 + 请求地址合成一句可操作的报错；404 额外提示 Base URL 拼接问题 */
function describeHttpError(status: number, detail: string, url: string): string {
  const head = `请求失败 (${status}): ${detail || '服务器未返回错误详情'} @ ${url}`;
  if (status !== 404) return head;
  const hint = url.includes('/v1/v1/')
    ? 'Base URL 末尾已含 /v1 导致路径重复，请去掉后再试'
    : '请检查 Base URL 与模型名称';
  return `${head}（提示：${hint}）`;
}

const AI_ANALYSIS_SCHEMA: JSONSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['simulated_persona', 'tags', 'category', 'categoryDecision', 'categoryReason', 'keywords', 'summary'],
  properties: {
    simulated_persona: {
      type: 'string',
      minLength: 2,
      description: `用户画像描述，禁止超过 ${PERSONA_TARGET_LENGTH} 字符`,
    },
    tags: {
      type: 'array',
      minItems: 12,
      maxItems: 22,
      description:
        '层级标签路径列表（tag tree 叶子路径）。每条必须是 "父/子" 或 "父/子/孙" 形式，除最多 2 条领域根节点外，其余全部必须包含 "/"。禁止单词级扁平标签。',
      items: {
        type: 'string',
        minLength: 2,
        description:
          '单条层级标签完整路径，必须含 "/"（如 "漫画/奇幻/魔法"、"编程/TypeScript"）。禁止仅输出 "魔法"、"日系" 等孤立词。',
      },
    },
    category: { type: 'string' },
    categoryDecision: { type: 'string', enum: ['reuse', 'extend', 'create'] },
    categoryReason: {
      type: 'string',
      description: `分类原因说明，禁止超过 ${CATEGORY_REASON_TARGET_LENGTH} 字符`,
    },
    keywords: {
      type: 'array',
      minItems: 1,
      maxItems: 5,
      items: { type: 'string' },
    },
    summary: { type: 'string' },
  },
};

const TAG_SUGGESTIONS_SCHEMA: JSONSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['suggestions'],
  properties: {
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'sourceTag', 'targetTag', 'newName', 'reason'],
        properties: {
          action: { type: 'string', enum: ['merge', 'rename', 'delete'] },
          sourceTag: { type: ['string', 'null'], description: '标签路径，用 "/" 表达层级（如 "漫画/奇幻"）' },
          targetTag: { type: ['string', 'null'], description: '合并目标路径，用 "/" 表达层级' },
          newName: { type: ['string', 'null'], description: '重命名后的新路径，用 "/" 表达层级' },
          reason: { type: 'string' },
        },
      },
    },
  },
};

export class AIService {
  private static instance: AIService;
  private config: AIConfig | null = null;
  private analysisCache = new Map<string, Promise<AIAnalysisResult>>();
  /** 记录已确认不支持的 structured output 模式，避免重复无效调用 */
  private unsupportedModes = new Set<StructuredMode>();

  private isChineseLocale(locale?: string): boolean {
    return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
  }

  private isEnglishLocale(locale?: string): boolean {
    return typeof locale === 'string' && locale.toLowerCase().startsWith('en');
  }

  public static getInstance(): AIService {
    if (!AIService.instance) {
      AIService.instance = new AIService();
    }
    return AIService.instance;
  }

  /** 重置模式探测缓存（切换 API 提供商后应调用） */
  resetModeCache(): void {
    this.unsupportedModes.clear();
  }

  private constructor() {}

  async initialize(config: AIConfig): Promise<void> {
    const newConfig = {
      apiKey: config.apiKey || '',
      baseUrl: (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
      model: config.model || DEFAULT_MODEL,
    };
    if (
      !this.config ||
      this.config.baseUrl !== newConfig.baseUrl ||
      this.config.model !== newConfig.model
    ) {
      this.unsupportedModes.clear();
    }
    this.config = newConfig;
  }

  getConfig(): AIConfig | null {
    return this.config;
  }

  resetConfig(): void {
    this.config = null;
  }

  private getModes(structuredOutput?: StructuredOutputConfig): StructuredMode[] {
    if (!structuredOutput) return ['prompt'];
    // DeepSeek 标准 Function Calling：优先走 tool，再降级到 json_object/prompt。
    const all: StructuredMode[] = ['tool', 'json_object', 'prompt'];
    return all.filter(m => !this.unsupportedModes.has(m));
  }

  getCacheSize(): number {
    return this.analysisCache.size;
  }

  clearCache(): void {
    this.analysisCache.clear();
  }

  // ─── 分析入口 ───

  async analyzeContent(
    content: string,
    url: string,
    pageAnalysis?: PageAnalysis,
    categoryContext?: CategoryArchiveContext,
    existingTags?: Tag[],
    tagCounts?: Map<string, number>
  ): Promise<AIAnalysisResult> {
    if (!this.config) throw new Error('AI服务未初始化');

    const outputLanguage = this.resolveOutputLanguage();
    const cacheKey = `${url}:${outputLanguage}:${content.substring(0, 500)}:${categoryContext?.categories.length ?? 0}`;
    if (this.analysisCache.has(cacheKey)) {
      return this.analysisCache.get(cacheKey)!;
    }

    const promise = (async () => {
      try {
        const prompt = this.buildAnalysisPrompt(
          content,
          url,
          categoryContext,
          existingTags,
          tagCounts,
          outputLanguage
        );
        const response = await this.callAPI(prompt.user, {
          systemPrompt: prompt.system,
          temperature: 0.2,
          structuredOutput: {
            name: 'save_bookmark_analysis',
            description:
              'Analyze bookmark content and return hierarchical tag paths only. Every tag string MUST use "/" (e.g. "漫画/奇幻/魔法"). Flat single-word tags are forbidden except at most 2 domain roots. Reuse paths from existing_tag_tree when possible. Do NOT create a tag with the same leaf name under a different parent if that leaf already exists in the tree.',
            schema: AI_ANALYSIS_SCHEMA,
          },
          validate: text => this.validateAnalysisObject(text),
        });
        return this.parseAnalysisResult(response, url);
      } catch (error) {
        this.analysisCache.delete(cacheKey);
        throw new Error(`AI分析失败: ${error instanceof Error ? error.message : '未知错误'}`);
      }
    })();

    this.analysisCache.set(cacheKey, promise);
    return promise;
  }

  async generateTagSuggestions(tags: Tag[], tagCounts: Map<string, number>): Promise<TagSuggestion[]> {
    if (!this.config) throw new Error('AI服务未初始化');
    const prompt = this.buildTagSuggestionPrompt(tags, tagCounts);
    const response = await this.callAPI(prompt.user, {
      systemPrompt: prompt.system,
      temperature: 0.2,
      structuredOutput: {
        name: 'suggest_tag_cleanup',
        description: 'Analyze tags for cleanup. Prioritize suggesting hierarchy for flat tags (e.g. "魔法" → "漫画/魔法").',
        schema: TAG_SUGGESTIONS_SCHEMA,
      },
      validate: text => {
        const parsed = this.parseJSON(text);
        const suggestions = Array.isArray(parsed) ? parsed : (parsed as any)?.suggestions;
        if (!Array.isArray(suggestions)) throw new Error('返回内容不含建议数组');
      },
    });
    return this.parseTagSuggestionResult(response);
  }

  // ─── 衍生方法 ───

  async generateTags(content: string, url: string): Promise<string[]> {
    const r = await this.analyzeContent(content, url);
    return r.tags;
  }

  async categorizeContent(content: string, url: string): Promise<string> {
    const r = await this.analyzeContent(content, url);
    return r.category;
  }

  async extractKeywords(content: string, url: string): Promise<string[]> {
    const r = await this.analyzeContent(content, url);
    return r.keywords;
  }

  async generateSummary(content: string, url: string): Promise<string> {
    const r = await this.analyzeContent(content, url);
    return r.summary;
  }

  // ─── OpenAI Chat Completions 调用 ───

  private async callAPI(
    userPrompt: string,
    opts?: {
      temperature?: number;
      maxTokens?: number;
      systemPrompt?: string;
      structuredOutput?: StructuredOutputConfig;
      /** 结构化校验：返回文本必须能解析为预期的 JSON 形状，否则视为该模式本次输出无效 */
      validate?: (text: string) => void;
    }
  ): Promise<string> {
    if (!this.config) throw new Error('AI服务未初始化');

    const defaultMaxRetries = 3;
    const baseDelay = 1000;
    // 不设请求超时：思考型模型推理可达数分钟，固定超时会掐死长思考
    const modes = this.getModes(opts?.structuredOutput);
    let lastError: Error | null = null;

    if (opts?.structuredOutput && modes.length < 3) {
      console.log(`📝 跳过已确认不支持的 structured output 模式: [${Array.from(this.unsupportedModes).join(', ')}]`);
    }

    const messages: Array<{ role: string; content: string }> = [];
    if (opts?.systemPrompt) {
      messages.push({ role: 'system', content: opts.systemPrompt });
    }
    messages.push({ role: 'user', content: userPrompt });

    for (const mode of modes) {
      const maxRetries = defaultMaxRetries;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        console.log(`🚀 调用 AI API [mode=${mode}] (尝试 ${attempt + 1}/${maxRetries + 1})`);

        const url = `${this.config.baseUrl}/v1/chat/completions`;
        const res = await fetch(url, {
          method: 'POST',
          headers: buildRequestHeaders(this.config.baseUrl, this.config.apiKey),
          body: JSON.stringify(this.buildRequestBody(messages, opts, mode)),
        });

        if (!res.ok) {
          const errText = await readHttpErrorDetail(res);

          console.warn(`❌ AI API [mode=${mode}] HTTP ${res.status}: ${errText || '(无详情)'}`);

          if (opts?.structuredOutput && this.isStructuredOutputUnsupported(res.status, errText, mode)) {
            console.warn(`   → 结构化输出模式 "${mode}" 不受支持，切换到下一模式`);
            this.unsupportedModes.add(mode);
            lastError = new Error(this.statusMessage(res.status, errText, url));
            break;
          }

          if (this.shouldRetry(res.status) && attempt < maxRetries) {
            const delay = this.retryDelay(res.status, attempt, baseDelay);
            console.log(`⏳ ${res.status} 错误，${delay}ms后重试...`);
            await new Promise(r => setTimeout(r, delay));
            continue;
          }
          throw new Error(this.statusMessage(res.status, errText, url));
        }

        const data = await res.json();
        const text = this.extractResponseText(data, mode);
        if (!text) throw new Error('AI返回空结果');

        if (opts?.validate) {
          try {
            opts.validate(text);
          } catch (parseError) {
            const parseMsg = (parseError as Error).message || '结构化校验失败';
            lastError = parseError as Error;
            console.warn(`❌ AI API [mode=${mode}] 返回内容不是有效结构化数据: ${parseMsg}`);

            // 同模式重掷一次：截断/抖动经常一次重试就能修好
            if (attempt < 1) {
              await new Promise(r => setTimeout(r, 500));
              continue;
            }
            if (opts.structuredOutput && mode !== modes[modes.length - 1]) {
              console.warn(`   → 模式 "${mode}" 输出不稳定，本次切换到下一模式`);
              break;
            }
            throw new Error(`AI返回内容无法解析为结构化数据: ${parseMsg}`);
          }
        }

        console.log(`✅ AI API调用成功 [mode=${mode}]`);
        return text;
      } catch (error) {
        const msg = (error as Error).message || '';
        lastError = error as Error;

        console.warn(`❌ AI API [mode=${mode}] 异常: ${msg}`);

        // 返回 HTML = 该端点不支持此模式，直接切换不重试
        const isHtmlResponse = msg.toLowerCase().includes('is not valid json') && msg.includes('<');
        if (opts?.structuredOutput && (isHtmlResponse || this.isStructuredOutputUnsupported(400, msg, mode))) {
          console.warn(`   → 结构化输出模式 "${mode}" 不受支持，切换到下一模式`);
          this.unsupportedModes.add(mode);
          break;
        }

        // 服务不可达（未启动/模型加载中/协议错误）时退避重试无意义，最多重试 1 次即快速失败
        if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) {
          if (attempt < 1) {
            console.log('⏳ 无法连接服务器，1000ms后重试 1 次...');
            await new Promise(r => setTimeout(r, 1000));
            continue;
          }
          throw new Error(unreachableMessage(this.config!.baseUrl));
        }

        if (this.isNonRetryableErrorMessage(msg)) {
          throw new Error(this.friendlyError(error as Error));
        }

        if (attempt < maxRetries && !msg.includes('API密钥') && !msg.includes('权限')) {
          const delay = baseDelay * Math.pow(2, attempt);
          console.log(`⏳ 一般错误，${delay}ms后重试...`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }

        if (mode !== modes[modes.length - 1]) {
          console.warn(`   → 模式 "${mode}" 最终失败，切换到下一模式`);
          break;
        }

        throw new Error(this.friendlyError(error as Error));
      }
      }
    }
    throw new Error(lastError ? this.friendlyError(lastError) : 'AI request failed after all retries');
  }

  /** 深度清理 schema 中 strict 模式不支持的属性（DeepSeek 等） */
  private sanitizeSchemaForStrict(schema: JSONSchema): JSONSchema {
    const UNSUPPORTED_KEYS = new Set(['minItems', 'maxItems', 'minLength', 'maxLength']);
    const clone = (obj: any): any => {
      if (Array.isArray(obj)) return obj.map(clone);
      if (obj && typeof obj === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) {
          if (!UNSUPPORTED_KEYS.has(k)) out[k] = clone(v);
        }
        return out;
      }
      return obj;
    };
    return clone(schema) as JSONSchema;
  }

  private buildRequestBody(
    messages: Array<{ role: string; content: string }>,
    opts: { temperature?: number; maxTokens?: number; structuredOutput?: StructuredOutputConfig } | undefined,
    mode: StructuredMode
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.config!.model,
      messages,
      temperature: opts?.temperature ?? 0.5,
      max_tokens: opts?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    };

    // 本地思考型模型（Qwen3.8 等）：思考档位设为「中」，模板不识别时会被忽略，无副作用
    if (isLocalBaseUrl(this.config!.baseUrl)) {
      body.chat_template_kwargs = { reasoning_effort: DEFAULT_REASONING_EFFORT };
    }

    const structured = opts?.structuredOutput;
    if (structured && this.shouldDisableDeepSeekThinkingForStructuredOutput()) {
      body.thinking = { type: 'disabled' };
    }

    if (!structured || mode === 'prompt') return body;

    const sanitizedSchema = this.sanitizeSchemaForStrict(structured.schema);

    if (mode === 'tool') {
      const functionDefinition: Record<string, unknown> = {
        name: structured.name,
        description: structured.description,
        parameters: sanitizedSchema,
      };

      if (!this.isDeepSeekCompatibleEndpoint() || this.isDeepSeekStrictBetaEndpoint()) {
        functionDefinition.strict = true;
      }

      body.tools = [{
        type: 'function',
        function: functionDefinition,
      }];
      body.tool_choice = {
        type: 'function',
        function: { name: structured.name },
      };
      return body;
    }

    if (mode === 'json_object') {
      body.response_format = { type: 'json_object' };
      return body;
    }

    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: structured.name,
        strict: true,
        schema: sanitizedSchema,
      },
    };
    return body;
  }

  private extractResponseText(data: any, mode: StructuredMode): string {
    const message = data.choices?.[0]?.message;
    if (mode === 'tool') {
      const args = message?.tool_calls?.[0]?.function?.arguments;
      if (typeof args === 'string' && args.trim()) return args;
      if (args && typeof args === 'object') return JSON.stringify(args);
    }

    const text = message?.content;
    let content = '';
    if (typeof text === 'string') content = text;
    if (Array.isArray(text)) {
      content = text
        .map(part => typeof part?.text === 'string' ? part.text : '')
        .join('')
        .trim();
    }
    if (content.trim()) return content;

    // 思考型模型可能把生成预算耗在推理上导致正文为空，退回推理文本参与 JSON 解析
    const reasoning = message?.reasoning_content;
    if (typeof reasoning === 'string' && reasoning.trim()) return reasoning;
    return '';
  }

  private isStructuredOutputUnsupported(status: number, detail: string, mode: StructuredMode): boolean {
    if (mode === 'prompt') return false;
    if (status !== 400 && status !== 404 && status !== 422) return false;
    const message = detail.toLowerCase();
    // 返回 HTML 而非 JSON = 该端点不支持此模式
    if (message.includes('is not valid json') && (message.includes('<') || message.includes('doctype'))) return true;
    return (
      message.includes('tool') ||
      message.includes('function') ||
      message.includes('response_format') ||
      message.includes('json_schema') ||
      message.includes('schema') ||
      message.includes('unsupported') ||
      message.includes('not support') ||
      message.includes('unknown parameter') ||
      message.includes('unrecognized')
    );
  }

  private shouldRetry(status: number): boolean {
    return status >= 500 || status === 429 || status === 408;
  }

  private isDeepSeekCompatibleEndpoint(): boolean {
    const baseUrl = this.config?.baseUrl.toLowerCase() || '';
    const model = this.config?.model.toLowerCase() || '';
    return (
      baseUrl.includes('deepseek') ||
      baseUrl.includes('micuapi') ||
      model.includes('deepseek')
    );
  }

  private isDeepSeekStrictBetaEndpoint(): boolean {
    const baseUrl = this.config?.baseUrl.toLowerCase() || '';
    return baseUrl.includes('/beta');
  }

  private shouldDisableDeepSeekThinkingForStructuredOutput(): boolean {
    const model = this.config?.model.toLowerCase() || '';
    return this.isDeepSeekCompatibleEndpoint() && model.startsWith('deepseek-v4-');
  }

  private isNonRetryableErrorMessage(message: string): boolean {
    const m = message.toLowerCase();
    return (
      m.includes('(400)') ||
      m.includes('(401)') ||
      m.includes('(402)') ||
      m.includes('(403)') ||
      m.includes('(404)') ||
      m.includes('insufficient balance') ||
      m.includes('payment required') ||
      m.includes('api密钥') ||
      m.includes('权限')
    );
  }

  private retryDelay(status: number, attempt: number, base: number): number {
    const mult = status === 503 ? 2 : status === 429 ? 1.5 : 1;
    return base * Math.pow(2, attempt) * mult;
  }

  private statusMessage(status: number, detail: string, url?: string): string {
    switch (status) {
      case 400: return `请求参数错误 (400): ${detail}`;
      case 401: return 'API密钥无效或已过期 (401)，请检查AI API配置';
      case 402: return `API余额不足或需要付费 (402)${detail ? `：${detail}` : ''}`;
      case 403: return 'API访问被拒绝 (403)，请检查权限';
      case 404: return url ? describeHttpError(status, detail, url) : `API端点不存在 (404)：${detail || '请检查Base URL和模型名称'}`;
      case 429: return '请求频率过高 (429)，请稍后重试';
      case 503: return '服务暂时不可用 (503)，请稍后重试';
      default: return `请求失败 (${status}): ${detail || '未知错误'}`;
    }
  }

  private friendlyError(error: Error): string {
    const m = error.message.toLowerCase();
    if (m.includes('failed to fetch') || m.includes('networkerror')) return '网络连接失败，请检查网络';
    if (m.includes('timeout') || m.includes('abort')) return '请求超时，请稍后重试';
    if (m.includes('401') || m.includes('api key')) return 'API密钥配置错误，请检查设置';
    if (m.includes('402') || m.includes('insufficient balance') || m.includes('payment required')) return 'API余额不足或需要付费，请检查供应商账户余额';
    if (m.includes('429') || m.includes('rate')) return '请求过于频繁，请稍后重试';
    return `AI分析失败: ${error.message}`;
  }

  // ─── Prompt 构建 ───

  private formatTagTreeForAI(tags: Tag[], tagCounts?: Map<string, number>): string {
    const tagMap = new Map(tags.map(t => [t.id, t]));

    function buildPath(tagId: string): string[] {
      const path: string[] = [];
      let current = tagMap.get(tagId);
      let safety = 0;
      while (current && safety < 50) {
        path.unshift(current.name);
        if (!current.parentId) break;
        current = tagMap.get(current.parentId);
        safety++;
      }
      return path;
    }

    const roots = tags.filter(t => !t.parentId);
    function render(nodes: Tag[], indent: string): string {
      return nodes
        .map(node => {
          const path = buildPath(node.id).join('/');
          const count = tagCounts?.get(node.id) || 0;
          const suffix = count > 0 ? ` [${count}个书签使用]` : '';
          const line = `${indent}- ${path}${suffix}`;
          const children = tags.filter(t => t.parentId === node.id);
          if (children.length > 0) {
            return line + '\n' + render(children, indent + '  ');
          }
          return line;
        })
        .join('\n');
    }

    return roots.length > 0 ? render(roots, '') : '（暂无标签）';
  }

  private resolveOutputLanguage(): OutputLanguage {
    const locale = tryGetUiLanguage()?.trim();
    return locale || 'en';
  }

  private buildOutputLanguageInstruction(outputLanguage: OutputLanguage): string {
    if (this.isChineseLocale(outputLanguage)) {
      return `# 输出语言要求
- 所有可读文本字段必须使用简体中文输出
- 包括 simulated_persona、tags、category、categoryReason、keywords、summary
- 除专有名词、产品名、URL、代码标识符外，不要输出英文句子
- 当前 Chrome UI locale: ${outputLanguage}`;
    }

    if (this.isEnglishLocale(outputLanguage)) {
      return `# Output Language Requirements
- Every user-facing text field MUST be written in English
- This includes simulated_persona, tags, category, categoryReason, keywords, and summary
- Do not output other languages unless a proper noun, brand name, URL, or code identifier must stay as-is
- Current Chrome UI locale: ${outputLanguage}`;
    }

    return `# Output Language Requirements
- Every user-facing text field MUST be written in the Chrome UI language locale: ${outputLanguage}
- This includes simulated_persona, tags, category, categoryReason, keywords, and summary
- Use natural, fluent wording for locale ${outputLanguage}; do not default to English or Simplified Chinese
- Keep only proper nouns, brand names, URLs, and code identifiers in their original form when necessary`;
  }

  private buildAnalysisPrompt(
    content: string,
    url: string,
    categoryContext?: CategoryArchiveContext,
    existingTags?: Tag[],
    tagCounts?: Map<string, number>,
    outputLanguage: OutputLanguage = 'zh-CN'
  ): { system: string; user: string } {
    const urlObj = new URL(url);
    const domain = urlObj.hostname;
    const isHomePage = urlObj.pathname === '/' || urlObj.pathname === '' || urlObj.pathname === '/index.html';

    const isChineseOutput = this.isChineseLocale(outputLanguage);
    const existingTree = categoryContext
      ? formatCategoryTreeForAI(categoryContext.categories, categoryContext.bookmarkCountByCategoryId)
      : isChineseOutput
        ? '（未加载分类数据）'
        : '(no category tree loaded)';

    const existingTagTree = existingTags?.length
      ? this.formatTagTreeForAI(existingTags, tagCounts)
      : isChineseOutput
        ? '（暂无现有标签）'
        : '(no existing tags)';

    const taxonomyRules = formatTaxonomyRulesForAI();
    const outputLanguageInstruction = this.buildOutputLanguageInstruction(outputLanguage);
    const outputFormatIntro =
      isChineseOutput
        ? '必须返回严格 JSON，格式如下：'
        : `Return strict JSON in the following format. Replace every placeholder with natural output in locale ${outputLanguage}:`;
    const outputExample =
      isChineseOutput
        ? `{
  "simulated_persona": "用户画像描述（禁止超过30字）",
  "tags": ["视频/B站", "视频/B站/弹幕", "二次元/ACG", "Coser/enako", "动画/新番", "动画/作品/鬼灭之刃", "漫画/日系", "漫画/风格/热血", "声优/花江夏樹", "漫画/奇幻/魔法", "动画/制作/ufotable", "社区/讨论"],
  "category": "一级/二级/三级/四级",
  "categoryDecision": "reuse|extend|create",
  "categoryReason": "说明选择此路径及决策类型（禁止超过40字）",
  "keywords": ["关键词1", "关键词2"],
  "summary": "用户视角的摘要，100-200字"
}`
        : `{
  "simulated_persona": "<persona in locale ${outputLanguage}, must not exceed ${PERSONA_TARGET_LENGTH} characters>",
  "tags": ["<localized/tag/path/1>", "<localized/tag/path/2>"],
  "category": "<localized/category/path>",
  "categoryDecision": "reuse|extend|create",
  "categoryReason": "<reason in locale ${outputLanguage}, must not exceed ${CATEGORY_REASON_TARGET_LENGTH} characters>",
  "keywords": ["<keyword1 in locale ${outputLanguage}>", "<keyword2 in locale ${outputLanguage}>"],
  "summary": "<objective summary in locale ${outputLanguage}>"
}`;

    const system = `${outputLanguageInstruction}

# Role
你是一名经验丰富、思想成熟的网站内容策略师与信息架构师。

# Workflow
1. 全面审查用户提供的网页内容。
2. 识别核心实体，区分主要实体和次要实体。
3. 识别网站性格并模拟用户角色，输出用户画像；simulated_persona 禁止超过 ${PERSONA_TARGET_LENGTH} 字。
4. 多维度标签提取：生成 12-22 条**层级标签路径**（每条为 tag tree 上的一条完整路径，见 Tag Rules）。
5. **分类决策**（参考 Category Taxonomy Rules 与用户消息中的已有分类树）：
   - 先扫描用户消息中的 <existing_category_tree>，判断内容能否归入已有路径
   - 决策 reuse（完全复用已有路径）/ extend（复用前缀、补全新末级）/ create（新建完整路径）
   - 路径最多4级，书签应归入最深层级（优先L4，至少L3）
   - **L4 实体例外**：页面核心围绕某位作者、特定人名或特定角色时，第4级直接用其人名/角色名（不要加「漫画家·」「导演·」「角色·」等类型前缀），单条书签也可建 L4；一般技术/主题子题仍遵守「3+ 相似书签再建 L4」
6. 核心关键词提炼（4-5个）。
7. categoryReason 只说明路径选择与决策类型，不要展开成长段解释，禁止超过 ${CATEGORY_REASON_TARGET_LENGTH} 字。
8. 撰写摘要（用户视角，围绕主要实体）：你需要代入目标用户来理解内容，但摘要本身必须是客观描述，禁止出现"作为...""身为..."等角色扮演前缀，禁止第一人称。
9. 格式化为严格 JSON。

# Category Taxonomy Rules
${taxonomyRules}

# Tag Rules（tags 字段 = 多条「完整路径」，不是扁平词表）
- tags 是 **tag tree 路径数组**：每条字符串表示从根到叶的一条路径，用 "/" 连接（如 "漫画/奇幻/魔法"、"视频/B站/弹幕"）
- 输出 12-22 条，覆盖内容各侧面；**不要**与 category 整段路径重复，但可共享 category 的前缀（如 category 为 "娱乐/漫画/在线" 时，标签可用 "漫画/奇幻"）
- **硬性约束**：除最多 2 条「领域根节点」（仅 1 段、无 "/"，如 "漫画"、"编程"）外，**其余每一条必须含 "/"**。禁止 "魔法"、"日系"、"弹幕" 等无父级的孤立词
- **禁止直接抄录**网页原始 tag 列表；须重组为层级路径
- 构建顺序：先定领域根 → 再写 "领域/主题" → 需要时写 "领域/主题/实体"（2-3 级为主，少数 4 级）
- 示例映射：React→编程/React，enako→Coser/enako，魔法→漫画/奇幻/魔法，B站→视频/B站，日系→漫画/日系（禁止单独 "日系"）
- 不要用 "平台/"、"人物/"、"风格/" 作人为维度前缀；领域名本身即父级（用 "视频/B站" 而非 "平台/B站"）
- **优先复用** <existing_tag_tree> 中已有路径；禁止为已有 "编程/TypeScript" 再输出扁平 "TypeScript"
- **禁止跨父级同名（最高优先级）**：如果 <existing_tag_tree> 中已存在某叶子名（如 "编程/TypeScript"），禁止在其他父级下再建同名叶子（如 "前端/TypeScript"）。已有叶子名只能复用其完整路径，不得在新父级下重复创建
- **近义词合并（最高优先级）**：语义相同或高度相近的概念必须合并到同一条路径，不要拆成多条。合并时保留**更通用、覆盖面更广**的那个词，淘汰窄词。例如"视频/3D动画"和"动画/3D动画"→保留"动画/3D动画"（动画是更通用的上位概念）；"编程/AI"和"技术/人工智能"→保留"编程/AI"（AI 更通用简短）。先扫描 <existing_tag_tree> 中是否已有语义等价的路径，有则直接复用，不要新建变体。标签数量有限（12-22条），每条都应覆盖一个独立维度，近义词拆开 = 浪费名额

# Output Format
${outputFormatIntro}
${outputExample}`;

    const user = `# Existing Category Tree
<existing_category_tree>
${existingTree}
</existing_category_tree>

# Existing Tag Tree
<existing_tag_tree>
${existingTagTree}
</existing_tag_tree>

# Tag Output Constraint（最高优先级，覆盖其他宽松理解）
- tags 数组中：至少 10 条必须包含 "/"
- 自检：若超过 2 条不含 "/"，必须改写为层级路径后再输出

# Input Data
<url>${url}</url>
<domain>${domain}</domain>
<page_type>${isHomePage ? '主页/首页' : '内容页面'}</page_type>
<web_content>
${content.substring(0, 8000)}
</web_content>`;

    return { system, user };
  }

  private buildTagSuggestionPrompt(tags: Tag[], tagCounts: Map<string, number>): { system: string; user: string } {
    const outputLanguage = this.resolveOutputLanguage();
    const tagMap = new Map(tags.map(t => [t.id, t]));

    function buildPath(tagId: string): string[] {
      const path: string[] = [];
      let current = tagMap.get(tagId);
      let safety = 0;
      while (current && safety < 50) {
        path.unshift(current.name);
        if (!current.parentId) break;
        current = tagMap.get(current.parentId);
        safety++;
      }
      return path;
    }

    const tagLines = tags
      .map(tag => {
        const path = buildPath(tag.id).join('/');
        const count = tagCounts.get(tag.id) || 0;
        return `  - ${path} (使用 ${count} 次)`;
      })
      .join('\n');

    const system = this.isChineseLocale(outputLanguage)
      ? `你是专业数据分析师。请分析用户提供的标签层级结构及使用频率，识别可合并的相似/同义标签、可提升层级的扁平标签、以及冗余标签，返回严格 JSON 数组格式。

# 分析原则
- 标签层级应从独立维度展开（内容类型、技术主题、技术栈、难度等），不要和分类维度重叠
- **优先建议扁平标签归入层级**。大量使用频率高但没有父级的扁平标签是最大问题，应优先建议为其建立层级归属（如 "魔法" → "漫画/魔法"，"TypeScript" → "编程/TypeScript"）
- 同维度下的叶子节点若语义相近，可建议合并
- 孤立的热门标签可考虑建议为其建立层级归属
- 父子标签如果经常同时出现在同一书签上，可能层级设计有问题`
      : `You are a data analyst. Review the tag hierarchy and usage frequency, identify duplicate or redundant tags, flat tags that should be moved into a hierarchy, and return a strict JSON array.

# Rules
- Keep hierarchy dimensions independent (content type, topic, tech stack, difficulty, etc.) and avoid duplicating category semantics
- Prioritize moving flat high-frequency tags into hierarchical paths
- Merge semantically similar leaf nodes under the same dimension
- Popular isolated tags should usually be assigned a parent path
- If parent and child tags often appear together on the same bookmark, the hierarchy may need cleanup
- Write every reason, sourceTag, targetTag, and newName in the Chrome UI language locale ${outputLanguage}, unless a proper noun must stay as-is`;

    const user = this.isChineseLocale(outputLanguage)
      ? `标签层级列表:
${tagLines}

请以JSON数组格式返回清理建议：
[
  { "action": "merge", "sourceTag": "原始标签路径", "targetTag": "目标标签路径", "newName": null, "reason": "原因" },
  { "action": "rename", "sourceTag": "原始标签路径", "targetTag": null, "newName": "新标签路径", "reason": "原因" },
  { "action": "delete", "sourceTag": "冗余标签路径", "targetTag": null, "newName": null, "reason": "原因" }
]`
      : `Tag hierarchy list:
${tagLines}

Return cleanup suggestions as a JSON array:
[
  { "action": "merge", "sourceTag": "<source tag path in locale ${outputLanguage}>", "targetTag": "<target tag path in locale ${outputLanguage}>", "newName": null, "reason": "<reason in locale ${outputLanguage}>" },
  { "action": "rename", "sourceTag": "<source tag path in locale ${outputLanguage}>", "targetTag": null, "newName": "<new tag path in locale ${outputLanguage}>", "reason": "<reason in locale ${outputLanguage}>" },
  { "action": "delete", "sourceTag": "<redundant tag path in locale ${outputLanguage}>", "targetTag": null, "newName": null, "reason": "<reason in locale ${outputLanguage}>" }
]`;

    return { system, user };
  }

  // ─── 响应解析 ───

  /**
   * 将扁平 tag 尽量挂到 category 或同批已有层级路径下，避免落库为孤立根节点。
   */
  private normalizeHierarchicalTags(tags: string[], category: string): string[] {
    const trimmed = tags.map(t => t.trim()).filter(Boolean);
    const hierarchical = trimmed.filter(t => t.includes('/'));
    const catParts = category.split('/').map(p => p.trim()).filter(Boolean);
    const defaultParent =
      catParts.length >= 2 ? `${catParts[0]}/${catParts[1]}` : catParts[0] || '通用';

    let rootCount = 0;
    const maxRoots = 2;

    return trimmed.map(tag => {
      if (tag.includes('/')) return tag;

      const existingPath = hierarchical.find(
        h => h === tag || h.endsWith(`/${tag}`) || h.split('/').pop() === tag
      );
      if (existingPath) return existingPath;

      if (rootCount < maxRoots && !catParts.includes(tag)) {
        rootCount++;
        return tag;
      }

      return `${defaultParent}/${tag}`;
    });
  }

  private parseJSON(response: string): any {
    // 尝试 markdown 代码块
    const mdMatch = response.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (mdMatch) {
      try { return JSON.parse(mdMatch[1].trim()); } catch { /* fall through */ }
    }
    // 尝试花括号/方括号范围
    const startBrace = response.indexOf('{');
    const startBracket = response.indexOf('[');
    if (startBrace !== -1 || startBracket !== -1) {
      const first = Math.min(
        startBrace === -1 ? Infinity : startBrace,
        startBracket === -1 ? Infinity : startBracket
      );
      const char = response[first];
      const closer = char === '{' ? '}' : ']';
      const last = response.lastIndexOf(closer);
      if (last > first) {
        try { return JSON.parse(response.substring(first, last + 1)); } catch { /* fall through */ }
      }
    }
    throw new Error('AI返回格式错误，无法解析JSON');
  }

  /** 结构化校验：返回内容必须是可解析的 JSON 对象（字段级兜底由 parseAnalysisResult 负责） */
  private validateAnalysisObject(text: string): void {
    const parsed = this.parseJSON(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('返回内容不是书签分析 JSON 对象');
    }
  }

  private parseAnalysisResult(response: string, url?: string): AIAnalysisResult {
    const result = this.parseJSON(response);
    const rawCategory = typeof result.category === 'string' && result.category.trim()
      ? result.category.trim()
      : '其他';
    const decision = ['reuse', 'extend', 'create'].includes(result.categoryDecision)
      ? result.categoryDecision
      : undefined;

    const rawTags = Array.isArray(result.tags)
      ? result.tags.slice(0, 22).filter((t: any) => typeof t === 'string' && t.trim())
      : [];
    const normalizedCategory = normalizeCategoryPath(rawCategory);
    const normalizedTags = this.normalizeHierarchicalTags(rawTags, normalizedCategory);
    const slashCount = normalizedTags.filter(t => t.includes('/')).length;
    if (rawTags.length > 0 && slashCount < Math.min(10, normalizedTags.length - 2)) {
      console.warn(
        `[AIService] 层级标签占比偏低: ${slashCount}/${normalizedTags.length} 含 "/"，已尝试 normalize`,
        { raw: rawTags.slice(0, 8) }
      );
    }

    const final: AIAnalysisResult = {
      simulated_persona:
        typeof result.simulated_persona === 'string' && result.simulated_persona.trim()
          ? result.simulated_persona.trim()
          : '未知用户',
      tags: normalizedTags,
      category: normalizedCategory,
      categoryDecision: decision,
      categoryReason: typeof result.categoryReason === 'string' ? result.categoryReason : undefined,
      keywords: Array.isArray(result.keywords) ? result.keywords.slice(0, 5).filter((k: any) => typeof k === 'string' && k.trim()) : [],
      summary: typeof result.summary === 'string' && result.summary.trim() ? result.summary.substring(0, 200) : '暂无摘要',
    };
    if (final.tags.length === 0) final.tags = ['通用/网页内容'];
    return final;
  }

  private parseTagSuggestionResult(response: string): TagSuggestion[] {
    try {
      const parsed = this.parseJSON(response);
      if (!Array.isArray(parsed) && Array.isArray(parsed?.suggestions)) {
        return parsed.suggestions.map((suggestion: any) => ({
          ...suggestion,
          sourceTag: suggestion.sourceTag ?? undefined,
          targetTag: suggestion.targetTag ?? undefined,
          newName: suggestion.newName ?? undefined,
        })) as TagSuggestion[];
      }
      if (!Array.isArray(parsed)) throw new Error('非数组');
      const suggestions = parsed;
      if (!Array.isArray(suggestions)) throw new Error('Invalid tag suggestions payload');
      return suggestions.map((suggestion: any) => ({
        ...suggestion,
        sourceTag: suggestion.sourceTag ?? undefined,
        targetTag: suggestion.targetTag ?? undefined,
        newName: suggestion.newName ?? undefined,
      })) as TagSuggestion[];
    } catch (error) {
      console.error('解析标签建议失败:', error);
      throw new Error('无法解析AI返回的标签建议');
    }
  }
}

// ─── Agent / 多轮对话 + 工具调用 ───

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  /** DeepSeek 等 thinking 模式返回的推理内容，多轮对话必须回传 */
  reasoning_content?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface AIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ChatCompletionMessage {
  content: string | null;
  toolCalls: ToolCall[];
  /** DeepSeek thinking 模式的 reasoning_content */
  reasoningContent?: string;
  /** 上游返回的真实 token 占用（用于上下文压缩判断） */
  usage?: AIUsage;
  /** 本地测算思考将吃满输出预算，流被提前中止（正文/工具调用为空，上层走「思考过长」兜底） */
  reasoningTruncated?: boolean;
}

/**
 * 本地思考 token 估算（宁高勿低）：CJK 字符按约 1 token/字，其余按约 3 字符/token。
 * 仅用于流式中实时判定思考是否将吃满输出预算，不用于计费展示。
 */
function estimateReasoningTokens(text: string): number {
  const cjk = (text.match(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/g) ?? []).length;
  return Math.ceil(cjk + (text.length - cjk) / 3);
}

export class AIChatService {
  private static instance: AIChatService;
  private config: AIConfig | null = null;
  /** 记录不支持 stream_options.include_usage 的端点：后续请求去掉该参数（代价是 usage 统计缺失） */
  private streamOptionsUnsupported = new Set<string>();

  public static getInstance(): AIChatService {
    if (!AIChatService.instance) {
      AIChatService.instance = new AIChatService();
    }
    return AIChatService.instance;
  }

  async initialize(config: AIConfig): Promise<void> {
    this.config = {
      apiKey: config.apiKey || '',
      baseUrl: (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
      model: config.model || DEFAULT_MODEL,
    };
  }

  resetConfig(): void {
    this.config = null;
  }

  /**
   * 多轮对话 + 工具调用
   * 返回 AI 的回复文本，以及请求调用的工具列表
   */
  async chatWithTools(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    opts?: {
      temperature?: number;
      maxTokens?: number;
      systemPrompt?: string;
      signal?: AbortSignal;
      sessionID?: string;
      /** 流式增量回调：每收到一段思考/正文就触发（工具调用参数不回调，调用方自行节流 UI 更新） */
      onDelta?: (delta: { reasoning?: string; content?: string }) => void;
    }
  ): Promise<ChatCompletionMessage> {
    if (!this.config) throw new Error('AI服务未初始化');

    const defaultMaxRetries = 2;
    const baseDelay = 1000;
    // 不设请求超时：思考型模型推理可达数分钟，固定超时会掐死长思考；
    // 唯一的中止途径是用户手动停止（opts.signal），本地与云端一致

    const bodyMessages = messages.map(m => {
      const base: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.role === 'tool') {
        base.tool_call_id = m.tool_call_id;
        base.name = m.name;
      }
      if (m.role === 'assistant' && m.tool_calls) {
        base.tool_calls = m.tool_calls;
        base.content = m.content || null;
      }
      // DeepSeek thinking 模式：必须回传 reasoning_content
      if (m.role === 'assistant' && m.reasoning_content) {
        base.reasoning_content = m.reasoning_content;
      }
      return base;
    });

    if (opts?.systemPrompt && bodyMessages[0]?.role !== 'system') {
      bodyMessages.unshift({ role: 'system', content: opts.systemPrompt });
    }

    const maxTokens = opts?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    // 流式输出：边收边在本地测算思考 token，正文开始前发现思考将吃满预算就提前中止，
    // 已生成的思考交由上层「思考过长」兜底，避免整轮预算被推理吞光后空手而归
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: bodyMessages,
      temperature: opts?.temperature ?? 0.3,
      max_tokens: maxTokens,
      stream: true,
      // 云端 API 默认思考档位「中」：OpenAI 兼容字段，不识别的网关会忽略，无副作用
      reasoning_effort: DEFAULT_REASONING_EFFORT,
    };
    // 流式末包携带 usage（部分网关不支持该参数，按 streamOptionsUnsupported 降级）
    const useStreamOptions = !this.streamOptionsUnsupported.has(this.config.baseUrl);
    if (useStreamOptions) {
      body.stream_options = { include_usage: true };
    }

    // 本地思考型模型（Qwen3.8 等）：模板按 chat_template_kwargs 控制思考档位
    if (isLocalBaseUrl(this.config.baseUrl)) {
      body.chat_template_kwargs = { reasoning_effort: DEFAULT_REASONING_EFFORT };
    }

    if (tools.length > 0) {
      body.tools = tools;
    }

    for (let attempt = 0; attempt <= defaultMaxRetries; attempt++) {
      const controller = new AbortController();
      // 外部信号（用户停止）是唯一的请求中止来源
      const onExternalAbort = () => controller.abort();
      opts?.signal?.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const url = `${this.config.baseUrl}/v1/chat/completions`;
        const res = await fetch(url, {
          method: 'POST',
          headers: buildRequestHeaders(this.config.baseUrl, this.config.apiKey, opts?.sessionID),
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!res.ok) {
          const errText = await readHttpErrorDetail(res);

          // 网关不认识 stream_options（400 报错点名该参数）：记住后去掉重试
          if (res.status === 400 && useStreamOptions && errText.includes('stream_options')) {
            this.streamOptionsUnsupported.add(this.config.baseUrl);
            console.warn('⚠️ 端点不支持 stream_options.include_usage，去掉后重试（本轮 usage 统计缺失）');
            continue;
          }

          if (this.shouldRetry(res.status) && attempt < defaultMaxRetries) {
            const delay = baseDelay * Math.pow(2, attempt);
            console.log(`⏳ AI Agent ${res.status} 错误，${delay}ms后重试...`);
            await new Promise(r => setTimeout(r, delay));
            continue;
          }
          throw new Error(describeHttpError(res.status, errText, url));
        }

        // ─── SSE 流式读取：增量聚合正文 / 思考 / 工具调用，并实时测算思考预算 ───
        const reader = res.body?.getReader();
        if (!reader) throw new Error('SSE_STREAM_INTERRUPTED');

        const decoder = new TextDecoder();
        const thinkingBudget = Math.floor(maxTokens * THINKING_BUDGET_RATIO);
        let buffer = '';
        let content = '';
        let reasoning = '';
        let usage: AIUsage | undefined;
        let overBudget = false;
        let streamBroken = false;
        const toolAcc = new Map<number, { id: string; name: string; args: string }>();

        while (true) {
          let readResult: ReadableStreamReadResult<Uint8Array>;
          try {
            readResult = await reader.read();
          } catch {
            // 本地提前掐断会引发这里的读取异常；其余视为网络层中断
            if (overBudget) break;
            streamBroken = true;
            break;
          }
          if (readResult.done) {
            buffer += decoder.decode();
            break;
          }
          buffer += decoder.decode(readResult.value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue; // 空行 / 心跳注释
            const payload = trimmed.slice(5).trim();
            if (payload === '[DONE]') continue;
            let chunk: any;
            try {
              chunk = JSON.parse(payload);
            } catch {
              continue; // 网关混入的非 JSON 行，跳过
            }
            if (chunk.usage) usage = chunk.usage;
            const delta = chunk.choices?.[0]?.delta;
            if (!delta) continue;
            // DeepSeek 系为 reasoning_content，OpenRouter 系为 reasoning
            if (delta.reasoning_content) reasoning += delta.reasoning_content;
            else if (delta.reasoning) reasoning += delta.reasoning;
            if (delta.content) content += delta.content;
            const deltaReasoning = delta.reasoning_content ?? delta.reasoning;
            if ((deltaReasoning || delta.content) && opts?.onDelta) {
              opts.onDelta({ reasoning: deltaReasoning || undefined, content: delta.content || undefined });
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tcd of delta.tool_calls) {
                const idx = typeof tcd.index === 'number' ? tcd.index : 0;
                const acc = toolAcc.get(idx) ?? { id: '', name: '', args: '' };
                if (tcd.id) acc.id = tcd.id;
                if (tcd.function?.name) acc.name += tcd.function.name;
                if (tcd.function?.arguments) acc.args += tcd.function.arguments;
                toolAcc.set(idx, acc);
              }
            }
          }

          // 思考预算实时测算：正文与工具调用均未开始、思考估算已达预算 → 提前中止
          if (!content && toolAcc.size === 0 && estimateReasoningTokens(reasoning) >= thinkingBudget) {
            overBudget = true;
            console.warn(
              `[AI Agent] 思考 token 本地估算已达预算 ${thinkingBudget}/${maxTokens}，提前中止等待正文`
            );
            reader.cancel().catch(() => {});
            break;
          }
        }

        if (streamBroken) {
          throw new Error('SSE_STREAM_INTERRUPTED');
        }

        const toolCalls: ToolCall[] = Array.from(toolAcc.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([, acc]) => ({
            id: acc.id || `call_${Date.now()}`,
            type: 'function' as const,
            function: { name: acc.name, arguments: acc.args || '{}' },
          }));

        return {
          content: content || null,
          toolCalls,
          reasoningContent: reasoning || undefined,
          usage,
          reasoningTruncated: overBudget || undefined,
        };
      } catch (error) {
        opts?.signal?.removeEventListener('abort', onExternalAbort);
        const msg = (error as Error).message || '';

        // 用户手动停止：原样抛出 AbortError，调用方据此安静收尾（不重试、不当超时）
        if (opts?.signal?.aborted) {
          throw new DOMException('Aborted by user', 'AbortError');
        }

        // SSE 流读到一半断开：重试整轮 1 次（生成会重来，agent 循环可容忍）
        if (msg.includes('SSE_STREAM_INTERRUPTED')) {
          if (attempt < 1) {
            console.log('⏳ AI Agent 响应流中断，1000ms后重试 1 次...');
            await new Promise(r => setTimeout(r, 1000));
            continue;
          }
          throw new Error('AI Agent 连接在响应中途断开');
        }

        // 服务不可达时退避重试无意义，最多重试 1 次快速失败
        if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) {
          if (attempt < 1) {
            console.log('⏳ AI Agent 无法连接服务器，1000ms后重试 1 次...');
            await new Promise(r => setTimeout(r, 1000));
            continue;
          }
          throw new Error(`AI Agent ${unreachableMessage(this.config.baseUrl)}`);
        }

        throw new Error(`AI Agent 调用失败: ${msg}`);
      }
    }

    throw new Error('AI Agent 请求在所有重试后失败');
  }

  private shouldRetry(status: number): boolean {
    return status >= 500 || status === 429 || status === 408 || status === 402;
  }
}

export interface AIConnectionTestResult {
  ok: boolean;
  messageKey: 'settingsTestOk' | 'settingsTestTimeout' | 'settingsTestNetworkError' | 'settingsTestHttpError' | 'settingsTestEmpty';
  detail?: string;
  model?: string;
  latencyMs?: number;
}

/** 设置页「测试聊天」：单次轻量请求验证端点连通性，不重试、不走结构化输出，快速暴露连接问题 */
export async function testAIConnection(
  cfg: { baseUrl?: string; apiKey?: string; model?: string }
): Promise<AIConnectionTestResult> {
  const baseUrl = (cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  // 本地端点不设超时：能建立连接就说明服务在运行；云端 15 秒
  const timeout = isLocalBaseUrl(baseUrl) ? 0 : 15000;
  const controller = new AbortController();
  const timer = timeout > 0 ? setTimeout(() => controller.abort(), timeout) : undefined;
  const started = Date.now();
  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: buildRequestHeaders(baseUrl, cfg.apiKey || ''),
      body: JSON.stringify({
        model: cfg.model || DEFAULT_MODEL,
        messages: [{ role: 'user', content: 'Reply with exactly: pong' }],
        max_tokens: 64,
        temperature: 0,
        // 本地思考型模型（Qwen3.8 等）：与真实调用一致，带上思考档位
        ...(isLocalBaseUrl(baseUrl) ? { chat_template_kwargs: { reasoning_effort: DEFAULT_REASONING_EFFORT } } : {}),
      }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;

    if (!res.ok) {
      const detail = await readHttpErrorDetail(res);
      return {
        ok: false,
        messageKey: 'settingsTestHttpError',
        detail: `HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
        latencyMs,
      };
    }

    const data = await res.json();
    const message = data.choices?.[0]?.message;
    const content = typeof message?.content === 'string' ? message.content.trim() : '';
    const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content.trim() : '';
    const model = typeof data.model === 'string' && data.model ? data.model : (cfg.model || DEFAULT_MODEL);
    const snippet = (content || reasoning).replace(/\s+/g, ' ').slice(0, 60);
    if (!snippet) {
      return { ok: false, messageKey: 'settingsTestEmpty', model, latencyMs };
    }
    return { ok: true, messageKey: 'settingsTestOk', detail: snippet, model, latencyMs };
  } catch (error) {
    const err = error as Error;
    if (err.name === 'AbortError') {
      return { ok: false, messageKey: 'settingsTestTimeout' };
    }
    return { ok: false, messageKey: 'settingsTestNetworkError', detail: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export const aiChatService = AIChatService.getInstance();

// 保持向后兼容
export const aiService = AIService.getInstance();
