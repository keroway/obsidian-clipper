# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

このリポジトリは Cloudflare Worker (Hono + TypeScript) の小さな Read It Later パイプライン。
利用者向け手順は `README.md` にある。設計判断の正典は `docs/adr/`、未実装の課題は `plans/` と GitHub Issue を参照する
（`HANDOFF.md` は MVP 時点の歴史的記録で、未実装リストではない）。
本ファイルは「読まないと分からない設計前提」と最低限の開発コマンドだけを置く。

## ツールチェーン

- **PM は bun**（keroway ワークスペースの標準は pnpm だが、このリポジトリは例外として bun を維持する）。
  理由: Worker 単体の小規模リポで bun のスクリプト実行・install が最速なことに加え、
  `bunfig.toml` の `minimumReleaseAge` によるサプライチェーン緩和が使えるため。
- **`bunfig.toml` の `minimumReleaseAge = 259200` (3 日)**: 公開から 3 日未満の npm 版を
  install / update 段階でブロックする（agent-assets#171、2026-08-14決定でワークスペース全体の
  水準に合わせ、従来の7日から短縮）。`bun update --latest` しても 3 日以内の最新版は
  取得されない（これは仕様であってバグではない）。緊急 patch を取り込みたいときだけ
  `minimumReleaseAgeExcludes` に個別追加する。CI の `bun install --frozen-lockfile` では
  age gate は効かない（lockfile 固定なので不要）。
- バージョンピン: `mise.toml` で bun をピン（node は不要）。タスクランナーは `justfile`
  （package.json scripts への薄い委譲のみ。`just --list` 参照）。

## Commands

依存導入とローカル開発は bun 推奨 (README に明記)、`npm` でも可。

- `bun install` — 依存導入。`prepare` スクリプトで `lefthook install` も自動実行され、pre-commit フックが有効化される。
- `bun run dev` — `wrangler dev`。動作確認の最短ループは `wrangler dev` + curl POST。
- `bun run typecheck` — `tsc --noEmit`。TypeScript strict を維持すること。
- `bun run lint` — Biome による lint/format チェック（CI と同条件）。`bun run check` で lint+format+import sort の全チェック、`bun run format` で自動修正。
- `bun run deploy` — `wrangler deploy`
- `bun run tail` — `wrangler tail` で本番ログ
- `bunx wrangler secret put SHARED_SECRET` — Bearer 認証用シークレット投入
- `bunx wrangler secret put JINA_API_KEY` — Jina Reader の API キー (任意。未設定でも動くが rate limit が緩くなる)
- `bunx wrangler secret put ANTHROPIC_API_KEY` — 要約を Anthropic に切り替える場合 (任意)。
  切替は実装済みで、`SUMMARY_PROVIDER=anthropic` かつこのキーがある場合のみ Anthropic を使い、
  どちらかが欠けると Workers AI にフォールバックする (`src/llm.ts`)

テストは vitest + `@cloudflare/vitest-plugin` で導入済み（`src/index.test.ts`）。追加テストを書く場合は同ファイルを参照。

**wrangler 設定の使い分け**: 本番 / dev 用は `wrangler.jsonc`、vitest 用は `wrangler.test.jsonc`（`vitest.config.ts` が `configPath` で参照）。メイン設定の `bucket_name` はプレースホルダのままなのでそのままではバリデーションに落ちるため、テスト用にダミーのバケット名・vars を差し替えた別ファイルにしている。R2 へは接続せず Miniflare がローカルでモックする。バインディングや vars を追加したら **両方の jsonc を更新**すること。

**pre-commit フック** (`lefthook.yml`): staged ファイルに対して `biome check --write`（自動修正して再ステージ）と、staged に `*.ts` があれば `tsc --noEmit` を並列実行する。`bun install` 後に自動で有効化されるが、有効化されていない clone では `bunx lefthook install` を一度実行すること。CI 側の `bun run lint`（`biome ci .`、write なし）とは役割が異なる — ローカルは自動修正、CI は検証のみ。

## Architecture

リクエスト 1 本 = R2 ファイル 1 本のパイプライン。実装は `src/index.ts` (Hono ルータ) を中心に、責務ごとに
`src/*.ts` に分割している (ADR 0009)。詳細は本ファイルの「ファイル地図」参照。

