import React from 'react';
import { TagWorkbenchToolbar } from './TagWorkbenchToolbar';
import { TagTreeView } from './TagTreeView';
import { TagCloudView } from './TagCloudView';
import { AICategorySuggestionsView } from './AICategorySuggestionsView';
import { TagDetailPanel } from './TagDetailPanel';
import { useTagWorkbenchState } from './useTagWorkbenchState';

interface TagWorkbenchWorkspaceProps {
  /** 工具栏返回按钮回调（Page 路由返回 / Modal 关闭） */
  onClose: () => void;
}

/**
 * 标签工作台主体：工具栏 + 三个视图 + 桌面侧栏/移动端抽屉详情。
 * 容器（全页 / 弹窗）只负责外壳，逻辑见 useTagWorkbenchState。
 */
export const TagWorkbenchWorkspace: React.FC<TagWorkbenchWorkspaceProps> = ({ onClose }) => {
  const ws = useTagWorkbenchState();

  return (
    <>
      <TagWorkbenchToolbar
        stats={ws.stats}
        searchQuery={ws.searchQuery}
        onSearchChange={ws.setSearchQuery}
        activeView={ws.activeView}
        onViewChange={ws.setActiveView}
        onClose={onClose}
      />

      <div className="flex-1 flex flex-col lg:flex-row overflow-hidden min-h-0">
        <div className="flex-1 overflow-hidden relative min-w-0">
          {ws.activeView === 'tree' && (
            <div className="h-full overflow-y-auto p-4">
              <TagTreeView
                tags={ws.tags}
                tagTree={ws.tagTree}
                tagCounts={ws.tagCounts}
                tagPathMap={ws.tagPathMap}
                searchQuery={ws.deferredSearchQuery}
                selectedTagId={ws.selectedTagId}
                onTagSelect={ws.handleTagSelect}
              />
            </div>
          )}

          {ws.activeView === 'cloud' && (
            <div className="h-full">
              <TagCloudView
                tags={ws.tags}
                tagCounts={ws.tagCounts}
                tagPathMap={ws.tagPathMap}
                searchQuery={ws.deferredSearchQuery}
                selectedTagId={ws.selectedTagId}
                onTagSelect={ws.handleTagSelect}
              />
            </div>
          )}

          {ws.activeView === 'ai-categories' && (
            <div className="h-full overflow-y-auto p-4">
              <AICategorySuggestionsView categories={ws.categories} bookmarks={ws.bookmarks} />
            </div>
          )}
        </div>

        <div className="hidden lg:block w-80 border-l border-gray-200 dark:border-gray-700 overflow-y-auto bg-white dark:bg-gray-900">
          <TagDetailPanel
            tag={ws.selectedTag}
            tagPath={ws.selectedTagPath}
            bookmarkCount={ws.selectedTagCount}
            childCount={ws.selectedChildCount}
            bookmarks={ws.selectedBookmarks}
            tags={ws.tags}
            tagCounts={ws.tagCounts}
            onClose={ws.clearSelection}
          />
        </div>
      </div>

      {ws.selectedTagId && (
        <div className="lg:hidden fixed bottom-0 left-0 right-0 max-h-[60vh] bg-white dark:bg-gray-800 border-t border-gray-200 dark:border-gray-700 rounded-t-2xl shadow-2xl overflow-y-auto z-10">
          <div className="flex justify-center pt-2 pb-1">
            <div className="w-10 h-1 rounded-full bg-gray-300 dark:bg-gray-600" />
          </div>
          <TagDetailPanel
            tag={ws.selectedTag}
            tagPath={ws.selectedTagPath}
            bookmarkCount={ws.selectedTagCount}
            childCount={ws.selectedChildCount}
            bookmarks={ws.selectedBookmarks}
            tags={ws.tags}
            tagCounts={ws.tagCounts}
            onClose={ws.clearSelection}
          />
        </div>
      )}
    </>
  );
};
