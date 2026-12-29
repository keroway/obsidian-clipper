#!/usr/bin/env bun
/**
 * compare-summary-models.ts
 *
 * Issue #16: Workers AI の要約モデルを「同一条件」で比較するための再現可能ハーネス。
 *
 * 本番 Worker (src/llm.ts) と同じシステムプロンプト・抜粋上限・max_tokens・期限で、
 * 候補モデルそれぞれに同じ記事を要約させ、要約文 / レイテンシ / 他言語混入の有無を
 * Markdown 表で出力する。出力をそのまま Issue #5 のコメントに貼れる形にしている。
 *
 * Workers AI の実行には Cloudflare アカウントが要るため、wrangler ではなく
 * CF REST API (/accounts/{id}/ai/run/{model}) を直叩きする。これにより
 * wrangler.jsonc の R2 バインディング等の設定なしで単体実行できる。
 *
 * 使い方:
 *   export CF_ACCOUNT_ID=<account id>
 *   export CF_API_TOKEN=<Workers AI 実行権限のある API トークン>
 *   export JINA_API_KEY=<任意。未設定でも動くが rate limit が緩くなる>
 *   bun run scripts/compare-summary-models.ts                  # 既定の候補と sample-articles.txt
 *   bun run scripts/compare-summary-models.ts --models @cf/x,@cf/y
 *   bun run scripts/compare-summary-models.ts https://example.com/a https://example.com/b
 *
 * 出力 (Markdown) はそのまま #5 にコメントすること (受け入れ条件 2)。
 */

// プロンプト定数は src/prompts.ts を本番 Worker (src/llm.ts) と共有している (ADR 0009)。
// 以前はここに手動コピーしていたが、本番側を変えたら必ず同期する運用負債があったため共有化した。
import { readTextWithLimit, releaseBody } from '../src/bounded-body'
import {
  extractJinaTitle,
  findJinaTargetError,
  isHashRoute,
  isJinaHeaderOnly,
  jinaArticleBody,
} from '../src/jina-body'
import {
  buildSummaryUserPrompt,
  isWorkersAiTruncated,
  SUMMARY_MAX_CHARS,
  SUMMARY_MAX_TOKENS,
  SUMMARY_MIN_BODY_CHARS,
  SUMMARY_SYSTEM_PROMPT,
  WORKERS_AI_TIMEOUT_MS,
} from '../src/prompts'

// process / Bun は bun ランタイムが提供する。@types/node を足さずに型だけ最小宣言する。
declare const process: {
  env: Record<string, string | undefined>
  argv: string[]
  exit(code?: number): never
}

// 比較対象の候補モデル。先頭が現行既定。詳細は #5 のコメント参照。
// ここに載せるのは「実際に /ai/run が通った」モデル ID のみ (Workers AI の
// ラインナップは入れ替わり、誤った ID は `No route for that URI` で全滞する)。
// 他モデル (Qwen / Gemma 等) を試すときは、必ず公式一覧で現行 ID を確認してから
// `--models` で渡すこと: https://developers.cloudflare.com/workers-ai/models/
const DEFAULT_CANDIDATE_MODELS = [
  '@cf/meta/llama-3.1-8b-instruct-fp8', // 現行既定。低コスト・高速で #16 の採用モデル
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast', // 大型・高品質だが 5〜7 倍遅くコスト高
  '@cf/mistralai/mistral-small-3.1-24b-instruct', // 中型・多言語
]

// 他言語混入の検知に使う Unicode ブロック。日本語 (ひらがな/カタカナ/漢字) と
// ASCII は許可。ここに当たる文字が出たら「混入あり」とフラグする。
const FOREIGN_SCRIPTS: Array<{ name: string; re: RegExp }> = [
  { name: 'Cyrillic', re: /[Ѐ-ӿ]/ },
  // 互換字母 (ㄱ, ㅋ) や半角字母も拾うため、ブロックではなく Script で判定する (#847)。
  { name: 'Hangul', re: /\p{Script=Hangul}/u },
  { name: 'Thai', re: /[฀-๿]/ },
  { name: 'Arabic', re: /[؀-ۿ]/ },
  { name: 'Devanagari', re: /[ऀ-ॿ]/ },
  { name: 'Greek', re: /[Ͱ-Ͽ]/ },
]

