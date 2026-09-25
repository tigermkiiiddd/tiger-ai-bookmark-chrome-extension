/** ReAct 主循环：LLM 调用 ↔ 工具执行 ↔ 历史追加，含压缩触发与停止管理 */
import { aiBridge, type ChatMessage } from '../../core/ai';
import { executeOrganizerTool } from './toolExecutor';
import { ALL_ORGANIZER_TOOLS, ORGANIZER_SYSTEM_PROMPT, capResult, CAP_HINTS, LIBRARY_WRITE_TOOLS } from './toolSchemas';
import { buildLibraryStats } from './libraryStats';
import { compactHistory, isContextOverflowError, isAbortError, resolveMaxContext, COMPACT_RATIO } from './compaction';
import { REASONING_KEEP_CHARS, OVERTHINK_HINT, truncateReasoning } from './reasoning';
import { MAX_ITERATIONS } from './constants';
import type { AgentMessage, OrganizerAction, OrganizerSession } from '../../types/organizer';

// 当前循环的中止控制器（模块级，非持久化；stopOrganizerProcessing 通过它中断循环）
let activeOrganizerAbort: AbortController | null = null;

/** 手动停止当前进行中的整理循环（无进行中循环时为空操作） */
export function abortActiveOrganizerLoop(): void {
  activeOrganizerAbort?.abort();
}

type SessionPatcher = (patch: Partial<OrganizerSession>) => void;

export async function runOrganizerLoop(
  initialMessages: AgentMessage[],
  storeGet: () => any,
  storeSet: (partial: any) => void,
  patchSession: SessionPatcher,
  getActionLog: () => OrganizerAction[],
  onAction: ((action: OrganizerAction) => void) | undefined,
  systemStats: string,
  opts?: { signal?: AbortSignal; sessionID?: string }
): Promise<void> {
  const abort = new AbortController();
  activeOrganizerAbort = abort;
  const signal = abort.signal;
  try {
    await driveLoop(initialMessages, storeGet, storeSet, patchSession, getActionLog, onAction, systemStats, signal, opts?.sessionID);
  } finally {
    activeOrganizerAbort = null;
  }
}

