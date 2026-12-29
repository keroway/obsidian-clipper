/**
 * obsidian-clipper
 *
 * URL / Markdown・テキスト / 画像 を受け取って、frontmatter 付き Markdown
 * (または画像バイナリ) として R2 (= Remotely Save の Vault バケット) に
 * PUT する Cloudflare Worker。POST /clip 単一エンドポイントを Content-Type
 * とボディ内容で分岐する (ADR 0011)。
 *
 * URL クリップの場合:
 *   1. URL を正規化 (トラッキングパラメータ除去)
 *   2. Jina Reader (https://r.jina.ai/) で本文 Markdown を取得
 *   3. (任意) Workers AI で要約
 *   4. frontmatter 付き Markdown を生成
 *   5. Inbox/ に PUT
 *
 * ルータ本体は Hono ルーティングと POST /clip の入力種別分岐・委譲のみに絞っている。
 * ロジックは責務ごとに以下へ分割している:
 *   src/bindings.ts     — Bindings 型
 *   src/url.ts          — normalizeUrl / hostname
 *   src/fetch-article.ts — Jina Reader 取得 + Browser Rendering フォールバック
 *   src/llm.ts          — 要約・タグ生成 (Workers AI / Anthropic)
 *   src/tags.ts         — タグ正規化・統合・ホスト名 allowlist
 *   src/note.ts         — renderNote / ファイル名サニタイズ
 *   src/url-index.ts    — URL/画像 重複検知インデックス
 *   src/notify.ts       — Webhook 通知
 *   src/time.ts         — JST タイムスタンプ
 *   src/clip-input.ts   — POST /clip の入力種別判別 (ADR 0011)
 *   src/attachment.ts   — 画像添付の MIME/サイズ検証 (ADR 0011)
 *   src/text-clip.ts    — テキスト/Markdown クリップの本文生成 + R2 書き込み (ADR 0011)
 *   src/image-clip.ts   — 画像クリップの multipart パース・重複検知・R2 書き込み・埋め込みノート生成 (ADR 0011)
 */

import type { Context } from 'hono'
import { Hono } from 'hono'
import { bearerAuth } from 'hono/bearer-auth'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'
import { timingSafeEqual } from 'hono/utils/buffer'
import { resolveMaxImageBytes } from './attachment'
import type { Bindings } from './bindings'
import {
  classifyJsonBody,
  detectContentKind,
  type TextClipBody,
  type UrlClipBody,
} from './clip-input'
import { fetchArticle } from './fetch-article'
import { saveImageClip } from './image-clip'
import { jinaArticleBody } from './jina-body'
import {
  jsonBodyLimit,
  readBodyWithLimit,
  readJsonWithLimit,
} from './json-body'
import { describeLlmError, generateTags, summarizeWithProvider } from './llm'
import { multipartTextPartsAreValidUtf8 } from './multipart-utf8'
import { makeSlug, renderNote } from './note'
import { notifyWebhook } from './notify'
import { buildClipEvent, type ClipDetails, logClipEvent } from './observe'
import { SUMMARY_MIN_BODY_CHARS } from './prompts'
import { urlClipMetadata } from './r2-metadata'
import {
  autoTagsEnabled,
  hasValidTag,
  hostTagsFor,
  isTrueVar,
  MAX_AUTO_TAGS_TOTAL,
  mergeTags,
} from './tags'
import {
  assertFieldWithinLimit,
  assertTagsWithinLimit,
  MAX_TAGS_COUNT,
  resolveMaxTextClipBytes,
  saveTextClip,
} from './text-clip'
import { jstIso, jstStamp } from './time'
import { hostname, normalizeUrl } from './url'
import {
  indexSkipMessage,
  readUrlIndex,
  sha1Hex,
  writeUrlIndexCAS,
} from './url-index'
import { resolveFolder, resolveVaultPrefix } from './vault-path'

type AppEnv = { Bindings: Bindings; Variables: { clipDetails: ClipDetails } }
type AppContext = Context<AppEnv>

const app = new Hono<AppEnv>()

