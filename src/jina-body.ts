/**
 * Jina のヘッダー形式 (Title: / URL Source: ... の後に `Markdown Content:`) で、
 * 区切り以降が空白だけなら本文なしとみなす (#498)。ヘッダー行だけでは実本文を
 * 含まないため。ヘッダーのない応答や、区切り前に通常の文章がある応答は対象外。
 *
 * 本番 (src/fetch-article.ts) と比較スクリプト (scripts/compare-summary-models.ts)
 * で共有する (#503)。
 */
export function isJinaHeaderOnly(md: string): boolean {
  const m = md.match(/^Markdown Content:[ \t]*(?:\r?\n|$)/m)
  if (!m || m.index === undefined) return false
  const head = md.slice(0, m.index)
  const headerLine = /^[A-Za-z][A-Za-z ]*:/
  const isHeader = head
    .split(/\r?\n/)
    .every((l) => l.trim() === '' || headerLine.test(l))
  if (!isHeader) return false
  return md.slice(m.index + m[0].length).trim() === ''
}
