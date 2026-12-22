/**
 * 智能整理 store 切片：会话/面板状态与动作。
 * 工具 schema、工具执行、ReAct 循环、压缩、会话持久化在 services/organizer/ 下。
 */
import { runOrganizerLoop, abortActiveOrganizerLoop } from '../../services/organizer/loop';
import { buildLibraryStats } from '../../services/organizer/libraryStats';
import {
  scheduleSessionsPersist,
  createSession,
  SESSIONS_STORAGE_KEY,
} from '../../services/organizer/sessionPersistence';
import { categoryService } from '../../services/category';
import { tagStorage } from '../../core/storage/tagStorage';
import { bookmarkStorage } from '../../core/storage/bookmarks';
import { categoryStorage } from '../../core/storage/categories';
import { chromeStorage } from '../../core/storage/chrome';
import type { Bookmark } from '../../types';
import type {
  AgentMessage,
  OrganizerAction,
  OrganizerSession,
  OrganizerUsage,
} from '../../types/organizer';

export type { OrganizerAction, OrganizerSession, OrganizerUsage, AgentMessage };

export interface OrganizerState {
  /** 会话列表（渲染时按 updatedAt 倒序） */
  organizerSessions: OrganizerSession[];
  organizerActiveSessionId: string | null;
  isOrganizerProcessing: boolean;
  organizerError: string | null;
  /** 右侧智能整理侧边栏是否展开 */
  organizerPanelOpen: boolean;
  /** 右侧智能整理侧边栏宽度（px，可拖拽调整，随 store persist 持久化） */
  organizerPanelWidth: number;
}

export const organizerInitialState: OrganizerState = {
  organizerSessions: [],
  organizerActiveSessionId: null,
  isOrganizerProcessing: false,
  organizerError: null,
  organizerPanelOpen: false,
  organizerPanelWidth: 400,
};

/** 侧边栏宽度允许范围（px） */
export const ORGANIZER_PANEL_MIN_WIDTH = 320;
export const ORGANIZER_PANEL_MAX_WIDTH = 800;
export const ORGANIZER_PANEL_DEFAULT_WIDTH = 400;

export function clampOrganizerPanelWidth(width: number): number {
  const max = Math.max(ORGANIZER_PANEL_MIN_WIDTH, Math.min(ORGANIZER_PANEL_MAX_WIDTH, window.innerWidth - 320));
  return Math.min(Math.max(Math.round(width), ORGANIZER_PANEL_MIN_WIDTH), max);
}

// ─── Store Slice ───

