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
  // `Status: ready` のような任意の「ラベル:」行だけではプレーン本文と区別できない
  // ため、Jina 固有のメタデータがある応答だけを対象にする (#627)。
  if (!/^(?:Title|URL Source):/m.test(head)) return false
  return md.slice(m.index + m[0].length).trim() === ''
}

/**
 * Jina のタイトルを取り出す (#512)。`Markdown Content:` 区切りがあれば、その前の
 * メタデータ部だけを探す。ヘッダーに Title が無い応答で本文中の `Title:` 行を
 * 記事タイトルと取り違えないため。区切りが無い応答は先頭の段落だけを探す (#636)。
 * 空白は水平空白に限る。\s だと空の Title 行から次行まで取り込んでしまう (#280)。
 */
export function extractJinaTitle(md: string): string | undefined {
  const sep = md.match(/^Markdown Content:/m)
  // 区切りが無いときは応答先頭の最初の段落 (空行まで) だけをヘッダー候補にする (#636)。
  const head =
    sep?.index === undefined
      ? (md.replace(/^(?:[ \t]*\r?\n)+/, '').split(/\r?\n[ \t]*\r?\n/)[0] ?? '')
      : md.slice(0, sep.index)
  const m = head.match(/^Title:[ \t]*([^\r\n]*)$/m)
  return m?.[1].trim() || undefined
}