// src/llm.ts の LONE_SURROGATE_RE と同一 (本番の受理条件に揃える, #395)。
// 正常なサロゲートペアと明示的な U+FFFD は通す。
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

type ModelResult = {
  model: string
  summary: string
  latencyMs: number
  foreign: string[]
  error?: string
}

function splitModels(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

// 記事引数は URL として解析し、http / https のみ許可する (#510)。スキームは大文字小文字を問わない。
// 受理時は解析済み URL の直列化結果 (href) を返す。元の文字列を取得に使うと、
// `https:example.com/article` のように解析で補完される部分が取得 URL に反映されない (#517)。
function parseHttpUrl(s: string): string | null {
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null
  } catch {
    return null
  }
}

function isHttpUrl(s: string): boolean {
  return parseHttpUrl(s) !== null
}

// userinfo (user:pass@) は Jina 向け fetch 引数・標準エラー・レポートへ複製されるため、
// 本番 (src/url.ts) と同じく拒否する (#710)。
function hasCredentials(href: string): boolean {
  const u = new URL(href)
  return u.username !== '' || u.password !== ''
}

function parseArgs(argv: string[]): {
  models: string[]
  urls: string[]
  modelsSpecified: boolean
  errors: string[]
} {
  const urls: string[] = []
  const errors: string[] = []
  let models = DEFAULT_CANDIDATE_MODELS
  let modelsSpecified = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    // 後の指定で先の候補を黙って上書きしないよう、--models は 1 回に制限する (#560)。
    if (modelsSpecified && (a === '--models' || a.startsWith('--models='))) {
      errors.push(
        '--models は 1 回だけ指定してください。複数の候補はカンマ区切りで指定できます。',
      )
    }
    if (a.startsWith('--models=')) {
      modelsSpecified = true
      models = splitModels(a.slice('--models='.length))
    } else if (a === '--models') {
      modelsSpecified = true
      // 直後が記事 URL またはオプションなら --models の値ではない (#486, #510)。
      // 消費せず通常の引数として扱い、models は空のまま main の引数エラー (#480) に流す。
      const next = argv[i + 1] ?? ''
      const isValue = next !== '' && !next.startsWith('-') && !isHttpUrl(next)
      if (isValue || next === '') i++
      models = isValue ? splitModels(next) : []
    } else if (a.startsWith('-')) {
      errors.push(`未知のオプション: ${a}`)
    } else {
      // 不正な入力は認証情報を含み得るため、値ではなく位置で示す (#710)
      const href = parseHttpUrl(a)
      if (href === null) {
        errors.push(`引数 ${i + 1}: http / https の URL を指定してください。`)
      } else if (hasCredentials(href)) {
        errors.push(`引数 ${i + 1}: 認証情報を含む URL は指定できません。`)
      } else {
        urls.push(href)
      }
    }
  }
  // 記事 URL がモデル ID に混ざるとレポート・標準エラー・API パスへ複製されるため、
  // 値を表示せず引数エラーにする (#846)。
  if (modelsSpecified && models.some(isHttpUrl)) {
    errors.push(
      '--models に http / https の URL が含まれています。モデル ID だけを指定し、記事 URL は独立した引数にしてください。',
    )
  }
  return { models, urls, modelsSpecified, errors }
}

// 同じ記事を複数サンプルとして数えないよう、最初の出現順で一意化する (#532)。
// 同一判定は URL の直列化結果で行う (buildReport は未直列化の入力も受けるため)。
// フラグメントは Jina への HTTP リクエストで送られないため、判定キーから除く (#616)。
// ただしハッシュルートは取得失敗になるので、ルートページと同一視しない (#689)。
function uniqueUrls(urls: string[]): string[] {
  const seen = new Map<string, string>()
  for (const u of urls) {
    // 直列化結果の `#` はフラグメントの開始だけに現れる。
    // 末尾の空クエリ区切り `?` は search が空のときだけ除く (#643)。
    // `?q=what?` のように値の末尾が `?` のクエリは別 URL として残す (#650)。
    const href = parseHttpUrl(u)
    const noFragment = href?.split('#')[0] ?? u
    let key =
      href !== null && new URL(href).search === ''
        ? noFragment.replace(/\?$/, '')
        : noFragment
    if (href !== null && isHashRoute(href)) key = href
    if (!seen.has(key)) seen.set(key, u)
  }
  return [...seen.values()]
}

