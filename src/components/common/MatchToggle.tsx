import React from 'react';

interface MatchToggleProps {
  value: 'any' | 'all';
  onChange: (mode: 'any' | 'all') => void;
}

/** 组合方式切换：任一（OR）/ 全部（AND）；是否显示由调用方按数量决定 */
const MatchToggle: React.FC<MatchToggleProps> = ({ value, onChange }) => {
  const base = 'px-2 py-0.5 text-xs transition-colors';
  const idle = 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700';

  return (
    <span
      className="inline-flex items-center rounded-full border border-gray-300 dark:border-gray-600 overflow-hidden"
      title="组合方式：任一=满足其中任一项即可；全部=需要同时满足所有项"
    >
      <button
        type="button"
        onClick={() => onChange('any')}
        className={`${base} ${value === 'any' ? 'bg-blue-600 text-white' : idle}`}
      >
        任一
      </button>
      <button
        type="button"
        onClick={() => onChange('all')}
        className={`${base} ${value === 'all' ? 'bg-blue-600 text-white' : idle}`}
      >
        全部
      </button>
    </span>
  );
};

export default MatchToggle;
