import type { Bindings } from './bindings'
import { MAX_AUTO_TAGS } from './prompts'
import { hostMatches } from './url'

export const MAX_AUTO_TAGS_TOTAL = 8

// 正規化後のタグ 1 件あたりの長さ上限。sanitizeForFilename のスラグ長 (60) に揃える。
// MAX_AUTO_TAGS_TOTAL と組み合わせても frontmatter に載る tags の総量は
// 高々 8 * 60 バイト程度に収まるため、別途タグ配列全体の合計サイズ上限は設けない (#180)。
const MAX_TAG_LENGTH = 60

// 正規化前の生入力の文字数上限。この上限を超える入力は、巨大な文字列に対して
// regex を繰り返し走らせるコストを避けるため、正規化を行わずに無効なタグとして
// 棄却する (#180)。
const MAX_TAG_INPUT_LENGTH = 1000

// ホスト名サフィックス → 固定タグの既定 allowlist。LLM 不要で確実に付与する。
// AUTO_TAGS_ALLOWLIST env で追記可能 (resolveHostTagRules 参照)。
const DEFAULT_HOST_TAG_RULES: ReadonlyArray<[string, string]> = [
  ['zenn.dev', 'zenn'],
  ['qiita.com', 'qiita'],
  ['note.com', 'note'],
  ['hatenablog.com', 'hatena'],
  ['hatena.ne.jp', 'hatena'],
  ['x.com', 'x'],
  ['github.com', 'github'],
  ['youtube.com', 'youtube'],
  ['youtu.be', 'youtube'],
  ['speakerdeck.com', 'slides'],
]

// Obsidian / Dataview のタグで扱いにくい文字を除去し、空白はハイフン化して正規化する。
// 戻り値が空文字なら呼び出し側で捨てる。
export function normalizeTag(input: string): string {
  if (input.length > MAX_TAG_INPUT_LENGTH) return ''
  // 文字種の絞り込み前に NFKC へ統一する。NFD 入力を合成形と同じタグにし (#478)、
  // 全角英数字・半角カナも通常の表記に揃える (#676)。
  const collapsed = input
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    // 異体字セレクタと囲み記号は結合文字 (\p{M}) だが、残すと不可視の差分になる。
    .replace(/[\p{Me}\p{Variation_Selector}]/gu, '')
    // 文字・数字は言語を問わず残し、記号・絵文字は付随する結合文字ごと落とす (#676)。
    // / は Obsidian のネストタグの区切りなので残す (#755)。
    .replace(/[^\p{L}\p{M}\p{N}・_/-]\p{M}*/gu, '')
    // 除去で隣り合った基底文字と結合文字を合成し直す。
    .normalize('NFC')
    // 基底文字の無い結合文字は捨てる。
    .replace(/(?<![\p{L}\p{M}\p{N}])\p{M}+/gu, '')
    .replace(/-{2,}/g, '-')
  // 階層ごとに先頭/末尾の - と _ を除去し、空の階層は詰める。これで連続する /
  // と先頭/末尾の / も消える。
  const trimmed = collapsed
    .split('/')
    .map(trimSeparators)
    .filter(Boolean)
    .join('/')
  if (trimmed.length <= MAX_TAG_LENGTH) return dropNumericOnly(trimmed)
  // 長さ上限で切り詰めた末尾に - / _ や区切りの / が残る場合は、それも取り除く。
  let cut = MAX_TAG_LENGTH
  // サロゲートペア (𠮷 等) の途中では切らない (#676)。
  if ((trimmed.codePointAt(cut - 1) ?? 0) > 0xffff) cut--
  while (cut > 0 && '-_/'.includes(trimmed.charAt(cut - 1))) {
    cut--
  }
  return dropNumericOnly(trimmed.slice(0, cut))
}

// Obsidian のタグは数字以外の文字を 1 つ以上含む必要がある (#756)。
// https://help.obsidian.md/tags
function dropNumericOnly(tag: string): string {
  return /^\p{N}+$/u.test(tag) ? '' : tag
}

// 先頭/末尾の - と _ を除去する。正規表現の末尾アンカー繰り返し (ReDoS) を避けるため
// 文字単位でトリムする。
function trimSeparators(s: string): string {
  let start = 0
  let end = s.length
  while (start < end && (s[start] === '-' || s[start] === '_')) start++
  while (end > start && (s[end - 1] === '-' || s[end - 1] === '_')) end--
  return s.slice(start, end)
}

// 複数ソースのタグを正規化 → 重複排除 → 上限で打ち切る。
export function mergeTags(raw: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of raw) {
    const n = normalizeTag(t)
    if (!n || seen.has(n)) continue
    seen.add(n)
    out.push(n)
    if (out.length >= MAX_AUTO_TAGS_TOTAL) break
  }
  return out
}

