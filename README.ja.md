# obsidian-clipper

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Hono](https://img.shields.io/badge/Hono-4.x-E36002?logo=hono&logoColor=white)](https://hono.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) | 日本語

Cloudflare R2 上の Obsidian Vault に、Web ページを Markdown ファイルとして保存するセルフホスト型 Cloudflare Worker です。[Remotely Save](https://github.com/remotely-save/remotely-save) で Obsidian と R2 を同期しているユーザーが、自分で読んで変更できる Read It Later パイプラインとして使うことを想定しています。

Worker はショートカット、ブックマークレット、スクリプトなどから URL を受け取り、URL 正規化、Jina Reader による本文 Markdown 取得、Workers AI または Anthropic による任意の要約、R2 へのノート保存を行います。Obsidian 側は Remotely Save の同期でファイルを取得します。

> [!important]
> これはホスティング済みサービスやインストール済みアプリではありません。自分の Cloudflare アカウントにデプロイして使うリファレンス実装です。
>
> 利用には次の前提があります。
>
> - Cloudflare Workers と R2 を扱えること
> - `git`、`bun` または `npm`、`wrangler` などの CLI を使えること
> - Obsidian と Remotely Save で R2 バケットを同期していること
> - iOS ショートカット、Android HTTP Shortcuts、ブックマークレット、自作スクリプトなどのクライアントを自分で設定できること
>
> すぐ使えるリーダーアプリが必要な場合は、Readwise Reader、Instapaper、Raindrop.io などの既製サービスのほうが適しています。このリポジトリは、自分のインフラで動かしたいユーザー向けです。

## 目次

- [特徴](#特徴)
- [技術スタック](#技術スタック)
- [動作概要](#動作概要)
- [リクエストフロー](#リクエストフロー)
- [生成される Markdown](#生成される-markdown)
- [前提条件](#前提条件)
- [セットアップ](#セットアップ)
- [API リファレンス](#api-リファレンス)
- [設定リファレンス](#設定リファレンス)
- [クライアント](#クライアント)
- [運用上のメモ](#運用上のメモ)
- [既知の制約](#既知の制約)
- [ロードマップ](#ロードマップ)
- [観測性](#観測性)
- [コントリビューション](#コントリビューション)
- [ライセンス](#ライセンス)

## 特徴

- iOS ショートカット、Android HTTP Shortcuts、ブラウザのブックマークレット、`curl`、自作スクリプトから `POST /clip` で保存できます。
- 同じ `POST /clip` エンドポイントで、プレーンテキスト/Markdown のメモ (JSON ボディ) や画像 (`multipart/form-data`) もクリップできます (ADR 0011)。
- `created`、`updated`、`source`、`source_url`、`source_title`、`tags`、`summary` を含む Dataview 向けの frontmatter 付き Markdown を保存します。
- 既定では Workers AI、設定時は Anthropic Claude Haiku 4.5 で要約できます。Anthropic 経路が失敗した場合は Workers AI に 1 回フォールバックします。
- ホスト名 allowlist からタグを付与できます。正規化後に有効な手動タグが残らない場合に限り、本文から最大 3 個の LLM タグを生成する設定もあります(`!!!` のように正規化後に空になるタグは除外されるため、生成の抑止になりません)。
- 本文抽出には Jina Reader を使います。`JINA_API_KEY` を設定すると rate limit が緩和されます。429 または 503 の場合はリトライし、設定済みなら Cloudflare Browser Rendering にフォールバックします。
- `utm_*`、`gclid`、X/Twitter の共有パラメータなどを除去して URL を正規化します。`twitter.com`、`www.twitter.com`、`mobile.twitter.com`、`www.x.com` は `x.com` に揃えます。テキストフラグメント (`#:~:text=...`) は除去し、`:~:` より前のアンカーは残します。
- Cloudflare Secrets に保存した共有シークレットで Bearer 認証を行います。
- Remotely Save が使う R2 バケットへ直接書き込みます。通常は `Inbox/` 配下に保存します。
- 個人利用では Cloudflare の無料枠内に収まる想定です。
- Worker 本体は `src/index.ts`、テストは `src/index.test.ts` にあります。

## 技術スタック

| 分類 | 技術 | 用途 |
| --- | --- | --- |
| ランタイム | [Cloudflare Workers](https://developers.cloudflare.com/workers/) | V8 isolate 上のエッジ実行環境 |
| Web フレームワーク | [Hono 4.x](https://hono.dev/) | ルーティング、`bearerAuth`、CORS ミドルウェア |
| 言語 | [TypeScript 7.x](https://www.typescriptlang.org/) | strict モードの実装 |
| パッケージマネージャ | [Bun 1.x](https://bun.sh/) または npm | 依存導入とスクリプト実行 |
| CLI | [Wrangler 4.x](https://developers.cloudflare.com/workers/wrangler/) | ローカル開発、デプロイ、Secrets 管理 |
| オブジェクトストレージ | [Cloudflare R2](https://developers.cloudflare.com/r2/) | Remotely Save と共用する Vault ストレージ |
| 既定の LLM | [Workers AI](https://developers.cloudflare.com/workers-ai/) (`@cf/meta/llama-3.1-8b-instruct-fp8`) | 任意の要約生成 |
| 任意の LLM | [Anthropic Claude Haiku 4.5](https://docs.anthropic.com/) | 代替の要約プロバイダ |
| 本文抽出 | [Jina Reader](https://jina.ai/reader/) | URL から Markdown への変換 |
| Vault 同期 | [Remotely Save](https://github.com/remotely-save/remotely-save) | Obsidian と R2 の同期 |

## 動作概要

クライアントが Worker に URL を送ると、Worker が 1 つの Markdown ファイルを R2 に書き込みます。Worker は Obsidian に直接 push しません。Obsidian は Remotely Save の同期時にファイルを取得します。

```mermaid
flowchart LR
    subgraph Clients[Clients]
        iOS[iOS Shortcut]
        Android[Android HTTP Shortcuts]
        Mac[Safari share sheet]
        Chrome[Chrome bookmarklet]
        Curl[curl or custom script]
    end

    subgraph Cloudflare[Cloudflare Edge]
        Worker[obsidian-clipper Worker<br/>Hono and TypeScript]
        R2[(R2 Bucket<br/>Vault/Inbox/*.md)]
        AI[Workers AI<br/>Llama 3.1 8B]
    end

    subgraph External[External services, optional]
        Jina[Jina Reader<br/>r.jina.ai]
        Anthropic[Anthropic API<br/>Claude Haiku 4.5]
    end

    subgraph Obsidian[Local or mobile]
        Vault[Obsidian vault<br/>Remotely Save]
    end

    iOS -- "POST /clip" --> Worker
    Android -- "POST /clip" --> Worker
    Mac -- "POST /clip" --> Worker
    Chrome -- "POST /clip" --> Worker
    Curl -- "POST /clip" --> Worker

    Worker -- "Fetch Markdown" --> Jina
    Worker -- "Summarize / tag by default" --> AI
    Worker -. "Summarize / tag when configured" .-> Anthropic
    Worker -- "PUT key=Inbox/*.md" --> R2

    R2 -- "Pull through Remotely Save" --> Vault

    classDef edge fill:#F38020,color:#fff,stroke:#B5601A;
    classDef ext fill:#0f766e,color:#fff,stroke:#0a5752;
    classDef ai fill:#D97757,color:#fff,stroke:#9C4C39;
    class Worker,R2,AI edge;
    class Jina ext;
    class Anthropic ai;
```

## リクエストフロー

本文取得や要約が失敗しても、クリップ自体は失敗扱いにしません。Worker は `200 OK` を返し、URL と、送信されたメモ (`note`)・抜粋 (`selection`) を保存します。欠けるのは記事本文だけで、本文抽出失敗時はエラー内容を本文セクションに残します。

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant W as Worker
    participant J as Jina Reader
    participant L as LLM
    participant R as R2 Bucket
    participant O as Obsidian

    C->>W: POST /clip with Bearer token and JSON body
    W->>W: Authenticate and normalize URL

    W->>J: GET https://r.jina.ai/<URL>
    alt Fetch succeeds
        J-->>W: Markdown content
    else Fetch fails
        J--xW: Store fetchErr for the note body
    end

    opt ENABLE_SUMMARY=true and content is long enough
        W->>L: Generate summary
        alt Anthropic path fails
            L--xW: Fall back to Workers AI once
        else Summary succeeds
            L-->>W: Summary text
        end
    end

    W->>W: Render frontmatter and Markdown note
    W->>R: PUT VAULT_PREFIX + INBOX_FOLDER/filename
    R-->>W: OK
    W-->>C: {ok, path, bytes, summarized}

    Note over R,O: Obsidian sees the note on the next Remotely Save pull
    R-->>O: Pull
```

## 生成される Markdown

保存されるノートは次のスキーマを使います。`source: web-clip` は他のインポート済みノートと一緒に検索・集計できるよう固定しています。

```markdown
---
created: 2026-05-21T12:34:56+09:00
updated: 2026-05-21T12:34:56+09:00
source: web-clip
source_url: "https://example.com/article"
source_title: "記事タイトル"
tags:
  - "clipped"
  - "ios"
summary: "3 から 5 文の要約。"
---

# 記事タイトル

<https://example.com/article>

> [!note] メモ
> クライアントから送ったメモ

## 要約
3 から 5 文の要約。

## 抜粋
> ページ上で選択していたテキスト

## 本文
(Jina Reader で抽出した Markdown)
```

ファイル名は `YYYY-MM-DD_HHMMSS_<slugged-title>_<uniq>.md` です。`<uniq>` は毎回変わるランダムな8文字のサフィックス（`crypto.randomUUID().slice(0, 8)`）で、固定文字列ではありません。タイムスタンプは JST 固定で、このサフィックスと合わせて同じ URL を複数回保存しても上書きされません。

## 前提条件

- [Cloudflare アカウント](https://dash.cloudflare.com/sign-up)
- Obsidian Vault 用に Remotely Save で使っている既存の R2 バケット
  - Remotely Save の暗号化は無効にしてください。Worker は R2 に平文 Markdown を直接書き込むため、この構成では暗号化済みオブジェクトを Obsidian 側で読めません。
- [Bun](https://bun.sh/) 1.x、または Node.js 22.19.0 以上と npm
  - Wrangler は Node.js 22.19.0 未満では起動しません。Bun を使う場合も同じで、`PATH` に `node` があると Bun はその `node` で Wrangler を実行します。
- 任意: [Jina Reader API キー](https://jina.ai/api-dashboard/)。rate limit 緩和用
- 任意: [Anthropic API キー](https://console.anthropic.com/)。Anthropic 要約用

## セットアップ

### 1. リポジトリを clone して依存を入れる

```bash
git clone https://github.com/keroway/obsidian-clipper.git
cd obsidian-clipper
bun install            # または: npm install
```

`bun install` は `prepare` スクリプトも実行し、staged ファイルに対して
`biome check --write` と `tsc --noEmit` を走らせる
[lefthook](https://github.com/evilmartians/lefthook) の pre-commit フックを
インストールします。フックが有効化されていない場合(手動で `npm install`
した場合など)は、`bunx lefthook install` を一度実行してください。

### 2. Cloudflare にログインする

```bash
bunx wrangler login
```

### 3. `wrangler.jsonc` を編集する

`bucket_name` を Remotely Save と同じ R2 バケット名に変更します。

バケット内で Vault prefix を使っている場合は、`VAULT_PREFIX` に `"MyVault/"` のような値を設定します。末尾スラッシュが無くても自動で補完されます。末尾スラッシュは 1 個までにしてください。2 個以上はキーにそのまま残り (`MyVault//Inbox/...`)、警告ログを出すだけです。`VAULT_PREFIX`・`INBOX_FOLDER`・`ATTACHMENTS_FOLDER` の途中にある連続スラッシュも同じ扱いです。設定を直しても、以前のキーに保存済みのファイルは移動しません。prefix を使っていない場合は `""` のままにします。

バケット名やフォルダは Obsidian の Remotely Save 設定の S3-compatible storage で確認できます。

### 4. 共有シークレットを登録する

```bash
bunx wrangler secret put SHARED_SECRET
```

長いランダム文字列を使います。同じ値をブックマークレット、ショートカット、スクリプト側にも設定します。

```bash
openssl rand -base64 32
```

### 5. 任意: Jina Reader API キーを登録する

キーなしでも動きますが、無認証リクエストは rate limit に当たりやすくなります。

```bash
bunx wrangler secret put JINA_API_KEY
```

### 6. 任意: Anthropic API キーを登録する

Workers AI ではなく Anthropic を LLM プロバイダとして使う場合に設定します。プロバイダの選択は要約と自動タグ生成の両方に共通です。

```bash
bunx wrangler secret put ANTHROPIC_API_KEY
```

その後、`wrangler.jsonc` の `vars.SUMMARY_PROVIDER` を `"anthropic"` にしてデプロイします。既定の Anthropic モデルは `claude-haiku-4-5-20251001` です。`vars.ANTHROPIC_MODEL` で変更できます。

> [!warning]
> `ENABLE_SUMMARY=false` にしても、記事内容の Anthropic への送信は止まりません。自動タグ生成は `ENABLE_AUTO_TAGS` で別に制御します。`SUMMARY_PROVIDER=anthropic` かつ `ANTHROPIC_API_KEY` 設定済みで、`ENABLE_SUMMARY=false`、`ENABLE_AUTO_TAGS=true` の場合、有効な手動タグがなく、`clipped` とホストタグを加えても 8 タグの上限に空きがあり、取得本文が 200 文字 (UTF-16 コード単位) を超える URL クリップは、要約をスキップしてもタグ生成のために同じ `ANTHROPIC_MODEL` で Anthropic を呼びます。送信するのは本文の抜粋 (UTF-16 で最大 6,000 単位) と、タイトルがあればその内容 (最大 200 単位) です。

LLM の呼び出し (Anthropic と Workers AI) を両方とも止めるには、`wrangler.jsonc` で両機能を無効にしてデプロイします。

```jsonc
"vars": {
  "ENABLE_SUMMARY": "false",
  "ENABLE_AUTO_TAGS": "false"
}
```

この例は関係する 2 つのキーだけを示しています。他の `vars` は残してください。

Anthropic 経路が 4xx、5xx、または 30 秒タイムアウトで失敗した場合、Worker は Workers AI に 1 回フォールバックします。Workers AI での要約が成功した場合は、`NOTIFY_WEBHOOK_URL` (設定時) に縮退通知を送ります。Workers AI も失敗する、または空の要約を返した場合は、縮退通知ではなく要約失敗通知を送ります。いずれの場合もクリップは保存されます。

### 7. 任意: Browser Rendering フォールバックを設定する

Jina Reader が 429 または 503 を返した場合、Worker は指数バックオフでリトライします。それでも失敗した場合、次の 2 つの secret が設定されていれば Cloudflare Browser Rendering の `POST /markdown` エンドポイントを使えます。

```bash
bunx wrangler secret put CF_ACCOUNT_ID
bunx wrangler secret put BROWSER_RENDERING_API_TOKEN
```

ハッシュルート URL (フラグメントが `#/` または `#!` で始まるもの) は、フラグメントが Jina Reader に届かないため Jina には送りません。Browser Rendering を直接使い、未設定の場合は記事本文なしで保存して取得失敗扱いにします。URL と、送信されたメモ (`note`)・抜粋 (`selection`) は保存されます。

どちらかが未設定ならフォールバックは無効です。Browser Rendering は JavaScript 依存のページに有効な場合がありますが、レイテンシ増加と Cloudflare の利用料金に注意してください。取得経路は R2 オブジェクトの `customMetadata.via` に `jina`、`jina-retry`、`browser-rendering` のいずれかで記録されます。URL クリップは正規化した URL も `customMetadata.url` に記録しますが、`source` や `via` を含む custom metadata 全体のキーと値の合計 (UTF-8 バイト数) が R2 の上限である 8,192 バイトを超える場合は、`customMetadata.url` を省略します (URL が約 8 KB になる非常に長い場合です)。その場合も、URL の全文はノートの `source_url` に残ります。

### 8. 強く推奨: 失敗通知の Webhook を登録する

```bash
bunx wrangler secret put NOTIFY_WEBHOOK_URL
```

Discord や Slack 互換の Webhook URL を設定します。未設定でも Worker は動きますが、**失敗通知は一切送られません**。本文取得、要約、タグ生成が失敗してもクリップは保存されて成功が返るため、モデル廃止などの異常に気づけないことがあります ([ADR 0013](docs/adr/0013-model-deprecation-silent-failure.md))。

### 9. デプロイする

```bash
bunx wrangler deploy
```

デプロイ後は、登録済み secret の一覧に `NOTIFY_WEBHOOK_URL` があることを確認します。

```bash
bunx wrangler secret list
```

次のような Worker URL を控えておきます。

```text
https://obsidian-clipper.<your-subdomain>.workers.dev
```

### 10. curl で確認する

```bash
curl -X POST https://obsidian-clipper.<your-subdomain>.workers.dev/clip \
  -H "Authorization: Bearer <SHARED_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://blog.cloudflare.com/workers-ai-update/","tags":["test"]}'
```

レスポンス例:

```json
{ "ok": true, "path": "MyVault/Inbox/2026-05-21_123456_Workers-AI-Update_a1b2c3d4.md", "bytes": 5824, "summarized": true }
```

部分的に失敗した場合も HTTP 200 / `ok: true` のままで、真のときだけ真偽値フラグが追加されます: `fetchFailed` (本文取得失敗)、`summaryFailed` (要約失敗)、`tagsFailed` (タグ生成失敗)、`indexFailed` (ノートは保存済みだが重複検知インデックスの更新に失敗。`indexFailReason` は `corrupted` か `storage-error`。画像クリップでも付与)。自由形式の理由文字列は含まれません (固定分類の `indexFailReason` のみ)。詳細は Webhook か `wrangler tail` で確認してください。`summarized: false` だけでは、要約が無効・本文が短いケースと失敗を区別できません。

次回の Remotely Save 同期後、`Inbox/` にノートが表示されます。

### 11. クライアントを設定する

- Chrome: [`client/bookmarklet.js`](./client/bookmarklet.js) の `WORKER_URL` を設定し、`SECRET` はダミー値のまま minify してから、手元でダミー値を置換してブックマーク URL として保存します ([Chrome ブックマークレット](#chrome-ブックマークレット) を参照)。
- iPhone または Mac: [`client/ios-shortcut.md`](./client/ios-shortcut.md) を参照してください。
- Android: [`client/android-shortcut.md`](./client/android-shortcut.md) を参照し、HTTP Shortcuts を設定してください。

## API リファレンス

### `POST /clip`

書き込み用の唯一のエンドポイントです。`GET /` は簡単な使い方テキストを返します。
Worker は `Content-Type` とボディの内容によって 3 種類の入力 (ADR 0011) を
振り分けます: URL クリップ、テキスト/Markdown クリップ、画像クリップ。

#### リクエストヘッダ

| ヘッダ | 必須 | 値 |
| --- | --- | --- |
| `Authorization` | はい | `Bearer <SHARED_SECRET>` |
| `Content-Type` | 画像クリップのみ | `multipart/form-data` (必須。画像経路を選びます)。URL / テキストクリップでは `application/json` を推奨 |

`Content-Type` が `multipart/form-data` で始まらないリクエストは JSON として読み取ります。そのため現行の実装は、ヘッダーを省略した JSON ボディも受理します。

#### URL クリップ (`Content-Type: application/json`、`url` あり)

| フィールド | 型 | 必須 | 説明 |
| --- | --- | --- | --- |
| `url` | `string` | はい | 保存対象 URL。トラッキングパラメータは自動で除去されます (`MAX_TEXT_CLIP_BYTES`、既定 1 MiB まで。正規化の前後両方でチェック; #189)。 |
| `title` | `string` | いいえ | 明示的なタイトル。未指定時は抽出されたタイトルを使います (`MAX_TEXT_CLIP_BYTES`、既定 1 MiB まで; #178)。 |
| `selection` | `string` | いいえ | ページ上で選択していたテキスト。引用ブロックとして保存されます (`MAX_TEXT_CLIP_BYTES` まで; #178)。 |
| `note` | `string` | いいえ | ユーザーメモ。`> [!note]` callout として保存されます (`MAX_TEXT_CLIP_BYTES` まで; #178)。 |
| `tags` | `string[]` | いいえ | 追加タグ。`clipped`、allowlist タグ、任意の LLM タグと統合されます。リクエストで指定できるのは最大 100 件で (101 件以上は `413`; #237)、正規化・統合後に応答とノートへ載るのは `clipped` を含めて最大 8 件です。[タグの制限](#タグの制限)も参照してください。 |

JSON リクエストボディ全体の上限は `36 × MAX_TEXT_CLIP_BYTES + 64 KiB` (6 フィールド × `\uXXXX` エスケープによる最大 6 倍の膨張を見込んだ受信前の上限) で、`Content-Length` が無くても読み取り中に `413` で拒否されます (#237, #337)。解析後の `MAX_TEXT_CLIP_BYTES` は、そのクリップが使うフィールドに個別に適用されます。URL クリップでは `url`、`title`、`selection`、`note`、`tags` (全タグの合計) です。使わないフィールド (`markdown` / `text` / `image` / `embed`) にはフィールド単位の上限がなく、ボディ全体の上限にだけ数えられます。

`MAX_TEXT_CLIP_BYTES` (既定 1 MiB) は、URL から取得した記事本文 (Jina Reader の応答、または Browser Rendering が返す Markdown) にも適用されます。入力フィールドの超過は `413` になりますが、取得本文の超過はエラー応答にしません。最終的に本文を取得できなかった場合は HTTP 200 で `ok: true`、`fetchFailed: true` を返し、超過した本文は含めず、URL とメモ (`note`)・抜粋 (`selection`) を保存します。

##### タグの制限

URL クリップとテキスト/Markdown クリップの `tags` に共通です。

- 配列の要素が 100 件を超えると `413` (`too many tags`) です。文字列でない要素も件数に数えます。
- 文字列要素の UTF-8 バイト数の合計が `MAX_TEXT_CLIP_BYTES` を超えると `413` (`tags too large`) です。
- その後は要素ごとに処理し、リクエストは失敗にしません。正規化前の長さが UTF-16 で 1000 単位を超える要素は捨てます。正規化 (NFKC、小文字化、空白の `-` への置換、記号と絵文字の除去) の結果が空になる要素も捨てます。Obsidian のタグには数字以外の文字が 1 つ以上必要なので、正規化後に数字だけになる要素 (`2026` など) も捨てます。`2024-01` や `y2026` は残ります。`/` は Obsidian のネストタグ (`project/alpha`) の区切りとして残します。連続する `/` は 1 つにまとめ、先頭と末尾の `/` は除き、各階層の前後の `-` `_` も除きます。正規化後のタグは UTF-16 で最大 60 単位に切り詰めます。この棄却や切り詰めは通知しないので、応答の `tags` で確認してください。

`url` が空でない文字列なら URL クリップになり、併せて送った `markdown` / `text` / `image` / `embed` は保存されません (`image` / `embed` は画像クリップ専用です)。いずれかが空でない文字列の場合は `console.warn` を出し、`NOTIFY_WEBHOOK_URL` を設定していれば Webhook でも通知します (フィールド名のみ; #671)。

`source: web-clip` frontmatter で `INBOX_FOLDER` 配下に保存されます。

#### テキスト/Markdown クリップ (`Content-Type: application/json`、`url` なし)

| フィールド | 型 | 必須 | 説明 |
| --- | --- | --- | --- |
| `markdown` | `string` | `markdown`/`text` のいずれか | Markdown 本文。`## 本文` 配下にそのまま埋め込まれます (`MAX_TEXT_CLIP_BYTES`、既定 1 MiB まで)。 |
| `text` | `string` | `markdown`/`text` のいずれか | プレーンテキスト本文 (`markdown` が無いか空白だけで、`text` に空白以外の内容がある場合に使用。上限は `markdown` と同じ)。 |
| `title` | `string` | いいえ | 明示的なタイトル。前後の空白は除去します。未指定または除去後に空の場合は、本文の最初の非空行、次に note にフォールバックします (`markdown` では先頭の frontmatter・区切り線・コードフェンス行を飛ばします)。100 コードポイントへの切り詰めは自動補完したタイトルだけに適用します。明示したタイトルは切り詰めませんが、上限は `MAX_TEXT_CLIP_BYTES` バイトです (#178)。 |
| `note` | `string` | いいえ | ユーザーメモ。`> [!note]` callout として保存されます (`MAX_TEXT_CLIP_BYTES` まで; #178)。 |
| `tags` | `string[]` | いいえ | 追加タグ。`clipped` と統合されます (URL/本文取得を行わないため、ホスト名/LLM タグは付きません)。[タグの制限](#タグの制限)が適用されます。 |

ボディ全体の上限は URL クリップと同じです。解析後の `MAX_TEXT_CLIP_BYTES` は、本文として選んだ `markdown` または `text`、`title`、`note`、`tags` (全タグの合計) に適用されます。使わないフィールド (選ばれなかった `markdown` / `text`、`selection`、`image`、`embed`) は個別には検査せず、ボディ全体の上限にだけ数えます。`selection` / `image` / `embed` に空でない文字列があると、保存せずに `console.warn` を出し、`NOTIFY_WEBHOOK_URL` を設定していれば Webhook でも通知します (フィールド名のみ; #671, #782)。

本文の選択と受理の条件:

- 空白以外の内容がある `markdown` を最優先し、無ければ空白以外の内容がある `text` を使います。両方に空白以外の内容がある場合、`text` は保存されず、`console.warn` を出し、`NOTIFY_WEBHOOK_URL` を設定していれば Webhook でも通知します (フィールド名のみ; #683)。
- `markdown`/`text` の少なくとも一方は空でない文字列である必要があります。`note` だけを送る場合や、`markdown`/`text` が空文字列で `note` がある場合は `400` です。
- どちらにも空白以外の内容が無い場合は、`note` に空白以外の内容があるときだけ受理します (メモのみのクリップ。例: `{"text": " ", "note": "メモ"}`)。それ以外は `400` です。

`selection` は URL クリップ専用で、ここでは保存されません。空でない文字列を送ると `console.warn` を出し、`NOTIFY_WEBHOOK_URL` を設定していれば Webhook でも通知します (フィールド名のみ; #671)。

`source: text-clip` frontmatter (`source_url` なし) で `INBOX_FOLDER` 配下に保存されます。
要約・自動タグ・URL ベースの重複検知は行われません。

#### 画像クリップ (`Content-Type: multipart/form-data`)

| フィールド | 型 | 必須 | 説明 |
| --- | --- | --- | --- |
| `image` | File | はい | 画像ファイル。許可される形式: PNG、JPEG、GIF、WEBP (`MAX_IMAGE_BYTES`、既定 10 MiB まで)。 |
| `title` | テキストフィールド | いいえ | 埋め込みノート (任意) 用のタイトル。 |
| `note` | テキストフィールド | いいえ | 埋め込みノート (任意) 用のメモ。 |
| `tags` | テキストフィールド | いいえ | 埋め込みノート (任意) 用のタグ。半角カンマ (`,`)、読点 (`、`)、全角カンマ (`，`) で区切ります。区切った要素は 100 個までで、末尾の区切り文字の後ろなどの空要素も数えます。超過した場合は画像も保存せず `413` (`too many tags`) を返します。 |
| `embed` | テキストフィールド | いいえ | `1` を指定 (または `title`/`note`/`tags` のいずれかを指定) すると、画像を `![[...]]` で埋め込んだノートも `INBOX_FOLDER` に生成します。既定では省略され、画像のみ保存されます。 |

埋め込みノートのファイル名は `title` (前後の空白は除き、`source_title` にも同じ値を保存) から作ります。`title` が無いか空白だけの場合は画像のファイル名から作ります。画像ファイル自体の名前は、常にアップロードしたファイル名から作ります。

`image` / `embed` / `title` / `note` / `tags` はそれぞれ 1 個までです。この 5 項目で同名のパートを複数送ると、何も保存せず `400` を返します。

`url` / `selection` / `markdown` / `text` は画像クリップでは使いません。内容があっても保存せず、フィールド名を警告ログと Webhook で通知します (クリップ自体は保存します)。この 4 項目は、同名のパートが複数あること自体はエラーになりません。

multipart リクエストの本文全体にも、`MAX_IMAGE_BYTES + 3 × MAX_TEXT_CLIP_BYTES + 8192` バイト (既定値では 13,639,680 バイト) の上限があります。画像だけでなく、boundary、各パートのヘッダー、すべてのフィールド (使わないフィールドを含む) を数えます。`Content-Length` が無くても読み取り中に制限し、超過した場合は何も保存せず `413` (`request body too large`) を返します。

`413` の `error` で原因を区別できます。

- `request body too large`: 本文全体が上限を超えています。画像が大きすぎて本文全体の上限も超える場合は、`image too large` ではなくこちらになります。
- `image too large`: 本文全体は上限内で、画像ファイル単体が `MAX_IMAGE_BYTES` を超えています。
- `title too large` / `note too large`: 本文全体は上限内で、そのフィールドが `MAX_TEXT_CLIP_BYTES` を超えています (フィールドごとに判定)。

画像クリップの `tags` フィールドには次の入力上限があります。いずれも何かを保存する前に検査するため、超過すると `413` を返し、**画像も保存されません**。

- 区切り文字を含む文字列全体が UTF-8 で `MAX_TEXT_CLIP_BYTES` バイト以下であること (`tags too large`)。
- 3 種類の区切り文字すべてで分割した要素が 100 個以下であること (`too many tags`)。末尾の区切り文字の後ろの空要素も数えます。

これらの上限は、ノートに保存するタグを 8 個 (`clipped` を含む) に切り詰める処理とは別です。8 個の上限はエラーを返さず、超過分を切り捨てます。

埋め込みノートを生成した場合、レスポンスには `tags` (上限適用後にノートへ保存した最終リスト) も含まれます。テキストクリップのレスポンスにも常に `tags` が含まれます。

画像は保存できたが埋め込みノートの PUT に失敗した場合、500 ではなく部分成功として `{ ok: true, path, bytes, embedded: false, noteFailed: true }` を返します (保存済み画像の `path` は返り、`notePath` は含まれず、`NOTIFY_WEBHOOK_URL` が設定されていれば失敗通知を送ります)。同じ画像を埋め込み指定付きで再送すると、後述の「保存済み画像を再利用する条件」を満たす場合は重複経路でノートが作成されます。満たさない場合は画像が改めて保存されます。その重複経路でもノートの PUT が失敗した場合は、同様に 500 ではなく `{ ok: false, duplicate: true, path, embedded: false, noteFailed: true }` を返し、同じ Webhook 通知を送ります。

画像はバイナリのまま `ATTACHMENTS_FOLDER` (既定 `Attachments`) 配下に保存されます。
重複検知は画像バイト列の SHA-1 ハッシュに基づき、URL クリップと同じインデックスを
使い回します。`?refresh=1` を付けると無視できます。

保存済み画像を再利用する条件は、次のすべてを満たす場合だけです: リクエストに `?refresh=1` が無い、重複インデックスに画像ハッシュの登録がある、登録先のファイルが R2 上に現存する。満たさない場合 (画像を削除・移動した後など) は、画像バイト列が新しいファイルとして保存されます。インデックスの登録は、更新に成功した場合に新しいパスになります (失敗した場合はレスポンスに `indexFailed: true` が付きます)。

レスポンスに `indexFailed: true` があった場合、新しく保存したパスは記録されていません。このあと `?refresh=1` を付けずに再送した場合の動作は、同じハッシュの有効な登録 (ファイルが現存するもの。例えば `?refresh=1` より前の保存による登録) がインデックスに残っているかで決まります。残っていればその古い画像が再利用され、残っていなければ画像が改めて保存されます。

保存済み画像を再利用する場合に、`embed` に `1` が指定されるか、`title`/`note`/`tags` のいずれかが指定されると、画像自体は再アップロードされませんが、既存画像を参照する新しい埋め込みノートが作成されます (`{ ok: false, duplicate: true, path, embedded: true, notePath, tags }`)。埋め込み指定が無い場合の重複は `{ ok: false, duplicate: true, path, embedded: false }` のみを返します。

#### レスポンス

| ステータス | 内容 |
| --- | --- |
| `200` | 成功 JSON または重複 JSON |
| `400` | `{ ok: false, error: 'invalid JSON body' \| 'url, or markdown/text is required' \| 'invalid url' \| 'invalid multipart body' \| 'invalid UTF-8 in multipart field' \| 'image file is required' \| 'only one image file is allowed' \| 'only one embed field is allowed' \| 'only one title field is allowed' \| 'only one note field is allowed' \| 'only one tags field is allowed' \| 'attachments folder contains characters not allowed in wiki links (# ^ \| [ ])' \| 'Bad Request' }`（`'Bad Request'` は `Authorization` ヘッダーの形式不正） |
| `401` | `{ ok: false, error: 'Unauthorized' }` |
| `413` | `{ ok: false, error: 'image too large' \| 'text clip too large' \| 'title too large' \| 'note too large' \| 'selection too large' \| 'url too large' \| 'tags too large' \| 'too many tags' \| 'request body too large' }` |
| `415` | `{ ok: false, error: 'unsupported image type' }` |
| `500` | `{ ok: false, error: "internal error" }` (固定メッセージ。未処理例外の本文は返しません) |

Jina Reader や要約の失敗は、URL クリップにおいてもエラーステータスにしません。Worker は失敗内容をノートまたはログに残し、クリップを保存します。

## 設定リファレンス

### `wrangler.jsonc` の変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `VAULT_PREFIX` | `""` | R2 上の Vault prefix。先頭スラッシュは除去され、末尾スラッシュが無ければ自動で補完されます (末尾は 1 個まで)。 |
| `INBOX_FOLDER` | `"Inbox"` | Vault ルートからの保存先フォルダ。 |
| `ATTACHMENTS_FOLDER` | `"Attachments"` | 画像クリップの保存先フォルダ。Vault ルートからの相対パス (ADR 0011)。埋め込みノートを作る場合、パスに `#` `^` `\|` `[` `]` は使えません (`400` を返します。重複画像では保存済み画像のパスを検査します)。 |
| `MAX_IMAGE_BYTES` | `"10485760"` | 画像クリップで許可する最大バイト数 (ADR 0011)。 |
| `MAX_TEXT_CLIP_BYTES` | `"1048576"` | 許可する最大バイト数。テキスト/Markdown クリップの本文と、URL・画像クリップの title/note/selection/tags/url フィールドに共通で適用される (#176)。URL クリップで取得した記事本文にも適用され、その超過は `413` になりません ([URL クリップ](#url-クリップ-content-type-applicationjsonurl-あり)を参照)。 |
| `ENABLE_SUMMARY` | `"true"` | 要約を有効にします。 |
| `ENABLE_AUTO_TAGS` | `"false"` | 本文が 200 文字(UTF-16 コード単位で数えるため、絵文字は 2 と数えます)を超え、かつ正規化後に有効な手動タグが残らない場合に LLM タグを生成します(`!!!` のように正規化後に空になるタグは数えません)。`clipped` とホストタグが正規化と重複排除の後で 8 タグの上限を埋める場合は生成しません。旧名 `ENABLE_AUTO_TAG` は `ENABLE_AUTO_TAGS` が未設定のときだけ参照します。同梱の `wrangler.jsonc` には `ENABLE_AUTO_TAGS` があるため、旧名を追加せずその値を変更してください。 |
| `AUTO_TAGS_ALLOWLIST` | `""` | 追加の固定ホスト名タグ。例: `zenn.dev:zenn,github.com:github`。 |
| `SUMMARY_MODEL` | `"@cf/meta/llama-3.1-8b-instruct-fp8"` | Workers AI のモデル。要約と自動タグ生成の両方に使います。 |
| `SUMMARY_PROVIDER` | `"workers-ai"` | `"workers-ai"` または `"anthropic"`。名前は要約向けですが、要約と自動タグ生成の両方に適用します。 |
| `ANTHROPIC_MODEL` | `"claude-haiku-4-5-20251001"` | Anthropic のモデル ID。要約と自動タグ生成の両方に使います。 |

タグは固定の `clipped` を含めて合計 **8 件まで**です。切り詰める前に次の優先順位で統合します:
`clipped` → ホスト名 allowlist タグ → リクエストの手動 `tags` → LLM 生成タグ(正規化後に有効な手動タグが残らないときのみ)。
手動タグを多く渡すと、上限に達した時点で後ろのものが黙って切り捨てられることがあります。
最終的なタグ一覧は `/clip` 応答の `tags` に返るので、切り詰めはそこで確認できます。

### Secrets

| Secret | 必須 | 説明 |
| --- | --- | --- |
| `SHARED_SECRET` | はい | Bearer 認証用の共有シークレット。 |
| `JINA_API_KEY` | いいえ | Jina Reader の rate limit 緩和用。 |
| `ANTHROPIC_API_KEY` | いいえ | `SUMMARY_PROVIDER=anthropic` のときに必要。 |
| `NOTIFY_WEBHOOK_URL` | いいえ (強く推奨) | Discord や Slack 互換エンドポイントへの失敗通知 Webhook URL。未設定だと失敗通知は一切送られません。 |
| `CF_ACCOUNT_ID` | いいえ | Browser Rendering フォールバック用の Cloudflare account ID。 |
| `BROWSER_RENDERING_API_TOKEN` | いいえ | Browser Rendering フォールバック用 API token。`CF_ACCOUNT_ID` とセットで使います。 |

### バインディング

| バインディング | 種別 | 説明 |
| --- | --- | --- |
| `VAULT` | R2 Bucket | Remotely Save と共用するバケット。 |
| `AI` | Workers AI | 要約と自動タグ生成の既定プロバイダ。 |

## クライアント

### Chrome ブックマークレット

[`client/bookmarklet.js`](./client/bookmarklet.js) は読みやすい元ファイルです。

1. `WORKER_URL` を自分の値に置き換えます。`SECRET` はダミー値 `REPLACE_WITH_SHARED_SECRET` のままにします。
2. bookmarklet minifier などで minify します。外部サイトに共有シークレットの実値を貼らないでください。
3. 出来上がった `javascript:...` 文字列を手元のエディタに貼り、`REPLACE_WITH_SHARED_SECRET` を自分の値に置換します。シークレットは Bearer トークンで使える文字 ([RFC 6750 §2.1](https://www.rfc-editor.org/rfc/rfc6750#section-2.1): `A-Z a-z 0-9 - . _ ~ + /` と末尾の `=`) で作る必要があり、そのまま貼り付けられます。
4. 置換後の文字列をブックマーク URL として保存します。

実行すると、現在ページの URL、タイトル、選択範囲を Worker に送り、結果を小さな toast で表示します。

### iOS ショートカット

[`client/ios-shortcut.md`](./client/ios-shortcut.md) に、共有シートから URL と任意メモを送るショートカットの作り方を記載しています。macOS Safari の共有シートでも同じ考え方を使えます。

### Android HTTP Shortcuts

[`client/android-shortcut.md`](./client/android-shortcut.md) に [HTTP Shortcuts](https://http-shortcuts.rmy.ch/) の設定手順を記載しています。Android Chrome は共有シートからブックマークレットを直接実行できないため、Android では HTTP Shortcuts を推奨します。

## 運用上のメモ

### Remotely Save の同期タイミング

- macOS と Windows: 手動同期、または Remotely Save の sync-on-change 設定を使います。
- iOS: 通常は Obsidian 起動時に Remotely Save が pull します。

Worker は R2 に書き込むだけです。開いているモバイル版 Obsidian へ即時反映することは、このプロジェクトの範囲外です。

### 重複 URL

Worker は `Inbox/.index/urls.json` に URL index を保持します。同じ正規化済み URL が再度送られ、**かつ以前保存したファイルがまだ存在する場合**に `{ ok: false, duplicate: true, path }` を返します。vault からそのファイルを移動/削除した後なら、同じ URL を再度クリップできます (index エントリ単体では重複とみなしません)。

意図的に新しいコピーを保存して index を更新したい場合は、`POST /clip` に `?refresh=1` を付けてください。

index の更新は楽観ロック (compare-and-swap) で行い、同時クリップによるエントリの消失を軽減します。ただし再試行を使い切ってもなお競合した場合、最後の書き込みは無条件 PUT になるため、その経路では並行する更新が失われることがあります (ADR 0010)。

### コスト

個人利用では通常、無料枠内に収まる想定です。

| サービス | 無料枠または料金メモ | 個人利用の想定 |
| --- | --- | --- |
| Workers | 1 日 100,000 リクエスト | 1 日 数十件程度 |
| R2 | 10 GB-month | 1 ノート数 KB 程度 |
| Workers AI | 1 日 10,000 neurons | 要約 1 回で数 neurons 程度 |
| Jina Reader | キー設定で上限緩和 | 通常は個人利用の範囲内 |
| Anthropic | 有効化時のみ従量課金 | Haiku 4.5 なら低コスト |

### セキュリティ

個人利用を前提に、既定では Bearer token 1 つで認証します。

- 複数人で使う場合は
  [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/)
  の利用を検討してください。
- `SHARED_SECRET` が漏れた場合は `wrangler secret put SHARED_SECRET` で
  ローテーションし、各クライアントの値も更新してください。
- CORS はブックマークレットから任意ページで呼び出せるよう開いています。
  Bearer token がないリクエストは拒否されます。

#### Secret 漏洩の検知

`SHARED_SECRET`、`JINA_API_KEY`、`ANTHROPIC_API_KEY` などは
Cloudflare Secrets に保存し、リポジトリにコミットしないでください。
ローカル用 `.dev.vars` は gitignore 済みです。

GitHub 側では次の設定を推奨します。

1. Settings、Code security、Secret protection を開く。
2. Secret scanning を有効化する。
3. Push protection を有効化する。
4. 必要に応じて Validity checks も有効化する。

このリポジトリには
[`.github/workflows/gitleaks.yml`](./.github/workflows/gitleaks.yml) の
[`gitleaks`](https://github.com/gitleaks/gitleaks) ワークフローもあります。

#### サプライチェーン保護

新規公開直後の悪意あるパッケージを取り込むリスクを下げるため、
install 時に age gate を使っています。

- Bun: [`bunfig.toml`](./bunfig.toml) の
  `[install].minimumReleaseAge = 259200` 秒。
- npm: [`.npmrc`](./.npmrc) の `min-release-age=3` 日。
  npm 11.10.0 以上が必要です。

その他の運用:

- `bun.lock` をコミットし、CI では `bun install --frozen-lockfile` を使います。
- 依存更新は [Renovate](./renovate.json) 経由で行います。
- より厳密にする場合は GitHub Actions の SHA pinning を検討してください。

## 既知の制約

- Jina Reader は多くの記事で動きますが、paywall コンテンツは抽出できません。
  JavaScript 依存のページには Browser Rendering フォールバックが必要になる
  場合があります。
- Android Chrome は共有シートからブックマークレットを実行できません。
  HTTP Shortcuts を使ってください。
- iOS では、Obsidian と Remotely Save が pull した後にノートが表示されます。
- Remotely Save の暗号化は無効にする必要があります。
- タイムスタンプは JST (`+09:00`) 固定です。他のタイムゾーンにしたい
  場合は `src/time.ts` の `jstStamp` と `jstIso` を変更してください。
- テキスト/Markdown クリップには要約・自動タグ・重複検知がありません
  (ADR 0011)。本文に自前の frontmatter が含まれる Markdown を送ると、
  そのまま `## 本文` 配下に埋め込まれ、生成される frontmatter とは
  マージされません。
- 画像クリップは PNG/JPEG/GIF/WEBP のみ受け付けます。HEIC/HEIF、SVG、
  その他のファイル形式 (PDF を含む) は `415` で拒否されます (ADR 0011)。
  HEIC/HEIF の写真は JPEG に変換してから送ってください。
- `Inbox/.index/urls.json` が破損した場合、既存履歴を失わないよう重複検知の
  更新はスキップされます (ADR 0010)。ノート自体は通常通り保存されます。
  `NOTIFY_WEBHOOK_URL` を設定していれば、この書き込みスキップが発生するたびに
  webhook 通知が送られます。

## ロードマップ

実装メモと過去の TODO は [`HANDOFF.md`](./HANDOFF.md) と
[`plans/`](./plans/) にあります。URL 重複検知、Anthropic 要約と
Workers AI フォールバック、Browser Rendering フォールバック、自動タグ、
失敗通知、Vitest テスト、クリップの構造化イベント (下記) は実装済みです。

## 観測性

認証を通った `POST /clip` は、1 件につき 1 行の構造化ログ (ADR 0012) を
Workers Logs に出力します (`wrangler.jsonc` の `observability.enabled = true`)。
フィールドは `event` (`clip`)、`kind` (`url`/`text`/`image`/`unknown`)、
`outcome` (`saved`/`duplicate`/`error`)、`status`、`durationMs` です。
URL クリップではさらに `host`、`fetchVia`、`fetchFailed`、`summaryFailed`、
`tagsFailed`、`summaryFallback` / `tagsFallback` (Workers AI への
フォールバックが成功した。原因は Anthropic の呼び出し失敗か、Anthropic を
呼ばない設定ミス、つまり `ANTHROPIC_API_KEY` がないまま
`SUMMARY_PROVIDER=anthropic` を指定した場合か `SUMMARY_PROVIDER` が未知の値の
場合です。フラグだけではこれらを区別できません。Workers AI も失敗した場合は、
対応する `*Failed` フィールドだけが立ちます) が付きます。画像クリップでは
`noteFailed` (埋め込みノートを書き込めなかった)、URL と画像のクリップでは
`indexFailed` / `indexFailReason` が付きます。URL のパスとクエリ、タイトル、
本文、タグ、認証情報はログに残しません。

確認するには、Cloudflare ダッシュボード → Workers → obsidian-clipper →
Observability を開き、`event = clip` で絞り込んで `outcome` や `fetchFailed`
でグループ化します。ライブ表示は `bun run tail` です。Free プランのログ保持は
3 日間だけなので、より長期の傾向を見る場合は別の ADR を書いて
Analytics Engine を追加してください。

機能追加は `docs/adr/` に ADR を書いてから着手する方針です。

## コントリビューション

Issue と Pull Request を歓迎します。

- バグ報告には再現手順、リクエスト例、秘匿値をマスクした
  `wrangler tail` のログを含めてください。
- 機能提案は [`HANDOFF.md`](./HANDOFF.md) と既存 plan を確認してから
  起票してください。
- コード変更では `bun run typecheck` と `bun run check` を通してください。
  TypeScript strict、Wrangler v4、Hono 4.x を維持します。lefthook の
  pre-commit フック(`lefthook.yml`)が Biome と `tsc --noEmit` を自動実行
  します。フックが有効化されていない clone では `bunx lefthook install` を
  一度実行してください。

ローカル開発の例:

```bash
bun run dev
curl -X POST http://127.0.0.1:8787/clip \
  -H "Authorization: Bearer <SHARED_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/article","tags":["test"]}'
```

ローカル用の secret は `.dev.vars` に書けます。このファイルは gitignore 済みです。

```env
SHARED_SECRET=local-development-secret
JINA_API_KEY=
ANTHROPIC_API_KEY=
```

## ライセンス

[MIT License](./LICENSE) — Copyright (c) 2026 keroway