app.get('/', (c) =>
  c.text(
    [
      'obsidian-clipper',
      '',
      'POST /clip',
      '  Authorization: Bearer <SHARED_SECRET>',
      '',
      '  URL クリップ (Content-Type: application/json):',
      '    Body: { "url": string, "title"?: string, "selection"?: string, "note"?: string, "tags"?: string[] }',
      '',
      '  テキスト/Markdown クリップ (Content-Type: application/json):',
      '    Body: { "markdown"?: string, "text"?: string, "title"?: string, "note"?: string, "tags"?: string[] }',
      '    (markdown か text のいずれかが必須)',
      '',
      '  画像クリップ (Content-Type: multipart/form-data):',
      '    Fields: image=<file>, title?, note?, tags? (comma区切り), embed? ("1" で埋め込みノートも生成)',
    ].join('\n'),
  ),
)

// ブックマークレットや iOS ショートカットから叩くので CORS は緩めに
app.use(
  '/clip',
  cors({
    origin: '*',
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400,
  }),
)

app.use(
  '/clip',
  bearerAuth({
    // 未設定のまま比較すると 'undefined' というトークンが通るので、先に拒否する
    verifyToken: async (token: string, c: AppContext) =>
      Boolean(c.env.SHARED_SECRET) &&
      (await timingSafeEqual(token, c.env.SHARED_SECRET)),
  }),
)

// クリップ 1 件 1 行の構造化イベント (ADR 0012)。認証後のリクエストのみ対象。
// onError が c.res を差し替えるので、next() の後なら例外経路のステータスも拾える。
app.use('/clip', async (c, next) => {
  const started = Date.now()
  c.set('clipDetails', {})
  await next()
  let duplicate = false
  try {
    if (c.res.headers.get('content-type')?.includes('application/json')) {
      const json = (await c.res.clone().json()) as { duplicate?: unknown }
      duplicate = json.duplicate === true
    }
  } catch {
    // 本文が読めなくてもイベント出力は止めない
  }
  logClipEvent(
    buildClipEvent({
      details: c.get('clipDetails'),
      status: c.res.status,
      duplicate,
      durationMs: Date.now() - started,
    }),
  )
})

app.post('/clip', async (c) => {
  if (detectContentKind(c.req.header('content-type')) === 'multipart') {
    c.set('clipDetails', { kind: 'image' })
    return handleImageClip(c)
  }

  // 解析前に総サイズを制限する (#237)。c.req.json() は全量を読んでしまう。
  const payload = await readJsonWithLimit(
    c.req.raw,
    jsonBodyLimit(resolveMaxTextClipBytes(c.env.MAX_TEXT_CLIP_BYTES)),
  )
  const classified = classifyJsonBody(payload)
  if (!classified) {
    throw new HTTPException(400, {
      message: 'url, or markdown/text is required',
    })
  }
  c.set('clipDetails', { kind: classified.kind })
  // 件数上限は非文字列タグを除く前の入力配列で判定する (#595)。
  const rawTags = (payload as { tags?: unknown }).tags
  if (Array.isArray(rawTags) && rawTags.length > MAX_TAGS_COUNT) {
    throw new HTTPException(413, { message: 'too many tags' })
  }
  if (classified.droppedTags) {
    // 正規化して処理は続けるが、黙って捨てると送信側は気づけない (#75)。
    // 以前は文字列の tags が 1 文字ずつのタグとして frontmatter に書かれており、
    // エラーも警告も出なかった。他の失敗系 (本文取得/要約/タグ生成/インデックス破損)
    // はすべて webhook 通知まで行っており、ここだけ console.warn 止まりだと
    // 扱いが不揃いだった (#133)。
    const target = warningTarget(classified)
    console.warn('clip: tags に不正な値が含まれていたため無視しました')
    if (c.env.NOTIFY_WEBHOOK_URL) {
      c.executionCtx.waitUntil(
        notifyWebhook(
          c.env.NOTIFY_WEBHOOK_URL,
          `[obsidian-clipper] tags に不正な値が含まれていたため無視しました: ${target}`,
        ),
      )
    }
  }
  if (classified.droppedFields.length > 0) {
    // tags (#75/#133) と同じく、title/note/selection/markdown/text に非文字列値が
    // 来ても以前は silent に undefined へ落とすだけで、警告・通知が無かった (#209)。
    const target = warningTarget(classified)
    const fields = classified.droppedFields.join(', ')
    console.warn(`clip: ${fields} に不正な値が含まれていたため無視しました`)
    if (c.env.NOTIFY_WEBHOOK_URL) {
      c.executionCtx.waitUntil(
        notifyWebhook(
          c.env.NOTIFY_WEBHOOK_URL,
          `[obsidian-clipper] ${fields} に不正な値が含まれていたため無視しました: ${target}`,
        ),
      )
    }
  }
  if (classified.unusedFields.length > 0) {
    // 内容のある文字列でも、判定された種別が使わないフィールドは保存されない (#671)。
    const target = warningTarget(classified)
    const fields = classified.unusedFields.join(', ')
    console.warn(
      `clip: ${fields} はこのクリップ種別では使わないため保存しませんでした`,
    )
    if (c.env.NOTIFY_WEBHOOK_URL) {
      c.executionCtx.waitUntil(
        notifyWebhook(
          c.env.NOTIFY_WEBHOOK_URL,
          `[obsidian-clipper] ${fields} はこのクリップ種別では使わないため保存しませんでした: ${target}`,
        ),
      )
    }
  }
  return classified.kind === 'url'
    ? await handleUrlClip(c, classified.body)
    : await handleTextClip(c, classified.body)
})

