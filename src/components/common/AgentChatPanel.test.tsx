import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MarkdownContent, LinkifiedText } from './MarkdownContent';
import { AgentChatPanel } from './AgentChatPanel';
import { useBookmarkStore } from '../../store';
import type { OrganizerSession } from '../../types/organizer';

vi.mock('../../store', () => ({
  useBookmarkStore: vi.fn(),
}));

const mockSession: OrganizerSession = {
  id: 'sess-1',
  title: '整理测试',
  createdAt: 1700000000000,
  updatedAt: 1700000001000,
  usage: null,
  compactedAt: null,
  actionLog: [],
  messages: [
    {
      id: 'm1',
      role: 'user',
      content: '帮我看下 https://github.com/trending 的书签',
      timestamp: 1700000000100,
    },
    {
      id: 'm2',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc1',
          type: 'function',
          function: {
            name: 'list_bookmarks',
            arguments: '{"text":"github","limit":10}',
          },
        },
        {
          id: 'tc2',
          type: 'function',
          function: {
            name: 'list_categories',
            arguments: '{}',
          },
        },
      ],
      timestamp: 1700000000200,
    },
    {
      id: 'm3',
      role: 'tool',
      content: '[list_bookmarks] [total=1][窗口 1-1]\n[b1] GitHub | https://github.com/trending',
      toolResults: [
        {
          toolCallId: 'tc1',
          name: 'list_bookmarks',
          result: '[total=1][窗口 1-1]\n[b1] GitHub | https://github.com/trending',
        },
      ],
      timestamp: 1700000000300,
    },
    {
      id: 'm4',
      role: 'assistant',
      content: '已找到：[GitHub Trending](https://github.com/trending) 与备用 [Docs](www.example.com/docs)',
      timestamp: 1700000000400,
    },
  ],
};

function setupStore(session: OrganizerSession = mockSession) {
  const state = {
    organizerSessions: [session],
    organizerActiveSessionId: session.id,
    isOrganizerProcessing: false,
    organizerError: null,
    sendOrganizerMessage: vi.fn(),
    stopOrganizerProcessing: vi.fn(),
    clearOrganizerConversation: vi.fn(),
    newOrganizerSession: vi.fn(),
    switchOrganizerSession: vi.fn(),
    deleteOrganizerSession: vi.fn(),
    confirmOrganizerAction: vi.fn(),
    rejectOrganizerAction: vi.fn(),
    confirmAllOrganizerActions: vi.fn(),
    rejectAllOrganizerActions: vi.fn(),
    clearOrganizerActionLog: vi.fn(),
  };
  (useBookmarkStore as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    (selector: (s: typeof state) => unknown) => selector(state)
  );
}

describe('MarkdownContent & LinkifiedText', () => {
  it('把 Markdown 链接与 GFM 自动链接渲染为新标签可点击链接', () => {
    render(
      <MarkdownContent
        content={
          '[示例](https://example.com) 和 https://foo.bar/path 以及 [裸域](www.demo.org) 和 [危险](javascript:alert(1))'
        }
      />
    );

    const exampleLink = screen.getByRole('link', { name: '示例' });
    expect(exampleLink).toHaveAttribute('href', 'https://example.com');
    expect(exampleLink).toHaveAttribute('target', '_blank');
    expect(exampleLink).toHaveAttribute('rel', 'noopener noreferrer');

    const autoLink = screen.getByRole('link', { name: 'https://foo.bar/path' });
    expect(autoLink).toHaveAttribute('href', 'https://foo.bar/path');
    expect(autoLink).toHaveAttribute('target', '_blank');

    const wwwLink = screen.getByRole('link', { name: '裸域' });
    expect(wwwLink).toHaveAttribute('href', 'https://www.demo.org');
    expect(wwwLink).toHaveAttribute('target', '_blank');

    expect(screen.queryByRole('link', { name: '危险' })).not.toBeInTheDocument();
    expect(screen.getByText('危险')).toBeInTheDocument();
  });

  it('LinkifiedText 保留成对括号并剥离尾部标点', () => {
    render(
      <LinkifiedText text="参考 https://en.wikipedia.org/wiki/Foo_(bar)，以及 https://example.com/a。" />
    );

    const wiki = screen.getByRole('link', { name: 'https://en.wikipedia.org/wiki/Foo_(bar)' });
    expect(wiki).toHaveAttribute('href', 'https://en.wikipedia.org/wiki/Foo_(bar)');
    expect(wiki).toHaveAttribute('target', '_blank');

    const ex = screen.getByRole('link', { name: 'https://example.com/a' });
    expect(ex).toHaveAttribute('href', 'https://example.com/a');
  });
});

describe('AgentChatPanel 工具折叠与链接点击', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    setupStore();
  });

  it('工具调用参数与工具返回默认折叠，点击后展开并支持链接点击', async () => {
    const user = userEvent.setup();
    const { container } = render(<AgentChatPanel />);

    const detailsList = Array.from(container.querySelectorAll('details'));
    // list_bookmarks 有参数、list_categories 为 {} 不折叠、toolResults 有 1 条返回 => 共 2 个 details
    expect(detailsList).toHaveLength(2);
    expect(detailsList.every((d) => !d.open)).toBe(true);

    // 展开工具调用参数
    await user.click(detailsList[0].querySelector('summary')!);
    expect(detailsList[0].open).toBe(true);
    expect(detailsList[0].textContent).toContain('"text": "github"');
    expect(detailsList[0].textContent).toContain('"limit": 10');

    // 展开工具返回并验证其中的 URL 可点击
    await user.click(detailsList[1].querySelector('summary')!);
    expect(detailsList[1].open).toBe(true);
    const toolUrl = detailsList[1].querySelector('a');
    expect(toolUrl).toHaveAttribute('href', 'https://github.com/trending');
    expect(toolUrl).toHaveAttribute('target', '_blank');

    // assistant 回复中的 Markdown 链接可点击且新标签打开
    const mdLink = screen.getByRole('link', { name: 'GitHub Trending' });
    expect(mdLink).toHaveAttribute('href', 'https://github.com/trending');
    expect(mdLink).toHaveAttribute('target', '_blank');
    expect(mdLink).toHaveAttribute('rel', 'noopener noreferrer');

    const docsLink = screen.getByRole('link', { name: 'Docs' });
    expect(docsLink).toHaveAttribute('href', 'https://www.example.com/docs');
    expect(docsLink).toHaveAttribute('target', '_blank');
  });
});
