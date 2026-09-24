/** 思考型模型防呆：截断过长思考并在断点补全未闭合括号 */

// 思考内容保留上限（字符）：超过即截断，避免思考型模型把一整轮输出耗在推理上
export const REASONING_KEEP_CHARS = 8192;

// 思考过长时注入的纠偏提示（借用 user 身份发送，API 不允许新角色）
export const OVERTHINK_HINT =
  '上一轮你只输出了思考，没有正文也没有工具调用，且思考因过长已被截断。请勿过度思考：大幅精简推理过程，直接给出简洁正文或调用工具推进任务。';

/** 截断过长思考文本，并在断点按栈补全未闭合括号，保证截断后文本括号闭合 */
export function truncateReasoning(text: string, keep: number): string {
  if (text.length <= keep) return text;
  const cut = text.slice(0, keep);
  const openToClose: Record<string, string> = {
    '(': ')',
    '（': '）',
    '[': ']',
    '【': '】',
    '{': '}',
    '「': '」',
    '『': '』',
    '《': '》',
  };
  const closeToOpen: Record<string, string> = {};
  for (const [o, c] of Object.entries(openToClose)) closeToOpen[c] = o;
  const stack: string[] = [];
  for (const ch of cut) {
    if (openToClose[ch]) stack.push(openToClose[ch]);
    else if (closeToOpen[ch] && stack[stack.length - 1] === ch) stack.pop();
  }
  return cut.trimEnd() + ' …' + stack.reverse().join('');
}
