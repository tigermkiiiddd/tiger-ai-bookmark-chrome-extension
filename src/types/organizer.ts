/**
 * 智能整理 agent 共享类型（organizer 主干 + 标签工具模块共用）
 */
import type { ToolCall } from '../services/ai';

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolResults?: { toolCallId: string; name: string; result: string }[];
  reasoningContent?: string;
  /** 流式生成中：思考/正文仍在增量到达，UI 据此显示思考流与打字机光标（最终消息不带此标志） */
  streaming?: boolean;
  timestamp: number;
}

export type OrganizerActionType =
  | 'move_bookmarks'
  | 'add_tags'
  | 'remove_tags'
  | 'create_category'
  | 'merge_categories'
  | 'archive_bookmarks'
  | 'restore_bookmarks'
  | 'delete_bookmarks'
  | 'set_ratings'
  | 'enrich_bookmarks'
  // 委托给标签工具的动作类型（撤销逻辑在 organizerSlice 统一处理）
  | 'rename_tag'
  | 'merge_tags'
  | 'move_tag'
  | 'delete_tags';

export interface OrganizerAction {
  id: string;
  type: OrganizerActionType;
  params: Record<string, unknown>;
  result: string;
  timestamp: number;
  status: 'executed' | 'confirmed' | 'rejected';
  undoData?: Record<string, unknown>;
}

export interface OrganizerUsage {
  /** 上游最近一次成功调用返回的 usage.prompt_tokens（真实上下文占用） */
  promptTokens: number;
  /** 本次会话解析出的模型最大上下文（当前生效供应商的 maxContextTokens，回退默认值） */
  maxContext: number;
  /** maxContext 是否来自用户设置（false = 未配置，用的默认回退值） */
  fromSettings: boolean;
}

/** 一段可切换/可持久化的整理会话 */
export interface OrganizerSession {
  id: string;
  /** 标题取首条用户消息截断；空串表示未命名 */
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: AgentMessage[];
  actionLog: OrganizerAction[];
  usage: OrganizerUsage | null;
  compactedAt: number | null;
  /** 会话首次发消息时固化的库统计快照。此后整个会话周期不变（system 前缀稳定），最新变化由写工具返回提供 */
  statsSnapshot?: string;
}
