import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Send, Loader2, Bot, User, Wrench, Trash2, Sparkles, Check, X, CheckCheck, Undo2, AlertTriangle, ShieldCheck, History, Plus, Square, ChevronRight } from 'lucide-react';
import { useBookmarkStore } from '../../store';
import type { OrganizerAction, OrganizerSession } from '../../types/organizer';
import { MarkdownContent, LinkifiedText } from './MarkdownContent';
import { t } from '../../i18n';

function formatToolArgs(raw?: string): { formatted: string; hasArgs: boolean } {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return { formatted: '', hasArgs: false };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0) {
      return { formatted: '', hasArgs: false };
    }
    return { formatted: JSON.stringify(parsed, null, 2), hasArgs: true };
  } catch {
    return { formatted: trimmed, hasArgs: true };
  }
}

const ToolCallCard: React.FC<{ name: string; args?: string }> = ({ name, args }) => {
  const { formatted, hasArgs } = formatToolArgs(args);

  if (!hasArgs) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-700 dark:text-amber-400">
        <Wrench className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">{t('organizeToolCall')}: <span className="font-medium">{name}</span></span>
      </div>
    );
  }

  return (
    <details className="group bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-700 dark:text-amber-400 overflow-hidden">
      <summary className="flex items-center justify-between gap-2 px-3 py-2 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden hover:bg-amber-100/50 dark:hover:bg-amber-900/30 transition-colors">
        <span className="flex items-center gap-2 min-w-0">
          <Wrench className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('organizeToolCall')}: <span className="font-medium">{name}</span></span>
        </span>
        <span className="flex items-center gap-1 shrink-0 text-[11px] text-amber-600/80 dark:text-amber-400/80">
          <span>{t('organizeToolArgs')}</span>
          <ChevronRight className="w-3.5 h-3.5 transition-transform group-open:rotate-90" />
        </span>
      </summary>
      <pre className="px-3 py-2 border-t border-amber-200/70 dark:border-amber-800/50 bg-amber-50/50 dark:bg-amber-950/30 text-[11px] font-mono whitespace-pre-wrap break-all max-h-48 overflow-y-auto text-amber-900 dark:text-amber-200">
        {formatted}
      </pre>
    </details>
  );
};

function getResultPreview(text: string): string {
  const firstLine = text.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? '';
  if (!firstLine) return '';
  return firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
}

const ToolResultCard: React.FC<{ name?: string; result: string }> = ({ name, result }) => {
  const preview = getResultPreview(result);

  return (
    <details className="group bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl text-xs text-amber-800 dark:text-amber-300 overflow-hidden">
      <summary className="flex items-center justify-between gap-2 px-3 py-2 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden hover:bg-amber-100/50 dark:hover:bg-amber-900/30 transition-colors">
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="font-medium shrink-0">{name ? `${t('organizeToolResult')}: ${name}` : t('organizeToolResult')}</span>
          {preview && (
            <span className="truncate text-[11px] text-amber-600/80 dark:text-amber-400/80">
              {preview}
            </span>
          )}
        </span>
        <ChevronRight className="w-3.5 h-3.5 shrink-0 text-amber-600/80 dark:text-amber-400/80 transition-transform group-open:rotate-90" />
      </summary>
      <div className="px-3 py-2 border-t border-amber-200/70 dark:border-amber-800/50 bg-amber-50/40 dark:bg-amber-950/20 text-xs font-mono whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
        <LinkifiedText text={result} />
      </div>
    </details>
  );
};