// 国際化ドメインを URL 側 (new URL().hostname) と同じ ASCII 表記に揃える (#615)。
// ASCII のみの設定値は従来どおり小文字化だけにする。URL の区切り文字を含む値は、
// 手前のホスト部分だけが残って照合範囲が広がるため変換しない。
function toAsciiHost(host: string): string {
  if (!/[^\p{ASCII}]/u.test(host) || /[/\\?#@%]/.test(host)) return host
  try {
    return new URL(`http://${host}`).hostname
  } catch {
    return host
  }
}

// ASCII 化後のホスト名。ドット区切りのラベル列と末尾ドット 1 個だけを許す。
const HOSTNAME_RE = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?$/

// AUTO_TAGS_ALLOWLIST ('zenn.dev:zenn,github.com:github' 形式) をパースし、
// 既定ルールにマージした [suffix, tag] 一覧を返す。
// 同一 suffix+tag の重複は除去。不正なエントリ (コロン欠落等) は無視し、
// まとめて 1 回 console.warn する (#672)。
export function resolveHostTagRules(
  allowlist: string | undefined,
): ReadonlyArray<[string, string]> {
  if (!allowlist) return DEFAULT_HOST_TAG_RULES
  const rules: Array<[string, string]> = [...DEFAULT_HOST_TAG_RULES]
  const seen = new Set(rules.map(([s, t]) => `${s}\t${t}`))
  const invalid: string[] = []
  for (const entry of allowlist.split(',')) {
    // 末尾カンマや空白だけの要素は書式ミスではない。
    if (!entry.trim()) continue
    const idx = entry.indexOf(':')
    const host = toAsciiHost(entry.slice(0, idx).trim().toLowerCase())
    const rawTag = entry.slice(idx + 1)
    const tag = normalizeTag(rawTag)
    // normalizeTag は記号を落とすため、区切りの誤りは正規化前に弾く。
    if (idx < 0 || !HOSTNAME_RE.test(host) || /[:;：；]/.test(rawTag) || !tag) {
      invalid.push(entry)
      continue
    }
    const key = `${host}\t${tag}`
    if (seen.has(key)) continue
    seen.add(key)
    rules.push([host, tag])
  }
  if (invalid.length > 0) {
    console.warn(
      `AUTO_TAGS_ALLOWLIST has invalid entries (${JSON.stringify(invalid)}); ignoring them (expected host:tag,...)`,
    )
  }
  return rules
}

// ホスト名 allowlist 照合。サブドメインも後方一致で拾う (例: foo.hatenablog.com)。
export function hostTagsFor(url: string, env?: Bindings): string[] {
  // www. を削らない生のホスト名で照合する。削ると AUTO_TAGS_ALLOWLIST に
  // www. 付きで書いた設定ホストそのものが一致しない (#497)。既定ルールは
  // www.zenn.dev のようなサブドメインにもドット境界の後方一致で当たる。
  let h: string
  try {
    h = new URL(url).hostname.toLowerCase()
  } catch {
    return []
  }
  if (!h) return []
  const rules = resolveHostTagRules(env?.AUTO_TAGS_ALLOWLIST)
  const tags: string[] = []
  for (const [suffix, tag] of rules) {
    if (hostMatches(h, suffix)) tags.push(tag)
  }
  return tags
}

// normalizeTag 後に1件でも空文字でないタグが残るか判定する。
// LLM 応答が空文字・記号のみ等で実質タグ無しになったケースを検知するために使う。
export function hasValidTag(tags: string[]): boolean {
  return tags.some((t) => normalizeTag(t) !== '')
}

// LLM 応答の装飾。残すと '1-ai' や 'タグ-ai' が有効タグになる (#842)。
// 番号は直後の空白を必須にして、'3.5版' のような値を変えない。
const RESPONSE_LABEL_RE = /^\s*(?:タグ|tags)\s*[:：]/i
const LIST_NUMBER_RE = /^\s*\d+[.)]\s+/

export function parseTagList(s: string): string[] {
  // 正規化・無効値除去・重複排除を先に行い、そのあと出現順で上限まで採用する。
  // 先に切り詰めると、先頭の無効候補や重複が枠を消費して有効なタグが落ちる (#507)。
  const seen = new Set<string>()
  const out: string[] = []
  // 返すのは trim 済みの元文字列 (最終的な正規化は mergeTags が行う)。
  // 改行は CR / LF / CRLF のいずれも区切りとする (#553)。CRLF で生じる空要素は下で捨てる。
  for (const item of s.replace(RESPONSE_LABEL_RE, '').split(/[,，\r\n、]/)) {
    const raw = item.replace(LIST_NUMBER_RE, '')
    const n = normalizeTag(raw)
    if (!n || seen.has(n)) continue
    seen.add(n)
    out.push(raw.trim())
    if (out.length >= MAX_AUTO_TAGS) break
  }
  return out
}

// ENABLE_AUTO_TAGS (新) が設定されていればその値だけで判定し、
// 未設定のときに限り ENABLE_AUTO_TAG (旧・後方互換) を参照する (#540)。
export function autoTagsEnabled(env: Bindings): boolean {
  return isTrueVar(env.ENABLE_AUTO_TAGS ?? env.ENABLE_AUTO_TAG)
}

// 真偽値 vars は前後空白と大文字小文字を無視して 'true' のみ真とする (#449)。
// 'TRUE' / ' true ' が黙って無効扱いになるのを防ぐ。'1' 等は従来どおり偽。
export function isTrueVar(v: string | undefined): boolean {
  return v?.trim().toLowerCase() === 'true'
}
