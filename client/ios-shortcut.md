# iOS ショートカット「Save to Obsidian」

X / Safari / その他アプリの共有シートから 1 タップで Worker に POST する
ショートカットの組み立て手順。ショートカットファイルそのものは配布できないので
手動で組む必要があります(慣れれば 5 分)。

## 0. 事前に控えておくもの

- Worker URL    : 例 `https://obsidian-clipper.<your-subdomain>.workers.dev/clip`
- 共有シークレット : `wrangler secret put SHARED_SECRET` で登録したもの

## 1. ショートカット作成

`ショートカット.app` → 右上「+」 → 名称「Save to Obsidian」。

右下のチェックリストアイコンから設定:
- 「共有シートに表示」 ON
- 受け入れるタイプ: **URL** と **Safari Web ページ** にチェック
  (テキストや画像は OFF にしておくと余計な共有シートに出ない)

## 2. アクションを順に追加

### (1) `URL を取得`
- 入力 = 「ショートカットの入力」

### (2) `テキスト` （任意のメモを聞きたい場合のみ。要らないならスキップ可）
- アクション「入力を要求」を追加し、タイプ「テキスト」「メモ(任意)」「キャンセル時は続行」
- このアクションの出力を「ユーザの入力」変数として保持

### (3) `辞書`
キーと値で以下を組み立てる:

| キー   | 種別     | 値                          |
|--------|----------|-----------------------------|
| url    | テキスト | (1) で得た「URL」           |
| note   | テキスト | (2) のユーザの入力 (任意)   |

`tags` を毎回手で入れたいなら、`配列` 型の値として "ios" など固定タグを入れておくと便利。

ただし `ios` のような端末タグも手動タグとして扱うため、指定すると `ENABLE_AUTO_TAGS=true` でも
LLM のタグ生成は行われない。自動生成を使いたい場合は、上の表のとおり `tags` キーを追加せず、
`url` と (任意の) `note` だけを送る。例: `{"url":"https://example.com/article"}`。
ホスト名に基づくタグは、手動タグの有無に関係なく付与する。`tags` を省いても、
本文の長さなど [README](../README.ja.md) の条件を満たさなければ LLM タグは生成しない。

### (4) `URL の内容を取得`
- URL                : `https://obsidian-clipper.<your-subdomain>.workers.dev/clip`
- 方法              : `POST`
- 要求の本文          : `JSON`
- 本文              : 上で作った「辞書」
- ヘッダ:
    - `Authorization` = `Bearer <SHARED_SECRET>`
    - `Content-Type`  = `application/json`

### (5) `辞書から値を取得`
- 入力 = (4) の出力
- キー = `duplicate`(重複判定用)
- 続けて同じ入力からキー `ok`・`path`・`error` も、それぞれ別アクションで取得する
  (`error` はエラー応答のときだけ入る)
- さらに部分失敗フラグ `fetchFailed`(本文取得失敗)・`summaryFailed`(要約失敗)・
  `tagsFailed`(タグ生成失敗)・`indexFailed`(重複検知インデックスの更新失敗。
  理由は `indexFailReason`)も、それぞれ別アクションで取得する
  (部分失敗のときだけ `true` で入り、通常成功では存在しない)

### (6) `If` で結果を分岐して `通知を表示` (任意)
同じ正規化済み URL の再クリップは HTTP 200 のまま `ok: false` / `duplicate: true` と
既存の `path` を返す(新規保存はされない)。一方 `ok: false` は不正な URL などの
エラー応答でも返る(例: HTTP 400 `{"ok":false,"error":"invalid url"}`、`path` なし)。
`ok` だけでは重複とエラーを区別できないため、`duplicate` を先に判定する。

- `duplicate` が `true`: 通知
    - タイトル: `Already saved`
    - 本文: (5) で取った `path`(既存ノートのパス) に `メモ・タグは未保存` を添える
    - 今回送ったメモ (`note`) やタグは保存されず、既存ノートにも追記されない。残したい場合は、
      内容を退避 (例: この分岐で `クリップボードにコピー`) して既存ノートに追記するか、
      URL に `?refresh=1` を付けて送り直し、新しいコピーを保存する
      (`?refresh=1` を常時付けると重複検知が効かなくなる)
