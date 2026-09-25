/** 历史压缩（Compact）：中段替换为 LLM 结构化摘要 + 可执行状态提取 */
import { aiBridge, resolveActiveProvider, type Settings } from '../../core/ai';
import { capResult } from './toolSchemas';
import { COMPACT_RATIO, COMPACT_RETRY, DEFAULT_MAX_CONTEXT } from './constants';
import type { AgentMessage, OrganizerAction } from '../../types/organizer';

const COMPACT_INSTRUCTION = `你是书签整理助手的上下文压缩模块。下面是要压缩的对话中段（含用户请求、助手回复与工具调用结果）。请将其压缩为结构化摘要，严格按以下结构输出（某项没有则填"无"）：
【目标】用户最终想完成什么
【已完成】已执行的整理操作（含关键参数与结果）
【阻碍】失败、被拒绝/撤销的操作或卡住的地方
【下一步】接下来应该做什么
【其他重要信息】对继续任务重要的其他语义信息

只输出摘要本身，不要额外解释。

对话内容：
`;

async function summarizeMiddle(
  middleText: string,
  settings: Settings,
  signal?: AbortSignal,
  sessionID?: string
): Promise<string> {
  const res = await aiBridge.chatWithTools(
    settings,
    [{ role: 'user', content: COMPACT_INSTRUCTION + middleText }],
    [],
    { temperature: 0.2, maxTokens: 800, signal, sessionID }
  );
  const text = (res.content || '').trim();
  if (!text) throw new Error('压缩摘要为空');
  return text;
}

function extractActionState(log: OrganizerAction[]): string {
  if (log.length === 0) return '（无已执行动作）';
  const lines = log.slice(-30).map(
    (a) => `- [${a.type}] ${JSON.stringify(a.params).slice(0, 120)} → ${a.result}（状态: ${a.status}）`
  );
  return lines.join('\n');
}

/**
 * 压缩历史：保留头（首条 user 前）+ 尾（最后一段 assistant 及其 tool 配对），
 * 中段替换为「LLM 结构化摘要 + 可执行状态提取」。
 * LLM 摘要失败 → 重试；多次仍失败则抛错（不用代码兜语义的底）。
 */
export async function compactHistory(
  messages: AgentMessage[],
  log: OrganizerAction[],
  settings: Settings,
  signal?: AbortSignal,
  sessionID?: string
): Promise<AgentMessage[]> {
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  if (firstUserIdx < 0) throw new Error('对话中没有用户消息，无法压缩');

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx <= firstUserIdx + 1) return messages; // 中段太短，无需压缩

  const head = messages.slice(0, firstUserIdx + 1);
  const tail = messages.slice(lastAssistantIdx);
  const middle = messages.slice(firstUserIdx + 1, lastAssistantIdx);

  const middleText = capResult(
    middle
      .map((m) => {
        let line = `[${m.role}] ${m.content || ''}`;
        if (m.toolCalls?.length) line += `\n(调用工具: ${m.toolCalls.map((tc) => tc.function.name).join(', ')})`;
        if (m.toolResults?.length) {
          for (const r of m.toolResults) line += `\n[${r.name}] ${r.result.slice(0, 300)}`;
        }
        return line;
      })
      .join('\n\n'),
    undefined,
    12000
  );

  let summary = '';
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < COMPACT_RETRY; attempt++) {
    try {
      summary = await summarizeMiddle(middleText, settings, signal, sessionID);
      break;
    } catch (e) {
      lastErr = e;
      if (isAbortError(e)) break; // 用户停止：不重试，原样上抛
    }
  }
  if (!summary) {
    if (isAbortError(lastErr)) throw lastErr;
    throw new Error(
      `上下文压缩失败（已重试 ${COMPACT_RETRY} 次）: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
    );
  }

  const compactMsg: AgentMessage = {
    id: `compact_${Date.now()}`,
    role: 'user',
    content: `[上下文已压缩：中间对话被摘要替换。如需精确数据，请重新调用查询工具]\n\n${summary}\n\n[可执行状态提取]\n${extractActionState(log)}`,
    timestamp: Date.now(),
  };

  return [...head, compactMsg, ...tail];
}

/** 上游报"上下文超限"的常见错误特征（OpenAI/Anthropic/vLLM/Ollama 等） */
export function isContextOverflowError(message: string): boolean {
  return /maximum context|context length|context_length|prompt is too long|too many tokens|token count exceeds|exceeds the (maximum )?context|max[_-]?tokens? (limit|exceeded)|input is too long/i.test(
    message
  );
}

/** 用户手动停止时 fetch/chatWithTools 抛出的中断错误 */
export function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

/** 从 settings 解析当前生效供应商的模型最大上下文（未配置时回退默认值） */
export function resolveMaxContext(settings: Settings): { maxContext: number; fromSettings: boolean } {
  const declared = Number(resolveActiveProvider(settings)?.maxContextTokens);
  const fromSettings = Number.isFinite(declared) && declared > 0;
  return { maxContext: fromSettings ? declared : DEFAULT_MAX_CONTEXT, fromSettings };
}

export { COMPACT_RATIO };
