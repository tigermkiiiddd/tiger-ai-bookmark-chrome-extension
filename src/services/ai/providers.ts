/**
 * AI 供应商域逻辑 — 多供应商列表的归一化、legacy 迁移与当前生效解析。
 * 纯函数，不依赖引擎与存储；settings 存储（core/storage）与桥接层（core/ai）共用。
 */
import type { AIProviderConfig, Settings } from '../../types/index.js';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  MAX_CONCURRENCY_CAP,
  resolveEndpointConcurrency,
  type AIConfig,
} from './config.js';

/** 兼容迁移期固定 ID：旧版扁平字段合成的首个供应商，保证跨设备/跨读取稳定 */
export const LEGACY_PROVIDER_ID = 'default';

/** 旧版扁平 AI 字段：已从 Settings 移除，仅迁移时从持久化数据中读取 */
interface LegacyAISettings {
  aiApiKey?: unknown;
  aiApiBaseUrl?: unknown;
  aiModel?: unknown;
  aiMaxContextTokens?: unknown;
}

/** 生成新供应商 ID（扩展页面为安全上下文，randomUUID 可用；兜底保证可用性） */
export function createProviderId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch { /* ignore */ }
  return `prov_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 修正常见脏数据：name 兜底、baseUrl 去尾斜杠、非法 maxContextTokens 丢弃 */
function sanitizeProvider(raw: unknown): AIProviderConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<AIProviderConfig>;
  if (typeof p.id !== 'string' || !p.id) return null;
  if (typeof p.baseUrl !== 'string' || !p.baseUrl.trim()) return null;

  const model = typeof p.model === 'string' ? p.model.trim() : '';
  const maxContext = Number(p.maxContextTokens);
  // 并发声明：非整数/越界直接丢弃（回落端点推断），1~cap 内的整数保留
  const maxConcurrent = Number(p.maxConcurrent);
  return {
    id: p.id,
    name: (isNonEmptyString(p.name) ? p.name : model || p.baseUrl).trim(),
    baseUrl: p.baseUrl.trim().replace(/\/+$/, ''),
    apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
    model: model || DEFAULT_MODEL,
    ...(Number.isFinite(maxContext) && maxContext > 0 ? { maxContextTokens: maxContext } : {}),
    ...(Number.isInteger(maxConcurrent) && maxConcurrent >= 1 && maxConcurrent <= MAX_CONCURRENCY_CAP
      ? { maxConcurrent }
      : {}),
  };
}

/** 旧版扁平字段 → 供应商（迁移入口；无任何旧字段时等价于出厂默认） */
function providerFromLegacy(legacy: LegacyAISettings): AIProviderConfig {
  const maxContext = Number(legacy.aiMaxContextTokens);
  return {
    id: LEGACY_PROVIDER_ID,
    name: '默认供应商',
    baseUrl: (isNonEmptyString(legacy.aiApiBaseUrl) ? legacy.aiApiBaseUrl : DEFAULT_BASE_URL).replace(/\/+$/, ''),
    apiKey: isNonEmptyString(legacy.aiApiKey) ? legacy.aiApiKey : '',
    model: isNonEmptyString(legacy.aiModel) ? legacy.aiModel : DEFAULT_MODEL,
    ...(Number.isFinite(maxContext) && maxContext > 0 ? { maxContextTokens: maxContext } : {}),
  };
}

function hasLegacyFields(s: Settings & LegacyAISettings): boolean {
  return (
    s.aiApiKey !== undefined ||
    s.aiApiBaseUrl !== undefined ||
    s.aiModel !== undefined ||
    s.aiMaxContextTokens !== undefined
  );
}

/**
 * 设置归一化（幂等，始终返回归一化副本）：
 * 1. 首遇旧版扁平字段且无供应商列表 → 合成为单供应商并消费掉旧字段（一次迁移）
 * 2. 供应商列表恒非空、条目合法
 * 3. aiActiveProviderId 恒指向列表内供应商（失效则回落第一个）
 */
export function normalizeAIProviders(settings: Settings): Settings {
  const raw = settings as Settings & LegacyAISettings;
  const hasLegacy = hasLegacyFields(raw);

  const stored = Array.isArray(settings.aiProviders)
    ? settings.aiProviders
        .map(sanitizeProvider)
        .filter((p): p is AIProviderConfig => p !== null)
    : [];
  const providers = stored.length > 0 ? stored : [providerFromLegacy(raw)];

  const activeId = providers.some(p => p.id === settings.aiActiveProviderId)
    ? settings.aiActiveProviderId!
    : providers[0].id;

  const base: Settings = hasLegacy
    ? (() => {
        const { aiApiKey: _k, aiApiBaseUrl: _u, aiModel: _m, aiMaxContextTokens: _c, ...rest } = raw;
        return rest;
      })()
    : settings;

  return { ...base, aiProviders: providers, aiActiveProviderId: activeId };
}

/** 当前生效的供应商；未归一化的 settings 返回 null（由 resolveActiveAIConfig 兜底） */
export function resolveActiveProvider(settings: Settings | undefined | null): AIProviderConfig | null {
  const providers = settings?.aiProviders;
  if (!Array.isArray(providers) || providers.length === 0) return null;
  return providers.find(p => p.id === settings!.aiActiveProviderId) ?? providers[0];
}

/**
 * 当前生效的引擎配置。对未归一化/旧数据做防御性兜底（legacy 字段 → 出厂默认），
 * 保证引擎拿到的永远是完整 AIConfig。
 */
export function resolveActiveAIConfig(settings: Settings | undefined | null): AIConfig {
  const provider = resolveActiveProvider(settings)
    ?? providerFromLegacy((settings ?? {}) as Settings & LegacyAISettings);
  return {
    apiKey: provider.apiKey || '',
    baseUrl: (provider.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    model: provider.model || DEFAULT_MODEL,
  };
}

/** 当前生效供应商的声明并发上限（编排层据此计算批量 worker 池大小） */
export function resolveActiveConcurrency(settings: Settings | undefined | null): number {
  const provider = resolveActiveProvider(settings)
    ?? providerFromLegacy((settings ?? {}) as Settings & LegacyAISettings);
  return resolveEndpointConcurrency(provider.maxConcurrent, provider.baseUrl || DEFAULT_BASE_URL);
}

/** AI 是否已配置：沿用旧版「API Key 非空」门控语义（本地免 Key 供应商仍需填任意字符） */
export function isAIConfigured(settings: Settings | undefined | null): boolean {
  const provider = resolveActiveProvider(settings);
  return !!provider && provider.apiKey.trim().length > 0;
}