- それ以外で `ok` が `true`: さらに `fetchFailed`・`summaryFailed`・`tagsFailed`・`indexFailed` を確認する
  (部分失敗でも HTTP 200 / `ok: true` でノートは保存済み)
    - いずれも `true` でない: 通知
        - タイトル: `Saved to Obsidian`
        - 本文: (5) で取った `path`
    - 1 つ以上が `true`: 通知
        - タイトル: `Saved with issues`
        - 本文: `path` に続けて、`true` のフラグに対応する失敗を併記する
          (例: `本文取得に失敗` / `要約に失敗` / `タグ生成に失敗` / `重複検知インデックスの更新に失敗`。
          複数なら全て並べる。`indexFailed` はノート保存済みだが、今回のインデックス更新が
          失敗したことを示す。次回の同一 URL 再クリップの重複判定は有効な既存エントリ
          (保存先が残っているもの) の有無に依存し、あれば既存の `path` で重複になる)
- それ以外(`ok` が `false` かつ重複でない): 通知
    - タイトル: `Save failed`
    - 本文: (5) で取った `error`(保存されていない)

期待される通知の例:

| 応答                                              | タイトル            | 本文                          |
|---------------------------------------------------|---------------------|-------------------------------|
| `ok: true`、フラグなし                            | `Saved to Obsidian` | `path`                        |
| `ok: true`、`fetchFailed: true`                   | `Saved with issues` | `path` + 本文取得に失敗       |
| `ok: true`、`summaryFailed: true`                 | `Saved with issues` | `path` + 要約に失敗           |
| `ok: true`、`tagsFailed: true`                    | `Saved with issues` | `path` + タグ生成に失敗       |
| `ok: true`、`indexFailed: true`                   | `Saved with issues` | `path` + インデックス更新に失敗 |
| `ok: true`、複数フラグが `true`                   | `Saved with issues` | `path` + 該当する失敗を全て   |
| `ok: false`、`duplicate: true`                    | `Already saved`     | 既存の `path` + メモ・タグは未保存 |
| `ok: false`(重複でない。例: `invalid url`)      | `Save failed`       | `error`                       |

## 3. 共有シートからの利用

X アプリで投稿を開く → 共有アイコン → 「Save to Obsidian」をタップ。
(初回は ショートカット.app の「設定 > 共有シート」で表示順を上げておくと使いやすい)

## 4. Tips

- 失敗時の挙動を強化したいなら、(4) の後に `If` で HTTP ステータスを分岐させる
  (重複応答は HTTP 200 なのでステータスだけでは判別できない。重複は (6) の
  `duplicate` で判定し、重複でもない `ok: false` は (6) の `Save failed` で扱う)。失敗時は `クリップボードにコピー` で URL を退避させると後追いしやすい。
- Apple Watch から URL を投げたいなら、上記ショートカットの「Apple Watch に表示」を ON に。
- Mac の Safari 共有シートにも同じショートカットが出るので、PC 側のサブ動線にもなる。

## 5. 応用: テキスト/Markdown クリップ (ADR 0011)

URL を持たないメモや他アプリのテキスト共有を保存したい場合は、別のショートカット
「Save Text to Obsidian」を同様に作る。受け入れるタイプで **テキスト** を ON にし、
辞書のキーを `url` の代わりに `text`（プレーンテキスト）または `markdown`
（他アプリの Markdown 共有時）にする:

| キー      | 種別     | 値                        |
|-----------|----------|---------------------------|
| text      | テキスト | 共有されたテキスト        |
| note      | テキスト | 追加メモ (任意)           |

`(4) URL の内容を取得` の設定は URL クリップと同じ (`POST` / `JSON` / 同じ Worker URL /
同じ `Authorization` ヘッダ)。`url` キーを入れないことで Worker 側がテキストクリップと
判定し、`source: text-clip` の frontmatter 付きノートとして `Inbox/` に保存する。

## 6. 応用: 画像クリップ (ADR 0011)

写真アプリやスクリーンショットの共有シートから画像を送りたい場合は、辞書ではなく
`URL の内容を取得` の要求の本文を **フォーム** に切り替えて画像添付する:

- 受け入れるタイプ: **画像** を ON にする
- `(4) URL の内容を取得`:
    - URL     : `https://obsidian-clipper.<your-subdomain>.workers.dev/clip`
    - 方法    : `POST`
    - 要求の本文: `フォーム`
    - フィールド:
        - `image` = ファイル = ショートカットの入力 (画像)
        - `title` = テキスト (任意。指定するとノートも生成される)
        - `note`  = テキスト (任意。指定するとノートも生成される)
        - `tags`  = テキスト (任意。カンマ区切り。指定するとノートも生成される)
        - `embed` = テキスト = `1` (Attachments に保存した画像を `![[...]]` で
          埋め込んだノートも `Inbox/` に同時生成したい場合。`title`/`note`/`tags`
          を指定しても同様)
        - 画像のみ保存したい場合は `embed`/`title`/`note`/`tags` のフィールド自体を
          追加しない (`embed` は値が `1` のときだけ有効。`title`/`note`/`tags` は
          空文字列でも「指定あり」として扱われノートが生成される)
    - ヘッダ: `Authorization` = `Bearer <SHARED_SECRET>` (`Content-Type` はフォーム
      送信時にショートカットが自動設定するので手動指定しない)

