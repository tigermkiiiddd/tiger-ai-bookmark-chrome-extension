import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Settings, Grid, List, Search, Moon, Sun, Laptop, Plus } from 'lucide-react';
import { useBookmarkStore } from '../store/index';
import {
  ORGANIZER_PANEL_DEFAULT_WIDTH,
  clampOrganizerPanelWidth,
} from '../store/slices/organizerSlice';
import {
  SIDEBAR_DEFAULT_WIDTH,
  clampSidebarWidth,
} from '../store/index';
import Sidebar from './sidebar';
import Header from './Header';
import { AgentChatPanel } from './common/AgentChatPanel';

const Layout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const location = useLocation();
  const mainRef = useRef<HTMLDivElement>(null);
  const prevPathRef = useRef(location.pathname);

  const settings = useBookmarkStore(s => s.settings);
  const updateSettings = useBookmarkStore(s => s.updateSettings);
  const sidebarOpen = useBookmarkStore(s => s.sidebarOpen);
  const setSidebarOpen = useBookmarkStore(s => s.setSidebarOpen);
  const sidebarWidth = useBookmarkStore(s => s.sidebarWidth);
  const setSidebarWidth = useBookmarkStore(s => s.setSidebarWidth);
  const organizerPanelOpen = useBookmarkStore(s => s.organizerPanelOpen);
  const organizerPanelWidth = useBookmarkStore(s => s.organizerPanelWidth);
  const setOrganizerPanelWidth = useBookmarkStore(s => s.setOrganizerPanelWidth);
  const [isResizingPanel, setIsResizingPanel] = useState(false);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);

  // 拖拽右缘手柄调整左侧筛选边栏宽度；双击恢复默认
  const startSidebarResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizingSidebar(true);
    document.body.classList.add('sidebar-resizing');
    const onMove = (ev: MouseEvent) => {
      setSidebarWidth(ev.clientX);
    };
    const onUp = () => {
      setIsResizingSidebar(false);
      document.body.classList.remove('sidebar-resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [setSidebarWidth]);

  // 拖拽左缘手柄调整侧边栏宽度；双击恢复默认
  const startPanelResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizingPanel(true);
    document.body.classList.add('organizer-resizing');
    const onMove = (ev: MouseEvent) => {
      setOrganizerPanelWidth(window.innerWidth - ev.clientX);
    };
    const onUp = () => {
      setIsResizingPanel(false);
      document.body.classList.remove('organizer-resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [setOrganizerPanelWidth]);
  const savePageState = useBookmarkStore(s => s.savePageState);
  const restorePageState = useBookmarkStore(s => s.restorePageState);

  // Restore scroll position on mount (e.g. after refresh)
  useEffect(() => {
    const currentPath = location.pathname;
    // Wait for content to render before restoring scroll
    const timer = setTimeout(() => {
      const state = restorePageState(currentPath);
      if (mainRef.current && state?.scrollTop !== undefined) {
        mainRef.current.scrollTop = state.scrollTop;
      }
    }, 100);
    return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Save/restore scroll position on route change
  useEffect(() => {
    const prevPath = prevPathRef.current;
    const currentPath = location.pathname;

    if (prevPath !== currentPath && mainRef.current) {
      // Save previous page scroll position
      savePageState(prevPath, { scrollTop: mainRef.current.scrollTop });
      prevPathRef.current = currentPath;

      // Restore new page scroll position (after a tick to let content render)
      requestAnimationFrame(() => {
        const state = restorePageState(currentPath);
        if (mainRef.current && state?.scrollTop !== undefined) {
          mainRef.current.scrollTop = state.scrollTop;
        }
      });
    }
  }, [location.pathname, savePageState, restorePageState]);

  // Auto-save scroll position on scroll
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;

    const handleScroll = () => {
      savePageState(location.pathname, { scrollTop: main.scrollTop });
    };

    main.addEventListener('scroll', handleScroll, { passive: true });
    return () => main.removeEventListener('scroll', handleScroll);
  }, [location.pathname, savePageState]);

  // 主题切换
  const toggleTheme = () => {
    const currentTheme = settings.theme;
    let newTheme: 'light' | 'dark' | 'system';

    if (currentTheme === 'light') {
      newTheme = 'dark';
    } else if (currentTheme === 'dark') {
      newTheme = 'system';
    } else {
      newTheme = 'light';
    }

    updateSettings({ theme: newTheme });
  };

  // 应用主题
  useEffect(() => {
    const applyTheme = () => {
      const { theme } = settings;
      const isDark =
        theme === 'dark' ||
        (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);

      if (isDark) {
        document.documentElement.classList.add('dark');
      } else {
        document.documentElement.classList.remove('dark');
      }
    };

    applyTheme();

    // 监听系统主题变化
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      if (settings.theme === 'system') {
        applyTheme();
      }
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, [settings.theme]);

  const getThemeIcon = () => {
    switch (settings.theme) {
      case 'light':
        return <Sun className="w-5 h-5" />;
      case 'dark':
        return <Moon className="w-5 h-5" />;
      default:
        return <Laptop className="w-5 h-5" />;
    }
  };

  return (
    <div className="flex h-screen bg-gray-50 dark:bg-gray-900">
      {/* Sidebar（左侧筛选边栏，宽度可拖拽调整） */}
      <aside
        style={sidebarOpen ? { width: clampSidebarWidth(sidebarWidth) } : undefined}
        className={`${
          sidebarOpen ? '' : 'w-0'
        } relative flex-shrink-0 bg-white dark:bg-gray-800 border-r border-gray-200 dark:border-gray-700 overflow-hidden ${
          isResizingSidebar ? '' : 'transition-all duration-300'
        }`}
      >
        <Sidebar onClose={() => setSidebarOpen(false)} />
        {sidebarOpen && (
          <div
            className={`sidebar-resize-handle ${isResizingSidebar ? 'is-resizing' : ''}`}
            onMouseDown={startSidebarResize}
            onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
            title="拖拽调整宽度，双击恢复默认"
          />
        )}
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Header */}
        <Header
          onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
          onToggleTheme={toggleTheme}
          themeIcon={getThemeIcon()}
          sidebarOpen={sidebarOpen}
        />

        {/* Page Content */}
        <main ref={mainRef} className="relative flex-1 overflow-y-auto">
          {children}
        </main>
      </div>

      {/* Organizer Panel（右侧可收起侧边栏，宽度可拖拽调整） */}
      <aside
        style={organizerPanelOpen ? { width: clampOrganizerPanelWidth(organizerPanelWidth) } : undefined}
        className={`${
          organizerPanelOpen ? '' : 'w-0'
        } relative flex-shrink-0 bg-white dark:bg-gray-800 border-l border-gray-200 dark:border-gray-700 overflow-hidden ${
          isResizingPanel ? '' : 'transition-all duration-300'
        }`}
      >
        <div className="h-full" style={organizerPanelOpen ? { width: clampOrganizerPanelWidth(organizerPanelWidth) } : undefined}>
          <AgentChatPanel />
        </div>
        {organizerPanelOpen && (
          <div
            className={`organizer-resize-handle ${isResizingPanel ? 'is-resizing' : ''}`}
            onMouseDown={startPanelResize}
            onDoubleClick={() => setOrganizerPanelWidth(ORGANIZER_PANEL_DEFAULT_WIDTH)}
            title="拖拽调整宽度，双击恢复默认"
          />
        )}
      </aside>
    </div>
  );
};

export default Layout;