// サンプルファイルの本文を解析する (# 始まりはコメント、空行は無視)。
// 有効行は CLI 引数と同じく http / https を検証して直列化し、不正行は行番号付きで返す (#537)。
function parseSampleUrls(text: string): { urls: string[]; errors: string[] } {
  const urls: string[] = []
  const errors: string[] = []
  for (const [i, line] of text.split(/\r\n|\r|\n/).entries()) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const href = parseHttpUrl(l)
    // 行の内容は認証情報を含み得るため、行番号だけで示す (#710)
    const where = `sample-articles.txt ${i + 1} 行目`
    if (href === null) {
      errors.push(`${where}: http / https の URL を指定してください。`)
    } else if (hasCredentials(href)) {
      errors.push(`${where}: 認証情報を含む URL は指定できません。`)
    } else {
      urls.push(href)
    }
  }
  return { urls, errors }
}

// sample-articles.txt から URL を読む。読み取り失敗は「URL 未記載」と区別してエラーにする (#711)。
async function readSampleUrls(): Promise<{ urls: string[]; errors: string[] }> {
  const path = new URL('./sample-articles.txt', import.meta.url)
  let text: string
  try {
    text = await Bun.file(path).text()
  } catch (e) {
    return {
      urls: [],
      errors: [
        `sample-articles.txt の読み取りに失敗しました: ${(e as Error).message}`,
      ],
    }
  }
  return parseSampleUrls(text)
}

// 比較スクリプトの通信 1 回あたりの期限。ヘッダー受信だけでなく本文読み取り完了まで
// 同じタイマーを維持し、finally で解除する (#287)。
const REQUEST_TIMEOUT_MS = 60_000

// 受信バイト数の上限 (#398)。本番 (src/fetch-article.ts / src/llm.ts) と同様に
// Content-Length と逐次読み取り量で検査し、超過時は読み取りを打ち切る。
// Jina 本文は本番の DEFAULT_MAX_TEXT_CLIP_BYTES (src/text-clip.ts, 1 MiB) と同値。
// text-clip.ts は Workers 型に依存し scripts の tsconfig で解決できないため再宣言する。
const JINA_RESPONSE_MAX_BYTES = 1 * 1024 * 1024
const MODEL_RESPONSE_MAX_BYTES = 256 * 1024

async function fetchMarkdown(
  url: string,
  jinaKey?: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<string> {
  // 本番と同じく、ハッシュルートは Jina を呼ばず未対応の本文取得にする (#664, #689)
  if (isHashRoute(url)) throw new Error('jina unsupported hash route')
  // 本番 (src/fetch-article.ts) と同じ本文形式を指定する (#611)
  const headers: Record<string, string> = { Accept: 'text/plain' }
  if (jinaKey) headers.Authorization = `Bearer ${jinaKey}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`https://r.jina.ai/${url}`, {
      headers,
      signal: controller.signal,
    })
    if (!res.ok) {
      // 読まない本文は解放する (#405)。cancel の完了は待たない
      releaseBody(res)
      throw new Error(`jina ${res.status}`)
    }
    // 本番 (src/fetch-article.ts) と同じく、不正 UTF-8 は U+FFFD に置換せず失敗にする (#401)
    const raw = await readTextWithLimit(res, JINA_RESPONSE_MAX_BYTES, {
      strictUtf8: true,
    })
    if (raw === null) {
      throw new Error(
        `jina response too large (> ${JINA_RESPONSE_MAX_BYTES} bytes)`,
      )
    }
    // 本番と同じく、対象ページのエラー応答は取得失敗にする (#777)
    const targetStatus = findJinaTargetError(raw)
    if (targetStatus !== undefined) {
      throw new Error(`jina target error ${targetStatus}`)
    }
    // 本番 (src/fetch-article.ts) と同じく、ヘッダーのみの応答も空本文として扱う (#503)
    // trim は空判定にだけ使い、本文は先頭インデントを保つため原文を返す (#525)
    if (raw.trim() === '' || isJinaHeaderOnly(raw)) {
      throw new Error('jina empty body')
    }
    return raw
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error(`jina timeout after ${timeoutMs}ms`)
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
}

