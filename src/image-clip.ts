// 画像クリップ (multipart/form-data, ADR 0011) の
// multipart パース + 重複検知 + R2 書き込み + インデックス更新 (CAS) + 埋め込みノート生成。

import { HTTPException } from 'hono/http-exception'
import {
  extForMime,
  matchesImageMagicBytes,
  mimeForExt,
  resolveMaxImageBytes,
} from './attachment'
import type { Bindings } from './bindings'
import { makeSlug, renderNote } from './note'
import { notifyWebhook } from './notify'
import { mergeTags } from './tags'
import {
  assertFieldWithinLimit,
  MAX_TAGS_COUNT,
  resolveMaxTextClipBytes,
} from './text-clip'
import { jstIso, jstStamp } from './time'
import {
  indexSkipMessage,
  readUrlIndex,
  sha1HexBytes,
  writeUrlIndexCAS,
} from './url-index'
import { resolveFolder, resolveVaultPrefix } from './vault-path'

// 警告ログに載せてよい例外情報は許可した標準エラー種別名だけ。Error.name は
// 任意文字列を設定できるため、それ以外は 'unknown' に丸める (ADR 0012, #373)。
const SAFE_ERROR_KINDS = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'DOMException',
])

function safeErrorKind(e: unknown): string {
  const name = e instanceof Error ? e.name : ''
  return SAFE_ERROR_KINDS.has(name) ? name : 'unknown'
}

export type ImageClipResult =
  | {
      duplicate: true
      path: string
      embedded: boolean
      noteFailed?: boolean
      notePath?: string
      tags?: string[]
    }
  | {
      duplicate: false
      path: string
      bytes: number
      embedded: boolean
      noteFailed?: boolean
      // ノート/画像は保存済みだが重複インデックスの更新に失敗した (#456)
      indexFailed?: boolean
      indexFailReason?: 'corrupted' | 'storage-error'
      notePath?: string
      tags?: string[]
    }

