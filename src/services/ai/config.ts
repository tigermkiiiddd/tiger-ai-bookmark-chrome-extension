/** AI 服务共享类型与默认配置（OpenAI Chat Completions 兼容） */

export interface AIConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export type JSONSchema = Record<string, unknown>;
export type StructuredMode = 'tool' | 'json_schema' | 'json_object' | 'prompt';

export interface StructuredOutputConfig {
  name: string;
  description: string;
  schema: JSONSchema;
}

/** 标签清理建议（AI 返回结构） */
export interface TagSuggestion {
  action: 'merge' | 'rename' | 'delete';
  sourceTag?: string;
  targetTag?: string;
  newName?: string;
  reason: string;
}

export const DEFAULT_BASE_URL = 'https://api.openai.com';
export const DEFAULT_MODEL = 'gpt-4o-mini';
/**
 * 思考型模型默认思考档位：中（本地与云端 API 一致）。
 * 本地：Qwen3.8 等 chat template 以档位控制思考（xhigh 默认 / medium / low），
 *   通过 chat_template_kwargs.reasoning_effort 传入，模板据此注入对应推理指令，
 *   不支持该变量的模板会忽略，无副作用。
 * 云端：以 OpenAI 兼容的顶层 reasoning_effort 传入，不识别的网关同样会忽略。
 */
export const DEFAULT_REASONING_EFFORT = 'medium';

/** 分析与 chatWithTools 默认输出上限（token）：给思考型模型留足「思考 + 正文」的空间，避免结构化 JSON 被截断 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 19200;

/**
 * 流式思考预算占比：正文/工具调用尚未开始时，本地估算思考用量达到
 * max_tokens 的该比例即提前中止本轮（剩余留给正文与工具调用参数）
 */
export const THINKING_BUDGET_RATIO = 0.9;

/** 判断 baseUrl 是否指向本机，本机思考型模型需限制思考档位 */
export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

/** 判断 baseUrl 是否指向 OpenCode Zen / Go（opencode.ai 及子域） */
export function isOpenCodeBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'opencode.ai' || host.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}

/** 端点并发声明上限（AIProviderConfig.maxConcurrent 合法区间，清洗时裁剪） */
export const MAX_CONCURRENCY_CAP = 16;
/** 未声明并发时的云端默认值：保守起步，避免瞬时打满触发限流 */
export const DEFAULT_CONCURRENCY_CLOUD = 3;
/** 未声明并发时的本机端点默认值：本地推理通常单 slot，并发只是排队 */
export const DEFAULT_CONCURRENCY_LOCAL = 1;

/**
 * 生效并发数：供应商声明优先；未声明按端点推断（本机 1、云端 3）。
 * 供批量 AI 更新等编排层计算 worker 池大小，引擎层不感知。
 */
export function resolveEndpointConcurrency(maxConcurrent: number | undefined, baseUrl: string): number {
  if (typeof maxConcurrent === 'number' && Number.isFinite(maxConcurrent)) {
    return Math.min(Math.max(Math.floor(maxConcurrent), 1), MAX_CONCURRENCY_CAP);
  }
  return isLocalBaseUrl(baseUrl) ? DEFAULT_CONCURRENCY_LOCAL : DEFAULT_CONCURRENCY_CLOUD;
}

/** 生成唯一 ID（扩展页面为安全上下文，randomUUID 可用；兜底保证可用性） */
export function newUniqueId(prefix: string): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID()}`;
    }
  } catch { /* ignore */ }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** 服务不可达（未启动/模型加载中/协议错误）时的明确报错 */
export function unreachableMessage(baseUrl: string): string {
  return `无法连接 AI 服务器${baseUrl ? `（${baseUrl}）` : ''}：请确认服务已启动、模型已加载完成，本地服务需使用 http://（不支持 https）`;
}
