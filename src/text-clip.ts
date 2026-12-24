// テキスト/Markdown クリップ (ADR 0011) の本文生成 + R2 書き込み。
// URL が無いため要約・自動タグ・ホストタグ・URL 重複検知の対象外。

import { HTTPException } from 'hono/http-exception'
import type { Bindings } from './bindings'
import { hasBodyText, selectBodyText, type TextClipBody } from './clip-input'
import { makeSlug, renderNote, truncateByCodePoints } from './note'
import { mergeTags } from './tags'
import { jstIso, jstStamp } from './time'
import { resolveFolder, resolveVaultPrefix } from './vault-path'

export type TextClipResult = {
  path: string
  bytes: number
  tags: string[]
}

// 画像クリップの MAX_IMAGE_BYTES (src/attachment.ts) に相当するサイズ上限 (#176)。
export const DEFAULT_MAX_TEXT_CLIP_BYTES = 1 * 1024 * 1024 // 1 MiB

// 本文や note から補完するタイトルの上限 (コードポイント数, #763)。
const AUTO_TITLE_MAX_CODE_POINTS = 100

export function resolveMaxTextClipBytes(raw: string | undefined): number {
  const n = raw ? Number(raw) : Number.NaN
  if (Number.isFinite(n) && n > 0) return n
  if (raw) {
    console.warn(
      `MAX_TEXT_CLIP_BYTES is invalid (${JSON.stringify(raw)}); falling back to default ${DEFAULT_MAX_TEXT_CLIP_BYTES}`,
    )
  }
  return DEFAULT_MAX_TEXT_CLIP_BYTES
}

// title/note/selection はクライアント制御可能な任意長の文字列で、本文と同じく
// renderNote() 経由でそのまま R2 に書き込まれる (#178)。本文と同じ上限を
// 個別に適用し、超過時は 413 で明示的に弾く。
export function assertFieldWithinLimit(
  value: string | undefined,
  maxBytes: number,
  fieldName: string,
): void {
  if (
    value !== undefined &&
    new TextEncoder().encode(value).length > maxBytes
  ) {
    throw new HTTPException(413, { message: `${fieldName} too large` })
  }
}

// tags 配列 (JSON 経路: URL クリップ・テキストクリップ) は要素単体の長さ上限
// (#180/#181) しか無く、配列全体のサイズには上限が無かった (#183)。画像クリップの
// tagsField (multipart のカンマ区切り文字列) は assertFieldWithinLimit で保護済み
// なので、JSON 経路も要素の合計バイト数で同じ上限を適用して揃える。
//
// バイト数の合計だけでは空文字列を大量に並べた配列が 0 バイトで通過するため、
// 要素数にも上限を設ける (#237)。
export const MAX_TAGS_COUNT = 100

export function assertTagsWithinLimit(
  tags: string[] | undefined,
  maxBytes: number,
): void {
  if (!tags || tags.length === 0) return
  if (tags.length > MAX_TAGS_COUNT) {
    throw new HTTPException(413, { message: 'too many tags' })
  }
  const totalBytes = tags.reduce(
    (sum, tag) => sum + new TextEncoder().encode(tag).length,
    0,
  )
  if (totalBytes > maxBytes) {
    throw new HTTPException(413, { message: 'tags too large' })
  }
}

