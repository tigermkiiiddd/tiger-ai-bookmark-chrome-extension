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

/** chatWithTools 默认输出上限（token）：给思考型模型留足「思考 + 正文」的空间 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 19200;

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

/** 服务不可达（未启动/模型加载中/协议错误）时的明确报错 */
export function unreachableMessage(baseUrl: string): string {
  return `无法连接 AI 服务器${baseUrl ? `（${baseUrl}）` : ''}：请确认服务已启动、模型已加载完成，本地服务需使用 http://（不支持 https）`;
}
