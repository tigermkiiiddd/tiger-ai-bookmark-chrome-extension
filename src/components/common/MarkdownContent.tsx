import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * 聊天面板的 Markdown 渲染（GFM：表格/删除线/任务列表等）。
 * 样式统一走 global.css 的 .md-body（含暗色适配）；不渲染原始 HTML（默认安全）。
 */
export const MarkdownContent: React.FC<{ content: string }> = ({ content }) => (
  <div className="md-body">
    <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
  </div>
);
