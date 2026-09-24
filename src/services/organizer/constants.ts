/** 智能整理 agent 共享常量 */

export const MAX_RESULT_CHARS = 4000; // 单个工具结果上限（滑动窗口契约）
export const MAX_BATCH = 50; // 写操作批量上限
export const MAX_DELETE_BATCH = 20; // delete_bookmarks 批量上限
export const MAX_ITERATIONS = 99;
export const COMPACT_RATIO = 0.8; // prompt_tokens ≥ 模型最大上下文 × 80% 时压缩
// 未配置模型上限时的回退值：取大不取小（宁可少压也不早压）；真实超限由上游报错触发强制压缩兜底
export const DEFAULT_MAX_CONTEXT = 131072;
export const COMPACT_RETRY = 3;
