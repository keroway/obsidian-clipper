// R2 キーの prefix 正規化 (#411)。
// VAULT_PREFIX は「空文字 or 末尾スラッシュ付き」が前提だが、`MyVault` のように
// 末尾スラッシュを忘れても `MyVaultInbox/...` という Vault 外のキーへ黙って保存しないよう、
// 先頭スラッシュを除去し、空でなければ末尾スラッシュを補完する。

// 保存先フォルダ (INBOX_FOLDER / ATTACHMENTS_FOLDER) の正規化 (#415)。
// 前後スラッシュを除去し、`///` のように除去後が空になる設定は既定フォルダへ復帰させる
// (空のまま連結すると `/xxx.md` や `MyVault//xxx.md` の不正キーになるため)。
export function resolveFolder(
  raw: string | undefined,
  fallback: string,
): string {
  const trimmed = (raw || '').replace(/^\/+|\/+$/g, '')
  // 途中の重複は削らず警告のみ (#789、理由は resolveVaultPrefix と同じ)。
  if (trimmed.includes('//')) {
    console.warn(
      'INBOX_FOLDER or ATTACHMENTS_FOLDER has consecutive slashes; R2 keys will contain "//".',
    )
  }
  return trimmed === '' ? fallback : trimmed
}

export function resolveVaultPrefix(raw: string | undefined): string {
  const trimmed = (raw || '').replace(/^\/+/, '')
  if (trimmed === '') return ''
  // 重複したスラッシュは末尾も途中も削らない (既存ノートと urls.json の参照先が黙って変わるため)。
  // 設定値はログに載せない (#694, #789)。
  if (trimmed.includes('//')) {
    console.warn(
      'VAULT_PREFIX has consecutive slashes; R2 keys will contain "//". Use single slashes and at most one trailing slash.',
    )
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}
