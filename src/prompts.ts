// 要約・自動タグ生成の共有プロンプト定義。
// scripts/compare-summary-models.ts と本番 Worker (src/llm.ts) の双方から
// import される。以前は compare スクリプト側に手動コピーしており「本番側を
// 変えたら必ず同期する」運用負債があったため、共有モジュール化した (ADR 0009)。

// モデルのコンテキストに収めるため先頭を切り出す上限
export const SUMMARY_EXCERPT_LIMIT = 6000
export const SUMMARY_MAX_TOKENS = 300
export const AUTO_TAG_MAX_TOKENS = 60

// Workers AI の応答には finish_reason が無いため、出力トークン数が上限に達したら
// 打ち切りとみなす (#778)。上限ちょうどで自然に終わった応答も打ち切り扱いになるが、
// 途中で切れた文を保存するより失敗を通知する方を選ぶ。usage が無い応答は判定しない。
export function isWorkersAiTruncated(
  usage: { completion_tokens?: unknown } | null | undefined,
  maxTokens: number,
): boolean {
  const used = usage?.completion_tokens
  return typeof used === 'number' && used >= maxTokens
}

// 本番は本文がこの長さ (UTF-16 コード単位) を超えるときだけ要約する。
// 比較スクリプトは対象外の入力件数をレポートに示すため共有する (#797)。
export const SUMMARY_MIN_BODY_CHARS = 200

// 生成要約の文字数上限 (#270)。本番 (src/llm.ts) と比較スクリプトで共有する (#303)。
export const SUMMARY_MAX_CHARS = 4000

// Workers AI 呼び出し 1 回の期限。本番 (src/llm.ts) と比較スクリプトで共有する (#758)。
export const WORKERS_AI_TIMEOUT_MS = 30_000

export const SUMMARY_SYSTEM_PROMPT =
  'あなたは技術記事を日本語で要約するアシスタントです。' +
  '出力は3〜5文の散文で、最初の1文に結論を置き、専門用語はそのまま残してください。' +
  '箇条書きや見出しは使わないでください。'

export const MAX_AUTO_TAGS = 3

export const AUTO_TAG_SYSTEM_PROMPT =
  'あなたは技術記事にタグを付けるアシスタントです。' +
  '記事内容を表すタグを最大3個、半角カンマ区切りで出力してください。' +
  '各タグは小文字の短い英単語または日本語の固有名詞短語にし、説明文や記号は付けず、タグのみを出力してください。'

// プロンプトに載せるタイトルの上限 (#485)。保存する記事タイトルは切り詰めない
export const SUMMARY_TITLE_LIMIT = 200

function truncateForPrompt(text: string, limit: number): string {
  let end = Math.min(text.length, limit)
  // 切断位置が上位・下位サロゲートの間なら、孤立上位サロゲートを残さないよう1つ戻す (#409)
  if (end < text.length) {
    const last = text.charCodeAt(end - 1)
    const next = text.charCodeAt(end)
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1
    }
  }
  return text.slice(0, end)
}

export function buildSummaryUserPrompt(
  md: string,
  title: string | undefined,
): string {
  const excerpt = truncateForPrompt(md, SUMMARY_EXCERPT_LIMIT)
  const promptTitle = title ? truncateForPrompt(title, SUMMARY_TITLE_LIMIT) : ''
  return [promptTitle ? `タイトル: ${promptTitle}` : '', '本文:', excerpt]
    .filter(Boolean)
    .join('\n')
}
