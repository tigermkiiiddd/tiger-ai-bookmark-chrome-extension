import React from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const URL_REGEX = /(https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+)/g;
const TRAILING_PUNCT_REGEX = /[.,;:!?\]}）。，；！？、】》」』]+$/;

/**
 * 归一化 Markdown 链接 href：
 * - 补全裸 `www.` 前缀为 `https://`
 * - 过滤被安全策略清空的空链接，避免渲染出不可用跳转
 */
function normalizeMarkdownHref(rawHref?: string): string | null {
  const trimmed = rawHref?.trim();
  if (!trimmed) return null;
  if (/^www\./i.test(trimmed)) return `https://${trimmed}`;
  return trimmed;
}

/** 从正则匹配的 URL 尾部剥离标点，同时保留成对括号（如 Wikipedia URL） */
function splitUrlTrailingPunctuation(rawUrl: string): { url: string; trailing: string } {
  const match = rawUrl.match(TRAILING_PUNCT_REGEX);
  let url = match ? rawUrl.slice(0, -match[0].length) : rawUrl;
  let trailing = match ? match[0] : '';

  while (trailing.startsWith(')')) {
    const opens = (url.match(/\(/g) || []).length;
    const closes = (url.match(/\)/g) || []).length;
    if (opens > closes) {
      url += ')';
      trailing = trailing.slice(1);
    } else {
      break;
    }
  }
  return { url, trailing };
}

/**
 * 纯文本中的 http(s) URL 自动转为新标签可点击链接（用于工具输出/用户消息等非 Markdown 区域）。
 */
export const LinkifiedText: React.FC<{ text: string; linkClassName?: string }> = ({
  text,
  linkClassName = 'underline underline-offset-2 break-all hover:opacity-80',
}) => {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(URL_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      parts.push(text.slice(lastIndex, idx));
    }
    const raw = match[0];
    const { url, trailing } = splitUrlTrailingPunctuation(raw);
    if (url) {
      parts.push(
        <a
          key={`${idx}-${url}`}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className={linkClassName}
        >
          {url}
        </a>
      );
    }
    if (trailing) {
      parts.push(trailing);
    }
    lastIndex = idx + raw.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return <>{parts}</>;
};

const markdownComponents: Components = {
  a: ({ href, children, node, ...props }) => {
    void node;
    const safeHref = normalizeMarkdownHref(href);
    if (!safeHref) {
      return <span>{children}</span>;
    }
    const isHashLink = safeHref.startsWith('#');
    return (
      <a
        href={safeHref}
        {...(isHashLink ? {} : { target: '_blank', rel: 'noopener noreferrer' })}
        {...props}
      >
        {children}
      </a>
    );
  },
};

/**
 * 聊天面板的 Markdown 渲染（GFM：表格/删除线/任务列表/自动链接等）。
 * 样式统一走 global.css 的 .md-body（含暗色适配）；不渲染原始 HTML（默认安全），外部链接一律新标签打开。
 */
export const MarkdownContent: React.FC<{ content: string }> = ({ content }) => (
  <div className="md-body">
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
      {content}
    </ReactMarkdown>
  </div>
);
