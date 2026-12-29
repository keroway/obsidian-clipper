# Android「Save to Obsidian」(HTTP Shortcuts)

Chrome / ニュースアプリなどの共有シートから 1 タップで Worker に POST する
Android 版の組み立て手順。

Android の Chrome はブックマークレットを「アドレスバーにブックマーク名を打って
候補から選ぶ」形でしか起動できず、共有シートからのワンタップ保存に向きません。
そこで iOS ショートカット相当の動線を、無料・OSS の
[**HTTP Shortcuts**](https://http-shortcuts.rmy.ch/)
(`ch.rmy.android.http_shortcuts`) で実現します。

> Worker 側の設定 (`client/ios-shortcut.md`) と同じ `POST /clip` を叩くだけなので、
> Worker 側は何も変更しません。

> [!note] UI 言語について
> HTTP Shortcuts のメニューは端末の言語設定に追従するため、日本語環境では
> 日本語で表示されます。以下は **英語ラベル (日本語ラベル)** の形で併記します。
> 端末を英語にしている場合は括弧内を無視してください。

## 0. 事前に控えておくもの

- Worker URL    : 例 `https://obsidian-clipper.<your-subdomain>.workers.dev/clip`
- 共有シークレット : `wrangler secret put SHARED_SECRET` で登録したもの

## 1. アプリ導入

HTTP Shortcuts を入れる (どちらも無料・同一アプリ):

- Google Play: <https://play.google.com/store/apps/details?id=ch.rmy.android.http_shortcuts>
- F-Droid: <https://f-droid.org/en/packages/ch.rmy.android.http_shortcuts/>

## 2. 共有 URL を受け取る変数を作る

共有シートから渡ってきた URL を、リクエストに差し込むための変数を用意します。

1. 左上メニュー → **Variables (変数)** → 右下「+」(**Create Variable / 変数を作成**)
2. タイプ: **Static Variable (固定変数)** / 名前: `shared_url`
3. **Allow Receiving Value from Share Dialog (「共有する…」から値の受け取りを許可する)** を ON
4. その下の **Data to Receive from Sharing (共有から受信したデータ)** で
   **Text only (テキストのみ)** を選ぶ
   (URL を共有すると本文テキストとしてこの変数に入る)

## 3. ショートカット作成

ホームに戻って右下「+」→ **Create Shortcut (ショートカットを作成)**。

### Basic Request Settings (ベーシック リクエスト 設定)

- 名称              : `Save to Obsidian`
- Method (HTTP METHOD) : `POST`
- URL               : `https://obsidian-clipper.<your-subdomain>.workers.dev/clip`

### Request Headers (リクエスト ヘッダー)

**Add Header (ヘッダーを追加)** から 2 つ追加:

| Key             | Value                    |
|-----------------|--------------------------|
| `Authorization` | `Bearer <SHARED_SECRET>` |
| `Content-Type`  | `application/json`       |

### Request Body (リクエスト ボディ)

- Request Body Type (リクエスト ボディのタイプ): **Custom Text (カスタムテキスト)** (JSON を手書きする)
- 本文に変数 `shared_url` を埋め込む (`{{...}}` は変数の挿入 UI から入れる):

```json
{"url":"{{shared_url}}","tags":["android"]}
```

> `tags` は任意。固定タグを足したいときは配列に追記する
> (例: `["android","readlater"]`)。

> [!note] 固定タグと LLM 自動タグ
> `android` のような端末タグも手動タグとして扱うため、上の本文のままだと
> `ENABLE_AUTO_TAGS=true` でも LLM のタグ生成は行われない。自動生成を使いたい場合は
> `tags` を省いて送る (URL クリップのみ):
> ```json
> {"url":"{{shared_url}}"}
> ```
> ホスト名に基づくタグは、手動タグの有無に関係なく付与する。`tags` を省いても、
> 本文の長さなど [README](../README.ja.md) の条件を満たさなければ LLM タグは生成しない。
> この扱いは、下の Tips にある `"tags":["android"]` 入りの例も同じ。

### Trigger & Execution Settings (トリガー＆実行の設定)

- Android 11 以降なら **Show as app shortcut on launcher
  (ランチャーにこのアプリのショートカットを表示する)** を ON にしておくと、
  Direct Share でも共有シートに「Save to Obsidian」が直接出て速い。

### (任意) Response Handling (レスポンスの取り扱い)

- 成功時にトーストを出す / レスポンスの `path` を通知に表示する、などを設定できる。
  最低限 **Toast Popup (トースト(Toast)ポップアップ)** にしておくと送信成否がその場で分かる。
- ただし HTTP 200 は新規保存を保証しない (重複でも HTTP 200 で返り、新規保存はされない)。
  また URL クリップでは本文取得・要約・タグ生成・重複インデックス更新が失敗しても
  HTTP 200 / `ok: true` で返る。
  成否を正確に知りたい場合は、応答 JSON の下記キーを見て分岐する
  (HTTP Shortcuts の具体的な UI 操作・スクリプト構文はこの文書では未検証。
  応答本文を JSON として読めば、キーが無い場合は未定義/空になる前提で扱えばよい)。

| キー | 意味 |
|------|------|
| `ok` | 保存できたか。`false` はエラー応答、または重複 |
| `duplicate` | `true` なら同じ正規化済み URL を保存済み。HTTP 200 のまま `ok: false` と既存の `path` が返り、新規保存はされない |
| `path` | 保存先 (重複のときは既存ノートのパス) |
| `error` | エラー応答のときだけ入る (例: `invalid url`) |
| `fetchFailed` | 記事本文の取得失敗 (URL と、送信したメモ・抜粋は保存される) |
| `summaryFailed` | 要約失敗 |
| `tagsFailed` | タグ生成失敗 |
| `indexFailed` | 重複検知インデックスの更新失敗 (理由は `indexFailReason`)。ノートは保存済みだが、この URL の新しいインデックスエントリは書き込まれていない。次回の同一 URL 再クリップの重複判定は既存エントリの有無に依存する |

部分失敗フラグは `true` のときだけ応答に入り、通常成功では存在しない。
`duplicate` を先に判定し、次に `ok` を見る (`ok: false` だけでは重複とエラーを区別できない)。

| 応答 | 期待する扱い |
|------|--------------|
| `ok: true`、フラグなし | 成功。`path` を表示 |
| `ok: true`、`fetchFailed` / `summaryFailed` / `tagsFailed` / `indexFailed` のいずれか `true` | 保存済みだが一部失敗。`path` に加え、`true` の失敗を示す |
| `ok: true`、複数フラグが `true` | 該当する失敗を全て示す |
| `ok: false`、`duplicate: true` | 保存済み (新規保存なし)。既存の `path` と、今回のメモ・抜粋・タグは未保存であることを示す |
| `ok: false`(重複でない。例: `invalid url`)/ HTTP 4xx・5xx | 保存失敗。`error` を示す |

重複のときは、今回送った `note`・`selection`・`tags` は保存されず、既存ノートにも追記されない。
残したい場合は、内容を退避して既存ノートに追記するか、URL に `?refresh=1` を付けて送り直し、
新しいコピーを保存する (`?refresh=1` を常時付けると重複検知が効かなくなる)。

iOS 側の同等の分岐は `client/ios-shortcut.md` の手順 (6) を参照。

## 4. 共有シートからの利用

Chrome やニュースアプリで記事を開く → 共有 → `HTTP Shortcuts`
(または Direct Share 経由で直接「Save to Obsidian」) を選ぶ → Worker に POST。

次回 Obsidian 起動時に Remotely Save が pull し、`Inbox/` にノートが現れます
(即時反映は仕様外)。

## 5. Tips

- **メモ (note) を毎回入れたい**: もう 1 つ変数を作り、タイプを
  **Prompt for Text (テキスト プロンプト)** (実行時に入力を要求) にして、本文に足す:
  ```json
  {"url":"{{shared_url}}","note":"{{user_note}}","tags":["android"]}
  ```
  保存済みの URL (`duplicate: true`) では、入力したメモは保存されない (対処は手順 3 の応答表の下を参照)。
- **選択テキストを引用したい**: 共有元が選択範囲をテキストとして渡す場合、
  別の Static Variable (固定変数 / 共有受け取り ON) を `selection` に割り当てる。
  重複のときは抜粋も保存されない。
- **失敗時の確認**: 送信が通らないときは Worker 側で `bun run tail` を流しながら
  実行するとリクエスト到達と 4xx/5xx を確認できる。
- **動作確認だけしたい**: 上の Request Body と同じ JSON を curl で再現できる:
  ```bash
  curl -X POST https://obsidian-clipper.<your-subdomain>.workers.dev/clip \
    -H "Authorization: Bearer <SHARED_SECRET>" \
    -H "Content-Type: application/json" \
    -d '{"url":"https://example.com/article","tags":["android"]}'
  ```

## 6. 応用: テキスト/Markdown クリップ (ADR 0011)

URL を持たないメモや他アプリのテキスト共有を保存したい場合は、別のショートカット
「Save Text to Obsidian」を同様に作る。

1. **共有受け取り用の変数を追加**: 手順 2 と同様に Static Variable を作成し、
   名前は `shared_text`、**Allow Receiving Value from Share Dialog** を ON、
   **Data to Receive from Sharing** は **Text only** のまま。
2. **Basic Request Settings**: Method `POST`、URL は同じ Worker URL。
3. **Request Headers**: `Authorization` / `Content-Type: application/json` は
   URL クリップと同じ。
4. **Request Body** (Custom Text) — **`url` キーは入れない**こと
   (入れると URL クリップとして扱われる):
   ```json
   {"text":"{{shared_text}}","tags":["android"]}
   ```
   他アプリの Markdown 共有を保存したい場合はキー名を `markdown` にする。

Worker は `url` が無く `text`/`markdown` があるボディをテキストクリップと判定し、
`source: text-clip` frontmatter 付きノートとして `Inbox/` に保存する
(要約・自動タグ・重複検知の対象外)。

## 7. 応用: 画像クリップ (ADR 0011)

写真アプリやスクリーンショットの共有シートから画像を送りたい場合は、
JSON ではなく **multipart/form-data** で送る別のショートカット
「Save Image to Obsidian」を作る。

1. **共有受け取り用の変数**: Static Variable を作成し、名前は `shared_image`、
   **Allow Receiving Value from Share Dialog** を ON、
   **Data to Receive from Sharing** は **Files (ファイル)** を選ぶ。
2. **Basic Request Settings**: Method `POST`、URL は同じ Worker URL。
3. **Request Headers**: `Authorization: Bearer <SHARED_SECRET>` のみ追加する。
   **`Content-Type` は手動で設定しない**こと
   (multipart 送信時に境界文字列込みでアプリが自動設定するため)。
4. **Request Body Type**: **File / Multipart (ファイル/マルチパート)** を選び、
   以下のパートを追加する:

   | パート名 | 種別 | 値 |
   |----------|------|-----|
   | `image`  | ファイル | 変数 `shared_image` |
   | `title`  | テキスト | (任意。指定するとノートも生成される) |
   | `note`   | テキスト | (任意。指定するとノートも生成される) |
   | `tags`   | テキスト | (任意。カンマ区切り。指定するとノートも生成される) |
   | `embed`  | テキスト | `1` (画像を埋め込んだノートも `Inbox/` に生成したい場合。`title`/`note`/`tags` を指定しても同様) |

画像のみ保存したい場合は `embed`/`title`/`note`/`tags` のパート自体を追加しない
(`embed` は値が `1` のときだけ有効。`title`/`note`/`tags` は空文字列でも
「指定あり」として扱われ、ノートが生成される)。

対応形式は PNG/JPEG/GIF/WEBP のみ (`415` で拒否される形式あり)。上限は
`MAX_IMAGE_BYTES` (既定 10 MiB、超過は `413`)。画像は `Attachments/` に保存され、
`embed=1` または `title`/`note`/`tags` を指定したときに、`![[...]]` で埋め込んだ
companion ノートが `Inbox/` にも作られる。画像の保存後にノートの保存だけ失敗した場合は
`noteFailed: true` の部分成功 (HTTP 200、画像の `path` は返る) になる。

### (任意) 画像クリップの Response Handling

HTTP 200 だけでは結果を判定できない。画像クリップでは応答 JSON の下記キーを見て分岐する
(手順 3 の URL クリップと同じく、HTTP Shortcuts の具体的な UI 操作・スクリプト構文は
この文書では未検証)。

| キー | 意味 |
|------|------|
| `ok` | 画像を今回新しく保存したか。`false` はエラー応答、または重複 |
| `duplicate` | `true` なら同じ内容の画像を保存済み。画像は新規保存されないが、ノート生成を指定した場合は新しいノートが作られうる |
| `path` | **画像**の保存先 (重複のときは既存画像のパス)。ノートのパスではない |
| `embedded` | `true` なら今回ノートが作られた。画像のみの保存では `false` が正常 |
| `notePath` | 今回作られた**ノート**の保存先 (`embedded: true` のとき) |
| `noteFailed` | ノートの生成を指定したが保存に失敗した (画像は保存済み) |
| `indexFailed` | 重複検知インデックスの更新失敗 (理由は `indexFailReason`)。画像は保存済み。新規保存の応答にだけ入る |
| `error` | エラー応答のときだけ入る |

`duplicate` を先に判定し、次に `ok`、続けて `noteFailed` / `indexFailed` を見る。
`embedded: false` だけでは失敗と判断しない。

| 応答 | 期待する扱い |
|------|--------------|
| `ok: true`、`embedded: false`、フラグなし | 通常保存 (画像のみ)。画像の `path` を表示 |
| `ok: true`、`embedded: true`、フラグなし | 通常保存 (画像とノート)。画像の `path` とノートの `notePath` を区別して表示 |
| `ok: true`、`noteFailed: true` | 部分成功。画像は保存済み、ノートは失敗。画像の `path` を表示 |
| `ok: true`、`indexFailed: true` | 部分成功。画像は保存済み、インデックス更新は失敗。`path` (あれば `notePath` も) を表示 |
| `ok: true`、`noteFailed` と `indexFailed` がともに `true` | 両方の失敗を示し、画像の `path` を表示 |
| `ok: false`、`duplicate: true`、`embedded: false`、`noteFailed` なし | 画像のみ重複 (何も新規保存されない)。既存画像の `path` を表示 |
| `ok: false`、`duplicate: true`、`embedded: true` | 画像は重複、ノートは新規作成。既存画像の `path` と新しい `notePath` を表示 |
| `ok: false`、`duplicate: true`、`noteFailed: true` | 画像は重複、ノート生成は失敗。既存画像の `path` を表示 |
| `ok: false`(重複でない)/ HTTP 4xx・5xx | 保存失敗。`error` を示す |
