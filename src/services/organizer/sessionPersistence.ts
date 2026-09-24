/** 整理会话的持久化：防抖写入 chromeStorage，按上限裁剪会话与消息 */
import { chromeStorage } from '../../core/storage/chrome';
import type { AgentMessage, OrganizerSession } from '../../types/organizer';

export const SESSIONS_STORAGE_KEY = 'organizerSessions';
const MAX_SESSIONS = 30; // 最多保留的会话数（超出丢最旧）
const MAX_SESSION_MESSAGES = 200; // 单会话持久化的消息上限（按 user 消息边界截断）
const SESSIONS_SAVE_DEBOUNCE = 800;

let persistTimer: ReturnType<typeof setTimeout> | undefined;

/** 单会话消息截断：从前往后找到 user 消息边界，保证 assistant+tool 配对完整 */
function trimMessagesAtUserBoundary(messages: AgentMessage[], max = MAX_SESSION_MESSAGES): AgentMessage[] {
  if (messages.length <= max) return messages;
  let start = messages.length - max;
  while (start > 0 && messages[start].role !== 'user') start--;
  return messages.slice(start);
}

function trimSessionsForSave(sessions: OrganizerSession[]): OrganizerSession[] {
  return [...sessions]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS)
    .map((s) => ({ ...s, messages: trimMessagesAtUserBoundary(s.messages) }));
}

export function scheduleSessionsPersist(sessions: OrganizerSession[]): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    void chromeStorage
      .set({ [SESSIONS_STORAGE_KEY]: { version: 1, sessions: trimSessionsForSave(sessions) } })
      .catch((e) => console.error('保存整理会话失败:', e));
  }, SESSIONS_SAVE_DEBOUNCE);
}

export function createSession(): OrganizerSession {
  const now = Date.now();
  return {
    id: `orgSess_${now}_${Math.random().toString(36).slice(2, 8)}`,
    title: '',
    createdAt: now,
    updatedAt: now,
    messages: [],
    actionLog: [],
    usage: null,
    compactedAt: null,
  };
}