async function runModel(
  accountId: string,
  token: string,
  model: string,
  md: string,
  title: string | undefined,
  // 本番で要約失敗になる応答を成功と表示しないよう、本番と同じ期限にする (#758)
  timeoutMs = WORKERS_AI_TIMEOUT_MS,
): Promise<ModelResult> {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  // 非 2xx の本文が読めない・JSON でない場合もステータスを残す (#526)
  let httpError: string | undefined
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
      {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
            { role: 'user', content: buildSummaryUserPrompt(md, title) },
          ],
          max_tokens: SUMMARY_MAX_TOKENS,
        }),
      },
    )
    if (!res.ok) httpError = `http ${res.status}`
    // 本番 (src/llm.ts) と同じく、不正 UTF-8 は U+FFFD に置換せず error 結果にする (#401)
    const raw = await readTextWithLimit(res, MODEL_RESPONSE_MAX_BYTES, {
      strictUtf8: true,
    })
    if (raw === null) {
      return {
        model,
        summary: '',
        latencyMs: Date.now() - started,
        foreign: [],
        error: `${httpError ? `${httpError}: ` : ''}response too large (> ${MODEL_RESPONSE_MAX_BYTES} bytes)`,
      }
    }
    const data = JSON.parse(raw) as {
      success?: boolean
      result?: { response?: unknown; usage?: { completion_tokens?: unknown } }
      errors?: Array<{ code?: number | string; message?: string }>
    }
    // 本文の読み取り・解析完了までを計測区間とし、成功/APIエラー/例外で揃える (#282)
    const latencyMs = Date.now() - started
    if (!res.ok || !data.success) {
      // 非 2xx は API メッセージがあってもステータスを残す (#542)
      const apiDetail = data.errors
        ?.map((e) =>
          [e.message, e.code === undefined ? '' : `(code ${e.code})`]
            .filter(Boolean)
            .join(' '),
        )
        .filter(Boolean)
        .join('; ')
      // 2xx は HTTP ステータスだけでは失敗に見えないため、API 側の失敗だと明記する (#628)
      const prefix = httpError ?? `api success=false (http ${res.status})`
      const msg = [prefix, apiDetail].filter(Boolean).join(': ')
      return { model, summary: '', latencyMs, foreign: [], error: msg }
    }
    // 本番 (src/llm.ts) と同じく、出力上限で打ち切られた応答は受理しない (#778)
    if (isWorkersAiTruncated(data.result?.usage, SUMMARY_MAX_TOKENS)) {
      return {
        model,
        summary: '',
        latencyMs,
        foreign: [],
        error: 'response truncated (max_tokens)',
      }
    }
    // 本番 (src/llm.ts) と同じく、非文字列の response は要約として受理しない (#285)
    const response = data.result?.response
    if (
      response !== undefined &&
      response !== null &&
      typeof response !== 'string'
    ) {
      return {
        model,
        summary: '',
        latencyMs,
        foreign: [],
        error: `non-string response: ${typeof response}`,
      }
    }
    const summary = (response ?? '').trim()
    // 本番 (src/llm.ts assertSummaryLength) と同じく、上限超過は受理せずエラーにする (#303)
    if (summary.length > SUMMARY_MAX_CHARS) {
      return {
        model,
        summary: '',
        latencyMs,
        foreign: [],
        error: `summary too long (${summary.length} > ${SUMMARY_MAX_CHARS} chars)`,
      }
    }
    // 本番 (src/llm.ts assertWellFormed) と同じく、孤立サロゲートは受理せずエラーにする (#395)
    if (LONE_SURROGATE_RE.test(summary)) {
      return {
        model,
        summary: '',
        latencyMs,
        foreign: [],
        error: 'response contains lone surrogate',
      }
    }
    const foreign = FOREIGN_SCRIPTS.filter((s) => s.re.test(summary)).map(
      (s) => s.name,
    )
    return { model, summary, latencyMs, foreign }
  } catch (e) {
    return {
      model,
      summary: '',
      latencyMs: Date.now() - started,
      foreign: [],
      // 非 2xx の本文待ちで期限切れになった場合もステータスを残す (#571)
      error: controller.signal.aborted
        ? `${httpError ? `${httpError}: ` : ''}timeout after ${timeoutMs}ms`
        : (httpError ?? (e as Error).message),
    }
  } finally {
    clearTimeout(timer)
  }
}