async function driveLoop(
  initialMessages: AgentMessage[],
  storeGet: () => any,
  storeSet: (partial: any) => void,
  patchSession: SessionPatcher,
  getActionLog: () => OrganizerAction[],
  onAction: ((action: OrganizerAction) => void) | undefined,
  systemStats: string,
  signal: AbortSignal,
  sessionID?: string
): Promise<void> {
  const settings = storeGet().settings;
  await aiBridge.ensureReady(settings);
  const { maxContext, fromSettings } = resolveMaxContext(settings);

  // system = 静态提示词 + 会话开始时固化的统计快照（会话周期内逐字节不变，前缀缓存可命中）；
  // 库的最新变化不回改 system/历史，由写工具的返回尾部追加实时统计传达——历史 append-only
  const systemPrompt = systemStats
    ? `${ORGANIZER_SYSTEM_PROMPT}\n\n【当前库统计（会话开始时快照，之后的最新变化以工具返回为准）】${systemStats}`
    : ORGANIZER_SYSTEM_PROMPT;
  const toChatMessages = (msgs: AgentMessage[]): ChatMessage[] => [
    { role: 'system', content: systemPrompt },
    ...msgs.flatMap((m): ChatMessage | ChatMessage[] => {
      if (m.role === 'tool') {
        if (m.toolResults && m.toolResults.length > 0) {
          return m.toolResults.map(
            (r): ChatMessage => ({ role: 'tool', content: r.result, tool_call_id: r.toolCallId, name: r.name })
          );
        }
        return [{ role: 'tool', content: m.content, tool_call_id: '', name: '' }];
      }
      if (m.role === 'assistant') {
        const cm: ChatMessage = { role: 'assistant', content: m.content };
        if (m.toolCalls) cm.tool_calls = m.toolCalls;
        if (m.reasoningContent) cm.reasoning_content = m.reasoningContent;
        return [cm];
      }
      return [{ role: m.role, content: m.content }];
    }),
  ];

  let currentMessages = initialMessages;
  let chatMessages = toChatMessages(currentMessages);
  let lastPromptTokens: number | undefined;

  const applyCompaction = (compacted: AgentMessage[]) => {
    currentMessages = compacted;
    chatMessages = toChatMessages(compacted);
    patchSession({ messages: compacted, compactedAt: Date.now() });
    // 以压缩后新调用的 usage 为准，避免旧的高值导致下一轮立即再压
    lastPromptTokens = undefined;
  };

  type ChatResponse = Awaited<ReturnType<typeof aiBridge.chatWithTools>>;

  // ─── 流式 UI 更新：本轮调用的思考/正文增量实时写入一条临时 assistant 占位消息 ───
  // onDelta 触发频率很高，直接 patch store 会造成渲染风暴，按 80ms 节流；
  // 调用结束后占位被移除，由最终 assistant 消息（不带 streaming 标志）替代
  let streamMsgId: string | null = null;
  let streamReasoning = '';
  let streamContent = '';
  let lastStreamPatch = 0;

  const removeStreamPlaceholder = () => {
    if (!streamMsgId) return;
    const id = streamMsgId;
    streamMsgId = null;
    currentMessages = currentMessages.filter(m => m.id !== id);
    patchSession({ messages: currentMessages });
  };

  const onDelta = (delta: { reasoning?: string; content?: string }) => {
    if (delta.reasoning) streamReasoning += delta.reasoning;
    if (delta.content) streamContent += delta.content;
    const now = Date.now();
    if (!streamMsgId) {
      streamMsgId = `streaming_${now}`;
      currentMessages = [
        ...currentMessages,
        { id: streamMsgId, role: 'assistant', content: '', streaming: true, timestamp: now },
      ];
      lastStreamPatch = now;
      patchSession({ messages: currentMessages });
      return;
    }
    if (now - lastStreamPatch >= 80) {
      lastStreamPatch = now;
      const id = streamMsgId;
      currentMessages = currentMessages.map(m =>
        m.id === id
          ? { ...m, reasoningContent: streamReasoning || undefined, content: streamContent }
          : m
      );
      patchSession({ messages: currentMessages });
    }
  };

  const doChatCall = async (): Promise<ChatResponse> => {
    streamMsgId = null;
    streamReasoning = '';
    streamContent = '';
    try {
      return await aiBridge.chatWithTools(settings, chatMessages, ALL_ORGANIZER_TOOLS, { signal, sessionID, onDelta });
    } catch (err) {
      if (isAbortError(err)) throw err; // 用户停止：直接上抛，不走压缩重试
      const msg = err instanceof Error ? err.message : String(err);
      if (!isContextOverflowError(msg)) throw err;
      // 上游报上下文超限（常见于未配置/低估模型上限）：强制压缩后重试一次
      console.warn('[Organizer] 上游报上下文超限，强制压缩历史后重试');
      const compacted = await compactHistory(currentMessages, getActionLog(), settings, signal, sessionID);
      if (compacted === currentMessages) throw err; // 没有可压缩的中段，原样抛出
      applyCompaction(compacted);
      return aiBridge.chatWithTools(settings, chatMessages, ALL_ORGANIZER_TOOLS, { signal, sessionID, onDelta });
    }
  };

  let iterations = 0;
  let stopReason: 'completed' | 'max_iterations' | 'aborted' = 'completed';
  let finalContent = '';

  try {
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      iterations = i + 1;
      if (signal.aborted) { stopReason = 'aborted'; break; } // 用户停止

      // Compact：基于上游返回的真实 usage.prompt_tokens，达到模型最大上下文 80% 时压缩
      if (i > 0 && typeof lastPromptTokens === 'number' && lastPromptTokens >= maxContext * COMPACT_RATIO) {
        console.info(`[Organizer] 第 ${i + 1} 轮前触发上下文压缩（prompt ${lastPromptTokens} / max ${maxContext}）`);
        const compacted = await compactHistory(currentMessages, getActionLog(), settings, signal, sessionID);
        if (compacted !== currentMessages) applyCompaction(compacted);
      }

      let response: ChatResponse;
      try {
        response = await doChatCall();
      } catch (err) {
        removeStreamPlaceholder();
        if (isAbortError(err)) { stopReason = 'aborted'; break; } // 停止请求发生在 LLM 调用中：安静退出
        throw err;
      }
      // 占位消息使命结束：移除后由本轮最终 assistant 消息（含完整正文/思考/工具调用）替代
      removeStreamPlaceholder();
      if (signal.aborted) { stopReason = 'aborted'; break; } // LLM 调用期间被停止：丢弃本轮响应

      if (typeof response.usage?.prompt_tokens === 'number') {
        lastPromptTokens = response.usage.prompt_tokens;
        patchSession({ usage: { promptTokens: lastPromptTokens, maxContext, fromSettings } });
      }

      const rawContent = response.content || '';
      const emptyReply = rawContent.trim() === '' && response.toolCalls.length === 0;
      // 思考过长：模型把一整轮输出耗在推理上导致正文为空。截断思考（断点补全括号）、
      // 借用 user 身份注入纠偏提示（API 不接受新角色），然后继续循环而不是停止；
      // 连思考都没有的纯空响应仍视为异常，保留占位并结束循环
      if (emptyReply && response.reasoningContent) {
        const truncated = truncateReasoning(response.reasoningContent, REASONING_KEEP_CHARS);
        console.warn(
          `[Organizer] 第 ${i + 1} 轮仅输出思考且过长（${response.reasoningContent.length} 字符），已截断并注入纠偏提示，循环继续`
        );
        const note = '（本轮仅输出思考且过长，思考内容已截断，循环继续）';
        const hintContent = `【系统提示】${OVERTHINK_HINT}`;
        currentMessages = [
          ...currentMessages,
          {
            id: `assistant_${Date.now()}_${i}`,
            role: 'assistant',
            content: note,
            reasoningContent: truncated,
            timestamp: Date.now(),
          },
          {
            id: `hint_${Date.now()}_${i}`,
            role: 'user',
            content: hintContent,
            timestamp: Date.now(),
          },
        ];
        patchSession({ messages: currentMessages });
        chatMessages.push(
          { role: 'assistant', content: note, reasoning_content: truncated },
          { role: 'user', content: hintContent }
        );
        continue;
      }
      // 正文为空且无思考、无工具调用：真异常，循环结束并给可见占位说明原因
      const assistantMsg: AgentMessage = {
        id: `assistant_${Date.now()}_${i}`,
        role: 'assistant',
        content: emptyReply ? '（模型本轮未返回正文，循环结束。可回复"继续"重试。）' : rawContent,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
        reasoningContent: response.reasoningContent,
        timestamp: Date.now(),
      };
      currentMessages = [...currentMessages, assistantMsg];
      patchSession({ messages: currentMessages });

      if (response.toolCalls.length === 0) {
        finalContent = rawContent;
        break;
      }

      const toolResults: { toolCallId: string; name: string; result: string }[] = [];
      for (const tc of response.toolCalls) {
        if (signal.aborted) {
          // 停止后不再执行剩余工具，但补占位结果，保证 assistant(tool_calls) 与 tool 消息配对完整
          toolResults.push({ toolCallId: tc.id, name: tc.function.name, result: '（用户已停止，此调用未执行）' });
          continue;
        }
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments);
        } catch {
          /* 参数解析失败 → 空参数，执行器会给出明确提示 */
        }
        let raw: string;
        try {
          raw = await executeOrganizerTool(tc.function.name, parsedArgs, storeGet, onAction, storeSet, signal);
        } catch (toolErr) {
          // 单个工具异常不终止整个循环：错误作为工具结果返回，由模型向用户说明或自行调整
          console.error(`[Organizer] 工具 ${tc.function.name} 执行失败:`, toolErr);
          raw = `[工具执行失败] ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
        }
        // 写操作后在返回尾部带上最新库统计（模型据此感知环境变化；system 与历史保持不变）
        let resultText = capResult(raw, CAP_HINTS[tc.function.name]);
        if (LIBRARY_WRITE_TOOLS.has(tc.function.name)) {
          resultText += `\n[当前库统计] ${buildLibraryStats(storeGet)}`;
        }
        toolResults.push({ toolCallId: tc.id, name: tc.function.name, result: resultText });
      }

      const toolMsg: AgentMessage = {
        id: `tool_${Date.now()}_${i}`,
        role: 'tool',
        content: toolResults.map((r) => `[${r.name}] ${r.result}`).join('\n\n'),
        toolResults,
        timestamp: Date.now(),
      };
      currentMessages = [...currentMessages, toolMsg];
      patchSession({ messages: currentMessages });

      const nextAssistant: ChatMessage = { role: 'assistant', content: response.content || '', tool_calls: response.toolCalls };
      if (response.reasoningContent) nextAssistant.reasoning_content = response.reasoningContent;
      chatMessages.push(
        nextAssistant,
        ...toolResults.map((r): ChatMessage => ({ role: 'tool', content: r.result, tool_call_id: r.toolCallId, name: r.name }))
      );

      if (signal.aborted) { stopReason = 'aborted'; break; } // 用户停止：结束本轮循环
    }
    if (stopReason === 'completed' && iterations >= MAX_ITERATIONS) stopReason = 'max_iterations';
  } catch (err) {
    if (!isAbortError(err)) {
      console.error(`[Organizer] 第 ${iterations} 轮循环异常终止:`, err);
      throw err; // 上抛 → organizerError 在面板展示
    }
    stopReason = 'aborted'; // 停止发生在压缩/LLM 调用中：安静退出
  }

  // ─── 结束原因日志（扩展页 Console 过滤 "Organizer" 即可定位每轮停止原因） ───
  if (stopReason === 'completed') {
    const trimmed = finalContent.trim();
    const preview = trimmed.replace(/\s+/g, ' ').slice(0, 100);
    console.info(
      `[Organizer] 循环正常结束：模型未再调用工具，共 ${iterations} 轮。` +
        (preview ? `最终回复: "${preview}${trimmed.length > 100 ? '…' : ''}"` : '最终回复为空（见消息区占位说明）')
    );
  } else if (stopReason === 'max_iterations') {
    console.warn(`[Organizer] 达到单次循环上限 ${MAX_ITERATIONS} 轮，自动停止`);
  } else {
    console.info(`[Organizer] 循环被手动停止，已执行 ${iterations} 轮`);
  }

  // 达到轮数上限此前完全静默，这里补一条可见记录
  if (stopReason === 'max_iterations') {
    currentMessages = [
      ...currentMessages,
      {
        id: `maxiter_${Date.now()}`,
        role: 'assistant',
        content: `（已连续执行 ${MAX_ITERATIONS} 轮，达到单次循环上限，自动停止。发送"继续"可接着处理剩余部分。）`,
        timestamp: Date.now(),
      },
    ];
    patchSession({ messages: currentMessages });
  }

  // 停止后留一条可见记录（纯文本 assistant 消息，不携带 tool_calls，序列仍合法）
  if (signal.aborted) {
    const stopMsg: AgentMessage = {
      id: `stopped_${Date.now()}`,
      role: 'assistant',
      content: '（已手动停止本轮循环）',
      timestamp: Date.now(),
    };
    currentMessages = [...currentMessages, stopMsg];
    patchSession({ messages: currentMessages });
  }
}
