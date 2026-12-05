// Windows / macOS / Obsidian で扱いにくい文字 + 制御文字 (NUL 等)
// biome-ignore lint/suspicious/noControlCharactersInRegex: NUL 等の制御文字をファイル名から除去するために意図的に含める
const INVALID_FILENAME_RE = /[\\/:*?"<>|[\]#^`\x00-\x1f\x7f]/g

// コードポイント単位で切り詰める。UTF-16 単位の slice だと絵文字のサロゲートペアが
// 分断され、不正な Unicode 文字列が R2 のキーに渡る (issue #251)。
export function truncateByCodePoints(s: string, max: number): string {
  if (s.length <= max) return s
  let end = 0
  let count = 0
  for (const ch of s) {
    if (count >= max) break
    end += ch.length
    count++
  }
  return s.slice(0, end)
}

// UTF-8 バイト数で切り詰める。コードポイントは分断しない (issue #264)。
export function truncateByUtf8Bytes(s: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  let end = 0
  let bytes = 0
  for (const ch of s) {
    const size = encoder.encode(ch).length
    if (bytes + size > maxBytes) break
    bytes += size
    end += ch.length
  }
  return s.slice(0, end)
}

export function sanitizeForFilename(name: string): string {
  return truncateByCodePoints(name, 200)
    .replace(INVALID_FILENAME_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
}

// ファイル名スラグの上限。コードポイント数 60 に加え、ファイルシステムの NAME_MAX (255 バイト)
// を超えないよう UTF-8 バイトでも制限する (issue #264)。ファイル名の他の部分は
// `YYYY-MM-DD_HHMMSS_` (18) + `_` + 8 文字の接尾辞 + 拡張子 (最大 5) で 32 バイト前後。
// 絵文字 (4 バイト) 60 個 = 240 バイトでも収まるよう、余裕を持って 200 バイトに抑える。
const SLUG_MAX_CODE_POINTS = 60
const SLUG_MAX_BYTES = 200

export function makeSlug(raw: string, fallback: string): string {
  const slug = truncateByUtf8Bytes(
    truncateByCodePoints(sanitizeForFilename(raw), SLUG_MAX_CODE_POINTS),
    SLUG_MAX_BYTES,
  )
    .trim()
    .replace(/[. ]+$/g, '')
  return slug || fallback
}

// YAML 二重引用符スカラー内で安全な制御文字エスケープ (\n \r \t は専用エスケープ、
// それ以外の C0 制御文字・DEL・C1 制御文字 (U+0080-U+009F, NEL の U+0085 含む) は \xNN。
// C1 はエスケープしないと PyYAML が解析エラーにする、または NEL のように YAML の
// 改行処理で空白に変質してしまう (issue #187)。
// U+FFFE / U+FFFF (BMP のノンキャラクタ) も YAML 1.1 の c-printable に含まれず、
// エスケープしないと PyYAML が ReaderError で解析失敗する (issue #193)。\uNNNN で退避する。
function yamlEscape(s: string): string {
  return `"${s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: YAML スカラー内で制御文字を安全にエスケープするために意図的に含める
    .replace(/[\x00-\x1f\x7f-\x9f￾￿]/g, (c) => {
      switch (c) {
        case '\n':
          return '\\n'
        case '\r':
          return '\\r'
        case '\t':
          return '\\t'
        default: {
          const code = c.charCodeAt(0)
          return code > 0xff
            ? `\\u${code.toString(16).padStart(4, '0')}`
            : `\\x${code.toString(16).padStart(2, '0')}`
        }
      }
    })}"`
}

export function renderNote(opts: {
  url?: string
  source?: string
  title?: string
  summary?: string
  note?: string
  selection?: string
  tags?: string[]
  body?: string
  createdIso: string
  fetchErr?: string
}): string {
  // ---- frontmatter ----
  const fm: string[] = ['---']
  fm.push(`created: ${opts.createdIso}`)
  fm.push(`updated: ${opts.createdIso}`)
  fm.push(`source: ${opts.source ?? 'web-clip'}`)
  if (opts.url) fm.push(`source_url: ${yamlEscape(opts.url)}`)
  if (opts.title) fm.push(`source_title: ${yamlEscape(opts.title)}`)
  // タグの正規化・重複排除・clipped 前置は呼び出し側 (mergeTags) の責務。
  // ここでは渡された値をそのまま描画する。
  const tags = opts.tags ?? []
  fm.push('tags:')
  for (const t of tags) fm.push(`  - ${yamlEscape(t)}`)
  if (opts.summary) {
    fm.push(`summary: ${yamlEscape(opts.summary.replace(/\s+/g, ' '))}`)
  }
  fm.push('---')

  // ---- body ----
  const parts: string[] = [fm.join('\n'), '']
  // 改行を含むと2行目以降が見出しの外に出るので見出しは1行にする。
  // source_title には yamlEscape で元の値を残す (issue #541)。
  if (opts.title) {
    // 空白区切り (または単独) の末尾 `#` 列は ATX 見出しの閉じ記号として
    // 表示から消えるので、先頭の 1 文字をエスケープする (issue #586)。
    const heading = opts.title
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .replace(/(^|[ \t])(#+)$/, '$1\\$2')
    parts.push(`# ${heading}`, '')
  }
  if (opts.url) parts.push(`<${opts.url}>`, '')

  if (opts.note) {
    parts.push('> [!note] メモ')
    parts.push(`> ${opts.note.replace(/\r\n|\r|\n/g, '\n> ')}`)
    parts.push('')
  }
  if (opts.summary) {
    parts.push('## 要約')
    parts.push(opts.summary)
    parts.push('')
  }
  if (opts.selection) {
    parts.push('## 抜粋')
    parts.push(`> ${opts.selection.replace(/\r\n|\r|\n/g, '\n> ')}`)
    parts.push('')
  }
  if (opts.body) {
    parts.push('## 本文')
    parts.push(opts.body)
    parts.push('')
  } else if (opts.fetchErr) {
    parts.push('## 本文')
    parts.push(
      `> 本文取得に失敗しました (${opts.fetchErr}). 後で手動で開いてください。`,
    )
    parts.push('')
  }

  return parts.join('\n')
}
