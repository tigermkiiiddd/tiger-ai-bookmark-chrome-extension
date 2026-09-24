import React from 'react';
import { useNavigate } from 'react-router-dom';
import { usePageState } from '../../hooks/usePageState';
import { TagWorkbenchWorkspace } from './TagWorkbenchWorkspace';

const TagWorkbenchPage: React.FC = () => {
  usePageState();
  const navigate = useNavigate();

  return (
    <div className="flex flex-col h-full min-h-0 bg-white dark:bg-gray-900">
      <TagWorkbenchWorkspace onClose={() => navigate('/')} />
    </div>
  );
};

export default TagWorkbenchPage;