app.onError((err, c) => {
  // HTTPException をそのまま返すと **本文がプレーンテキスト**になり、
  // README が API 契約として明記している `{ ok: false, error: ... }` と
  // 食い違う（#77 で 413 のテストを書いていて発覚）。
  //
  // クライアントは成功時に JSON を読むので、エラー時だけ形が変わると
  // パースに失敗して「原因不明の失敗」になる。500 だけが JSON という
  // 非対称も紛らわしい。全経路を JSON に揃える。
  if (err instanceof HTTPException) {
    // bearerAuth の HTTPException は message が空で、理由と WWW-Authenticate は
    // err.res 側にある (#623)。ヘッダーを引き継ぎ、error は固定文言にする。
    const challenge = err.res?.headers.get('WWW-Authenticate')
    if (challenge) {
      c.header('WWW-Authenticate', challenge)
      const error = err.status === 400 ? 'Bad Request' : 'Unauthorized'
      return c.json({ ok: false, error }, err.status)
    }
    return c.json({ ok: false, error: err.message }, err.status)
  }
  // 未処理例外の message / stack には URL・Vault パス・プロバイダ応答の自由文が
  // 混ざりうる。ADR 0012 の機密非記録方針に従い、ログは許可した標準エラー種別名
  // だけ、応答は固定メッセージにする (#371)。
  console.error('unhandled', { kind: safeErrorKind(err) })
  return c.json({ ok: false, error: 'internal error' }, 500)
})

export default app

const SAFE_ERROR_KINDS = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'DOMException',
])

function safeErrorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : ''
  return SAFE_ERROR_KINDS.has(name) ? name : 'unknown'
}

// 入力警告通知の対象表示。URL 検証・正規化前の生入力なので、パス・クエリ・
// フラグメント・ユーザー情報を Webhook へ複製しないようホスト名だけにする (#262)。
function warningTarget(
  classified: NonNullable<ReturnType<typeof classifyJsonBody>>,
) {
  if (classified.kind !== 'url') return 'text/markdown clip'
  return hostname(classified.body.url) || 'url clip'
}

