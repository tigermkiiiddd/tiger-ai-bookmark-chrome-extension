/**
 * AI 统一入口 — 引擎实现位于 src/services/ai/（OpenAI 兼容 API），
 * 运行时调用请使用 aiBridge（桥接路由层），多供应商管理使用 providers 域函数。
 */
export { AIService, aiService } from '../../services/ai';
export { aiBridge, AIBridge } from './bridge';
export {
  createProviderId,
  normalizeAIProviders,
  resolveActiveProvider,
  resolveActiveAIConfig,
  resolveActiveConcurrency,
  isAIConfigured,
  LEGACY_PROVIDER_ID,
} from '../../services/ai/providers';
export type { AIConfig } from '../../services/ai';
export type {
  ChatMessage,
  ToolCall,
  ToolDefinition,
  ChatCompletionMessage,
  AIConnectionTestResult,
} from '../../services/ai';
export type {
  AIProviderConfig,
  AIAnalysisResult,
  PageAnalysis,
  Settings,
} from '../../types/index';