// レポートの見出し専用の表示名。本文見出しへの補完は表示にだけ使い、
// 要約プロンプトのタイトルには渡さない (本番は extractJinaTitle の結果のみ, #536)。
function deriveHeading(md: string): string | undefined {
  // 区切りは行内の半角スペース/タブに限り次行を拾わない。
  // 空見出し (`#` や `# ##`) は飛ばして次の見出しを探す (#581)
  // フェンス内の行 (シェルのコメントなど) は見出しではない (#587)。
  // 開閉の条件は CommonMark 4.5: 閉じは同じ記号で開き以上の長さ、閉じ忘れは末尾まで。
  let fence: string | undefined
  // 本文先頭の BOM は行頭の判定を妨げるので除く (#848)
  for (const line of md.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1]
      if (close?.startsWith(fence)) fence = undefined
      continue
    }
    fence = line.match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)?.[1]
    if (fence) continue
    // 見出しの字下げは半角スペース3個まで。4個はコードブロック (CommonMark 4.2, #592)
    const heading = line.match(
      /^ {0,3}#[ \t]+(?![ \t]*#+[ \t]*$)(.*\S.*)$/,
    )?.[1]
    // 閉じ記号は半角スペース/タブだけが前後できる (CommonMark 4.2)。先に外してから trim し、
    // NBSP などの手前にある本文の `#` は残して出力側でエスケープする (#604)
    // 外して trim した結果が空なら採用せず次の見出しを探す (#642)
    const text = heading?.replace(/[ \t]+#+[ \t]*$/, '').trim()
    if (text) return text
  }
  return undefined
}

// モデル1回分の実行結果を4分類のどれかに落とす。空/空白のみの要約は
// 「検査対象の文字混入なし」の成功扱いにせず失敗として扱う (#164)。
type ResultKind = 'error' | 'empty' | 'foreign' | 'ok'

function classifyResult(r: ModelResult): ResultKind {
  if (r.error) return 'error'
  if (r.summary.trim().length === 0) return 'empty'
  if (r.foreign.length > 0) return 'foreign'
  return 'ok'
}

// モデルごとの集計。executed (実行件数) / validEvaluated (有効要約の評価件数) を
// 分母として明示的に分けることで、urls.length を分母に使う誤集計 (#164) を防ぐ。
type ModelAggregate = {
  executed: number
  errors: number
  emptySummaries: number
  validEvaluated: number
  foreignArticles: number
  totalMs: number
}

function newAggregate(): ModelAggregate {
  return {
    executed: 0,
    errors: 0,
    emptySummaries: 0,
    validEvaluated: 0,
    foreignArticles: 0,
    totalMs: 0,
  }
}

function recordResult(a: ModelAggregate, r: ModelResult): ResultKind {
  a.executed++
  a.totalMs += r.latencyMs
  const kind = classifyResult(r)
  if (kind === 'error') {
    a.errors++
  } else if (kind === 'empty') {
    a.emptySummaries++
  } else {
    a.validEvaluated++
    if (kind === 'foreign') a.foreignArticles++
  }
  return kind
}

function formatAggregateRow(
  model: string,
  totalUrls: number,
  a: ModelAggregate,
): string {
  const notRun = totalUrls - a.executed
  const avgLatency =
    a.executed > 0 ? `${Math.round(a.totalMs / a.executed)}ms` : 'N/A(未実行)'
  const foreignRate =
    a.validEvaluated > 0
      ? `${a.foreignArticles}/${a.validEvaluated}`
      : 'N/A・未評価'
  return `| \`${model}\` | ${a.executed}/${totalUrls} | ${notRun} | ${a.errors} | ${a.emptySummaries} | ${a.validEvaluated} | ${avgLatency} | ${foreignRate} |`
}