// ---- URL クリップ (既存フロー、挙動不変) ----
async function handleUrlClip(c: AppContext, payload: UrlClipBody) {
  // title/note/selection はクライアント制御可能な任意長の文字列で、テキスト
  // クリップの本文と同じく renderNote() 経由でそのまま R2 に書き込まれる。
  // 本文取得等の重い処理の前に、text-clip と同じ上限で先に弾く (#178)。
  const maxFieldBytes = resolveMaxTextClipBytes(c.env.MAX_TEXT_CLIP_BYTES)
  assertFieldWithinLimit(payload.title, maxFieldBytes, 'title')
  assertFieldWithinLimit(payload.note, maxFieldBytes, 'note')
  assertFieldWithinLimit(payload.selection, maxFieldBytes, 'selection')
  assertTagsWithinLimit(payload.tags, maxFieldBytes)
  // url は本文取得・R2 保存まで到達する前に弾く必要がある (#189)。normalizeUrl は
  // ホスト名の書き換え等で長さを変えうるので、正規化前後どちらでも上限を保証する。
  assertFieldWithinLimit(payload.url, maxFieldBytes, 'url')

  const url = normalizeUrl(payload.url)
  assertFieldWithinLimit(url, maxFieldBytes, 'url')
  // 重複応答・重複確認の失敗でも host 別に集計できるよう、本文取得より前に設定する (#321)。
  c.set('clipDetails', { kind: 'url', host: hostname(url) || undefined })

  const refresh = c.req.query('refresh') === '1'

  // ---- 0. 重複検知 ----
  const folder = resolveFolder(c.env.INBOX_FOLDER, 'Inbox')
  const prefix = resolveVaultPrefix(c.env.VAULT_PREFIX)
  const indexKey = `${prefix}${folder}/.index/urls.json`
  const hash = await sha1Hex(url)

  // refresh=1 は重複判定そのものを無視する指定なので、判定用の読み取りも
  // 省略する。読み取りを省略しないと index の GET 失敗がそのまま 500 に
  // なり、本文取得・保存に到達できなかった (#160)。
  if (!refresh) {
    const { index: urlIndex } = await readUrlIndex(c.env.VAULT, indexKey)
    if (urlIndex[hash]) {
      // index のパスが実際に R2 上に存在する場合のみ重複とみなす。
      // Obsidian 側で Inbox から移動/削除済みなら新規保存を許可する (ADR 0010)。
      const existing = await c.env.VAULT.head(urlIndex[hash].path)
      if (existing) {
        return c.json({ ok: false, duplicate: true, path: urlIndex[hash].path })
      }
    }
  }

  // ---- 1. 本文取得 (Jina Reader + リトライ + Browser Rendering フォールバック) ----
  const article = await fetchArticle(url, c.env, maxFieldBytes)
  const details: ClipDetails = {
    kind: 'url',
    host: hostname(url) || undefined,
    fetchVia: article.via ?? 'none',
  }
  c.set('clipDetails', details)
  const articleTitle: string | undefined =
    payload.title?.trim() || article.title
  let articleMd = article.md
  let fetchErr = article.err
  // title/note/selection/url/tags と違い、articleMd はサイズ超過を 413 で
  // 弾かない (#203)。取得元は第三者サイトでクライアントが制御できないため、
  // 本文取得失敗と同じ「URL とメモだけ保存」フォールバックに寄せる方が
  // 失敗ポリシー (本文取得失敗を握り潰して 200 を返す) と整合する。
  if (!fetchErr && new TextEncoder().encode(articleMd).length > maxFieldBytes) {
    fetchErr = `article body too large (> ${maxFieldBytes} bytes)`
    articleMd = ''
  }
  details.fetchFailed = !!fetchErr
  if (fetchErr && c.env.NOTIFY_WEBHOOK_URL) {
    c.executionCtx.waitUntil(
      notifyWebhook(
        c.env.NOTIFY_WEBHOOK_URL,
        `[obsidian-clipper] 本文取得失敗: ${hostname(url)} (${fetchErr})`,
      ),
    )
  }

  // ---- 2. 要約 (Workers AI, 任意) とタグ生成 (LLM, 任意) を並列実行 ----
  // 要約とタグ生成は互いに依存しない (受け入れ条件 #35: タグ生成は手動タグ 0 件のみ判定)。
  const hostTags = hostTagsFor(url, c.env)
  const manualTags = payload.tags ?? []
  // 長さの判定 (#828) と LLM への入力 (#834) には Jina のメタデータ部を含めない。
  // 抜粋は先頭から切るので、長いメタデータは本文を押し出す。Browser Rendering の
  // 応答はメタデータを持たないので解析しない (#552)。保存するノートは原文のまま。
  const llmBody =
    article.via === 'browser-rendering' ? articleMd : jinaArticleBody(articleMd)
  const bodyLength = llmBody.length
  const wantSummary =
    isTrueVar(c.env.ENABLE_SUMMARY) && bodyLength > SUMMARY_MIN_BODY_CHARS
  // 固定タグだけで上限に達すると LLM タグは 1 件も保存できないので生成しない (#809)。
  const wantTags =
    autoTagsEnabled(c.env) &&
    !hasValidTag(manualTags) &&
    mergeTags(['clipped', ...hostTags]).length < MAX_AUTO_TAGS_TOTAL &&
    bodyLength > 200

  // Anthropic 失敗→workers-ai フォールバックが成功しても無音にしない (#442)。
  // 理由は describeLlmError の分類文字列のみ (応答本文は載せない)。
  // onFallback は縮退先の結果が出る前に呼ばれるので理由を保持し、成功した時点で
  // フラグと通知を出す (#621, ADR 0012)。
  let summaryFallbackReason: string | undefined
  let tagsFallbackReason: string | undefined
  const notifyFallback = (label: string, reason: string) => {
    if (!c.env.NOTIFY_WEBHOOK_URL) return
    c.executionCtx.waitUntil(
      notifyWebhook(
        c.env.NOTIFY_WEBHOOK_URL,
        `[obsidian-clipper] ${label}プロバイダ縮退: workers-ai を使用:${hostname(url)} (${reason})`,
      ),
    )
  }

  const [summary, llmTags] = await Promise.all([
    wantSummary
      ? summarizeWithProvider(c.env, llmBody, articleTitle, (reason) => {
          summaryFallbackReason = reason
        })
          .then((result) => {
            if (summaryFallbackReason !== undefined) {
              details.summaryFallback = true
              notifyFallback('要約', summaryFallbackReason)
            }
            return result
          })
          .catch((e) => {
            console.warn('summarize failed', describeLlmError(e))
            details.summaryFailed = true
            if (c.env.NOTIFY_WEBHOOK_URL) {
              c.executionCtx.waitUntil(
                notifyWebhook(
                  c.env.NOTIFY_WEBHOOK_URL,
                  `[obsidian-clipper] 要約失敗: ${hostname(url)} (${describeLlmError(e)})`,
                ),
              )
            }
            return ''
          })
      : Promise.resolve(''),
    wantTags
      ? generateTags(c.env, llmBody, articleTitle, (reason) => {
          tagsFallbackReason = reason
        })
          .then((result) => {
            if (tagsFallbackReason !== undefined) {
              details.tagsFallback = true
              notifyFallback('タグ生成', tagsFallbackReason)
            }
            return result
          })
          .catch((e) => {
            console.warn('auto-tag failed', describeLlmError(e))
            details.tagsFailed = true
            // 要約・本文取得と同じく webhook へも通知する。ここだけ
            // console.warn 止まりだと、LLM 障害でタグが付かなくなっても
            // Cloudflare のログを能動的に見ない限り気づけない（#70）。
            // ADR 0006 の「失敗を無音にしない」意図が、後発の ADR 0008 で
            // 追加されたタグ生成パスに反映されていなかった。
            if (c.env.NOTIFY_WEBHOOK_URL) {
              c.executionCtx.waitUntil(
                notifyWebhook(
                  c.env.NOTIFY_WEBHOOK_URL,
                  `[obsidian-clipper] タグ生成失敗: ${hostname(url)} (${describeLlmError(e)})`,
                ),
              )
            }
            return [] as string[]
          })
      : Promise.resolve([] as string[]),
  ])

  // ---- 2.5 タグ統合 (clipped + allowlist + ユーザ + LLM) ----
  // hostTags (ホスト名 allowlist) をユーザ指定タグより先に詰める。合計上限 8 件
  // (MAX_AUTO_TAGS_TOTAL, #104) に達すると後続は無音で切り捨てられるため、
  // 手動タグを多く渡してもホスト allowlist タグが消えないようにする。
  const tags = mergeTags(['clipped', ...hostTags, ...manualTags, ...llmTags])

  // ---- 3. 保存パス決定 ----
  const now = new Date()
  const stamp = jstStamp(now)
  const slug = makeSlug(articleTitle || hostname(url) || 'clip', 'clip')
  const uniq = crypto.randomUUID().slice(0, 8)
  const filename = `${stamp}_${slug}_${uniq}.md`
  const key = `${prefix}${folder}/${filename}`

  // ---- 4. ノート本文を組み立てて R2 に書き込み ----
  const body = renderNote({
    url,
    title: articleTitle,
    summary,
    note: payload.note,
    selection: payload.selection,
    tags,
    body: articleMd,
    createdIso: jstIso(now),
    fetchErr,
  })

  await c.env.VAULT.put(key, body, {
    httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
    customMetadata: urlClipMetadata(url, article.via),
  })

  // ---- 5. インデックス更新 (楽観ロック CAS, ADR 0010) ----
  const createdAt = jstIso(now)
  const { written: indexWritten, reason: indexSkipReason } =
    await writeUrlIndexCAS(c.env.VAULT, indexKey, (index) => {
      index[hash] = { path: key, createdAt }
    })
  if (!indexWritten) {
    details.indexFailed = true
    details.indexFailReason = indexSkipReason ?? 'storage-error'
  }
  if (!indexWritten && c.env.NOTIFY_WEBHOOK_URL) {
    c.executionCtx.waitUntil(
      notifyWebhook(
        c.env.NOTIFY_WEBHOOK_URL,
        indexSkipMessage(indexSkipReason, 'url'),
      ),
    )
  }

  return c.json({
    ok: true,
    path: key,
    bytes: new TextEncoder().encode(body).length,
    summarized: !!summary,
    tags,
    // 部分成功の可視化 (#440)。失敗が無いときは省略。理由文字列は載せない (ADR 0012)。
    ...(fetchErr ? { fetchFailed: true } : {}),
    ...(details.summaryFailed ? { summaryFailed: true } : {}),
    ...(details.tagsFailed ? { tagsFailed: true } : {}),
    ...(details.indexFailed
      ? { indexFailed: true, indexFailReason: details.indexFailReason }
      : {}),
  })
}

