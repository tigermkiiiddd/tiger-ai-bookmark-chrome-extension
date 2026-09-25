import { create } from 'zustand';
import { devtools, persist } from 'zustand/middleware';
import type { Bookmark, Tag, Category, Settings, FilterOptions, BookmarkSortBy } from '../types/index';
import { createCategoryActions } from './actions/categoryActions';
import { createTagActions } from './actions/tagActions';
import { createFilterActions } from './actions/filterActions';
import { bookmarkInitialState, createBookmarkSlice } from './slices/bookmarkSlice';
import { aiArchiveInitialState, createAIArchiveSlice } from './slices/aiArchiveSlice';
import { createScreenshotSlice } from './slices/screenshotSlice';
import { aiSuggestionsInitialState, createAISuggestionsSlice } from './slices/aiSuggestionsSlice';
import { settingsInitialState, createSettingsSlice } from './slices/settingsSlice';
import { organizerInitialState, createOrganizerSlice } from './slices/organizerSlice';
import { createSyncSlice } from './slices/syncSlice';
import { uiInitialState, createUISlice } from './slices/uiSlice';

export interface PageStateSnapshot {
  scrollTop: number;
}

export interface PreviousPageInfo {
  path: string;
  state: PageStateSnapshot;
}

/** 左侧筛选边栏宽度允许范围与默认值（px） */
export const SIDEBAR_MIN_WIDTH = 280;
export const SIDEBAR_MAX_WIDTH = 640;
export const SIDEBAR_DEFAULT_WIDTH = 384;

export function clampSidebarWidth(width: number): number {
  const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - 400));
  return Math.min(Math.max(Math.round(width), SIDEBAR_MIN_WIDTH), max);
}

// ─── index 自有状态：核心列表/筛选/UI（未拆分到 slice 的部分） ───

interface CoreState {
  tags: Tag[];
  categories: Category[];

  searchTerms: string[];
  searchMatch: 'all' | 'any';
  activeFilters: FilterOptions;
  selectedBookmarks: string[];
  currentView: 'grid' | 'list' | 'domain';
  sortBy: BookmarkSortBy;
  sortOrder: 'asc' | 'desc';

  editingBookmark: Bookmark | null;
  isEditModalOpen: boolean;

  isLoading: boolean;
  error: string | null;

  pageStates: Record<string, PageStateSnapshot>;
  previousPage: PreviousPageInfo | null;
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidebarSearchQuery: string;
}

interface CoreActions {
  savePageState: (path: string, state: Partial<PageStateSnapshot>) => void;
  restorePageState: (path: string) => PageStateSnapshot | undefined;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setSidebarSearchQuery: (query: string) => void;
  recordPageNavigation: (fromPath: string, toPath: string) => void;
}

// ─── 聚合：每个 slice 的状态/动作类型由其文件自己提供（初始值推断 + creator 返回值），
// index.ts 不再手写整份成员清单，新增 slice 成员无需回来改这里。 ───

type BookmarkSliceActions = ReturnType<typeof createBookmarkSlice>;
type AIArchiveSlice = typeof aiArchiveInitialState & ReturnType<typeof createAIArchiveSlice>;
type ScreenshotSliceActions = ReturnType<typeof createScreenshotSlice>;
type AISuggestionsSlice = typeof aiSuggestionsInitialState & ReturnType<typeof createAISuggestionsSlice>;
type SettingsSlice = typeof settingsInitialState & ReturnType<typeof createSettingsSlice>;
type OrganizerSlice = typeof organizerInitialState & ReturnType<typeof createOrganizerSlice>;
type SyncSliceActions = ReturnType<typeof createSyncSlice>;
type UISlice = typeof uiInitialState & ReturnType<typeof createUISlice>;
type CategoryActions = ReturnType<typeof createCategoryActions>;
type TagActions = ReturnType<typeof createTagActions>;
type FilterActions = ReturnType<typeof createFilterActions>;

type BookmarkStore = CoreState & CoreActions
  & typeof bookmarkInitialState
  & BookmarkSliceActions
  & AIArchiveSlice
  & ScreenshotSliceActions
  & AISuggestionsSlice
  & SettingsSlice
  & OrganizerSlice
  & SyncSliceActions
  & UISlice
  & CategoryActions
  & TagActions
  & FilterActions;

export const useBookmarkStore = create<BookmarkStore>()(
  devtools(
    persist(
      (set, get) => ({
      ...bookmarkInitialState,
      ...aiArchiveInitialState,
      ...aiSuggestionsInitialState,
      ...settingsInitialState,
      ...uiInitialState,
      ...organizerInitialState,

      tags: [],
      categories: [],

      searchTerms: [],
      searchMatch: 'all',
      activeFilters: {
        tags: [],
        categories: [],
        status: []
      },
      selectedBookmarks: [],
      currentView: 'grid',
      sortBy: 'createdAt',
      sortOrder: 'desc',

      editingBookmark: null,
      isEditModalOpen: false,

      isLoading: false,
      error: null,

      // Page state persistence
      pageStates: {},
      previousPage: null,
      sidebarOpen: true,
      sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
      sidebarSearchQuery: '',

      savePageState: (path: string, state: Partial<PageStateSnapshot>) => {
        const { pageStates } = get();
        set({
          pageStates: {
            ...pageStates,
            [path]: { ...(pageStates[path] ?? { scrollTop: 0 }), ...state }
          }
        });
      },

      restorePageState: (path: string) => {
        const { pageStates } = get();
        return pageStates[path];
      },

      setSidebarOpen: (open: boolean) => set({ sidebarOpen: open }),
      setSidebarWidth: (width: number) => set({ sidebarWidth: clampSidebarWidth(width) }),
      setSidebarSearchQuery: (query: string) => set({ sidebarSearchQuery: query }),

      recordPageNavigation: (fromPath: string) => {
        const { pageStates } = get();
        set({
          previousPage: {
            path: fromPath,
            state: pageStates[fromPath] ?? { scrollTop: 0 }
          }
        });
      },

      ...createBookmarkSlice(set, get),
      ...createAIArchiveSlice(set, get),
      ...createScreenshotSlice(set, get),
      ...createAISuggestionsSlice(set, get),
      ...createSettingsSlice(set, get),
      ...createSyncSlice(set, get),
      ...createUISlice(set, get),
      ...createOrganizerSlice(set, get),

      ...createCategoryActions(set, get),
      ...createTagActions(set, get),
      ...createFilterActions(set, get),
    }),
    {
      name: 'tigermark-store',
      partialize: (state: BookmarkStore) => ({
        currentView: state.currentView,
        searchTerms: state.searchTerms,
        searchMatch: state.searchMatch,
        activeFilters: state.activeFilters,
        sortBy: state.sortBy,
        sortOrder: state.sortOrder,
        expandedCategories: state.expandedCategories,
        pageStates: state.pageStates,
        sidebarOpen: state.sidebarOpen,
        sidebarWidth: state.sidebarWidth,
        sidebarSearchQuery: state.sidebarSearchQuery,
        organizerPanelWidth: state.organizerPanelWidth,
      })
    }
  ),
  { name: 'tigermark-store' }
)
);
