/**
 * 把搜索输入拆成关键字列表（chip）：按空白（含全角空格）和 `|`（含全角｜）分隔，
 * 保留原始大小写。每个关键字独立参与筛选，组合方式由 searchMatch（all/any）决定。
 */
export function splitSearchTerms(input: string): string[] {
  return input
    .split(/[\s\u3000|｜]+/)
    .map(term => term.trim())
    .filter(Boolean);
}
