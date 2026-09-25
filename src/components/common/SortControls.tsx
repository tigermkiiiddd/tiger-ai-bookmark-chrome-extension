import React from 'react';
import { ArrowUp, ArrowDown } from 'lucide-react';
import { useBookmarkStore } from '../../store';
import type { BookmarkSortBy } from '../../types';

const SORT_OPTIONS: { value: BookmarkSortBy; label: string }[] = [
  { value: 'rating', label: '评分' },
  { value: 'createdAt', label: '创建时间' },
  { value: 'updatedAt', label: '更新时间' },
  { value: 'title', label: '标题' },
  { value: 'category', label: '分类' },
  { value: 'tagCount', label: '标签数量' },
];

/** 排序下拉 + 升降序切换，直接读写全局 sortBy/sortOrder */
export const SortControls: React.FC = () => {
  const sortBy = useBookmarkStore(s => s.sortBy);
  const sortOrder = useBookmarkStore(s => s.sortOrder);
  const setSortBy = useBookmarkStore(s => s.setSortBy);
  const setSortOrder = useBookmarkStore(s => s.setSortOrder);

  return (
    <div className="flex items-center gap-1.5 ml-auto">
      <select
        value={sortBy}
        onChange={(e) => setSortBy(e.target.value as BookmarkSortBy)}
        className="text-sm bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded-md px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary cursor-pointer"
      >
        {SORT_OPTIONS.map(opt => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
      <button
        type="button"
        onClick={() => setSortOrder(sortOrder === 'desc' ? 'asc' : 'desc')}
        className="flex items-center gap-1 px-2 py-1.5 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white border border-gray-300 dark:border-gray-600 rounded-md transition-colors"
        title={sortOrder === 'desc' ? '降序' : '升序'}
      >
        {sortOrder === 'desc' ? (
          <ArrowDown className="w-3.5 h-3.5" />
        ) : (
          <ArrowUp className="w-3.5 h-3.5" />
        )}
        <span className="hidden sm:inline">{sortOrder === 'desc' ? '降序' : '升序'}</span>
      </button>
    </div>
  );
};

export default SortControls;