// ---- テキスト/Markdown クリップ (ADR 0011) ----
// URL が無いため要約・自動タグ・ホストタグ・URL 重複検知の対象外。
// 本文生成 + R2 書き込みは src/text-clip.ts に委譲する。
async function handleTextClip(c: AppContext, payload: TextClipBody) {
  const result = await saveTextClip(c.env, payload)
  return c.json({ ok: true, ...result })
}

// multipart の boundary・パート見出し・title/note/tags フィールド分の
// 安全マージン。画像本体以外にどれだけ載るかは正確には分からないため、
// 「image 上限 + テキスト系フィールド 3 つ分の上限 + 定数マージン」を
// 事前拒否の閾値として使う (#215)。
const MULTIPART_OVERHEAD_BYTES = 8 * 1024

// ---- 画像クリップ (multipart/form-data, ADR 0011) ----
// multipart パース・重複検知・R2 書き込み・インデックス更新・埋め込みノート生成は
// src/image-clip.ts に委譲する。ここでは formData 取得とレスポンス整形のみ行う。
async function handleImageClip(c: AppContext) {
  // multipart 全体のパース(formData())に進む前に、総本文サイズを上限と照合する。
  // file.size による上限判定 (src/image-clip.ts) はパース完了後にしか走らず、
  // それより前の受信・パースコストを避けられなかった (#215)。Content-Length が
  // 無い/偽装されている場合も、ストリーム読み取り中の累積バイト数で打ち切る (#239)。
  const maxImageBytes = resolveMaxImageBytes(c.env.MAX_IMAGE_BYTES)
  const maxFieldBytes = resolveMaxTextClipBytes(c.env.MAX_TEXT_CLIP_BYTES)
  const precheckLimit =
    maxImageBytes + 3 * maxFieldBytes + MULTIPART_OVERHEAD_BYTES
  const rawBody = await readBodyWithLimit(c.req.raw, precheckLimit)

  // formData() は文字列パートの不正 UTF-8 を U+FFFD に置換して成功させるため、
  // 解析前に生バイトで検証して 400 にする (#331)。
  const contentType = c.req.header('content-type') ?? ''
  if (!multipartTextPartsAreValidUtf8(rawBody, contentType)) {
    throw new HTTPException(400, {
      message: 'invalid UTF-8 in multipart field',
    })
  }

  let form: FormData
  try {
    form = await new Response(rawBody, {
      headers: { 'content-type': contentType },
    }).formData()
  } catch {
    throw new HTTPException(400, { message: 'invalid multipart body' })
  }

  const refresh = c.req.query('refresh') === '1'
  const result = await saveImageClip(c.env, form, refresh, (p) =>
    c.executionCtx.waitUntil(p),
  )

  if (result.noteFailed) {
    c.set('clipDetails', { ...c.get('clipDetails'), noteFailed: true })
  }
  if (!result.duplicate && result.indexFailed) {
    c.set('clipDetails', {
      ...c.get('clipDetails'),
      indexFailed: true,
      indexFailReason: result.indexFailReason,
    })
  }
  if (result.duplicate) {
    return c.json({
      ok: false,
      duplicate: true,
      path: result.path,
      embedded: result.embedded,
      ...(result.noteFailed ? { noteFailed: true } : {}),
      ...(result.notePath ? { notePath: result.notePath } : {}),
      ...(result.tags ? { tags: result.tags } : {}),
    })
  }
  const {
    path,
    bytes,
    embedded,
    noteFailed,
    indexFailed,
    indexFailReason,
    notePath,
    tags,
  } = result
  return c.json({
    ok: true,
    path,
    bytes,
    embedded,
    ...(noteFailed ? { noteFailed: true } : {}),
    ...(indexFailed ? { indexFailed: true, indexFailReason } : {}),
    ...(notePath ? { notePath } : {}),
    ...(tags ? { tags } : {}),
  })
}
