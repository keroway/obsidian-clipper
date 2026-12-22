# ADR 0008: タグ自動付与

- Status: Accepted
- Date: 2026-06-21
- Issue: #35 (受け入れ条件は本 0008 で満たす。issue 本文の `0005-auto-tagging.md`
  は起案時の仮番号で、実装時の ADR 番号進行に合わせ 0008 に確定した)
- Update (#35): 受け入れ条件に合わせて以下を調整 — (1) env 名を `ENABLE_AUTO_TAGS`
  (複数) にし、旧 `ENABLE_AUTO_TAG` も後方互換で受付。(2) LLM 生成は **手動タグ 0 件時のみ**
  にゲート。(3) allowlist を `AUTO_TAGS_ALLOWLIST` env (`host:tag,...`) で設定可能にし、
  `DEFAULT_HOST_TAG_RULES` に追記マージする方式に変更。

## Context

現状の frontmatter の `tags` は `renderNote()` 内で
`unique(['clipped', ...payload.tags])` を組むだけで、ユーザがタグを送らないと
`clipped` のみになる。Obsidian / Dataview での分類が弱い。

タグを増やしたいが、frontmatter スキーマの `tags` キーと既定タグ `clipped` は
**Keep 移行スクリプトと共通**で、変えると Dataview クエリが壊れる
(CLAUDE.md「設計上の不変条件」)。よって「`tags` 配列に値を増やす」だけに留める。

## Decision

**ホスト名 allowlist による確実なタグと、本文がある場合のみ LLM が生成するタグ
(最大 3 個) を、既存のユーザ指定タグ + `clipped` に統合する。LLM 呼び出しは
`ENABLE_AUTO_TAG="true"` のときだけ行い、既定はオフ。失敗時は throw せず空配列に
degrade する。**

設計の要点:

1. **タグ統合はハンドラ側で完結**: `clipped` + ユーザタグ + allowlist タグ +
   LLM タグを `normalizeTag` で正規化 → 重複排除 → 最大件数で打ち切り、その結果を
   `renderNote({ tags })` に渡す。`renderNote()` のシグネチャ・`tags` 構築ロジック
   (`unique(['clipped', ...])`) は変更しない (二重付与は `unique` が吸収)。
2. **正規化 `normalizeTag`**: trim → 小文字化 → 空白をハイフン → Obsidian/Dataview で
   扱いにくい文字を除去 → 空なら捨てる。タグはファイル名には使わないが、安全文字に
   寄せる。#676 以降は NFKC で揃えたうえで、言語を問わず文字・結合文字・数字
   (`\p{L}` `\p{M}` `\p{N}`) と `_` `-` `・` `/` を残し、記号と絵文字を除去する。
   `/` は Obsidian のネストタグの区切りとして扱う (#755)。連続する `/` は 1 つにまとめ、
   先頭と末尾の `/` は除き、各階層の前後の `-` `_` も除く。
3. **allowlist `HOST_TAG_RULES`**: ホスト名サフィックス → 固定タグ
   (例: `zenn.dev` → `zenn`, `hatenablog.com` → `hatena`, `x.com` → `x`)。
   `hostname()` を流用して照合。LLM 不要で確実なため最優先で付与。
4. **LLM タグ `generateTags`**: `ENABLE_AUTO_TAG="true"` かつ本文ありのときのみ実行。
   要約と同じ provider 設計 (`SUMMARY_PROVIDER` / Anthropic フォールバック) を踏襲し、
   システムプロンプトで「カンマ区切り最大 3 個・一般的な技術タグ・固有名詞は短語化・
   タグのみ出力」を指示。失敗は `[]`。

却下した代替案:

- **`renderNote()` 内で自動タグを生成**: `renderNote` は純粋な整形関数 (テスト容易)
   に保ちたい。env / AI への依存を持ち込まず、統合はハンドラ側に置く。
- **要約呼び出しに相乗りしてタグも一括生成**: プロンプトが複雑になり、要約無効時
   (`ENABLE_SUMMARY=false`) にタグだけ欲しいケースに対応できない。独立呼び出しにする。
- **既定オン**: LLM 呼び出しコスト・レイテンシが全クリップに乗るため既定オフ。
   allowlist のみは LLM 不要なので常時有効。

## Consequences

- 新 env `ENABLE_AUTO_TAG` (既定 `"false"`) を追加。未設定なら従来どおり
   `clipped` + ユーザタグのみで、完全な後方互換。
- `ENABLE_AUTO_TAG="true"` 時は本文がある場合のみ LLM 呼び出しが 1 回増え、
   要約とは別にレイテンシ・コストが乗る。失敗は握り潰し `[]` に degrade
   (CLAUDE.md「失敗ポリシー」と整合)。
- allowlist は本文取得や LLM の成否に関わらず常に付与される (ホスト名だけで決まる)。
- `tags` キー名・`clipped` 既定タグ・frontmatter 構造は不変。Keep 移行 / Dataview
   互換を維持。
- allowlist の既定ルールはコード直書き (`DEFAULT_HOST_TAG_RULES` 定数)。動的追加は
   `AUTO_TAGS_ALLOWLIST` env (`host:tag,...`) で行い、`resolveHostTagRules()` で既定ルールに
   マージする。既定ルールが大きく肥大化したら別ファイル化を検討。
- LLM タグ生成の抑止条件は「手動タグを渡したか」ではなく「正規化後に有効な手動タグが
   1 件以上残るか」。空配列や正規化後に空になるタグ (例: `["!!!"]`) は有効と数えないため
   生成は抑止されない。一方 `・` のように許可文字に含まれるタグは正規化後も残り、
   生成を抑止する (#311 で実装済み、#647 で README を判定に揃えた)。
</content>