type ReportDeps = {
  fetchMarkdown: (url: string) => Promise<string>
  runModel: (
    model: string,
    md: string,
    title: string | undefined,
  ) => Promise<ModelResult>
}

// main() から環境変数解決 / 引数解析を切り離した本体。テストからは
// fetchMarkdown / runModel をモックして注入できる (#164 の回帰検証)。
async function buildReport(
  candidateUrls: string[],
  candidateModels: string[],
  deps: ReportDeps,
): Promise<string> {
  const urls = uniqueUrls(candidateUrls)
  // 重複指定は順序を保って一意化する。集計がモデル名キーのため、重複を残すと
  // 二重実行と負の未実行件数になる (#299)。
  const models = [...new Set(candidateModels)]
  const out: string[] = []
  out.push('# Workers AI 要約モデル比較レポート')
  out.push('')
  out.push(`- 生成: ${new Date().toISOString()}`)
  out.push(`- 候補モデル: ${models.map((m) => `\`${m}\``).join(', ')}`)
  out.push(
    `- システムプロンプト / 抜粋上限 / max_tokens / モデル呼び出しの期限は本番と同一 (src/prompts.ts)`,
  )
  out.push('')

  const agg = new Map<string, ModelAggregate>()
  for (const m of models) agg.set(m, newAggregate())
  let fetchFailures = 0
  // 本番では要約しない短い入力も比較には含めるため、件数を別に示す (#797)
  let belowSummaryLength = 0

  for (const url of urls) {
    console.error(`fetching: ${url}`)
    let md = ''
    try {
      md = await deps.fetchMarkdown(url)
      // deps が空本文を返しても、モデルを呼ばず取得失敗として扱う (#245)
      if (md.trim().length === 0) throw new Error('empty body')
    } catch (e) {
      fetchFailures++
      out.push(`## ${url}`)
      out.push('')
      // 複数行の診断も空行を含めて単一の引用に収める (#596)
      const message = (e as Error).message.replace(/\r\n|\r|\n/g, '\n> ')
      out.push(`> ⚠ 本文取得失敗: ${message}`)
      out.push('')
      continue
    }
    // 本番と同じく Jina のメタデータ部を除いた本文で判定し (#828)、モデルにも渡す (#834)
    const llmBody = jinaArticleBody(md)
    if (llmBody.length <= SUMMARY_MIN_BODY_CHARS) belowSummaryLength++
    // 本番 (src/fetch-article.ts) と同じ抽出 (メタデータ部限定, #512 / 空の Title 行, #280)
    const title = extractJinaTitle(md)

    // 末尾の `#` 列は ATX 見出しの閉じ記号になるため先頭だけエスケープする (#600, #604)
    // メタデータ部の後ろにある BOM を本文先頭として扱えるよう、本文を渡す (#848)
    const heading = (title ?? deriveHeading(llmBody))?.replace(
      /(^|[ \t])(#+[ \t]*)$/,
      '$1\\$2',
    )
    out.push(`## ${heading ?? url}`)
    out.push('')
    out.push(`<${url}>`)
    out.push('')

    for (const model of models) {
      console.error(`  running: ${model}`)
      const r = await deps.runModel(model, llmBody, title)
      // biome-ignore lint/style/noNonNullAssertion: key guaranteed by agg initialization above
      const a = agg.get(model)!
      const kind = recordResult(a, r)

      // 見出しは1行に保つ。複数行エラーは1行目だけを見出しに出し、全文は下の引用に置く (#578)
      const errorLines = r.error?.split(/\r\n|\r|\n/) ?? []
      const flag =
        kind === 'error'
          ? `❌ error: ${errorLines[0]}`
          : kind === 'empty'
            ? '❌ 空要約'
            : kind === 'foreign'
              ? `⚠ 他言語混入: ${r.foreign.join(', ')}`
              : '✅ 検査対象の文字混入なし'
      out.push(`### \`${model}\` — ${r.latencyMs}ms — ${flag}`)
      out.push('')
      // 単一行でも全文を引用に置く: 見出し末尾の `#` は閉じ記号として消えるため (#632)
      const detail = kind === 'error' ? r.error : r.summary
      out.push(detail ? `> ${detail.replace(/\r\n|\r|\n/g, '\n> ')}` : '> (空)')
      out.push('')
    }
  }

  out.push('## 集計')
  out.push('')
  out.push(`- 本文取得失敗: ${fetchFailures}/${urls.length}`)
  out.push(
    `- 本番の要約対象外 (本文 ${SUMMARY_MIN_BODY_CHARS} 文字以下, UTF-16 コード単位): ${belowSummaryLength}/${urls.length - fetchFailures} (分母は取得成功件数。下表の集計に含む)`,
  )
  const allInconclusive = models.every(
    (m) => (agg.get(m) as ModelAggregate).validEvaluated === 0,
  )
  if (allInconclusive) {
    out.push(
      '- ⚠ 全モデルで有効要約の評価件数が0件のため、比較は不成立 (本文取得失敗またはモデル失敗/空要約のみ)。',
    )
  }
  out.push('')
  out.push(
    '| モデル | 実行 | 未実行 | 失敗 | 空要約 | 有効評価 | 平均レイテンシ(実行時) | 検査対象の文字混入(有効評価内) |',
  )
  out.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const m of models) {
    out.push(formatAggregateRow(m, urls.length, agg.get(m) as ModelAggregate))
  }
  out.push('')
  out.push(
    '> コスト観点は Workers AI 価格表 (https://developers.cloudflare.com/workers-ai/platform/pricing/) と照合して別途記入すること。',
  )

  return out.join('\n')
}

