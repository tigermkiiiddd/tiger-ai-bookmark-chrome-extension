/**
 * AI 服务实现层出口 — 引擎（engines）、共享配置（config）与供应商域逻辑（providers）。
 * 统一调用入口见 src/core/ai（桥接路由层）。
 */
export {
  AIService,
  AIChatService,
  aiService,
  aiChatService,
  testAIConnection,
} from './engines.js';
export type {
  AIConnectionTestResult,
  ChatCompletionMessage,
  ChatMessage,
  ToolCall,
  ToolDefinition,
} from './engines.js';
export type { AIConfig, TagSuggestion } from './config.js';
export {
  createProviderId,
  normalizeAIProviders,
  resolveActiveProvider,
  resolveActiveAIConfig,
  resolveActiveConcurrency,
  isAIConfigured,
  LEGACY_PROVIDER_ID,
} from './providers.js';