export async function saveTextClip(
  env: Bindings,
  payload: TextClipBody,
): Promise<TextClipResult> {
  const bodyText = selectBodyText(payload)

  const maxBytes = resolveMaxTextClipBytes(env.MAX_TEXT_CLIP_BYTES)
  if (new TextEncoder().encode(bodyText).length > maxBytes) {
    throw new HTTPException(413, { message: 'text clip too large' })
  }
  assertFieldWithinLimit(payload.title, maxBytes, 'title')
  assertFieldWithinLimit(payload.note, maxBytes, 'note')
  assertTagsWithinLimit(payload.tags, maxBytes)

  const folder = resolveFolder(env.INBOX_FOLDER, 'Inbox')
  const prefix = resolveVaultPrefix(env.VAULT_PREFIX)

  const manualTags = payload.tags ?? []
  const tags = mergeTags(['clipped', ...manualTags])

  const now = new Date()
  const stamp = jstStamp(now)
  // 明示 title → 本文の最初の非空行 (見出し記号は除去) → note の順で有効タイトルを決め、
  // ファイル名 (slug) と保存ノートの source_title / 見出しの両方に同じ値を使う (#268)。
  // note は複数行になりうるので、全文ではなく最初の非空行だけをタイトルにする (#516)。
  // note 全文は renderNote の callout に残る。
  // ATX 見出しのときだけ、開き記号と空白で区切られた閉じ記号を除く (#564)。
  // 後読みで `#` 列の開始位置を限定し、長い行でも線形時間に保つ。
  const firstLineOf = (s: string | undefined): string | undefined => {
    // 中身の無い ATX 見出し (`#`, `# ###`) はタイトルにせず次の行を使う (#603)。
    const isMarkdown = hasBodyText(payload.markdown)
    const emptyHeading = /^﻿? {0,3}#{1,6}(?:[ \t]+#+)?[ \t]*$/
    // 記号だけの区切り線とコードフェンスの開始・終了行もタイトルにしない (#657)。
    const thematicBreak = /^﻿? {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
    const codeFence = /^﻿? {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/
    let openFence: string | undefined
    let lines = s?.split(/\r\n|\r|\n/) ?? []
    // 先頭の frontmatter は、閉じの --- がある場合だけ走査対象から外す (#657)。
    // 区切り線で囲んだだけの本文と区別するため、空行と `#` 行を除く最初の行が
    // YAML のキー (`key:`) のときだけ frontmatter とみなす (#682)。
    // 本文は原文のまま保存する (ADR 0011)。
    const delimiter = /^﻿?---[ \t]*$/
    if (isMarkdown && delimiter.test(lines[0] ?? '')) {
      const end = lines.findIndex((l, i) => i > 0 && delimiter.test(l))
      const firstEntry = lines.slice(1, end).find((l) => !/^\s*(#|$)/.test(l))
      // YAML は最上位のマッピングも半角スペースで字下げできる (#688)。タブは不可。
      // 字下げした引用行やリスト行 (番号付きを含む) はキーとみなさない。
      const mappingKey =
        /^ *(?![ \t>]|(?:[-*+]|\d{1,9}[.)])[ \t]).*?:(?:[ \t]|$)/
      if (end > 0 && mappingKey.test(firstEntry ?? '')) {
        lines = lines.slice(end + 1)
      }
    }
    // 閉じ記号の除去と trim で空になる見出しも飛ばして次の候補を探す (#642)。
    for (const rawLine of lines) {
      if (rawLine.trim().length === 0) continue
      const line = rawLine.trim()
      if (isMarkdown) {
        if (thematicBreak.test(rawLine)) continue
        const [, marker, info] = rawLine.match(codeFence) ?? []
        if (openFence) {
          // 閉じフェンスは開始と同じ記号で同じ長さ以上、情報文字列なし。
          if (marker?.startsWith(openFence) && !info?.trim()) {
            openFence = undefined
            continue
          }
          // コードブロック内の `#` は見出しではないので記号を保持する。
          return line
        }
        if (marker) {
          openFence = marker
          continue
        }
        if (emptyHeading.test(rawLine)) continue
      }
      // ATX 見出しの前に置けるのは半角スペース3個まで。4個以上やタブはコード行なので
      // 記号を保持する (CommonMark 4.2, #567)。先頭の BOM はインデントに数えない。
      // text はプレーンテキストなので、markdown を採用したときだけ見出しとみなす (#591)。
      const isHeading = isMarkdown && /^﻿? {0,3}#{1,6}[ \t]/.test(rawLine)
      // 区切りは半角スペースかタブだけ。NBSP などが続く行は通常の段落 (#573)。
      const opening = line.match(/^#{1,6}[ \t]+/)
      if (!isHeading || !opening) return line
      // 閉じ記号の後ろに置けるのは半角スペースとタブだけなので、行末の空白を
      // 残した状態で判定する。NBSP などが続くハッシュ列は見出し本文 (#577)。
      // 開き記号の直後に残る NBSP などは見出し本文なので、閉じ記号の判定を
      // 終えてから空白を整える (#609)。
      const text = rawLine
        .trimStart()
        .slice(opening[0].length)
        .replace(/(?<![^ \t])#+(?=[ \t]*$)/, '')
        .trim()
      if (text) return text
    }
    return undefined
  }
  const autoTitle =
    firstLineOf(bodyText) ||
    payload.note
      ?.split(/\r\n|\r|\n/)
      .find((l) => l.trim().length > 0)
      ?.trim()
  // 自動補完したタイトルは改行の無い長文だと本文全体になるので切り詰める (#763)。
  // 明示 title と保存する本文は変えない。
  const title =
    payload.title?.trim() ||
    (autoTitle &&
      truncateByCodePoints(autoTitle, AUTO_TITLE_MAX_CODE_POINTS).trim()) ||
    undefined
  const slug = makeSlug(title ?? 'note', 'note')
  const uniq = crypto.randomUUID().slice(0, 8)
  const filename = `${stamp}_${slug}_${uniq}.md`
  const key = `${prefix}${folder}/${filename}`

  const body = renderNote({
    source: 'text-clip',
    title,
    note: payload.note,
    tags,
    body: bodyText,
    createdIso: jstIso(now),
  })

  await env.VAULT.put(key, body, {
    httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
    customMetadata: { source: 'obsidian-clipper', kind: 'text' },
  })

  return { path: key, bytes: new TextEncoder().encode(body).length, tags }
}