// argv / env は、引数エラー時に取得を呼ばないことをテストできるよう注入可能にする (#710)
async function main(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
) {
  const accountId = env.CF_ACCOUNT_ID
  const token = env.CF_API_TOKEN
  const jinaKey = env.JINA_API_KEY
  if (!accountId || !token) {
    console.error(
      'CF_ACCOUNT_ID と CF_API_TOKEN を環境変数で設定してください。',
    )
    process.exit(1)
  }

  const {
    models,
    urls: argUrls,
    modelsSpecified,
    errors: argErrors,
  } = parseArgs(argv)
  // 解釈できない引数は黙って捨てず、比較を始める前に引数エラーにする (#510)
  if (argErrors.length > 0) {
    for (const e of argErrors) console.error(e)
    process.exit(1)
  }
  // 明示した --models から候補が 1 件も得られないときは、記事取得に進まず引数エラーにする (#480)
  if (modelsSpecified && models.length === 0) {
    console.error(
      '--models に有効なモデル ID がありません。カンマ区切りで 1 件以上指定してください。',
    )
    process.exit(1)
  }
  const input =
    argUrls.length > 0 ? { urls: argUrls, errors: [] } : await readSampleUrls()
  // サンプルファイルの不正行も、取得を始める前にエラーにする (#537)
  if (input.errors.length > 0) {
    for (const e of input.errors) console.error(e)
    process.exit(1)
  }
  // 件数警告も重複を除いた本数で判定する (#532)
  const urls = uniqueUrls(input.urls)
  if (urls.length === 0) {
    console.error(
      'URL がありません。引数で渡すか scripts/sample-articles.txt に記載してください。',
    )
    process.exit(1)
  }
  if (urls.length < 5) {
    console.error(
      `⚠ URL が ${urls.length} 本です。受け入れ条件は 5 本以上。続行はしますが追加を推奨します。`,
    )
  }

  const report = await buildReport(urls, models, {
    fetchMarkdown: (url) => fetchMarkdown(url, jinaKey),
    runModel: (model, md, title) =>
      runModel(accountId, token, model, md, title),
  })

  console.log(report)
}

// bun scripts/compare-summary-models.ts で直接実行されたときだけ main() を走らせる。
// テストからの import では実行しない。
if (import.meta.main) {
  main()
}

export {
  buildReport,
  classifyResult,
  fetchMarkdown,
  type ModelResult,
  main,
  parseArgs,
  parseSampleUrls,
  runModel,
  uniqueUrls,
}