const getActionDescription = (action: OrganizerAction): string => {
  const p = action.params;
  switch (action.type) {
    case 'move_bookmarks':
      return t('organizeActMove', [String(p.count), String(p.categoryPath || '')]);
    case 'add_tags':
      return t('organizeActAddTags', [String(p.count), ((p.tagPaths as string[]) || []).join(', ')]);
    case 'remove_tags':
      return t('organizeActRemoveTags', [String(p.count), ((p.tagPaths as string[]) || []).join(', ')]);
    case 'create_category':
      return t('organizeActCreateCategory', [String(p.path || '')]);
    case 'merge_categories':
      return t('organizeActMergeCategories', [String(p.sourcePath || ''), String(p.targetPath || '')]);
    case 'archive_bookmarks':
      return t('organizeActArchive', [String(p.count)]);
    case 'restore_bookmarks':
      return t('organizeActRestore', [String(p.count)]);
    case 'delete_bookmarks':
      return t('organizeActDelete', [String(p.count)]);
    case 'set_ratings': {
      const rating = Number(p.rating);
      return t('organizeActSetRating', [String(p.count), rating > 0 ? `${rating}★` : t('organizeRatingCleared')]);
    }
    case 'rename_tag':
      return t('organizeActRenameTag', [String(p.tagPath || ''), String(p.newName || '')]);
    case 'merge_tags':
      return t('organizeActMergeTags', [((p.sourcePaths as string[]) || []).join(', '), String(p.targetPath || '')]);
    case 'move_tag':
      return t('organizeActMoveTag', [String(p.tagPath || ''), String(p.parentPath || t('organizeRoot'))]);
    case 'delete_tags': {
      // 标签工具按"每个标签一条 action"上报，参数是单数 tagPath；批量 tagPaths 为兼容保留
      const names = ((p.tagPaths as string[]) || []).map((n: string) => `"${n}"`).join(', ');
      return t('organizeActDeleteTags', [names || String(p.tagPath || '')]);
    }
    case 'enrich_bookmarks':
      return t('organizeActEnrich', [String(p.count ?? '')]);
    default:
      return action.type;
  }
};

const getActionIcon = (type: OrganizerAction['type']): React.ReactNode => {
  const base = 'font-medium text-xs';
  switch (type) {
    case 'move_bookmarks': return <span className={`text-blue-500 ${base}`}>{t('organizeIcoMove')}</span>;
    case 'add_tags': return <span className={`text-purple-500 ${base}`}>{t('organizeIcoAddTags')}</span>;
    case 'remove_tags': return <span className={`text-cyan-500 ${base}`}>{t('organizeIcoRemoveTags')}</span>;
    case 'create_category': return <span className={`text-green-600 ${base}`}>{t('organizeIcoCreateCategory')}</span>;
    case 'merge_categories': return <span className={`text-purple-500 ${base}`}>{t('organizeIcoMergeCategories')}</span>;
    case 'archive_bookmarks': return <span className={`text-amber-600 ${base}`}>{t('organizeIcoArchive')}</span>;
    case 'restore_bookmarks': return <span className={`text-teal-500 ${base}`}>{t('organizeIcoRestore')}</span>;
    case 'delete_bookmarks': return <span className={`text-red-500 ${base}`}>{t('organizeIcoDelete')}</span>;
    case 'set_ratings': return <span className={`text-yellow-500 ${base}`}>{t('organizeIcoSetRating')}</span>;
    case 'enrich_bookmarks': return <span className={`text-indigo-500 ${base}`}>{t('organizeIcoEnrich')}</span>;
    case 'rename_tag': return <span className={`text-blue-500 ${base}`}>{t('organizeIcoRenameTag')}</span>;
    case 'merge_tags': return <span className={`text-purple-500 ${base}`}>{t('organizeIcoMergeTags')}</span>;
    case 'move_tag': return <span className={`text-cyan-500 ${base}`}>{t('organizeIcoMoveTag')}</span>;
    case 'delete_tags': return <span className={`text-red-500 ${base}`}>{t('organizeIcoDeleteTags')}</span>;
    default: return null;
  }
};

const SUGGESTIONS = [
  { key: 'organizeSuggest1', placeholder: 'organizeSuggest1' },
  { key: 'organizeSuggest2', placeholder: 'organizeSuggest2' },
  { key: 'organizeSuggest3', placeholder: 'organizeSuggest3' },
];