1. `POST /clip` を Hono で受ける。`bearerAuth` で `SHARED_SECRET` を検証、CORS は `*` (ブックマークレット / iOS ショートカットから叩く前提)。
2. `normalizeUrl()` で UTM / `gclid` / X の `?s` `?t` 等を除去し、`mobile.twitter.com` と `twitter.com` を `x.com` に揃える。除去対象は `utm_` 前置のキー全部と `TRACKING_PARAMS`。
3. `https://r.jina.ai/<URL>` で本文 Markdown を取得。`JINA_API_KEY` (secret) が設定されていれば `Authorization: Bearer` を付与して無料枠の rate limit を緩和する。未設定でも従来通り無認証で動作するが、初回から 429 に当たりやすいので推奨。
4. `ENABLE_SUMMARY === 'true'` かつ本文 200 文字超なら `summarize()` で Workers AI (`SUMMARY_MODEL`, 既定 `@cf/meta/llama-3.1-8b-instruct-fp8`) に投げる。
5. JST タイムスタンプ + サニタイズ済みタイトルで `YYYY-MM-DD_HHMMSS_<slug>.md` を組み立て、`${VAULT_PREFIX}${INBOX_FOLDER}/${filename}` を key として `c.env.VAULT.put`。
6. Obsidian 側は Remotely Save が R2 を pull することでノートを取り込む (Worker は Obsidian に直接触らない)。

**重複検知** (`src/url-index.ts`, ADR 0003 / 0010): `Inbox/.index/urls.json` に `sha1(url) → { path, createdAt }` を保持。同じ正規化済み URL が再クリップされ、**かつ index が指すファイルが R2 上に実在する**場合のみ `duplicate: true` を返す (`VAULT.head()` で確認)。Inbox から移動/削除済みなら再クリップを許可。index 更新は R2 の条件付き PUT (`onlyIf`) による楽観ロック (`writeUrlIndexCAS`) で、同時クリップの lost update を防ぐ。`?refresh=1` は重複を無視して新しいキーに新しいノートを保存し、index の `path` をそのキーに更新する (更新に失敗すると応答に `indexFailed: true` が付き、以前の `path` が残る)。既存ノートは上書きも削除もしない。

**失敗ポリシー**: 本文取得失敗 / 要約失敗のどちらも握り潰して 200 を返す。Jina 失敗時は `fetchErr` を本文セクションに残す。要約失敗は `console.warn` に加えて応答に `summaryFailed: true` を付け、`NOTIFY_WEBHOOK_URL` があれば Webhook でも通知する (本文取得・タグ生成・index 更新の失敗フラグは README の応答の節を参照)。URL とユーザメモだけでも保存されるのが MVP の合意なので、ここで HTTPException を投げないこと。
ノートの保存に成功すれば HTTP 200 / `ok: true` のままなので、モデル廃止などで要約が全件失敗しても、`summaryFailed` を見ないクライアントには**成功に見える**。`summarized: false` は要約が無効・本文が短い場合にも返るため、それだけでは失敗と判定できない。`NOTIFY_WEBHOOK_URL` を必ず設定し、要約欠落を疑うときは `wrangler tail` で `summarize failed` を見る (ADR 0013)。

**バインディング** (`wrangler.jsonc`):

- `VAULT` — R2Bucket。Remotely Save が使っている既存バケットをそのまま指定する前提。
- `AI` — Workers AI
- vars — `VAULT_PREFIX` (Remotely Save 側で prefix を使っているなら `MyVault/` のように末尾スラッシュ付き、無いなら `""`)、`INBOX_FOLDER` (既定 `Inbox`)、`ENABLE_SUMMARY`、`SUMMARY_MODEL`
- secret — `SHARED_SECRET`

## 設計上の不変条件

壊すと Obsidian 側 / Dataview / ファイル名が破綻するので注意:

- **frontmatter スキーマは Keep 移行スクリプトと共通**: `created` / `updated` / `source` / `source_url` / `source_title` / `tags` / `summary`。`source: web-clip` を変えると Dataview クエリが壊れる。`renderNote()` を編集する際はキー名を変えないこと。
- **Remotely Save は暗号化 OFF 前提**。暗号化を ON にすると Worker 直書きが Obsidian 側で読めない。README にも明記。
- **`VAULT_PREFIX` は空文字または末尾スラッシュ付きが正**。実行時は `src/vault-path.ts` の `resolveVaultPrefix()` が先頭スラッシュ除去 + 末尾スラッシュ補完をするので `MyVault` でも `MyVault/` と同じキーになる (#411)。キーは必ず `resolveVaultPrefix` 経由で組み立て、`VAULT_PREFIX` を直接連結しないこと。
- **`INVALID_FILENAME_RE` (`/[\\\/:*?"<>|\[\]#^`]/`)** は macOS / Windows / Obsidian 全部で安全な共通部分集合。緩めない。
- **時刻は JST 固定**。`jstStamp` / `jstIso` で `+9h` をオフセットしている。Worker は UTC で動くので `Date` を直接フォーマットしないこと。
- TypeScript strict / Wrangler v4 / Hono ^4 を維持 (HANDOFF 記載の前提)。
- **Wrangler v4 から `wrangler kv` / `wrangler r2` 系はデフォルト local モード**。本番 R2/KV を直接操作するときは `--remote` を明示する (例: `bunx wrangler r2 object get VAULT/Inbox/foo.md --remote`)。`dev` / `deploy` / `tail` / `secret` は従来通り。

## ファイル地図

- `src/index.ts` — Hono ルータ本体。`POST /clip` の Content-Type / ボディによる入力種別分岐と各ハンドラへの委譲のみに絞っている (ADR 0011 に伴うリファクタで責務別モジュールへ分離済み)。ロジックは以下に分割済み:
  - `src/bindings.ts` — `Bindings` 型 (循環 import 回避のため単独ファイル)
  - `src/url.ts` — `normalizeUrl` / `hostname`
  - `src/clip-input.ts` — `POST /clip` の入力種別判別 (URL / テキスト・Markdown / multipart, ADR 0011)
  - `src/fetch-article.ts` — Jina Reader 取得 + リトライ + Browser Rendering フォールバック (URL クリップ用)
  - `src/jina-body.ts` — Jina 応答のヘッダーのみ判定とタイトル抽出 (`isJinaHeaderOnly` / `extractJinaTitle`)。`scripts/compare-summary-models.ts` と共有
  - `src/text-clip.ts` — テキスト/Markdown クリップの本文生成 + R2 書き込み (ADR 0011)
  - `src/image-clip.ts` — 画像クリップの multipart パース・重複検知・R2 書き込み・インデックス更新 (CAS)・埋め込みノート生成 (ADR 0011)
  - `src/attachment.ts` — 画像添付の MIME/サイズ検証 (ADR 0011)
  - `src/json-body.ts` — JSON 経路のリクエストボディを上限付きで読み取り・UTF-8 fatal 検証して解析 (`readJsonWithLimit` / `readBodyWithLimit`, #237)
  - `src/multipart-utf8.ts` — 画像クリップ (multipart) の文字列パートが不正 UTF-8 を含まないかを生バイト列で検証 (#331)
  - `src/bounded-body.ts` — 外部 API 応答本文を上限付きで読む (`readTextWithLimit`) / 読まない本文の cancel (`releaseBody`) (#222, #270)
  - `src/error-body.ts` — 非 2xx 応答本文の先頭だけを上限付きで読みエラー詳細にする (`readErrorSnippet`, #225)
  - `src/llm.ts` — 要約・タグ生成 (Workers AI / Anthropic 呼び出し)
  - `src/prompts.ts` — 要約・タグ生成のプロンプト定数 (`scripts/compare-summary-models.ts` と共有)
  - `src/tags.ts` — タグ正規化・統合・ホスト名 allowlist
  - `src/note.ts` — `renderNote` / ファイル名サニタイズ
  - `src/r2-metadata.ts` — URL クリップの customMetadata 組み立て (R2 の 8,192 バイト上限, #800)
  - `src/url-index.ts` — URL/画像 重複検知インデックス (読み書き)
  - `src/notify.ts` — Webhook 通知
  - `src/observe.ts` — クリップ 1 件 1 行の構造化イベント (ADR 0012)。機密を載せない
  - `src/time.ts` — JST タイムスタンプ生成
  - `src/vault-path.ts` — `VAULT_PREFIX` の正規化 (`resolveVaultPrefix`, #411)
  - `src/raw-import.d.ts` — ファイルを文字列として読み込む `*?raw` import の型宣言 (`src/bookmarklet.test.ts` が使用)

  新規ユーティリティは責務に応じて該当モジュールに追加すること。どの責務にも属さない場合は新モジュールを切り出す。
- `wrangler.jsonc` — バインディング / vars。`bucket_name` は `REPLACE_WITH_YOUR_R2_BUCKET_NAME` のプレースホルダのままなので、デプロイ前に書き換えが必須。
- `client/bookmarklet.js` — Chrome 用ブックマークレットの未 minify 版 (`WORKER_URL` を書き換えて `SECRET` はダミーのまま minify → 手元で `SECRET` を置換 → ブックマーク URL に貼る)。
- `client/ios-shortcut.md` — iOS ショートカット組み立て手順 (ショートカットファイル自体は配布不可)。
- `README.md` — エンドユーザ向けセットアップ手順。
- `HANDOFF.md` — **MVP 時点の引き継ぎ記録（歴史的文書）**。当時の TODO 候補 7 件
  （URL 重複検知 / 要約モデル切替 / Jina フォールバック / タグ自動付与 / 失敗通知 / テスト / 観測性）は
  すべて実装済み。観測性は ADR 0012 の Workers Logs 構造化イベント（Logpush は不採用）。**現在の設計判断の正典は `docs/adr/`**
  であり、HANDOFF.md を未実装リストとして読まないこと。要約モデル比較 (#16/#17) の
  検証結果と Claude Agent SDK 不採用の経緯は、この文書にしかない情報として今も有効。
- `.claude/` — Claude Code の共有設定。Stop hook (`hooks/post-stop-check.sh`) が変更範囲に応じて
  `bun run lint` / `typecheck` / `test` をターン終了ごとに実行する (詳細は `.claude/README.md`)。

## 作業の進め方

- 機能追加は HANDOFF.md の方針通り、まず `docs/adr/` に ADR を書いてから着手（`docs/adr/0000-template.md` をコピーして使う）。
- 動作確認の最短ループ:

  ```
  bun run dev
  curl -X POST http://127.0.0.1:8787/clip \
    -H "Authorization: Bearer <SHARED_SECRET>" \
    -H "Content-Type: application/json" \
    -d '{"url":"https://example.com/article","tags":["test"]}'
  ```

- iOS では Obsidian 起動時にしか Remotely Save が pull しない。「クリップ即時反映」は仕様外なので、即時性を担保する設計に倒さないこと。

## Codex 向け運用ルール

Codex 向けの横断運用ルールは `keroway/CLAUDE.md` ではなく
[agent-assets `docs/codex-common-instructions.md`](https://github.com/keroway/agent-assets/blob/main/docs/codex-common-instructions.md)
を正典とする（Codex は git ルートより上の AGENTS.md を読まないため）。

## Multi-agent claim protocol (all agents, including cloud agents)

Before working on any GitHub issue in this repository:

1. Skip issues that have an assignee, or any of these labels:
   `in-progress` / `needs-refinement` / `blocked` / `needs-human` /
   `needs-triage` / `needs-info`, or an `agent:<other-agent>` label
   (one not matching your own name). Do not comment on or relabel them.
2. To claim an issue: assign yourself, add `in-progress` plus your
   attribution label — `agent:claude`, `agent:codex`, `agent:pi`,
   `agent:goose`, or `agent:dots` for OpenAI cloud agents — and leave a
   comment with your branch name.
3. On finish or abort: remove `in-progress` and your `agent:*` label.
4. Re-check labels, assignee, and open PRs right before opening a PR;
   if another agent claimed the issue meanwhile, withdraw your work.
5. Never touch issues labeled `needs-human`. Never force-push.

Canonical: agent-assets/docs/agents/claim-protocol.md
