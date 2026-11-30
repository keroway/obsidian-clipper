// cloudflare:test の env 型 (Cloudflare.Env) を宣言する手書きファイル (wrangler types の生成物ではない)。
// @cloudflare/vitest-plugin のテストが env 経由で参照するバインディング型で、
// src/bindings.ts の Bindings を継承するため、キーの手動同期は不要。
import type { Bindings } from './src/bindings'

declare global {
  namespace Cloudflare {
    interface Env extends Bindings {}
  }
}