Worker は画像を `Attachments/` に保存し、レスポンスの `path`(画像) と
`embedded`(ノートを生成したか)・`notePath`(ノート生成に成功したときのパス) を返す。
ノートの保存だけ失敗した場合は `embedded: false` / `noteFailed: true` の部分成功
(画像の `path` は返り、`notePath` は無い) になる。

### 画像クリップの結果通知 (任意)

URL クリップの (5)(6) と同様に、`(4)` の出力から `辞書から値を取得` で
`ok`・`duplicate`・`embedded`・`noteFailed`・`indexFailed`・`path`・`notePath`・`error` を
それぞれ別アクションで取得し(`noteFailed`・`indexFailed` は部分失敗のときだけ `true` で入る)、
`If` で次の順に分岐して `通知を表示` する。
画像クリップの重複応答も URL クリップと同じく HTTP 200 のまま `ok: false` / `duplicate: true` を返す
(既存の画像 `path` あり)。`ok` だけでは重複とエラーを区別できないため、`ok` より先に
`duplicate` を判定する。`noteFailed` は重複でも新規保存でも付くので、通常表示より先に扱う。
(画像と埋め込みノートの保存失敗は `fetchFailed` 等の URL 用フラグでは表されない。)

- `duplicate` が `true`(画像は既存で、新規保存はされない):
    - `noteFailed` が `true`: タイトル `Already saved, note failed`、本文 `path`
      (埋め込みノートの生成を試みたが保存に失敗)
    - `embedded` が `true`: タイトル `Already saved, note created`、本文 `notePath`
      (画像は既存だが、新しい埋め込みノートを生成した)
    - それ以外: タイトル `Already saved`、本文 `path`(画像のみ重複。ノートは生成していない)
- それ以外で `ok` が `true`(画像は保存済み。部分失敗でも HTTP 200 / `ok: true`):
    - `noteFailed`・`indexFailed` のどちらも `true` でない:
        - `embedded` が `true`: タイトル `Saved to Obsidian`、本文 `path` と `notePath`
        - それ以外: タイトル `Saved to Obsidian`、本文 `path`(画像のみ保存)
    - 1 つ以上が `true`: タイトル `Saved with issues`、本文 `path` に続けて
      `true` のフラグに対応する失敗を併記する
      (`noteFailed` = `ノート保存に失敗`、`indexFailed` = `重複検知インデックスの更新に失敗`。
      両方なら全て並べる。`noteFailed` のとき `notePath` は無い。
      `indexFailed` は画像保存済みだが、今回のインデックス更新が失敗したことを示す。
      次回の同一画像の再クリップの重複判定は有効な既存エントリ (保存先が残っているもの) の
      有無に依存し、あれば既存の `path` で重複になる)
- それ以外(`ok` が `false` かつ重複でない): タイトル `Save failed`、本文 `error`(保存されていない)

| 応答                                              | タイトル                      | 本文                |
|---------------------------------------------------|-------------------------------|---------------------|
| `ok: true`、`embedded: false`、フラグなし         | `Saved to Obsidian`           | `path`              |
| `ok: true`、`embedded: true`、フラグなし          | `Saved to Obsidian`           | `path` + `notePath` |
| `ok: true`、`noteFailed: true`                    | `Saved with issues`           | `path` + ノート保存に失敗 |
| `ok: true`、`indexFailed: true`                   | `Saved with issues`           | `path` + インデックス更新に失敗 |
| `ok: true`、両方のフラグが `true`                 | `Saved with issues`           | `path` + 該当する失敗を全て |
| `ok: false`、`duplicate: true`、`embedded: false` | `Already saved`               | `path`              |
| `ok: false`、`duplicate: true`、`embedded: true`  | `Already saved, note created` | `notePath`          |
| `ok: false`、`duplicate: true`、`noteFailed: true`| `Already saved, note failed`  | `path`              |
| `ok: false`(重複でない。例: `invalid` 系エラー)  | `Save failed`                 | `error`             |
