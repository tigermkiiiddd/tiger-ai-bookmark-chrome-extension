/**
 * AI 桥接路由层 — 引擎（AIService/AIChatService）对调用方的唯一运行时入口。
 *
 * 职责：
 * 1. 从 Settings 解析当前生效的供应商配置（services/ai/providers）
 * 2. 配置发生变化时重建两个引擎并失效过缓存（供应商切换/编辑后下一次调用自动生效）
 * 3. 按用途路由：内容分析/标签建议 → AIService；多轮对话+工具 → AIChatService
 *
 * 调用方只依赖 aiBridge 与当前 settings，不直接持有引擎实例或配置字段。
 */
import {
  AIService,
  AIChatService,
  testAIConnection,
  type AIConfig,
  type AIConnectionTestResult,
  type ChatCompletionMessage,
  type ChatMessage,
  type ToolDefinition,
} from '../../services/ai';
import { resolveActiveAIConfig } from '../../services/ai/providers';
import type {
  AIAnalysisResult,
  AIProviderConfig,
  CategoryArchiveContext,
  PageAnalysis,
  Settings,
  Tag,
} from '../../types/index';

const aiService = AIService.getInstance();
const aiChatService = AIChatService.getInstance();

function sameAIConfig(a: AIConfig, b: AIConfig): boolean {
  return a.apiKey === b.apiKey && a.baseUrl === b.baseUrl && a.model === b.model;
}

export class AIBridge {
  /** 已应用到引擎的配置；null = 尚未初始化 */
  private applied: AIConfig | null = null;

  /** 当前生效配置（仅解析，不落引擎） */
  resolveConfig(settings: Settings): AIConfig {
    return resolveActiveAIConfig(settings);
  }

  /**
   * 引擎配置与 settings 不一致时重建（幂等，未变化时仅一次对象比较）。
   * 所有 AI 调用前都会经过这里，供应商切换无需显式重启。
   */
  async ensureReady(settings: Settings): Promise<void> {
    const config = resolveActiveAIConfig(settings);
    if (this.applied && sameAIConfig(this.applied, config)) return;

    await aiService.initialize(config);
    await aiChatService.initialize(config);
    this.applied = config;
    // 旧分析缓存可能来自上一家供应商，切换后直接失效
    aiService.clearCache();
  }

  async analyzeContent(
    settings: Settings,
    content: string,
    url: string,
    pageAnalysis?: PageAnalysis,
    categoryContext?: CategoryArchiveContext,
    existingTags?: Tag[],
    tagCounts?: Map<string, number>
  ): Promise<AIAnalysisResult> {
    await this.ensureReady(settings);
    return aiService.analyzeContent(content, url, pageAnalysis, categoryContext, existingTags, tagCounts);
  }

  async generateTagSuggestions(
    settings: Settings,
    tags: Tag[],
    tagCounts: Map<string, number>
  ) {
    await this.ensureReady(settings);
    return aiService.generateTagSuggestions(tags, tagCounts);
  }

  async chatWithTools(
    settings: Settings,
    messages: ChatMessage[],
    tools: ToolDefinition[],
    opts?: {
      temperature?: number;
      maxTokens?: number;
      systemPrompt?: string;
      signal?: AbortSignal;
      sessionID?: string;
      onDelta?: (delta: { reasoning?: string; content?: string }) => void;
    }
  ): Promise<ChatCompletionMessage> {
    await this.ensureReady(settings);
    return aiChatService.chatWithTools(messages, tools, opts);
  }

  /** 测试指定供应商连通性：不落引擎，不影响当前会话（设置页编辑草稿可直接测） */
  testProvider(provider: Pick<AIProviderConfig, 'baseUrl' | 'apiKey' | 'model'>): Promise<AIConnectionTestResult> {
    return testAIConnection({ baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.model });
  }
}

export const aiBridge = new AIBridge();
