import React, { useCallback } from 'react';
import { TagWorkbenchWorkspace } from './TagWorkbenchWorkspace';

interface TagWorkbenchModalProps {
  onClose: () => void;
}

/** 弹窗形态的标签工作台：外壳（遮罩 + 面板），主体与 Page 共用 TagWorkbenchWorkspace */
export const TagWorkbenchModal: React.FC<TagWorkbenchModalProps> = ({ onClose }) => {
  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/60 backdrop-blur-sm transition-opacity duration-200">
      <div className="w-full h-full lg:w-[92vw] lg:h-[88vh] lg:max-w-7xl flex flex-col bg-white dark:bg-gray-900 lg:rounded-2xl lg:shadow-2xl lg:border lg:border-gray-200 dark:lg:border-gray-700 overflow-hidden animate-fade-in">
        <TagWorkbenchWorkspace onClose={handleClose} />
      </div>
    </div>
  );
};
