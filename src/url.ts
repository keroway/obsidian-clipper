import { HTTPException } from 'hono/http-exception'

// どのドメインでも削って安全なパラメータ。
// いずれも計測専用の命名で、コンテンツの同定に使われることはない。
// `utm_` で始まるキーは `utm_id` 等も含めて前方一致で削る (#731)。
const TRACKING_PARAM_PREFIX = 'utm_'
const TRACKING_PARAMS = new Set([
  'gclid',
  'fbclid',
  'mc_cid',
  'mc_eid',
  'ref_src',
  'ref_url',
  'igshid',
  '_hsenc',
  '_hsmi',
])

// **特定ホストでのみ**削るパラメータ (#73)。
//
// `s` / `t` / `si` は X や YouTube では共有用のトラッキングだが、一般的な
// クエリ名でもある。ホストを見ずに削ると別サイトの意味あるパラメータを壊す:
//
//   - WordPress の既定検索は `?s=<検索語>`。削ると検索結果ページが
//     トップページに化ける
//   - YouTube の `?t=120` は再生開始位置。削ると「ここから見て」が失われる
//     (`si` は共有トラッキングなので YouTube でも削ってよい)
//
// `ref` も同じ理由でここに置く (#491)。GitHub Contents API (api.github.com) では
// `?ref=<sha|branch>` が取得する版を指定するため、削ると別の版が同じ URL に潰れる。
// 計測用途で `ref` を付けるサイトだけを列挙する。
//
// 実際に `https://blog.example.com/?s=gleam` が `https://blog.example.com/` へ、
// `https://www.youtube.com/watch?v=abc&t=120` が `?v=abc` へ縮んでいた。
const HOST_SCOPED_TRACKING_PARAMS: ReadonlyArray<
  readonly [suffix: string, params: readonly string[]]
> = [
  ['x.com', ['s', 't']],
  ['twitter.com', ['s', 't']],
  ['youtube.com', ['si']],
  ['youtu.be', ['si']],
  ['producthunt.com', ['ref']],
]

// ホスト名がサフィックスと一致するか。サブドメインも後方一致で拾う
// (例: m.youtube.com)。`evil-x.com` のような別ホストを誤って拾わないよう、
// 部分一致ではなくドット境界で判定する。
// FQDN 表記の末尾ドット (`youtube.com.`) は同じホストなので、照合時だけ落とす (#582)。
export function hostMatches(host: string, suffix: string): boolean {
  const h = host.replace(/\.$/, '')
  const s = suffix.replace(/\.$/, '')
  return h === s || h.endsWith(`.${s}`)
}

export function normalizeUrl(input: string): string {
  let u: URL
  try {
    u = new URL(input.trim())
  } catch {
    throw new HTTPException(400, { message: 'invalid url' })
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new HTTPException(400, { message: 'invalid url' })
  }
  // userinfo (user:pass@) は Jina 向け fetch 引数・ノート・R2 メタデータへ複製されるため拒否 (#305)
  if (u.username !== '' || u.password !== '') {
    throw new HTTPException(400, { message: 'invalid url' })
  }
  // X (旧 Twitter) ドメイン揺れの正規化
  // FQDN 表記の末尾ドットがあっても同じホストとして扱う (#585, #684)
  const host = u.hostname.replace(/\.$/, '')
  if (
    host === 'x.com' ||
    host === 'mobile.twitter.com' ||
    host === 'twitter.com' ||
    host === 'www.twitter.com' ||
    host === 'www.x.com'
  ) {
    u.hostname = 'x.com'
  }
  const hostScoped = new Set(
    HOST_SCOPED_TRACKING_PARAMS.filter(([suffix]) =>
      hostMatches(u.hostname, suffix),
    ).flatMap(([, params]) => params),
  )
  // searchParams.delete は残りのクエリまで再直列化する (%20→+、~→%7E 等) ため、
  // 生のクエリ文字列をペア単位で絞り込み、残す部分の順序とエンコードを保つ (#496)。
  if (u.search === '') {
    // 入力時点で空のクエリ (`/article?`) は search が '' でも `?` が残るので、
    // セッターで null にしてクエリなしの URL と同じキーに揃える (#631)
    u.search = ''
  } else {
    const pairs = u.search.slice(1).split('&')
    const kept = pairs.filter((pair) => {
      // URLSearchParams は先頭の `?` を区切りとして落とすため、`&` を前置して
      // キー自身の `?` (例: `?utm_source`) を保つ (#502)。
      const k = new URLSearchParams(`&${pair}`).keys().next().value
      return (
        k === undefined ||
        !(
          k.startsWith(TRACKING_PARAM_PREFIX) ||
          TRACKING_PARAMS.has(k) ||
          hostScoped.has(k)
        )
      )
    })
    if (kept.length !== pairs.length) {
      // search セッターは先頭の `?` を 1 つ除くため、`?` で始まるキーを保つよう前置する
      // 末尾の `&` 由来の空要素しか残らない場合は `?` ごと消す (#624)
      u.search = kept.every((pair) => pair === '') ? '' : `?${kept.join('&')}`
    }
  }
  // `:~:` 以降は fragment directive (WICG Text Fragments) で、記事の同定に使われない。
  // 手前の通常アンカーは残し、何も残らなければ `#` ごと消す (#764)
  const directiveStart = u.hash.indexOf(':~:')
  if (directiveStart !== -1) {
    const anchor = u.hash.slice(0, directiveStart)
    // セッターに '#' を渡すと空のフラグメントが残るため、'' にする
    u.hash = anchor === '#' ? '' : anchor
  }
  // 空のフラグメント (`/a#`) は hash が '' でも `#` が残るので、セッターで消して
  // フラグメントなしの URL と同じキーに揃える。値のあるアンカーは維持する (#635)
  if (u.hash === '') {
    u.hash = ''
  }
  // 末尾の / は残す/消すで割れるので触らない
  return u.toString()
}

export function hostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}