const WIKILINK_SPECIAL_RE = /[#^|[\]]/

// workers-types の FormData#get() は string | null 固定で File を表現できないため、
// 実行時に string でないことを確認した上で File として扱う。
function parseImageFile(form: FormData): File {
  // 先頭だけを保存して残りを黙って捨てないよう、複数の image パートは拒否する (#665)。
  if (form.getAll('image').length > 1) {
    throw new HTTPException(400, { message: 'only one image file is allowed' })
  }
  const rawImage = form.get('image')
  if (!rawImage || typeof rawImage === 'string') {
    throw new HTTPException(400, { message: 'image file is required' })
  }
  return rawImage as unknown as File
}

export async function saveImageClip(
  env: Bindings,
  form: FormData,
  refresh: boolean,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<ImageClipResult> {
  const file = parseImageFile(form)

  // FormData#get は先頭の値しか返さないため、同名のテキストパートが複数あると
  // 残りが黙って捨てられる。image パートと同じく拒否する (#670)。
  for (const name of ['embed', 'title', 'note', 'tags']) {
    if (form.getAll(name).length > 1) {
      throw new HTTPException(400, {
        message: `only one ${name} field is allowed`,
      })
    }
  }

  const ext = extForMime(file.type, file.name)
  if (!ext) {
    throw new HTTPException(415, { message: 'unsupported image type' })
  }

  const maxBytes = resolveMaxImageBytes(env.MAX_IMAGE_BYTES)
  if (file.size > maxBytes) {
    throw new HTTPException(413, { message: 'image too large' })
  }

  const buf = await file.arrayBuffer()
  if (!matchesImageMagicBytes(ext, buf)) {
    throw new HTTPException(415, { message: 'unsupported image type' })
  }

  const folder = resolveFolder(env.INBOX_FOLDER, 'Inbox')
  const attachmentsFolder = resolveFolder(env.ATTACHMENTS_FOLDER, 'Attachments')
  const prefix = resolveVaultPrefix(env.VAULT_PREFIX)
  const indexKey = `${prefix}${folder}/.index/urls.json`

  const hash = await sha1HexBytes(buf)

  // ---- 任意: 埋め込みノートの生成 (embed=1 または title/note/tags 指定時) ----
  const embedField = form.get('embed')
  const title = form.get('title')
  const note = form.get('note')
  const tagsField = form.get('tags')
  const wantEmbed =
    embedField === '1' ||
    typeof title === 'string' ||
    typeof note === 'string' ||
    typeof tagsField === 'string'

  // File 等の非文字列で送られた任意フィールドは未指定扱いで捨てられる。JSON 経路
  // (#209) と同じく、フィールド名だけを警告・通知する (値や File 内容は出さない) (#252)。
  // embed は 1 / 0 / 空文字以外の文字列 (true / on 等) も指定ミスとして含める (#700)。
  const droppedFields = (
    [
      ['embed', embedField],
      ['title', title],
      ['note', note],
      ['tags', tagsField],
    ] as const
  )
    .filter(
      ([name, v]) =>
        v !== null &&
        (typeof v !== 'string' ||
          (name === 'embed' && !['1', '0', ''].includes(v))),
    )
    .map(([name]) => name)
  if (droppedFields.length > 0) {
    const fields = droppedFields.join(', ')
    console.warn(`clip: ${fields} に不正な値が含まれていたため無視しました`)
    if (env.NOTIFY_WEBHOOK_URL) {
      waitUntil(
        notifyWebhook(
          env.NOTIFY_WEBHOOK_URL,
          `[obsidian-clipper] ${fields} に不正な値が含まれていたため無視しました: image clip`,
        ),
      )
    }
  }

  // JSON 経路が知っているテキストフィールドは画像クリップでは使わないので、内容が
  // あれば保存しないことをフィールド名だけで知らせる (値は出さない) (#759)。
  const unusedFields = ['url', 'selection', 'markdown', 'text'].filter((name) =>
    form.getAll(name).some((v) => v !== ''),
  )
  if (unusedFields.length > 0) {
    const fields = unusedFields.join(', ')
    console.warn(
      `clip: ${fields} はこのクリップ種別では使わないため保存しませんでした`,
    )
    if (env.NOTIFY_WEBHOOK_URL) {
      waitUntil(
        notifyWebhook(
          env.NOTIFY_WEBHOOK_URL,
          `[obsidian-clipper] ${fields} はこのクリップ種別では使わないため保存しませんでした: image clip`,
        ),
      )
    }
  }

  // title/note/tags は multipart 経由でも renderNote() にそのまま渡り R2 に
  // 書き込まれるため、text-clip / URL クリップと同じ上限を適用する (#180)。
  const maxFieldBytes = resolveMaxTextClipBytes(env.MAX_TEXT_CLIP_BYTES)
  assertFieldWithinLimit(
    typeof title === 'string' ? title : undefined,
    maxFieldBytes,
    'title',
  )
  assertFieldWithinLimit(
    typeof note === 'string' ? note : undefined,
    maxFieldBytes,
    'note',
  )
  assertFieldWithinLimit(
    typeof tagsField === 'string' ? tagsField : undefined,
    maxFieldBytes,
    'tags',
  )
  // 区切った要素数にも JSON 経路と同じ上限を適用する (#274)。split の limit で
  // 全件展開を避け、空要素も数える (JSON 経路の空文字列要素と同じ扱い)。
  // 日本語入力の読点・全角カンマも区切りにする。区切らないと normalizeTag が
  // 記号として落とし、複数タグが連結される (#730)。
  const rawTags =
    typeof tagsField === 'string'
      ? tagsField.split(/[,、，]/, MAX_TAGS_COUNT + 1)
      : []
  if (rawTags.length > MAX_TAGS_COUNT) {
    throw new HTTPException(413, { message: 'too many tags' })
  }
  const manualTags = rawTags.map((t) => t.trim()).filter(Boolean)

  // Wiki リンクで特別な意味を持つ文字 (# ^ | [ ]) を含むパスは、埋め込みリンクが
  // 見出し/ブロック参照/別名として解釈され壊れる (#426)。黙って別名へ変えず拒否する。
  const assertEmbeddable = (target: string): void => {
    if (WIKILINK_SPECIAL_RE.test(target)) {
      throw new HTTPException(400, {
        message:
          'attachments folder contains characters not allowed in wiki links (# ^ | [ ])',
      })
    }
  }

  const buildEmbedNote = async (
    now: Date,
    embedTarget: string,
  ): Promise<{ notePath: string; tags: string[] }> => {
    const stamp = jstStamp(now)
    const origName = file.name?.replace(/\.[a-zA-Z0-9]+$/, '') ?? ''
    // 空白だけの title は未指定扱いにし、空の見出しを作らない (#547)。指定が
    // あればノート名と source_title の両方に同じ値を使う (#843)。
    const noteTitle =
      typeof title === 'string' ? title.trim() || undefined : undefined
    const slug = makeSlug(noteTitle ?? origName, 'image')
    const uniq = crypto.randomUUID().slice(0, 8)
    const tags = mergeTags(['clipped', ...manualTags])
    const noteBody = renderNote({
      source: 'image-clip',
      title: noteTitle,
      note: typeof note === 'string' ? note : undefined,
      tags,
      body: `![[${embedTarget}]]`,
      createdIso: jstIso(now),
    })
    const noteFilename = `${stamp}_${slug}_${uniq}.md`
    const notePath = `${prefix}${folder}/${noteFilename}`
    await env.VAULT.put(notePath, noteBody, {
      httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
      customMetadata: { source: 'obsidian-clipper', kind: 'image-note' },
    })
    return { notePath, tags }
  }

  // refresh=1 は重複判定そのものを無視する指定なので、判定用の読み取りも
  // 省略する (#160)。
  if (!refresh) {
    const { index: urlIndex } = await readUrlIndex(env.VAULT, indexKey)
    if (urlIndex[hash]) {
      const existingPath = urlIndex[hash].path
      const existing = await env.VAULT.head(existingPath)
      if (existing) {
        if (!wantEmbed) {
          return { duplicate: true, path: existingPath, embedded: false }
        }
        const embedTarget = existingPath.startsWith(prefix)
          ? existingPath.slice(prefix.length)
          : existingPath
        assertEmbeddable(embedTarget)
        // 画像は保存済みなので、ノート PUT の失敗は 500 にせず部分成功として
        // 既存画像の path 付きで返す (#257)。
        try {
          const { notePath, tags } = await buildEmbedNote(
            new Date(),
            embedTarget,
          )
          return {
            duplicate: true,
            path: existingPath,
            embedded: true,
            notePath,
            tags,
          }
        } catch (e) {
          // パス・例外メッセージは元画像名を含みうるため出さない (ADR 0012, #351)
          console.warn(
            'clip: 画像は保存済みだが埋め込みノートの保存に失敗しました (duplicate)',
            safeErrorKind(e),
          )
          if (env.NOTIFY_WEBHOOK_URL) {
            waitUntil(
              notifyWebhook(
                env.NOTIFY_WEBHOOK_URL,
                `[obsidian-clipper] 画像は保存済みですが埋め込みノートの保存に失敗しました`,
              ),
            )
          }
          return {
            duplicate: true,
            path: existingPath,
            embedded: false,
            noteFailed: true,
          }
        }
      }
    }
  }

  const now = new Date()
  const stamp = jstStamp(now)
  const origName = file.name?.replace(/\.[a-zA-Z0-9]+$/, '') ?? ''
  const slug = makeSlug(origName, 'image')
  const uniq = crypto.randomUUID().slice(0, 8)
  const filename = `${stamp}_${slug}_${uniq}.${ext}`
  const key = `${prefix}${attachmentsFolder}/${filename}`

  // 新規保存の経路だけが現在の添付先を使うので、画像 PUT の前にここで検証する。
  // 重複経路は既存画像から算出した embedTarget を検証する (#494)。
  if (wantEmbed) assertEmbeddable(attachmentsFolder)

  await env.VAULT.put(key, buf, {
    httpMetadata: { contentType: mimeForExt(ext) },
    customMetadata: { source: 'obsidian-clipper', kind: 'image' },
  })

  const createdAt = jstIso(now)
  const { written: indexWritten, reason: indexSkipReason } =
    await writeUrlIndexCAS(env.VAULT, indexKey, (index) => {
      index[hash] = { path: key, createdAt }
    })
  if (!indexWritten && env.NOTIFY_WEBHOOK_URL) {
    waitUntil(
      notifyWebhook(
        env.NOTIFY_WEBHOOK_URL,
        indexSkipMessage(indexSkipReason, 'image'),
      ),
    )
  }

  // 画像と index は保存済みなので、ノート PUT の失敗は 500 にせず部分成功として
  // 保存先 path 付きで返す (#255)。
  let embedNote: { notePath: string; tags: string[] } | undefined
  let noteFailed = false
  if (wantEmbed) {
    try {
      embedNote = await buildEmbedNote(now, `${attachmentsFolder}/${filename}`)
    } catch (e) {
      noteFailed = true
      // パス・例外メッセージは元画像名を含みうるため出さない (ADR 0012, #351)
      console.warn(
        'clip: 画像は保存済みだが埋め込みノートの保存に失敗しました (new)',
        safeErrorKind(e),
      )
      if (env.NOTIFY_WEBHOOK_URL) {
        waitUntil(
          notifyWebhook(
            env.NOTIFY_WEBHOOK_URL,
            `[obsidian-clipper] 画像は保存済みですが埋め込みノートの保存に失敗しました`,
          ),
        )
      }
    }
  }

  return {
    duplicate: false,
    path: key,
    bytes: buf.byteLength,
    embedded: !!embedNote,
    ...(noteFailed ? { noteFailed: true } : {}),
    ...(indexWritten
      ? {}
      : {
          indexFailed: true,
          indexFailReason: indexSkipReason ?? ('storage-error' as const),
        }),
    ...(embedNote
      ? { notePath: embedNote.notePath, tags: embedNote.tags }
      : {}),
  }
}