export function createOrganizerSlice(
  set: (partial: any) => void,
  get: () => any
) {
  // 会话列表变更统一入口（自动排持久化）
  const setSessions = (updater: (s: OrganizerState) => OrganizerSession[]) => {
    set((s: OrganizerState) => {
      const sessions = updater(s);
      scheduleSessionsPersist(sessions);
      return { organizerSessions: sessions };
    });
  };

  const patchSession = (sessionId: string, patch: Partial<OrganizerSession>) => {
    setSessions((s) =>
      s.organizerSessions.map((sess) =>
        sess.id === sessionId ? { ...sess, ...patch, updatedAt: Date.now() } : sess
      )
    );
  };

  /** 取当前活跃会话；不存在时创建并激活（用于首次发消息） */
  const ensureActiveSession = (): OrganizerSession => {
    const state = get();
    const existing = state.organizerSessions.find((s: OrganizerSession) => s.id === state.organizerActiveSessionId);
    if (existing) return existing;
    const session = createSession();
    setSessions((s) => [session, ...s.organizerSessions]);
    set({ organizerActiveSessionId: session.id });
    return session;
  };

  // 启动时异步恢复历史会话（旧数据无则空列表）
  queueMicrotask(() => {
    void get().loadOrganizerSessions();
  });

  return {
    ...organizerInitialState,

    loadOrganizerSessions: async () => {
      try {
        const data = await chromeStorage.get<{ [SESSIONS_STORAGE_KEY]?: { sessions?: OrganizerSession[] } }>([SESSIONS_STORAGE_KEY]);
        const raw = data[SESSIONS_STORAGE_KEY]?.sessions;
        const sessions = (Array.isArray(raw) ? raw : []).filter(
          (s) => s && typeof s.id === 'string' && Array.isArray(s.messages)
        );
        setSessions(() => sessions);
        set((s: OrganizerState) => ({
          organizerActiveSessionId:
            s.organizerActiveSessionId && sessions.some((x) => x.id === s.organizerActiveSessionId)
              ? s.organizerActiveSessionId
              : sessions[0]?.id ?? null,
        }));
      } catch (e) {
        console.error('加载整理会话失败:', e);
      }
    },

    newOrganizerSession: () => {
      const state = get();
      if (state.isOrganizerProcessing) return;
      const active = state.organizerSessions.find((s: OrganizerSession) => s.id === state.organizerActiveSessionId);
      if (active && active.messages.length === 0) return; // 当前已是空会话，直接复用
      const session = createSession();
      setSessions((s) => [session, ...s.organizerSessions]);
      set({ organizerActiveSessionId: session.id });
    },

    switchOrganizerSession: (sessionId: string) => {
      const state = get();
      if (state.isOrganizerProcessing) return;
      if (!state.organizerSessions.some((s: OrganizerSession) => s.id === sessionId)) return;
      set({ organizerActiveSessionId: sessionId });
    },

    deleteOrganizerSession: (sessionId: string) => {
      const state = get();
      if (state.isOrganizerProcessing && sessionId === state.organizerActiveSessionId) return;
      setSessions((s) => s.organizerSessions.filter((sess) => sess.id !== sessionId));
      if (state.organizerActiveSessionId === sessionId) {
        const remaining = get().organizerSessions as OrganizerSession[];
        const next = [...remaining].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        set({ organizerActiveSessionId: next?.id ?? null });
      }
    },

    sendOrganizerMessage: async (text: string) => {
      const state = get();
      if (state.isOrganizerProcessing) return;
      const session = ensureActiveSession();
      const sessionId = session.id;

      const userMsg: AgentMessage = { id: `user_${Date.now()}`, role: 'user', content: text, timestamp: Date.now() };
      const newMessages = [...session.messages, userMsg];
      const title = session.title || text.trim().slice(0, 30);
      // 会话统计快照：首次发消息时固化写入 session，此后整个会话周期不再变化
      const statsSnapshot = session.statsSnapshot ?? buildLibraryStats(get);

      patchSession(sessionId, { messages: newMessages, title, statsSnapshot });
      set({ isOrganizerProcessing: true, organizerError: null });
      try {
        await runOrganizerLoop(
          newMessages,
          get,
          (p) => set(p),
          (patch) => patchSession(sessionId, patch),
          () =>
            (get().organizerSessions as OrganizerSession[]).find((s) => s.id === sessionId)?.actionLog ?? [],
          (action: OrganizerAction) =>
            setSessions((s) =>
              s.organizerSessions.map((sess) =>
                sess.id === sessionId ? { ...sess, actionLog: [...sess.actionLog, action] } : sess
              )
            ),
          statsSnapshot,
          { sessionID: sessionId }
        );
      } catch (error) {
        console.error('[Organizer] 智能整理对话失败:', error);
        set({ organizerError: error instanceof Error ? error.message : '对话失败' });
      } finally {
        set({ isOrganizerProcessing: false });
      }
    },

    stopOrganizerProcessing: () => {
      if (!get().isOrganizerProcessing) return;
      abortActiveOrganizerLoop();
    },

    setOrganizerPanelOpen: (open: boolean) => set({ organizerPanelOpen: open }),

    setOrganizerPanelWidth: (width: number) => set({ organizerPanelWidth: clampOrganizerPanelWidth(width) }),

    clearOrganizerConversation: () => {
      const state = get();
      const activeId = state.organizerActiveSessionId;
      if (!activeId) return;
      patchSession(activeId, { messages: [], actionLog: [], usage: null, compactedAt: null, title: '' });
    },

    confirmOrganizerAction: (actionId: string) => {
      const activeId = get().organizerActiveSessionId;
      if (!activeId) return;
      setSessions((s) =>
        s.organizerSessions.map((sess) =>
          sess.id === activeId
            ? {
                ...sess,
                actionLog: sess.actionLog.map((a) => (a.id === actionId ? { ...a, status: 'confirmed' as const } : a)),
              }
            : sess
        )
      );
    },

    rejectOrganizerAction: async (actionId: string) => {
      const state = get();
      const activeId = state.organizerActiveSessionId;
      const session: OrganizerSession | undefined = state.organizerSessions.find((s: OrganizerSession) => s.id === activeId);
      const action = session?.actionLog.find((a: OrganizerAction) => a.id === actionId);
      if (!action || !activeId) return;
      setSessions((s) =>
        s.organizerSessions.map((sess) =>
          sess.id === activeId
            ? {
                ...sess,
                actionLog: sess.actionLog.map((a) => (a.id === actionId ? { ...a, status: 'rejected' as const } : a)),
              }
            : sess
        )
      );
      if (action.undoData) await state.undoOrganizerAction(actionId);
    },

    undoOrganizerAction: async (actionId: string) => {
      const state = get();
      const session: OrganizerSession | undefined = state.organizerSessions.find(
        (s: OrganizerSession) => s.id === state.organizerActiveSessionId
      );
      const action = session?.actionLog.find((a: OrganizerAction) => a.id === actionId);
      if (!action) return;
      if (!action.undoData) {
        set({ organizerError: '该操作不支持自动撤销，请手动处理' });
        return;
      }
      try {
        const d = action.undoData as any;
        switch (action.type) {
          case 'move_bookmarks': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { categoryId: it.oldCategoryId ?? null } as Partial<Bookmark>,
              }))
            );
            break;
          }
          case 'add_tags':
          case 'remove_tags': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { tagIds: it.oldTagIds || [] } as Partial<Bookmark>,
              }))
            );
            set({ tags: await tagStorage.getAll() });
            break;
          }
          case 'create_category': {
            const createdIds: string[] = d.createdIds || [];
            for (const id of [...createdIds].reverse()) {
              try {
                await categoryService.deleteCategory(id);
              } catch {
                /* 单个删除失败不阻断其余 */
              }
            }
            await state.loadBookmarks({ silent: true });
            set({ categories: await categoryStorage.getAll() });
            break;
          }
          case 'merge_categories': {
            set({ organizerError: '合并操作不支持自动撤销，请手动处理' });
            return;
          }
          case 'archive_bookmarks':
          case 'restore_bookmarks': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { isArchived: !!it.wasArchived, archivedAt: it.oldArchivedAt ?? undefined } as Partial<Bookmark>,
              }))
            );
            break;
          }
          case 'set_ratings': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => ({
                id: it.id,
                patch: { rating: it.oldRating ?? undefined } as Partial<Bookmark>,
              }))
            );
            break;
          }
          case 'enrich_bookmarks': {
            await state.updateBookmarksBatch(
              (d.items || []).map((it: any) => {
                const patch: Partial<Bookmark> = {
                  tagIds: it.oldTagIds || [],
                  categoryId: it.oldCategoryId ?? null,
                  isArchived: !!it.wasArchived,
                  archivedAt: it.oldArchivedAt ?? undefined,
                };
                // 旧值无 AI 结果时省略键，避免 undefined 覆盖成 undefined 写入存储
                if (it.oldAiGenerated !== undefined) patch.aiGenerated = it.oldAiGenerated;
                return { id: it.id, patch };
              })
            );
            set({
              tags: await tagStorage.getAll(),
              categories: await categoryStorage.getAll(),
              categoryStats: await bookmarkStorage.getCategoryStats(),
            });
            break;
          }
          case 'delete_bookmarks': {
            const bookmarks: Bookmark[] = d.bookmarks || [];
            for (const b of bookmarks) {
              await state.addBookmark(b); // 按 URL 去重回灌
            }
            await state.loadBookmarks({ silent: true });
            break;
          }
          // ── 委托的标签动作（撤销逻辑同原标签 agent）──
          case 'rename_tag': {
            await state.renameTag(d.tagId, d.oldName);
            break;
          }
          case 'move_tag': {
            await state.moveTag(d.tagId, d.oldParentId || undefined);
            break;
          }
          case 'delete_tags': {
            const { deletedTags, affectedBookmarks } = d;
            await tagStorage.batchInsert(deletedTags);
            if (affectedBookmarks?.length) {
              for (const { bookmarkId, tagIds } of affectedBookmarks) {
                await bookmarkStorage.updateBookmark(bookmarkId, { tagIds });
              }
            }
            await state.loadBookmarks({ silent: true });
            set({ tags: await tagStorage.getAll() });
            break;
          }
          case 'merge_tags': {
            set({ organizerError: '合并操作不支持自动撤销，请手动处理' });
            return;
          }
        }
      } catch (error) {
        set({ organizerError: `撤销失败: ${error instanceof Error ? error.message : '未知错误'}` });
      }
    },

    clearOrganizerActionLog: () => {
      const activeId = get().organizerActiveSessionId;
      if (!activeId) return;
      patchSession(activeId, { actionLog: [] });
    },

    confirmAllOrganizerActions: () => {
      const activeId = get().organizerActiveSessionId;
      if (!activeId) return;
      setSessions((s) =>
        s.organizerSessions.map((sess) =>
          sess.id === activeId
            ? {
                ...sess,
                actionLog: sess.actionLog.map((a) => (a.status === 'executed' ? { ...a, status: 'confirmed' as const } : a)),
              }
            : sess
        )
      );
    },

    rejectAllOrganizerActions: async () => {
      const state = get();
      const activeId = state.organizerActiveSessionId;
      if (!activeId) return;
      const session: OrganizerSession | undefined = state.organizerSessions.find((s: OrganizerSession) => s.id === activeId);
      const pending = (session?.actionLog ?? []).filter((a: OrganizerAction) => a.status === 'executed');
      if (pending.length === 0) return;
      setSessions((s) =>
        s.organizerSessions.map((sess) =>
          sess.id === activeId
            ? {
                ...sess,
                actionLog: sess.actionLog.map((a) => (a.status === 'executed' ? { ...a, status: 'rejected' as const } : a)),
              }
            : sess
        )
      );
      // 逐条串行撤销，避免并发写存储；合并不支持自动撤销，只提示一次
      const undoable = pending.filter((a: OrganizerAction) => a.undoData);
      for (const action of undoable) {
        await state.undoOrganizerAction(action.id);
      }
      if (undoable.length < pending.length) {
        set({ organizerError: '部分操作（合并类）不支持自动撤销，请手动处理' });
      }
    },
  };
}
