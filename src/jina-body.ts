/**
 * Jina のヘッダー形式 (Title: / URL Source: ... の後に `Markdown Content:`) で、
 * 区切り以降が空白だけなら本文なしとみなす (#498)。ヘッダー行だけでは実本文を
 * 含まないため。ヘッダーのない応答や、区切り前に通常の文章がある応答は対象外。
 *
 * 本番 (src/fetch-article.ts) と比較スクリプト (scripts/compare-summary-models.ts)
 * で共有する (#503)。
 */
export function isJinaHeaderOnly(body: string): boolean {
  // 単独 CR も行境界にする。区切りの検出と行分割で改行の扱いを揃える (#790)。
  const md = body.replace(/\r\n?/g, '\n')
  const m = md.match(/^Markdown Content:[ \t]*$/m)
  if (!m || m.index === undefined) return false
  const head = md.slice(0, m.index)
  const headerLine = /^[A-Za-z][A-Za-z ]*:/
  const isHeader = head
    .split('\n')
    .every((l) => l.trim() === '' || headerLine.test(l))
  if (!isHeader) return false
  // `Status: ready` のような任意の「ラベル:」行だけではプレーン本文と区別できない
  // ため、Jina 固有のメタデータがある応答だけを対象にする (#627)。
  if (!/^(?:Title|URL Source):/m.test(head)) return false
  return md.slice(m.index + m[0].length).trim() === ''
}

/**
 * 要約・自動タグの本文長判定に使う本文を返す (#828)。`URL Source:` を持つラベル行だけの
 * メタデータ部と `Markdown Content:` 行、本文前の空行と末尾の空白を除く。
 * メタデータと判別できない応答はそのまま返す。
 *
 * 本番と比較スクリプトで共有する。
 */
export function jinaArticleBody(body: string): string {
  const md = body.replace(/\r\n?/g, '\n')
  const sep = md.match(/^Markdown Content:[ \t]*$/m)
  if (sep?.index === undefined) return body
  const head = md.slice(0, sep.index)
  const headerLine = /^[A-Za-z][A-Za-z ]*:/
  const isMetadata =
    head.split('\n').every((l) => l.trim() === '' || headerLine.test(l)) &&
    /^URL Source:/m.test(head)
  if (!isMetadata) return body
  return md
    .slice(sep.index + sep[0].length)
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()
}

/**
 * Jina Reader は対象ページが 2xx/3xx 以外でも自身は成功応答を返し、本文の前に
 * `Warning: Target URL returned error <code>` を付ける。エラーページを記事として
 * 保存しないため、その code を返す (#777)。本文中の同じ文字列には反応しないよう、
 * `URL Source:` を持つラベル行だけのメタデータ部に限って探す。
 *
 * 本番と比較スクリプトで共有する。
 */
export function findJinaTargetError(body: string): number | undefined {
  const md = body.replace(/\r\n?/g, '\n')
  const sep = md.match(/^Markdown Content:[ \t]*$/m)
  if (sep?.index === undefined) return undefined
  const head = md.slice(0, sep.index)
  const headerLine = /^[A-Za-z][A-Za-z ]*:/
  const isMetadata =
    head.split('\n').every((l) => l.trim() === '' || headerLine.test(l)) &&
    /^URL Source:/m.test(head)
  if (!isMetadata) return undefined
  const m = head.match(/^Warning: Target URL returned error (\d{3})\b/m)
  return m ? Number(m[1]) : undefined
}

/**
 * `https://r.jina.ai/<URL>` の連結では `#` 以降が r.jina.ai 向け URL のフラグメントに
 * なり送信されない (RFC 9110 7.1)。ハッシュルートはルートページが返るので使えない (#664)。
 * 本番と比較スクリプトで共有する (#689)。
 */
export function isHashRoute(url: string): boolean {
  const { hash } = new URL(url)
  return hash.startsWith('#/') || hash.startsWith('#!')
}

/**
 * Jina のタイトルを取り出す (#512)。`Markdown Content:` 区切りがあれば、その前の
 * メタデータ部だけを探す。ヘッダーに Title が無い応答で本文中の `Title:` 行を
 * 記事タイトルと取り違えないため。区切りが無い応答は先頭の段落だけを探す (#636)。
 * 空白は水平空白に限る。\s だと空の Title 行から次行まで取り込んでしまう (#280)。
 */
export function extractJinaTitle(body: string): string | undefined {
  // 単独 CR も行境界にする。LF / CRLF だけで分割すると段落の区切りを越える (#693)。
  const md = body.replace(/\r\n?/g, '\n')
  // 区切りは同じ行に値を持たない `Markdown Content:` 行だけ。かつ手前がラベル行のみの
  // メタデータ部であること。本文中の `Markdown Content: x` は区切りとみなさない (#639)。
  const sep = md.match(/^Markdown Content:[ \t]*(?:\r?\n|$)/m)
  const sepHead = sep?.index === undefined ? '' : md.slice(0, sep.index)
  const headerLine = /^[A-Za-z][A-Za-z ]*:/
  const isMetadata =
    sep?.index !== undefined &&
    sepHead
      .split(/\r?\n/)
      .every((l) => l.trim() === '' || headerLine.test(l)) &&
    // `Status: ready` のような汎用ラベル行だけの前置部は Jina のメタデータと
    // 区別できない。`URL Source:` がある応答だけをメタデータとみなし、
    // それ以外は先頭の段落だけを候補にする (#646)。
    /^URL Source:/m.test(sepHead)
  // 区切りが無い、またはメタデータと判別できないときは応答先頭の最初の段落 (空行まで) だけをヘッダー候補にする (#636)。
  const head = isMetadata
    ? sepHead
    : (md.replace(/^(?:[ \t]*\r?\n)+/, '').split(/\r?\n[ \t]*\r?\n/)[0] ?? '')
  const m = head.match(/^Title:[ \t]*([^\r\n]*)$/m)
  return m?.[1].trim() || undefined
}