function formatSessionTime(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
}

/**
 * 智能整理 agent 共享聊天面板：主界面右侧侧边栏与标签工作台 "AI 助手" 页共用。
 * 对话状态来自 organizerSlice 的会话列表（sessions）。
 */
export const AgentChatPanel: React.FC = () => {
  const sessions = useBookmarkStore(s => s.organizerSessions);
  const activeSessionId = useBookmarkStore(s => s.organizerActiveSessionId);
  const isProcessing = useBookmarkStore(s => s.isOrganizerProcessing);
  const error = useBookmarkStore(s => s.organizerError);
  const sendOrganizerMessage = useBookmarkStore(s => s.sendOrganizerMessage);
  const stopOrganizerProcessing = useBookmarkStore(s => s.stopOrganizerProcessing);
  const clearOrganizerConversation = useBookmarkStore(s => s.clearOrganizerConversation);
  const newOrganizerSession = useBookmarkStore(s => s.newOrganizerSession);
  const switchOrganizerSession = useBookmarkStore(s => s.switchOrganizerSession);
  const deleteOrganizerSession = useBookmarkStore(s => s.deleteOrganizerSession);
  const confirmOrganizerAction = useBookmarkStore(s => s.confirmOrganizerAction);
  const rejectOrganizerAction = useBookmarkStore(s => s.rejectOrganizerAction);
  const confirmAllOrganizerActions = useBookmarkStore(s => s.confirmAllOrganizerActions);
  const rejectAllOrganizerActions = useBookmarkStore(s => s.rejectAllOrganizerActions);
  const clearOrganizerActionLog = useBookmarkStore(s => s.clearOrganizerActionLog);

  const activeSession: OrganizerSession | undefined = sessions.find(s => s.id === activeSessionId);
  const messages = activeSession?.messages ?? [];
  const usage = activeSession?.usage ?? null;
  const compactedAt = activeSession?.compactedAt ?? null;

  const [input, setInput] = useState('');
  const [showSessions, setShowSessions] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 自动滚动到底部
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isProcessing]);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || isProcessing) return;
    setInput('');
    await sendOrganizerMessage(text);
  }, [input, isProcessing, sendOrganizerMessage]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }, [handleSend]);

  const hasMessages = messages.length > 0;
  const pendingActions = (activeSession?.actionLog ?? []).filter(a => a.status === 'executed');
  const hasActions = pendingActions.length > 0;
  const sortedSessions = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);

  const sessionTitle = (s: OrganizerSession) => s.title || t('organizeNewSession');

  return (
    <div className="flex flex-col h-full w-full">
      {/* 面板头部 */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
        <div className="flex items-center gap-2">
          <div className="p-1.5 bg-purple-100 dark:bg-purple-900/40 rounded-lg">
            <Sparkles className="w-4 h-4 text-purple-600 dark:text-purple-400" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t('organizeTitle')}</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('organizeSubtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => newOrganizerSession()}
            disabled={isProcessing}
            className="p-1.5 text-gray-400 hover:text-purple-600 hover:bg-purple-50 dark:hover:bg-purple-900/20 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            title={t('organizeNewSession')}
          >
            <Plus className="w-4 h-4" />
          </button>
          <button
            onClick={() => setShowSessions(v => !v)}
            className={`p-1.5 rounded-lg transition-colors ${
              showSessions
                ? 'text-purple-600 bg-purple-50 dark:bg-purple-900/20'
                : 'text-gray-400 hover:text-purple-600 hover:bg-purple-50 dark:hover:bg-purple-900/20'
            }`}
            title={t('organizeSessionsTitle')}
          >
            <History className="w-4 h-4" />
          </button>
          {hasMessages && (
            <button
              onClick={clearOrganizerConversation}
              className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg transition-colors"
              title={t('organizeClearConversation')}
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* 会话列表 */}
      {showSessions && (
        <div className="border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/60 max-h-[240px] overflow-y-auto">
          {sortedSessions.length === 0 ? (
            <p className="px-4 py-4 text-xs text-gray-400 text-center">{t('organizeSessionsEmpty')}</p>
          ) : (
            sortedSessions.map((s) => {
              const isActive = s.id === activeSessionId;
              return (
                <div
                  key={s.id}
                  className={`group flex items-center gap-2 px-4 py-2.5 cursor-pointer border-b border-gray-100 dark:border-gray-800 last:border-b-0 transition-colors ${
                    isActive
                      ? 'bg-purple-50 dark:bg-purple-900/20'
                      : 'hover:bg-gray-100 dark:hover:bg-gray-800'
                  }`}
                  onClick={() => {
                    if (!isProcessing && !isActive) switchOrganizerSession(s.id);
                    setShowSessions(false);
                  }}
                >
                  <div className="flex-1 min-w-0">
                    <p className={`text-xs truncate ${
                      isActive
                        ? 'font-semibold text-purple-700 dark:text-purple-300'
                        : 'text-gray-700 dark:text-gray-300'
                    }`}>
                      {sessionTitle(s)}
                    </p>
                    <p className="text-[10px] text-gray-400 mt-0.5">
                      {formatSessionTime(s.updatedAt)} · {t('organizeSessionTurns', [String(s.messages.filter(m => m.role === 'user').length)])}
                    </p>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteOrganizerSession(s.id);
                    }}
                    disabled={isProcessing && s.id === activeSessionId}
                    className="p-1 text-gray-300 hover:text-red-500 dark:text-gray-600 dark:hover:text-red-400 rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    title={t('organizeDeleteSession')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* 上下文用量进度（上游真实 usage.prompt_tokens） */}
      {usage && (
        <div className="px-4 py-2 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40">
          <div className="flex items-center justify-between text-[11px] text-gray-500 dark:text-gray-400 mb-1.5">
            <span className="flex items-center gap-1.5">
              {t('organizeUsageLabel')}
              {!usage.fromSettings && (
                <span className="px-1.5 py-0.5 rounded bg-gray-200 dark:bg-gray-700 text-gray-500 dark:text-gray-400 font-medium">
                  {t('organizeUsageDefault')}
                </span>
              )}
              {compactedAt && (
                <span className="px-1.5 py-0.5 rounded bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-300 font-medium">
                  {t('organizeCompacted')}
                </span>
              )}
            </span>
            <span className="tabular-nums">
              {usage.promptTokens.toLocaleString()} / {usage.maxContext.toLocaleString()} tokens · {Math.round((usage.promptTokens / usage.maxContext) * 100)}%
            </span>
          </div>
          <div className="h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                usage.promptTokens >= usage.maxContext * 0.8
                  ? 'bg-red-500'
                  : usage.promptTokens >= usage.maxContext * 0.6
                    ? 'bg-amber-500'
                    : 'bg-blue-500'
              }`}
              style={{ width: `${Math.min((usage.promptTokens / usage.maxContext) * 100, 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* 审批面板 */}
      {hasActions && (
        <div className="border-b border-gray-200 dark:border-gray-700 bg-amber-50/60 dark:bg-amber-900/10">
          <div className="flex items-center justify-between px-4 py-2 border-b border-amber-100 dark:border-amber-800/30">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              <span className="text-xs font-semibold text-amber-800 dark:text-amber-300">{t('organizeApprove')}</span>
              <span className="text-xs text-amber-600 dark:text-amber-400">({pendingActions.length})</span>
            </div>
            <div className="flex items-center gap-0.5">
              <button
                onClick={() => confirmAllOrganizerActions()}
                className="p-1 text-green-600/70 hover:text-green-700 dark:text-green-400/70 dark:hover:text-green-300 rounded transition-colors"
                title={t('organizeApproveAll')}
              >
                <CheckCheck className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => rejectAllOrganizerActions()}
                className="p-1 text-red-500/70 hover:text-red-600 dark:text-red-400/70 dark:hover:text-red-300 rounded transition-colors"
                title={t('organizeRejectAll')}
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={clearOrganizerActionLog}
                className="p-1 text-amber-600/60 hover:text-amber-700 dark:text-amber-400/60 dark:hover:text-amber-300 rounded transition-colors"
                title={t('organizeClearLog')}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
          <div className="max-h-[160px] overflow-y-auto px-3 py-2 space-y-2">
            {pendingActions.map((action) => (
              <div
                key={action.id}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs bg-white dark:bg-gray-800 border-amber-200 dark:border-amber-800/40"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    {getActionIcon(action.type)}
                    <span className="text-gray-700 dark:text-gray-300 truncate">
                      {getActionDescription(action)}
                    </span>
                  </div>
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400">
                    <AlertTriangle className="w-3 h-3" />
                    {t('organizePending')}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => confirmOrganizerAction(action.id)}
                    className="p-1.5 text-green-600 hover:bg-green-100 dark:text-green-400 dark:hover:bg-green-900/30 rounded-md transition-colors"
                    title={t('organizeConfirm')}
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => rejectOrganizerAction(action.id)}
                    className="p-1.5 text-red-500 hover:bg-red-100 dark:text-red-400 dark:hover:bg-red-900/30 rounded-md transition-colors"
                    title={t('organizeReject')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 消息列表 */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {!hasMessages && (
          <div className="flex flex-col items-center justify-center h-full text-gray-400 space-y-3">
            <Bot className="w-12 h-12 opacity-30" />
            <p className="text-sm text-center">{t('organizeEmptyTitle')}</p>
            <div className="space-y-1.5 text-xs text-center">
              <p className="text-gray-500 dark:text-gray-500">{t('organizeTry')}</p>
              {SUGGESTIONS.map((s) => (
                <button
                  key={s.key}
                  onClick={() => {
                    setInput(t(s.key));
                    inputRef.current?.focus();
                  }}
                  className="block px-3 py-1.5 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg hover:border-purple-300 dark:hover:border-purple-700 transition-colors text-gray-600 dark:text-gray-400"
                >
                  "{t(s.key)}"
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => (
          <div key={msg.id} className={`flex gap-2.5 ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'}`}>
            {/* 头像 */}
            <div className={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center ${
              msg.role === 'user'
                ? 'bg-blue-100 dark:bg-blue-900/40'
                : msg.role === 'tool'
                ? 'bg-amber-100 dark:bg-amber-900/40'
                : 'bg-purple-100 dark:bg-purple-900/40'
            }`}>
              {msg.role === 'user' ? (
                <User className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
              ) : msg.role === 'tool' ? (
                <Wrench className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
              ) : (
                <Bot className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
              )}
            </div>

            {/* 消息内容 */}
            <div className={`max-w-[85%] min-w-0 space-y-2 ${msg.role === 'user' ? 'items-end' : 'items-start'}`}>
              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div className="space-y-1.5">
                  {msg.toolCalls.map((tc) => (
                    <ToolCallCard key={tc.id} name={tc.function.name} args={tc.function.arguments} />
                  ))}
                </div>
              )}

              {/* 思考内容：流式中实时展开（只显示尾部避免长文本卡顿），历史消息折叠可查 */}
              {msg.role === 'assistant' && msg.reasoningContent && (
                msg.streaming ? (
                  <div className="px-3 py-2 rounded-2xl bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700 max-h-44 overflow-y-auto">
                    <div className="flex items-center gap-1.5 mb-1 text-[11px] font-medium text-purple-500">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      {t('organizeThinking')}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400 whitespace-pre-wrap break-words leading-relaxed">
                      {msg.reasoningContent.slice(-800)}
                    </p>
                  </div>
                ) : (
                  <details className="group">
                    <summary className="cursor-pointer select-none text-[11px] text-gray-400 hover:text-purple-500 transition-colors">
                      {t('organizeThoughtProcess')}
                    </summary>
                    <p className="mt-1 px-3 py-2 rounded-xl bg-gray-50 dark:bg-gray-800/60 text-xs text-gray-500 dark:text-gray-400 whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                      {msg.reasoningContent}
                    </p>
                  </details>
                )
              )}

              {msg.role === 'tool' ? (
                msg.toolResults && msg.toolResults.length > 0 ? (
                  <div className="space-y-1.5">
                    {msg.toolResults.map((r) => (
                      <ToolResultCard key={r.toolCallId} name={r.name} result={r.result} />
                    ))}
                  </div>
                ) : msg.content ? (
                  <ToolResultCard result={msg.content} />
                ) : null
              ) : msg.content ? (
                <div className={`px-3.5 py-2.5 rounded-2xl text-sm ${msg.role === 'assistant' ? '' : 'whitespace-pre-wrap break-words'} ${
                  msg.role === 'user'
                    ? 'bg-blue-600 text-white rounded-br-md'
                    : 'bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-gray-800 dark:text-gray-200 rounded-bl-md shadow-sm'
                }`}>
                  {msg.role === 'assistant' ? (
                    <>
                      <MarkdownContent content={msg.content} />
                      {msg.streaming && (
                        <span className="inline-block w-2 h-4 ml-0.5 align-middle bg-purple-400 animate-pulse rounded-sm" />
                      )}
                    </>
                  ) : (
                    <LinkifiedText text={msg.content} />
                  )}
                </div>
              ) : null}
            </div>
          </div>
        ))}

        {/* 正在处理指示：流式消息（思考流/打字机）已在展示进度时不再重复显示 */}
        {isProcessing && !messages.some(m => m.streaming) && (
          <div className="flex gap-2.5">
            <div className="shrink-0 w-7 h-7 rounded-full bg-purple-100 dark:bg-purple-900/40 flex items-center justify-center">
              <Bot className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />
            </div>
            <div className="px-3.5 py-2.5 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-2xl rounded-bl-md shadow-sm flex items-center gap-2.5">
              <Loader2 className="w-4 h-4 animate-spin text-purple-500" />
              <button
                onClick={stopOrganizerProcessing}
                className="flex items-center gap-1 px-2 py-1 text-xs text-gray-500 dark:text-gray-400 hover:text-red-500 dark:hover:text-red-400 border border-gray-200 dark:border-gray-700 rounded-lg hover:border-red-300 dark:hover:border-red-700 transition-colors"
                title={t('organizeStop')}
              >
                <Square className="w-3 h-3 fill-current" />
                {t('organizeStop')}
              </button>
            </div>
          </div>
        )}

        {/* 错误提示 */}
        {error && (
          <div className="px-3 py-2 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* 输入框 */}
      <div className="px-4 py-3 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={isProcessing ? t('organizeProcessing') : t('organizePlaceholder')}
            disabled={isProcessing}
            rows={1}
            className="flex-1 px-3 py-2.5 text-sm bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-purple-500/50 focus:border-purple-400 text-gray-900 dark:text-gray-100 resize-none min-h-[40px] max-h-[120px] disabled:opacity-50"
          />
          {isProcessing ? (
            <button
              onClick={stopOrganizerProcessing}
              className="p-2.5 bg-red-500 hover:bg-red-600 text-white rounded-xl transition-colors shrink-0"
              title={t('organizeStop')}
            >
              <Square className="w-4 h-4 fill-current" />
            </button>
          ) : (
            <button
              onClick={handleSend}
              disabled={!input.trim()}
              className="p-2.5 bg-purple-600 hover:bg-purple-700 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded-xl transition-colors shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
