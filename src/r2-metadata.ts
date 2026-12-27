// R2 の customMetadata は全キーと全値の合計が 8,192 バイトまでで、超えると
// put 自体が失敗する (#800)。
// https://developers.cloudflare.com/r2/platform/limits/
const MAX_CUSTOM_METADATA_BYTES = 8192

// URL クリップのノート用 customMetadata。上限を超える場合は url を省く。
// 切り詰めると別の URL に見えるため省略し、全体はノートの source_url に残す。
export function urlClipMetadata(
  url: string,
  via: string | undefined,
): Record<string, string> {
  const base = { source: 'obsidian-clipper', ...(via ? { via } : {}) }
  const full = { ...base, url }
  const encoder = new TextEncoder()
  const size = Object.entries(full).reduce(
    (sum, [key, value]) => sum + encoder.encode(key + value).length,
    0,
  )
  return size > MAX_CUSTOM_METADATA_BYTES ? base : full
}
