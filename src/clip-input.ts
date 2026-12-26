// POST /clip の入力種別判別 (ADR 0011)。
// Content-Type / JSON ボディの内容だけで種別を決める純関数群。workerd 起動なしでテストできる。

export type UrlClipBody = {
  url: string
  title?: string
  selection?: string
  note?: string
  tags?: string[]
}

export type TextClipBody = {
  markdown?: string
  text?: string
  title?: string
  note?: string
  tags?: string[]
}

// `droppedTags` は「tags に不正な値が含まれていて捨てた」ことを示す (#75)。
// `droppedFields` は url/title/note/selection/markdown/text/image/embed のうち、非文字列値が
// 来て捨てられたフィールド名の一覧 (#209, url はテキストクリップのみ #666。
// 判定された種別が使わない markdown/text/selection/image/embed も含む #692, #782)。
// 正規化して処理を続けるが、黙って捨てると送信側は気づけないため呼び出し側で
// 警告できるようにする。
// `unusedFields` は判定された種別が使わないのに非空文字列が来て、保存されないフィールド名の一覧
// (URL クリップの markdown/text、テキストクリップの selection, #671。
// テキストクリップで markdown に負けた text, #683。両種別の image/embed, #782)。
export type ClassifiedJsonBody =
  | {
      kind: 'url'
      body: UrlClipBody
      droppedTags: boolean
      droppedFields: string[]
      unusedFields: string[]
    }
  | {
      kind: 'text'
      body: TextClipBody
      droppedTags: boolean
      droppedFields: string[]
      unusedFields: string[]
    }

// Content-Type ヘッダから multipart か json かを判定する。
// multipart/form-data はブラウザ/curl が boundary をパラメータとして付与するので前方一致で判定する。
export function detectContentKind(
  contentType: string | undefined,
): 'multipart' | 'json' {
  if (contentType?.toLowerCase().startsWith('multipart/form-data')) {
    return 'multipart'
  }
  return 'json'
}

export function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

// 空白だけでない本文を持つ文字列か (#506)。判定のみに使い、保存する値は trim しない
// (有効な本文の前後の空白・インデントは原文どおり残す)。
export function hasBodyText(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

// テキストクリップの本文を選ぶ。空白だけの値より、有効な本文を持つ方を優先する (#506)。
// どちらにも有効な本文が無ければ従来どおり markdown → text の順で空白を保ったまま返す。
export function selectBodyText(body: TextClipBody): string {
  if (hasBodyText(body.markdown)) return body.markdown
  if (hasBodyText(body.text)) return body.text
  if (isNonEmptyString(body.markdown)) return body.markdown
  if (isNonEmptyString(body.text)) return body.text
  return ''
}

// 任意の文字列フィールドを取り出す。文字列でなければ undefined。
//
// 以前は `as unknown as UrlClipBody` で素通しており、`title` に数値や配列を
// 送ると `payload.title?.trim()` が実行時に落ちて 500 になっていた (#75)。
// 非文字列値が来て捨てたときは `droppedFields` にフィールド名を積み、
// tags と同じく呼び出し側で警告・通知できるようにする (#209)。
function optionalString(
  v: unknown,
  fieldName: string,
  droppedFields: string[],
): string | undefined {
  if (typeof v === 'string') return v
  if (v !== undefined && v !== null) droppedFields.push(fieldName)
  return undefined
}

// タグ配列を取り出す。**文字列を配列として受け取らない**のが要点 (#75)。
//
// 以前は型検証なしに `mergeTags(['clipped', ...manualTags])` へ spread して
// いたため、`"tags": "test"` のような送信ミスが 1 文字ずつのタグ
// (`clipped, t, e, s, t`) として frontmatter に書き込まれていた。
// エラーにならず、壊れた出力だけが残る silent corruption。
//
// 配列でない場合と、配列の中の非文字列要素は捨てる。**拒否ではなく正規化**を
// 選ぶのは、クリップ自体は成功させたいため (タグの送信ミスで本文を失うのは
// 割に合わない)。捨てた事実は呼び出し側が警告できるよう別途返す。
function normalizeTags(v: unknown): { tags: string[]; dropped: boolean } {
  if (v === undefined || v === null) return { tags: [], dropped: false }
  if (!Array.isArray(v)) return { tags: [], dropped: true }
  const tags = v.filter((item): item is string => typeof item === 'string')
  return { tags, dropped: tags.length !== v.length }
}

// 指定したフィールドのうち、非空文字列を持つ (= 内容があるのに使われない) ものの名前を返す。
// 非文字列値は使うフィールドと同じく `droppedFields` に積む (#692)。
function unusedStringFields(
  b: Record<string, unknown>,
  fieldNames: string[],
  droppedFields: string[],
): string[] {
  return fieldNames.filter((name) =>
    isNonEmptyString(optionalString(b[name], name, droppedFields)),
  )
}

// パース済み JSON ボディを url クリップ / テキストクリップに分類する。
// どちらにも該当しなければ null (呼び出し側で 400 にする)。
//
// **キャストで素通しせず、フィールドごとに型を検証して組み直す** (#75)。
// 素通しすると、型注釈は付いているのに実際の値が違うという状態になり、
// 下流が `.trim()` や spread で壊れる。
export function classifyJsonBody(body: unknown): ClassifiedJsonBody | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const { tags, dropped } = normalizeTags(b.tags)
  const droppedFields: string[] = []

  if (isNonEmptyString(b.url)) {
    return {
      kind: 'url',
      body: {
        url: b.url,
        title: optionalString(b.title, 'title', droppedFields),
        selection: optionalString(b.selection, 'selection', droppedFields),
        note: optionalString(b.note, 'note', droppedFields),
        tags,
      },
      droppedTags: dropped,
      droppedFields,
      // image / embed は画像クリップ (multipart) 専用なので、JSON では保存されない (#782)。
      unusedFields: unusedStringFields(
        b,
        ['markdown', 'text', 'image', 'embed'],
        droppedFields,
      ),
    }
  }
  // 空白だけの markdown/text は、空白でない note がある場合に限り text クリップとして
  // 受ける (note のみのメモ, #268)。本文もメモも空白なら保存する中身が無いので
  // 受けない (#524)。どちらを本文にするかは saveTextClip の selectBodyText が決める (#506)。
  if (
    (isNonEmptyString(b.markdown) || isNonEmptyString(b.text)) &&
    (hasBodyText(b.markdown) || hasBodyText(b.text) || hasBodyText(b.note))
  ) {
    // テキストクリップは url を使わないので、非文字列の url は通知対象にする (#666)。
    // 空文字列は「url なし」として通知しない。
    optionalString(b.url, 'url', droppedFields)
    return {
      kind: 'text',
      body: {
        markdown: optionalString(b.markdown, 'markdown', droppedFields),
        text: optionalString(b.text, 'text', droppedFields),
        title: optionalString(b.title, 'title', droppedFields),
        note: optionalString(b.note, 'note', droppedFields),
        tags,
      },
      droppedTags: dropped,
      droppedFields,
      // markdown と text の両方に本文があると selectBodyText は markdown を採るので、
      // text は保存されない (#683)。
      unusedFields: [
        ...(hasBodyText(b.markdown) && hasBodyText(b.text) ? ['text'] : []),
        ...unusedStringFields(
          b,
          ['selection', 'image', 'embed'],
          droppedFields,
        ),
      ],
    }
  }
  return null
}
