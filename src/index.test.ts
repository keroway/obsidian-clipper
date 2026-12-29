/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * obsidian-clipper tests
 *
 * Unit tests: normalizeUrl, sanitizeForFilename, renderNote
 * Integration test: POST /clip (runs inside Workerd via vitest-pool-workers)
 */

import { env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MAX_IMAGE_BYTES,
  extForMime,
  matchesImageMagicBytes,
  resolveMaxImageBytes,
} from './attachment'
import type { Bindings } from './bindings'
import { readTextWithLimit } from './bounded-body'
import { classifyJsonBody, detectContentKind } from './clip-input'
import { readErrorSnippet } from './error-body'
import { fetchArticle } from './fetch-article'
import app from './index'
import { jsonBodyLimit, readJsonWithLimit } from './json-body'
import {
  generateTags,
  SUMMARY_MAX_CHARS,
  summarizeWithProvider,
  WORKERS_AI_TIMEOUT_MS,
} from './llm'
import {
  makeSlug,
  renderNote,
  sanitizeForFilename,
  truncateByCodePoints,
  truncateByUtf8Bytes,
} from './note'
import { notifyWebhook, WEBHOOK_TIMEOUT_MS } from './notify'
import { buildClipEvent } from './observe'
import {
  AUTO_TAG_MAX_TOKENS,
  AUTO_TAG_SYSTEM_PROMPT,
  buildSummaryUserPrompt,
  SUMMARY_EXCERPT_LIMIT,
  SUMMARY_MAX_TOKENS,
  SUMMARY_SYSTEM_PROMPT,
  SUMMARY_TITLE_LIMIT,
} from './prompts'
import {
  autoTagsEnabled,
  hasValidTag,
  hostTagsFor,
  mergeTags,
  normalizeTag,
  parseTagList,
  resolveHostTagRules,
} from './tags'
import {
  DEFAULT_MAX_TEXT_CLIP_BYTES,
  MAX_TAGS_COUNT,
  resolveMaxTextClipBytes,
} from './text-clip'
import { normalizeUrl } from './url'
import {
  indexSkipMessage,
  readUrlIndex,
  sha1Hex,
  sha1HexBytes,
  writeUrlIndexCAS,
} from './url-index'

// ─────────────────────────── normalizeUrl ───────────────────────────

describe('normalizeUrl', () => {
  // ─── ホスト限定のトラッキング除去（#73）───
  //
  // `s` / `t` / `si` は X や YouTube では共有用トラッキングだが、一般的な
  // クエリ名でもある。ホストを見ずに削ると別サイトの意味あるパラメータを壊す。

  it('WordPress の検索クエリ ?s= を残す', () => {
    // 以前はここが `https://blog.example.com/` に化けて、検索結果ページが
    // トップページとしてクリップされていた。
    expect(normalizeUrl('https://blog.example.com/?s=gleam')).toBe(
      'https://blog.example.com/?s=gleam',
    )
  })

  it('YouTube の再生開始位置 ?t= を残しつつ si は削る', () => {
    expect(
      normalizeUrl('https://www.youtube.com/watch?v=abc&t=120&si=xyz'),
    ).toBe('https://www.youtube.com/watch?v=abc&t=120')
  })

  it('X の共有パラメータ s / t は削る', () => {
    expect(normalizeUrl('https://x.com/user/status/1?s=20&t=abc')).toBe(
      'https://x.com/user/status/1',
    )
  })

  it('twitter.com は x.com へ正規化したうえで s / t を削る', () => {
    expect(normalizeUrl('https://twitter.com/u/status/1?s=20')).toBe(
      'https://x.com/u/status/1',
    )
  })

  it('サブドメインにも適用する（m.youtube.com）', () => {
    expect(normalizeUrl('https://m.youtube.com/watch?v=abc&si=xyz')).toBe(
      'https://m.youtube.com/watch?v=abc',
    )
  })

  it('ホスト名の部分一致で誤爆しない（evil-x.com）', () => {
    // ドット境界で判定しないと `evil-x.com` が `x.com` に一致してしまう。
    expect(normalizeUrl('https://evil-x.com/?s=keep')).toBe(
      'https://evil-x.com/?s=keep',
    )
  })

  it('ホスト名末尾のドットがあってもホスト別ルールを適用する（#582）', () => {
    expect(
      normalizeUrl('https://www.youtube.com./watch?v=abc&t=120&si=xyz'),
    ).toBe('https://www.youtube.com./watch?v=abc&t=120')
    expect(normalizeUrl('https://notyoutube.com./?si=keep')).toBe(
      'https://notyoutube.com./?si=keep',
    )
  })

  it('GitHub Contents API の ref は版の指定なので削らない（#491）', () => {
    const a = normalizeUrl(
      'https://api.github.com/repos/keroway/obsidian-clipper/contents/README.md?ref=a69d020cbbd0a268b47a58cca5f198698386e94e',
    )
    const b = normalizeUrl(
      'https://api.github.com/repos/keroway/obsidian-clipper/contents/README.md?ref=9134bd0764157e2c59fbc1f82246d4055bd78078',
    )
    expect(a).not.toBe(b)
    expect(a).toContain('ref=a69d020')
  })

  it('Product Hunt の計測用 ref は削る（#491）', () => {
    expect(
      normalizeUrl('https://www.producthunt.com/posts/foo?ref=newsletter'),
    ).toBe('https://www.producthunt.com/posts/foo')
  })

  it('strips UTM parameters', () => {
    const input =
      'https://example.com/article?utm_source=twitter&utm_medium=social&utm_campaign=test'
    expect(normalizeUrl(input)).toBe('https://example.com/article')
  })

  it('strips every utm_ prefixed parameter (#731)', () => {
    for (const key of [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'utm_id',
      'utm_name',
      'utm_source_platform',
      'utm_creative_format',
      'utm_marketing_tactic',
    ]) {
      expect(normalizeUrl(`https://example.com/post?${key}=a`)).toBe(
        'https://example.com/post',
      )
    }
    expect(
      normalizeUrl(
        'https://example.com/post?utm=1&utm_id=a&my_utm_id=2&q=a%20b',
      ),
    ).toBe('https://example.com/post?utm=1&my_utm_id=2&q=a%20b')
  })

  it('keeps remaining query encoding and order when stripping tracking params (#496)', () => {
    const base = 'https://www.example.com/doc?value=a%20b&mode=~abc'
    expect(normalizeUrl(base)).toBe(base)
    expect(normalizeUrl(`${base}&utm_source=test`)).toBe(base)
    expect(
      normalizeUrl('https://www.example.com/doc?utm_source=x&value=a%20b'),
    ).toBe('https://www.example.com/doc?value=a%20b')
  })

  it('keeps query keys that start with a question mark (#502)', () => {
    expect(normalizeUrl('https://example.com/??utm_source=content')).toBe(
      'https://example.com/??utm_source=content',
    )
    expect(
      normalizeUrl('https://example.com/?utm_source=tracking&?view=detail'),
    ).toBe('https://example.com/??view=detail')
    expect(normalizeUrl('https://example.com/?utm_source=x')).toBe(
      'https://example.com/',
    )
    expect(
      normalizeUrl('https://example.com/?utm_source=x&?view=detail'),
    ).not.toBe(normalizeUrl('https://example.com/?view=detail'))
  })

  it('drops the query when only empty separators remain after stripping (#624)', () => {
    for (const query of ['utm_source=mail&', '&utm_source=mail', 'gclid=a&&']) {
      expect(normalizeUrl(`https://example.com/article?${query}`)).toBe(
        'https://example.com/article',
      )
    }
    expect(normalizeUrl('https://example.com/a?utm_source=x&#frag')).toBe(
      'https://example.com/a#frag',
    )
  })

  it('drops an empty query present in the input (#631)', () => {
    expect(normalizeUrl('https://example.com/article?')).toBe(
      'https://example.com/article',
    )
    expect(normalizeUrl('https://example.com/a?#frag')).toBe(
      'https://example.com/a#frag',
    )
    expect(normalizeUrl('https://example.com/a?b=1&a=%7E')).toBe(
      'https://example.com/a?b=1&a=%7E',
    )
  })

  it('drops an empty fragment but keeps a real anchor (#635)', () => {
    expect(normalizeUrl('https://example.com/a#')).toBe('https://example.com/a')
    expect(normalizeUrl('https://example.com/a?q=1#')).toBe(
      'https://example.com/a?q=1',
    )
    expect(normalizeUrl('https://example.com/a?#')).toBe(
      'https://example.com/a',
    )
    expect(normalizeUrl('https://example.com/a#section')).toBe(
      'https://example.com/a#section',
    )
  })

  it('drops the text fragment directive but keeps the anchor (#764)', () => {
    expect(normalizeUrl('https://example.com/a#:~:text=hello')).toBe(
      'https://example.com/a',
    )
    expect(normalizeUrl('https://example.com/a?q=1#:~:text=hello')).toBe(
      'https://example.com/a?q=1',
    )
    expect(normalizeUrl('https://example.com/a#section:~:text=hello')).toBe(
      'https://example.com/a#section',
    )
    expect(normalizeUrl('https://example.com/a#/route:~:text=hello')).toBe(
      'https://example.com/a#/route',
    )
  })

  it('strips gclid', () => {
    const input = 'https://example.com/page?gclid=abc123&q=hello'
    expect(normalizeUrl(input)).toBe('https://example.com/page?q=hello')
  })

  it('strips fbclid', () => {
    const input = 'https://example.com/?fbclid=XXXXXX'
    expect(normalizeUrl(input)).toBe('https://example.com/')
  })

  it('strips X (Twitter) tracking params s and t', () => {
    const input = 'https://x.com/user/status/123456?s=20&t=abcdefg'
    expect(normalizeUrl(input)).toBe('https://x.com/user/status/123456')
  })

  it('normalizes twitter.com to x.com', () => {
    const input = 'https://twitter.com/user/status/123456'
    expect(normalizeUrl(input)).toBe('https://x.com/user/status/123456')
  })

  it('normalizes mobile.twitter.com to x.com', () => {
    const input = 'https://mobile.twitter.com/user/status/999'
    expect(normalizeUrl(input)).toBe('https://x.com/user/status/999')
  })

  it('末尾ドット付きの旧 Twitter ホストも x.com に揃える（#585）', () => {
    for (const host of ['twitter.com.', 'mobile.twitter.com.']) {
      expect(normalizeUrl(`https://${host}/user/status/123?s=20`)).toBe(
        'https://x.com/user/status/123',
      )
    }
    expect(normalizeUrl('https://nottwitter.com./a')).toBe(
      'https://nottwitter.com./a',
    )
  })

  it('www 付きの Twitter / X ホストも x.com に揃える（#678）', () => {
    for (const host of [
      'www.twitter.com',
      'www.x.com',
      'www.twitter.com.',
      'www.x.com.',
    ]) {
      expect(normalizeUrl(`https://${host}/user/status/123?s=20`)).toBe(
        'https://x.com/user/status/123',
      )
    }
    expect(normalizeUrl('https://www.example.com/a')).toBe(
      'https://www.example.com/a',
    )
  })

  it('preserves non-tracking query params', () => {
    const input = 'https://example.com/search?q=cloudflare+workers&page=2'
    expect(normalizeUrl(input)).toBe(
      'https://example.com/search?q=cloudflare+workers&page=2',
    )
  })

  it('preserves trailing slash', () => {
    const input = 'https://example.com/path/'
    expect(normalizeUrl(input)).toBe('https://example.com/path/')
  })

  it('throws HTTPException on invalid URL', () => {
    expect(() => normalizeUrl('not-a-url')).toThrow()
  })

  it('rejects non-http(s) schemes (javascript:)', () => {
    expect(() => normalizeUrl('javascript:alert(1)')).toThrow()
  })

  it('rejects non-http(s) schemes (file:)', () => {
    expect(() => normalizeUrl('file:///etc/passwd')).toThrow()
  })

  it('rejects non-http(s) schemes (data:)', () => {
    expect(() => normalizeUrl('data:text/plain,hi')).toThrow()
  })

  it('rejects URLs with username and password (#305)', () => {
    expect(() =>
      normalizeUrl('https://alice:example-password@example.com/private'),
    ).toThrow()
  })

  it('rejects URLs with username only (#305)', () => {
    expect(() => normalizeUrl('https://alice@example.com/private')).toThrow()
  })

  it('rejects URLs with percent-encoded credentials (#305)', () => {
    expect(() =>
      normalizeUrl('https://al%69ce:p%40ss@example.com/private'),
    ).toThrow()
  })
})

// ─────────────────────────── sanitizeForFilename ───────────────────────────

describe('sanitizeForFilename', () => {
  it('removes backslash', () => {
    expect(sanitizeForFilename('foo\\bar')).toBe('foo bar')
  })

  it('removes forward slash', () => {
    // Each '/' becomes a space; consecutive spaces collapse to one
    expect(sanitizeForFilename('path/to/file')).toBe('path to file')
  })

  it('removes colon', () => {
    // ':' becomes a space; the existing ' ' after ':' collapses with the replacement
    expect(sanitizeForFilename('title: subtitle')).toBe('title subtitle')
  })

  it('removes asterisk', () => {
    expect(sanitizeForFilename('foo*bar')).toBe('foo bar')
  })

  it('removes question mark', () => {
    expect(sanitizeForFilename('what?')).toBe('what')
  })

  it('removes double quote', () => {
    expect(sanitizeForFilename('"quoted"')).toBe('quoted')
  })

  it('removes angle brackets', () => {
    expect(sanitizeForFilename('<tag>')).toBe('tag')
  })

  it('removes pipe character', () => {
    expect(sanitizeForFilename('a|b')).toBe('a b')
  })

  it('removes square brackets', () => {
    expect(sanitizeForFilename('[link]')).toBe('link')
  })

  it('removes hash character', () => {
    expect(sanitizeForFilename('title#section')).toBe('title section')
  })

  it('removes caret', () => {
    expect(sanitizeForFilename('foo^bar')).toBe('foo bar')
  })

  it('removes backtick', () => {
    expect(sanitizeForFilename('`code`')).toBe('code')
  })

  it('collapses multiple spaces', () => {
    expect(sanitizeForFilename('foo   bar')).toBe('foo bar')
  })

  it('trims leading and trailing spaces', () => {
    expect(sanitizeForFilename('  hello  ')).toBe('hello')
  })

  it('trims leading and trailing dots', () => {
    expect(sanitizeForFilename('...foo...')).toBe('foo')
  })

  it('handles normal ASCII title without changes', () => {
    expect(sanitizeForFilename('How to use Cloudflare Workers')).toBe(
      'How to use Cloudflare Workers',
    )
  })

  it('removes NUL and other control characters', () => {
    expect(sanitizeForFilename('a\x00b')).toBe('a b')
    expect(sanitizeForFilename('a\x01\x1fb')).toBe('a b')
  })

  it('200 単位の境界で絵文字のサロゲートペアを分断しない（#251）', () => {
    const out = sanitizeForFilename(`${'a'.repeat(200)}😀`)
    expect(LONE_SURROGATE_RE.test(out)).toBe(false)
    expect(out).toBe('a'.repeat(200))
    expect(sanitizeForFilename(`${'a'.repeat(199)}😀😀`)).toBe(
      `${'a'.repeat(199)}😀`,
    )
  })
})

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('truncateByCodePoints（#251）', () => {
  it('60 単位の境界に絵文字があっても分断しない', () => {
    const out = truncateByCodePoints(`${'a'.repeat(59)}😀😀`, 60)
    expect(LONE_SURROGATE_RE.test(out)).toBe(false)
    expect(out).toBe(`${'a'.repeat(59)}😀`)
  })

  it('コードポイント数で上限を適用する', () => {
    expect(truncateByCodePoints('😀😀😀', 2)).toBe('😀😀')
  })

  it('上限以下はそのまま返す', () => {
    expect(truncateByCodePoints('abc', 60)).toBe('abc')
  })
})

describe('truncateByUtf8Bytes / makeSlug（#264）', () => {
  const byteLen = (s: string) => new TextEncoder().encode(s).length

  it('バイト上限でコードポイントを分断せず切り詰める', () => {
    expect(truncateByUtf8Bytes('😀😀😀', 8)).toBe('😀😀')
    expect(truncateByUtf8Bytes('😀😀😀', 7)).toBe('😀')
    expect(truncateByUtf8Bytes('あいう', 7)).toBe('あい')
  })

  it('上限以下はそのまま返す', () => {
    expect(truncateByUtf8Bytes('abc', 10)).toBe('abc')
  })

  it('絵文字 60 個でも最終ファイル名が 255 バイト以内に収まる', () => {
    const slug = makeSlug('😀'.repeat(60), 'clip')
    expect(LONE_SURROGATE_RE.test(slug)).toBe(false)
    const filename = `2026-10-13_120000_${slug}_12345678.jpeg`
    expect(byteLen(filename)).toBeLessThanOrEqual(255)
    expect(slug.length).toBeGreaterThan(0)
  })

  it('日本語 60 文字 (180 バイト) はそのまま、ASCII 60 文字もそのまま', () => {
    expect(makeSlug('あ'.repeat(60), 'x')).toBe('あ'.repeat(60))
    expect(makeSlug('a'.repeat(100), 'x')).toBe('a'.repeat(60))
  })

  it('空になる入力はフォールバックを返す', () => {
    expect(makeSlug('???', 'clip')).toBe('clip')
  })
})

// ─────────────────────────── renderNote ───────────────────────────

describe('renderNote', () => {
  const baseOpts = {
    url: 'https://example.com/article',
    title: 'Test Article',
    summary: '',
    body: 'Article body content',
    createdIso: '2026-06-13T12:00:00+09:00',
    tags: ['clipped'],
  }

  it('includes required frontmatter keys: created', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('created: 2026-06-13T12:00:00+09:00')
  })

  it('includes required frontmatter keys: updated', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('updated: 2026-06-13T12:00:00+09:00')
  })

  it('includes required frontmatter keys: source: web-clip', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('source: web-clip')
  })

  it('includes required frontmatter keys: source_url', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('source_url:')
    expect(note).toContain('example.com/article')
  })

  it('includes required frontmatter keys: source_title', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('source_title:')
  })

  it('includes required frontmatter keys: tags', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('tags:')
  })

  it('always includes clipped tag', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('- "clipped"')
  })

  it('includes user-specified tags', () => {
    const note = renderNote({
      ...baseOpts,
      tags: ['clipped', 'tech', 'cloudflare'],
    })
    expect(note).toContain('"tech"')
    expect(note).toContain('"cloudflare"')
  })

  it('includes summary in frontmatter when provided', () => {
    const note = renderNote({ ...baseOpts, summary: 'A great article.' })
    expect(note).toContain('summary:')
    expect(note).toContain('A great article.')
  })

  it('omits summary field when summary is empty string', () => {
    const note = renderNote(baseOpts)
    expect(note).not.toContain('summary:')
  })

  it('wraps frontmatter in ---', () => {
    const note = renderNote(baseOpts)
    const lines = note.split('\n')
    expect(lines[0]).toBe('---')
    const closingDash = lines.indexOf('---', 1)
    expect(closingDash).toBeGreaterThan(0)
  })

  it('includes article title as H1', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('# Test Article')
  })

  it('includes URL as link', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('<https://example.com/article>')
  })

  it('includes body content', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('Article body content')
  })

  it('includes fetchErr in body section when body is empty', () => {
    const note = renderNote({
      ...baseOpts,
      body: '',
      fetchErr: 'jina 429',
    })
    expect(note).toContain('jina 429')
    expect(note).toContain('## 本文')
  })

  it('includes note/memo section when note is provided', () => {
    const note = renderNote({ ...baseOpts, note: 'My note here' })
    expect(note).toContain('[!note]')
    expect(note).toContain('My note here')
  })

  it('includes selection/excerpt section when selection is provided', () => {
    const note = renderNote({ ...baseOpts, selection: 'Selected text' })
    expect(note).toContain('## 抜粋')
    expect(note).toContain('Selected text')
  })

  // ADR 0011: source / url の後方互換拡張
  it('defaults to source: web-clip when source is not specified (regression)', () => {
    const note = renderNote(baseOpts)
    expect(note).toContain('source: web-clip')
  })

  it('uses the given source value instead of web-clip', () => {
    const note = renderNote({ ...baseOpts, source: 'text-clip' })
    expect(note).toContain('source: text-clip')
    expect(note).not.toContain('source: web-clip')
  })

  it('omits source_url and <url> when url is not provided', () => {
    const note = renderNote({
      source: 'text-clip',
      title: 'A note',
      body: 'body text',
      createdIso: '2026-06-13T12:00:00+09:00',
      tags: ['clipped'],
    })
    expect(note).not.toContain('source_url:')
    expect(note).not.toContain('<undefined>')
  })

  it('preserves consecutive blank lines inside body content as-is (issue #140)', () => {
    const body = '```text\nfirst\n\n\nlast\n```'
    const note = renderNote({ ...baseOpts, body })
    const savedBody = note.split('## 本文\n')[1].trimEnd()
    expect(savedBody).toBe(body)
  })

  it('preserves consecutive blank lines inside note/memo content as-is', () => {
    const note = renderNote({ ...baseOpts, note: 'line1\n\n\nline2' })
    expect(note).toContain('> line1\n> \n> \n> line2')
  })

  // issue #487: CR / CRLF だけの改行でも全行が引用ブロックに入る
  it('quotes every paragraph of note/selection separated by CR or CRLF only', () => {
    for (const nl of ['\r\r', '\r\n\r\n']) {
      const note = renderNote({
        ...baseOpts,
        note: `確認${nl}- 次の項目`,
        selection: `引用${nl}- 次の項目`,
      })
      expect(note).toContain('> 確認\n> \n> - 次の項目')
      expect(note).toContain('> 引用\n> \n> - 次の項目')
      expect(note).not.toContain('\r')
    }
  })

  // issue #144: title の改行と単独行 --- が frontmatter を壊す
  it('escapes newlines in title so frontmatter is not split by a standalone ---', () => {
    const note = renderNote({
      ...baseOpts,
      title: 'First\n---\nSecond',
    })
    const lines = note.split('\n')
    // frontmatter の終端 --- が本来の 2 行目に現れる (途中のタイトル内 --- で誤検出されない)
    const closingDash = lines.indexOf('---', 1)
    const sourceTitleLine = lines.find((l) => l.startsWith('source_title:'))
    expect(sourceTitleLine).toBeDefined()
    // frontmatter ブロック内 (--- の手前) に source_title 行が収まっている
    expect(lines.indexOf(sourceTitleLine as string)).toBeLessThan(closingDash)
    // 生の改行文字ではなく \n エスケープシーケンスとして出力される
    expect(sourceTitleLine).toBe('source_title: "First\\n---\\nSecond"')
  })

  // issue #541: 複数行 title の2行目以降が見出しの外に出る
  it('joins a multiline title into a single heading and keeps source_title', () => {
    for (const [eol, escaped] of [
      ['\n', '\\n'],
      ['\r\n', '\\r\\n'],
      ['\r', '\\r'],
    ]) {
      const note = renderNote({ ...baseOpts, title: `12月4日${eol}定例会` })
      expect(note).toContain('\n# 12月4日 定例会\n')
      expect(note).toContain(`source_title: "12月4日${escaped}定例会"`)
      expect(note).not.toContain('\r')
    }
  })

  // issue #586: 末尾の # が ATX 見出しの閉じ記号として表示から消える
  it('escapes a trailing hash run that would close the heading', () => {
    for (const [title, heading] of [
      ['release #', 'release \\#'],
      ['release\t##', 'release\t\\##'],
      ['release # ', 'release \\#'],
      ['#', '\\#'],
      ['###', '\\###'],
      ['release#', 'release#'],
      ['# release', '# release'],
    ]) {
      const note = renderNote({ ...baseOpts, title, body: 'sample body' })
      expect(note).toContain(`\n# ${heading}\n`)
      expect(note).toContain(`source_title: ${JSON.stringify(title)}`)
      expect(note).toContain('## 本文\nsample body')
    }
  })

  // issue #148: NUL が frontmatter に素通しされ YAML 解析が壊れる
  it('escapes NUL and other control characters in title as \\xNN', () => {
    const note = renderNote({
      ...baseOpts,
      title: 'a\x00b',
    })
    const lines = note.split('\n')
    const sourceTitleLine = lines.find((l) => l.startsWith('source_title:'))
    expect(sourceTitleLine).toBe('source_title: "a\\x00b"')
    // frontmatter ブロック (--- で挟まれた部分) に生の NUL が残っていない
    const closingDash = lines.indexOf('---', 1)
    expect(lines.slice(0, closingDash + 1).join('\n')).not.toContain('\x00')
  })

  // issue #187: C1 制御文字 (U+0081, U+009F) が frontmatter に素通しされ
  // YAML 解析エラーになる。NEL (U+0085) は解析できるが値が空白に変質する
  it('escapes C1 control characters in title as \\xNN', () => {
    for (const code of [0x81, 0x9f]) {
      const char = String.fromCharCode(code)
      const note = renderNote({ ...baseOpts, title: `a${char}b` })
      const lines = note.split('\n')
      const sourceTitleLine = lines.find((l) => l.startsWith('source_title:'))
      const hex = code.toString(16).padStart(2, '0')
      expect(sourceTitleLine).toBe(`source_title: "a\\x${hex}b"`)
      const closingDash = lines.indexOf('---', 1)
      expect(lines.slice(0, closingDash + 1).join('\n')).not.toContain(char)
    }
  })

  it('escapes NEL (U+0085) in title as \\x85 so the value is preserved', () => {
    const note = renderNote({ ...baseOpts, title: 'a\x85b' })
    const lines = note.split('\n')
    const sourceTitleLine = lines.find((l) => l.startsWith('source_title:'))
    expect(sourceTitleLine).toBe('source_title: "a\\x85b"')
  })

  // issue #193: U+FFFE / U+FFFF (BMP のノンキャラクタ) が frontmatter に
  // 素通しされ PyYAML の ReaderError になる
  it('escapes U+FFFE and U+FFFF in title as \\uNNNN', () => {
    for (const code of [0xfffe, 0xffff]) {
      const char = String.fromCharCode(code)
      const note = renderNote({ ...baseOpts, title: `a${char}b` })
      const lines = note.split('\n')
      const sourceTitleLine = lines.find((l) => l.startsWith('source_title:'))
      const hex = code.toString(16).padStart(4, '0')
      expect(sourceTitleLine).toBe(`source_title: "a\\u${hex}b"`)
      const closingDash = lines.indexOf('---', 1)
      expect(lines.slice(0, closingDash + 1).join('\n')).not.toContain(char)
    }
  })
})

// ─────────────────────────── sha1Hex ───────────────────────────

describe('sha1Hex', () => {
  it('returns 40-char lowercase hex string', async () => {
    const h = await sha1Hex('https://example.com/')
    expect(h).toHaveLength(40)
    expect(h).toMatch(/^[0-9a-f]+$/)
  })

  it('is deterministic for the same input', async () => {
    const h1 = await sha1Hex('https://example.com/article')
    const h2 = await sha1Hex('https://example.com/article')
    expect(h1).toBe(h2)
  })

  it('differs for different inputs', async () => {
    const h1 = await sha1Hex('https://example.com/a')
    const h2 = await sha1Hex('https://example.com/b')
    expect(h1).not.toBe(h2)
  })
})

describe('sha1HexBytes', () => {
  it('returns 40-char lowercase hex string', async () => {
    const h = await sha1HexBytes(new TextEncoder().encode('hello'))
    expect(h).toHaveLength(40)
    expect(h).toMatch(/^[0-9a-f]+$/)
  })

  it('is deterministic for the same bytes', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const h1 = await sha1HexBytes(bytes)
    const h2 = await sha1HexBytes(bytes)
    expect(h1).toBe(h2)
  })

  it('differs for different bytes', async () => {
    const h1 = await sha1HexBytes(new Uint8Array([1, 2, 3]))
    const h2 = await sha1HexBytes(new Uint8Array([4, 5, 6]))
    expect(h1).not.toBe(h2)
  })

  it('agrees with sha1Hex for the equivalent text', async () => {
    const h1 = await sha1Hex('agreement-check')
    const h2 = await sha1HexBytes(new TextEncoder().encode('agreement-check'))
    expect(h1).toBe(h2)
  })
})

// ─────────────────────────── clip-input ───────────────────────────

describe('detectContentKind', () => {
  it('detects multipart/form-data (with boundary param)', () => {
    expect(
      detectContentKind('multipart/form-data; boundary=----WebKitFormBoundary'),
    ).toBe('multipart')
  })

  it('treats application/json as json', () => {
    expect(detectContentKind('application/json')).toBe('json')
  })

  it('treats missing content-type as json', () => {
    expect(detectContentKind(undefined)).toBe('json')
  })
})

describe('classifyJsonBody', () => {
  it('classifies as url when url is a non-empty string', () => {
    const result = classifyJsonBody({ url: 'https://example.com/a' })
    expect(result?.kind).toBe('url')
  })

  // ─── 実行時の型検証（#75）───
  //
  // 以前は `as unknown as UrlClipBody` で素通しており、型注釈は付いているのに
  // 実際の値が違うという状態を作っていた。下流が `.trim()` や spread で壊れる。

  it('文字列の tags を配列として受け取らない（1 文字ずつのタグ化を防ぐ）', () => {
    // 以前はここが素通りし、`mergeTags(['clipped', ...'test'])` が
    // `clipped, t, e, s, t` を frontmatter に書き込んでいた。
    const result = classifyJsonBody({
      url: 'https://example.com/a',
      tags: 'test',
    })

    expect(result?.body.tags).toEqual([])
    expect(result?.droppedTags).toBe(true)
  })

  it('配列の中の非文字列要素だけを捨てる', () => {
    const result = classifyJsonBody({
      url: 'https://example.com/a',
      tags: ['ok', 42, null, 'fine'],
    })

    expect(result?.body.tags).toEqual(['ok', 'fine'])
    expect(result?.droppedTags).toBe(true)
  })

  it('正しい tags は droppedTags を立てない', () => {
    const result = classifyJsonBody({
      url: 'https://example.com/a',
      tags: ['a', 'b'],
    })

    expect(result?.body.tags).toEqual(['a', 'b'])
    expect(result?.droppedTags).toBe(false)
  })

  it('文字列でない title / note / selection を undefined にし、droppedFields に積む', () => {
    // 以前は素通りし、`payload.title?.trim()` が実行時に落ちて 500 になっていた。
    // #209: 破棄の事実が droppedTags のように可視化されていなかった。
    const result = classifyJsonBody({
      url: 'https://example.com/a',
      title: 123,
      note: ['x'],
      selection: { a: 1 },
    })

    expect(result?.body.title).toBeUndefined()
    expect(result?.kind === 'url' && result.body.selection).toBeUndefined()
    expect(result?.body.note).toBeUndefined()
    expect(result?.droppedFields.sort()).toEqual(['note', 'selection', 'title'])
  })

  it('文字列のフィールドは droppedFields を立てない', () => {
    const result = classifyJsonBody({
      url: 'https://example.com/a',
      title: 'ok title',
      note: 'ok note',
      selection: 'ok selection',
    })

    expect(result?.droppedFields).toEqual([])
  })

  it('text クリップでも同じ検証が効く', () => {
    const result = classifyJsonBody({
      markdown: '# hi',
      tags: 'oops',
      title: 7,
    })

    expect(result?.kind).toBe('text')
    expect(result?.body.tags).toEqual([])
    expect(result?.body.title).toBeUndefined()
    expect(result?.droppedTags).toBe(true)
  })

  it('テキストクリップで非文字列の url は droppedFields に積む (#666)', () => {
    for (const url of [['https://example.com/a'], 123, { a: 1 }, false]) {
      const result = classifyJsonBody({ url, text: 'shared text' })

      expect(result?.kind).toBe('text')
      expect(result?.droppedFields).toEqual(['url'])
    }
  })

  it('テキストクリップで url が空文字列 / null / 未指定なら droppedFields を立てない (#666)', () => {
    for (const extra of [{ url: '' }, { url: null }, {}]) {
      const result = classifyJsonBody({ ...extra, text: 'shared text' })

      expect(result?.kind).toBe('text')
      expect(result?.droppedFields).toEqual([])
    }
  })

  it('URL クリップで使わない markdown / text は unusedFields に積む (#671)', () => {
    const result = classifyJsonBody({
      url: 'https://example.com/a',
      markdown: 'MY BODY',
      text: 'T',
    })

    expect(result?.kind).toBe('url')
    expect(result?.unusedFields).toEqual(['markdown', 'text'])
  })

  it('テキストクリップで使わない selection は unusedFields に積む (#671)', () => {
    const result = classifyJsonBody({ text: 'hello', selection: 'QUOTE' })

    expect(result?.kind).toBe('text')
    expect(result?.unusedFields).toEqual(['selection'])
  })

  it('使わないフィールドが空文字列 / null / 未指定なら unusedFields を立てない (#671)', () => {
    for (const empty of ['', null, undefined]) {
      const url = classifyJsonBody({
        url: 'https://example.com/a',
        markdown: empty,
        text: empty,
      })
      const text = classifyJsonBody({ text: 'hello', selection: empty })

      expect(url?.unusedFields).toEqual([])
      expect(text?.unusedFields).toEqual([])
    }
  })

  it('使わないフィールドの非文字列値は droppedFields にだけ積む (#692)', () => {
    for (const invalid of [123, false, ['quote'], { a: 1 }]) {
      const url = classifyJsonBody({
        url: 'https://example.com/a',
        markdown: invalid,
        text: invalid,
      })
      const text = classifyJsonBody({ text: 'hello', selection: invalid })

      expect(url?.kind).toBe('url')
      expect(url?.droppedFields).toEqual(['markdown', 'text'])
      expect(url?.unusedFields).toEqual([])
      expect(text?.kind).toBe('text')
      expect(text?.droppedFields).toEqual(['selection'])
      expect(text?.unusedFields).toEqual([])
    }
  })

  it('使わないフィールドが空文字列 / null / 未指定なら droppedFields を立てない (#692)', () => {
    for (const empty of ['', null, undefined]) {
      const url = classifyJsonBody({
        url: 'https://example.com/a',
        markdown: empty,
        text: empty,
      })
      const text = classifyJsonBody({ text: 'hello', selection: empty })

      expect(url?.droppedFields).toEqual([])
      expect(text?.droppedFields).toEqual([])
    }
  })

  it.each([
    { kind: 'url', base: { url: 'https://example.com/a' } },
    { kind: 'text', base: { text: 'memo' } },
  ])(
    '$kind クリップの image / embed は型に応じて unusedFields か droppedFields に積む (#782)',
    ({ kind, base }) => {
      const used = classifyJsonBody({ ...base, image: 'a.png', embed: '1' })
      expect(used?.kind).toBe(kind)
      expect(used?.unusedFields).toEqual(['image', 'embed'])
      expect(used?.droppedFields).toEqual([])

      const invalid = classifyJsonBody({ ...base, image: 1, embed: true })
      expect(invalid?.unusedFields).toEqual([])
      expect(invalid?.droppedFields).toEqual(['image', 'embed'])

      for (const empty of ['', null, undefined]) {
        const result = classifyJsonBody({
          ...base,
          image: empty,
          embed: empty,
        })
        expect(result?.unusedFields).toEqual([])
        expect(result?.droppedFields).toEqual([])
      }
    },
  )

  it('markdown と text の両方に本文があるときは text を unusedFields に積む (#683)', () => {
    const result = classifyJsonBody({ markdown: '採用', text: '不採用' })

    expect(result?.kind).toBe('text')
    expect(result?.unusedFields).toEqual(['text'])
  })

  it('markdown と text の一方にしか本文が無ければ unusedFields を立てない (#683)', () => {
    for (const body of [
      { markdown: ' \n ', text: '採用' },
      { markdown: '採用', text: ' \n ' },
    ]) {
      expect(classifyJsonBody(body)?.unusedFields).toEqual([])
    }
  })

  it('classifies as text when markdown is provided without url', () => {
    const result = classifyJsonBody({ markdown: '# hi' })
    expect(result?.kind).toBe('text')
  })

  it('classifies as text when text is provided without url', () => {
    const result = classifyJsonBody({ text: 'plain note' })
    expect(result?.kind).toBe('text')
  })

  it('prefers url over markdown/text when both are present', () => {
    const result = classifyJsonBody({
      url: 'https://example.com/a',
      markdown: '# hi',
    })
    expect(result?.kind).toBe('url')
  })

  it('returns null when neither url nor markdown/text is present', () => {
    expect(classifyJsonBody({ title: 'no content' })).toBeNull()
  })

  it('returns null for non-object bodies', () => {
    expect(classifyJsonBody(null)).toBeNull()
    expect(classifyJsonBody('string')).toBeNull()
  })
})

// ─────────────────────────── attachment ───────────────────────────

describe('extForMime', () => {
  it('maps known image MIME types to extensions', () => {
    expect(extForMime('image/png')).toBe('png')
    expect(extForMime('image/jpeg')).toBe('jpg')
    expect(extForMime('image/gif')).toBe('gif')
    expect(extForMime('image/webp')).toBe('webp')
  })

  it('falls back to filename extension when MIME is empty', () => {
    expect(extForMime('', 'photo.png')).toBe('png')
  })

  it('returns null for unsupported MIME and no usable filename', () => {
    expect(extForMime('application/pdf')).toBeNull()
  })

  it('returns null for svg (excluded in v1)', () => {
    expect(extForMime('image/svg+xml')).toBeNull()
  })
})

describe('matchesImageMagicBytes（#105: 申告 MIME 偽装対策）', () => {
  const svgBytes = new TextEncoder().encode('<svg></svg>').buffer

  it('accepts a real PNG signature for ext=png', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(matchesImageMagicBytes('png', png.buffer)).toBe(true)
  })

  it('rejects SVG bytes disguised as image/png', () => {
    expect(matchesImageMagicBytes('png', svgBytes)).toBe(false)
  })

  it('accepts a real JPEG signature for ext=jpg', () => {
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    expect(matchesImageMagicBytes('jpg', jpg.buffer)).toBe(true)
  })

  it('accepts a real GIF signature for ext=gif', () => {
    const gif = new TextEncoder().encode('GIF89a').buffer
    expect(matchesImageMagicBytes('gif', gif)).toBe(true)
  })

  it('accepts a real WebP signature for ext=webp', () => {
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
    ])
    expect(matchesImageMagicBytes('webp', webp.buffer)).toBe(true)
  })

  it('rejects mismatched real signature (declared png, actual jpeg bytes)', () => {
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    expect(matchesImageMagicBytes('png', jpg.buffer)).toBe(false)
  })

  it('returns false for an unknown ext', () => {
    expect(matchesImageMagicBytes('bmp', svgBytes)).toBe(false)
  })
})

describe('writeUrlIndexCAS', () => {
  const indexKey = 'test-cas-index.json'

  it('writes a new index when none exists', async () => {
    const { written } = await writeUrlIndexCAS(env.VAULT, indexKey, (index) => {
      index.abc = { path: 'Inbox/a.md', createdAt: '2026-01-01T00:00:00+09:00' }
    })
    expect(written).toBe(true)
    const { index } = await readUrlIndex(env.VAULT, indexKey)
    expect(index.abc.path).toBe('Inbox/a.md')
  })

  it('merges into an existing index without losing prior entries', async () => {
    await writeUrlIndexCAS(env.VAULT, indexKey, (index) => {
      index.one = {
        path: 'Inbox/one.md',
        createdAt: '2026-01-01T00:00:00+09:00',
      }
    })
    await writeUrlIndexCAS(env.VAULT, indexKey, (index) => {
      index.two = {
        path: 'Inbox/two.md',
        createdAt: '2026-01-02T00:00:00+09:00',
      }
    })
    const { index } = await readUrlIndex(env.VAULT, indexKey)
    expect(index.one.path).toBe('Inbox/one.md')
    expect(index.two.path).toBe('Inbox/two.md')
  })

  it('does not lose an entry written concurrently between calls', async () => {
    await writeUrlIndexCAS(env.VAULT, indexKey, (index) => {
      index.base = {
        path: 'Inbox/base.md',
        createdAt: '2026-01-01T00:00:00+09:00',
      }
    })

    // Simulate a concurrent writer committing directly (bypassing CAS) after we
    // would have read the index but before our own write lands.
    await env.VAULT.put(
      indexKey,
      JSON.stringify({
        base: { path: 'Inbox/base.md', createdAt: '2026-01-01T00:00:00+09:00' },
        concurrent: {
          path: 'Inbox/concurrent.md',
          createdAt: '2026-01-03T00:00:00+09:00',
        },
      }),
    )

    // writeUrlIndexCAS reads fresh on each call, so it must pick up the
    // concurrently-written entry rather than clobbering it.
    await writeUrlIndexCAS(env.VAULT, indexKey, (index) => {
      index.mine = {
        path: 'Inbox/mine.md',
        createdAt: '2026-01-04T00:00:00+09:00',
      }
    })

    const { index } = await readUrlIndex(env.VAULT, indexKey)
    expect(index.base.path).toBe('Inbox/base.md')
    expect(index.concurrent.path).toBe('Inbox/concurrent.md')
    expect(index.mine.path).toBe('Inbox/mine.md')
  })

  // #116: 上のテストは直接 PUT を writeUrlIndexCAS 呼出しより前に完了させているため、
  // `onlyIf` の precondition mismatch (put が null を返す) を一度も踏まない。
  // ここでは put をラップして「読み込み後・PUT 前」に他ライタが割り込む状況を
  // 実際に作り、再読込・再試行の分岐 (src/url-index.ts 84--100) を通す。
  it('retries after losing the CAS race and keeps the entry written mid-flight (#116)', async () => {
    const retryKey = 'test-cas-index-retry.json'
    await writeUrlIndexCAS(env.VAULT, retryKey, (index) => {
      index.base = {
        path: 'Inbox/base.md',
        createdAt: '2026-01-01T00:00:00+09:00',
      }
    })

    let putCalls = 0
    const conflictingVault = {
      ...env.VAULT,
      get: env.VAULT.get.bind(env.VAULT),
      put: async (key: string, value: unknown, options?: unknown) => {
        putCalls++
        if (putCalls === 1) {
          // Land a concurrent writer's change between our read and our PUT,
          // so the PUT below (still using the stale etag) is rejected.
          await env.VAULT.put(
            retryKey,
            JSON.stringify({
              base: {
                path: 'Inbox/base.md',
                createdAt: '2026-01-01T00:00:00+09:00',
              },
              concurrent: {
                path: 'Inbox/concurrent.md',
                createdAt: '2026-01-03T00:00:00+09:00',
              },
            }),
          )
        }
        // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
        return (env.VAULT.put as any)(key, value, options)
      },
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only get/put are exercised
    } as any

    await writeUrlIndexCAS(conflictingVault, retryKey, (index) => {
      index.mine = {
        path: 'Inbox/mine.md',
        createdAt: '2026-01-04T00:00:00+09:00',
      }
    })

    expect(putCalls).toBe(2) // 1回目は競合で失敗、2回目の再試行で成功
    const { index } = await readUrlIndex(env.VAULT, retryKey)
    expect(index.base.path).toBe('Inbox/base.md')
    expect(index.concurrent.path).toBe('Inbox/concurrent.md')
    expect(index.mine.path).toBe('Inbox/mine.md')
  })

  it('keeps the entry created first when the initial index creation loses the race (#813)', async () => {
    const createKey = 'test-cas-index-create-race.json'
    const gets: Array<R2ObjectBody | null> = []
    const puts: Array<{ onlyIf: unknown; result: R2Object | null }> = []
    let concurrentEtag: string | undefined
    const conflictingVault = {
      get: async (key: string) => {
        const obj = await env.VAULT.get(key)
        gets.push(obj)
        return obj
      },
      put: async (key: string, value: string, options?: R2PutOptions) => {
        if (puts.length === 0) {
          // 未存在を読んだ後・新規作成の PUT 前に、別ライタが index を作る。
          const concurrent = await env.VAULT.put(
            createKey,
            JSON.stringify({
              concurrent: {
                path: 'Inbox/concurrent.md',
                createdAt: '2026-01-03T00:00:00+09:00',
              },
            }),
          )
          concurrentEtag = concurrent?.etag
        }
        // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
        const result = await (env.VAULT.put as any)(key, value, options)
        puts.push({ onlyIf: options?.onlyIf, result })
        return result
      },
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only get/put are exercised
    } as any

    const { written } = await writeUrlIndexCAS(
      conflictingVault,
      createKey,
      (index) => {
        index.mine = {
          path: 'Inbox/mine.md',
          createdAt: '2026-01-04T00:00:00+09:00',
        }
      },
    )

    expect(written).toBe(true)
    expect(gets).toHaveLength(2)
    expect(gets[0]).toBeNull()
    expect(gets[1]?.etag).toBe(concurrentEtag)
    expect(puts).toHaveLength(2)
    expect(puts[0].onlyIf).toEqual({ etagDoesNotMatch: '*' })
    expect(puts[0].result).toBeNull()
    expect(puts[1].onlyIf).toEqual({ etagMatches: concurrentEtag })
    expect(puts[1].result).not.toBeNull()
    const { index } = await readUrlIndex(env.VAULT, createKey)
    expect(index.concurrent.path).toBe('Inbox/concurrent.md')
    expect(index.mine.path).toBe('Inbox/mine.md')
  })

  it('falls back to an unconditional write once every CAS retry is exhausted (#116)', async () => {
    const fallbackKey = 'test-cas-index-fallback.json'
    await writeUrlIndexCAS(env.VAULT, fallbackKey, (index) => {
      index.base = {
        path: 'Inbox/base.md',
        createdAt: '2026-01-01T00:00:00+09:00',
      }
    })

    let conflictedAttempts = 0
    const alwaysConflictingVault = {
      ...env.VAULT,
      get: env.VAULT.get.bind(env.VAULT),
      put: async (
        key: string,
        value: unknown,
        options?: { onlyIf?: unknown },
      ) => {
        if (options?.onlyIf) {
          // Every conditional (CAS) attempt loses the race to an external writer.
          conflictedAttempts++
          await env.VAULT.put(
            fallbackKey,
            JSON.stringify({
              base: {
                path: 'Inbox/base.md',
                createdAt: '2026-01-01T00:00:00+09:00',
              },
              external: {
                path: `Inbox/external-${conflictedAttempts}.md`,
                createdAt: '2026-01-03T00:00:00+09:00',
              },
            }),
          )
        }
        // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
        return (env.VAULT.put as any)(key, value, options)
      },
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only get/put are exercised
    } as any

    const { written: wrote } = await writeUrlIndexCAS(
      alwaysConflictingVault,
      fallbackKey,
      (index) => {
        index.mine = {
          path: 'Inbox/mine.md',
          createdAt: '2026-01-04T00:00:00+09:00',
        }
      },
    )

    expect(wrote).toBe(true)
    expect(conflictedAttempts).toBe(2) // CAS_MAX_ATTEMPTS 回とも競合
    const { index } = await readUrlIndex(env.VAULT, fallbackKey)
    expect(index.base.path).toBe('Inbox/base.md')
    expect(index.mine.path).toBe('Inbox/mine.md')
    // 最終試行時点で見えていた external エントリだけが無条件 PUT に生き残る。
    // それより前の external エントリが失われるのは #101 の既知のトレードオフ。
    expect(index.external.path).toBe('Inbox/external-2.md')
  })

  it('does not overwrite a corrupted index with an empty one (#92) and reports the skip (#101)', async () => {
    const corruptKey = 'test-cas-index-corrupt.json'
    await env.VAULT.put(corruptKey, '{ this is not valid json')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { written, reason } = await writeUrlIndexCAS(
      env.VAULT,
      corruptKey,
      (index) => {
        index.new = {
          path: 'Inbox/new.md',
          createdAt: '2026-01-01T00:00:00+09:00',
        }
      },
    )

    expect(written).toBe(false)
    expect(reason).toBe('corrupted')
    const stored = await env.VAULT.get(corruptKey)
    expect(await stored?.text()).toBe('{ this is not valid json')
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('returns storage-error instead of throwing when vault.get rejects (#132, #145)', async () => {
    const key = 'test-cas-index-get-throws.json'
    const throwingVault = {
      ...env.VAULT,
      get: async () => {
        throw new Error('simulated R2 outage')
      },
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only get is exercised
    } as any
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { written, reason } = await writeUrlIndexCAS(
      throwingVault,
      key,
      (index) => {
        index.new = {
          path: 'Inbox/new.md',
          createdAt: '2026-01-01T00:00:00+09:00',
        }
      },
    )

    expect(written).toBe(false)
    expect(reason).toBe('storage-error')
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('returns storage-error instead of throwing when vault.put rejects (#132, #145)', async () => {
    const key = 'test-cas-index-put-throws.json'
    const throwingVault = {
      ...env.VAULT,
      get: env.VAULT.get.bind(env.VAULT),
      put: async () => {
        throw new Error('simulated R2 outage')
      },
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only get/put are exercised
    } as any
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { written, reason } = await writeUrlIndexCAS(
      throwingVault,
      key,
      (index) => {
        index.new = {
          path: 'Inbox/new.md',
          createdAt: '2026-01-01T00:00:00+09:00',
        }
      },
    )

    expect(written).toBe(false)
    expect(reason).toBe('storage-error')
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })
})

describe('readUrlIndex', () => {
  it('returns corrupted: true and warns when the stored JSON is invalid', async () => {
    const corruptKey = 'test-read-index-corrupt.json'
    await env.VAULT.put(corruptKey, '{ this is not valid json')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { index, corrupted } = await readUrlIndex(env.VAULT, corruptKey)

    expect(corrupted).toBe(true)
    expect(index).toEqual({})
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('returns corrupted: true when the stored JSON is valid but not a UrlIndex (#109)', async () => {
    const cases: Array<[string, string]> = [
      ['null', 'null'],
      ['array', '[]'],
      ['non-object entry', '{"a":"not-an-object"}'],
      ['entry missing path', '{"a":{"createdAt":"2026-01-01T00:00:00+09:00"}}'],
      ['entry missing createdAt', '{"a":{"path":"Inbox/x.md"}}'],
    ]

    for (const [label, body] of cases) {
      const key = `test-read-index-schema-${label.replace(/\s+/g, '-')}.json`
      await env.VAULT.put(key, body)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const { index, corrupted } = await readUrlIndex(env.VAULT, key)

      expect(corrupted, `case: ${label}`).toBe(true)
      expect(index, `case: ${label}`).toEqual({})
      expect(warnSpy, `case: ${label}`).toHaveBeenCalled()
      warnSpy.mockRestore()
    }
  })

  it('不正 UTF-8 を含む index は corrupted 扱いで CAS 書き込みをスキップする (#417)', async () => {
    const key = 'test-read-index-invalid-utf8.json'
    const raw = new TextEncoder().encode(
      JSON.stringify({
        a: { path: 'Inbox/X.md', createdAt: '2026-11-12T00:00:00+09:00' },
      }),
    )
    raw[raw.indexOf(0x58)] = 0xff
    await env.VAULT.put(key, raw)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const read = await readUrlIndex(env.VAULT, key)
    expect(read.corrupted).toBe(true)
    expect(read.index).toEqual({})

    const w = await writeUrlIndexCAS(env.VAULT, key, (idx) => {
      idx.b = { path: 'Inbox/y.md', createdAt: '2026-11-12T00:00:00+09:00' }
    })
    expect(w).toEqual({ written: false, reason: 'corrupted' })
    const after = await env.VAULT.get(key)
    expect(
      new Uint8Array((await after?.arrayBuffer()) ?? new ArrayBuffer(0)),
    ).toEqual(raw)
    warnSpy.mockRestore()
  })

  it('正常な U+FFFD・日本語・絵文字を含む index は拒否しない (#417)', async () => {
    const key = 'test-read-index-valid-fffd.json'
    const index = {
      a: { path: 'Inbox/日本語😀�.md', createdAt: '2026-11-12T00:00:00+09:00' },
    }
    await env.VAULT.put(key, JSON.stringify(index))

    const { index: got, corrupted } = await readUrlIndex(env.VAULT, key)
    expect(corrupted).toBeUndefined()
    expect(got).toEqual(index)
  })

  it('JSON エスケープ由来の孤立サロゲートを含む index は corrupted 扱いで書き込まない (#430)', async () => {
    for (const [label, esc] of [
      ['high', '\\ud800'],
      ['low', '\\udc00'],
    ]) {
      const key = `test-read-index-lone-surrogate-${label}.json`
      const raw = `{"a":{"path":"Inbox/${esc}.md","createdAt":"2026-11-16T00:00:00+09:00"}}`
      await env.VAULT.put(key, raw)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const read = await readUrlIndex(env.VAULT, key)
      expect(read.corrupted, label).toBe(true)
      expect(read.index, label).toEqual({})

      const w = await writeUrlIndexCAS(env.VAULT, key, (idx) => {
        idx.b = { path: 'Inbox/y.md', createdAt: '2026-11-16T00:00:00+09:00' }
      })
      expect(w, label).toEqual({ written: false, reason: 'corrupted' })
      const after = await env.VAULT.get(key)
      expect(await after?.text(), label).toBe(raw)
      warnSpy.mockRestore()
    }
  })

  it('正常なサロゲートペア (絵文字) のエスケープ表記は拒否しない (#430)', async () => {
    const key = 'test-read-index-escaped-pair.json'
    await env.VAULT.put(
      key,
      '{"a":{"path":"Inbox/\\ud83d\\ude00.md","createdAt":"2026-11-16T00:00:00+09:00"}}',
    )

    const { index, corrupted } = await readUrlIndex(env.VAULT, key)
    expect(corrupted).toBeUndefined()
    expect(index.a?.path).toBe('Inbox/😀.md')
  })

  it('accepts a well-formed UrlIndex', async () => {
    const key = 'test-read-index-valid.json'
    await env.VAULT.put(
      key,
      JSON.stringify({
        a: { path: 'Inbox/x.md', createdAt: '2026-01-01T00:00:00+09:00' },
      }),
    )

    const { index, corrupted } = await readUrlIndex(env.VAULT, key)

    expect(corrupted).toBeUndefined()
    expect(index).toEqual({
      a: { path: 'Inbox/x.md', createdAt: '2026-01-01T00:00:00+09:00' },
    })
  })
})

describe('url-index 警告ログに Vault パス・例外メッセージを載せない（#359）', () => {
  const KEY = 'PrivateVault/Inbox/.index/urls.json'
  const SENTINEL = 'R2_PRIVATE_SENTINEL'

  function warned(spy: ReturnType<typeof vi.spyOn>): string {
    return JSON.stringify(spy.mock.calls)
  }

  it('readUrlIndex: JSON パース失敗', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const vault = {
      get: async () => ({
        etag: 'x',
        arrayBuffer: async () =>
          new TextEncoder().encode(`{${SENTINEL}`).buffer,
      }),
    } as unknown as R2Bucket
    await readUrlIndex(vault, KEY)
    expect(warnSpy).toHaveBeenCalled()
    expect(warned(warnSpy)).not.toContain('PrivateVault')
    expect(warned(warnSpy)).not.toContain(SENTINEL)
    warnSpy.mockRestore()
  })

  it('readUrlIndex: スキーマ外', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const vault = {
      get: async () => ({
        etag: 'x',
        arrayBuffer: async () => new TextEncoder().encode('[]').buffer,
      }),
    } as unknown as R2Bucket
    await readUrlIndex(vault, KEY)
    expect(warnSpy).toHaveBeenCalled()
    expect(warned(warnSpy)).not.toContain('PrivateVault')
    warnSpy.mockRestore()
  })

  it('writeUrlIndexCAS: 破損スキップ・ストレージ例外', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const corruptVault = {
      get: async () => ({
        etag: 'x',
        arrayBuffer: async () => new TextEncoder().encode('[]').buffer,
      }),
    } as unknown as R2Bucket
    await writeUrlIndexCAS(corruptVault, KEY, () => {})
    const throwingVault = {
      get: async () => {
        throw new Error(SENTINEL)
      },
    } as unknown as R2Bucket
    await writeUrlIndexCAS(throwingVault, KEY, () => {})
    expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(warned(warnSpy)).not.toContain('PrivateVault')
    expect(warned(warnSpy)).not.toContain(SENTINEL)
    warnSpy.mockRestore()
  })

  it('任意の英字 Error.name をログに載せない（#375）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const custom = () => {
      const e = new Error('x')
      e.name = 'PrivateCustomerToken'
      return e
    }
    const readVault = {
      get: async () => ({
        etag: 'mock',
        arrayBuffer: async () => {
          throw custom()
        },
      }),
    } as unknown as R2Bucket
    const w2 = await writeUrlIndexCAS(readVault, KEY, () => {})
    expect(w2.reason).toBe('storage-error')
    const writeVault = {
      get: async () => {
        throw custom()
      },
    } as unknown as R2Bucket
    const w = await writeUrlIndexCAS(writeVault, KEY, () => {})
    expect(w.written).toBe(false)
    expect(w.reason).toBe('storage-error')
    expect(warned(warnSpy)).not.toContain('PrivateCustomerToken')
    expect(warned(warnSpy)).toContain('(unknown)')
    warnSpy.mockRestore()
  })

  it('本文読み取り失敗は corrupted ではなく storage-error (#419)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const err of [new Error('x'), new TypeError('x')]) {
      let puts = 0
      const vault = {
        get: async () => ({
          etag: 'x',
          arrayBuffer: async () => {
            throw err
          },
        }),
        put: async () => {
          puts++
          return {}
        },
      } as unknown as R2Bucket
      await expect(readUrlIndex(vault, KEY)).rejects.toBe(err)
      const w = await writeUrlIndexCAS(vault, KEY, () => {})
      expect(w).toEqual({ written: false, reason: 'storage-error' })
      expect(puts).toBe(0)
    }
    warnSpy.mockRestore()
  })

  it('writeUrlIndexCAS: 最終フォールバック時の破損スキップ', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let gets = 0
    const vault = {
      get: async () => {
        gets++
        // 1-2 回目は正常 (競合させる)、3 回目で破損
        const body = gets <= 2 ? '{}' : '[]'
        return {
          etag: 'x',
          arrayBuffer: async () => new TextEncoder().encode(body).buffer,
        }
      },
      put: async () => null,
    } as unknown as R2Bucket
    const { reason } = await writeUrlIndexCAS(vault, KEY, () => {})
    expect(reason).toBe('corrupted')
    expect(warned(warnSpy)).not.toContain('PrivateVault')
    warnSpy.mockRestore()
  })
})

describe('readErrorSnippet（#225）', () => {
  it('通常サイズの本文はそのまま返す', async () => {
    expect(await readErrorSnippet(new Response('bad request'))).toBe(
      'bad request',
    )
  })

  it('200 文字を超える本文は 200 文字に切り詰める', async () => {
    const out = await readErrorSnippet(new Response('a'.repeat(5000)))
    expect(out).toBe('a'.repeat(200))
  })

  it('巨大な本文は上限バイトを読んだ時点で cancel し、全量を読まない', async () => {
    let pulled = 0
    let cancelled = false
    const chunk = new TextEncoder().encode('x'.repeat(1024))
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++
        controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    })
    const out = await readErrorSnippet(new Response(body))
    expect(out).toBe('x'.repeat(200))
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThan(10)
  })

  it('cancel が永久に pending でも先頭 200 文字を有限時間で返す (#293)', async () => {
    let cancelCalled = false
    const chunk = new TextEncoder().encode('x'.repeat(1024))
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk)
      },
      cancel() {
        cancelCalled = true
        return new Promise<void>(() => {})
      },
    })
    const out = await Promise.race([
      readErrorSnippet(new Response(body)),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('TIMEOUT'), 1000),
      ),
    ])
    expect(out).toBe('x'.repeat(200))
    expect(cancelCalled).toBe(true)
  })

  it('単一の巨大チャンクでもデコード入力は 800 バイト以内 (#235)', async () => {
    const decoded: number[] = []
    const original = TextDecoder.prototype.decode
    const spy = vi
      .spyOn(TextDecoder.prototype, 'decode')
      .mockImplementation(function (this: TextDecoder, input, options) {
        if (input) decoded.push(input.byteLength)
        return original.call(this, input, options)
      })
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024).fill(0x41))
        },
      })
      const out = await readErrorSnippet(new Response(body))
      expect(out).toBe('A'.repeat(200))
      expect(decoded.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(800)
    } finally {
      spy.mockRestore()
    }
  })

  it('マルチバイト文字の巨大チャンクも 200 文字で返す (#235)', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('あ'.repeat(10000)))
      },
    })
    expect(await readErrorSnippet(new Response(body))).toBe('あ'.repeat(200))
  })

  it('body が無い応答は空文字', async () => {
    expect(await readErrorSnippet(new Response(null))).toBe('')
  })
})

// ─────────────────────────── tags ───────────────────────────

describe('normalizeTag', () => {
  it('lowercases', () => {
    expect(normalizeTag('Cloudflare')).toBe('cloudflare')
  })

  it('converts spaces to hyphens', () => {
    expect(normalizeTag('machine learning')).toBe('machine-learning')
  })

  it('collapses repeated hyphens', () => {
    expect(normalizeTag('a  -  b')).toBe('a-b')
  })

  it('strips disallowed symbols', () => {
    expect(normalizeTag('c++/rust!')).toBe('c/rust')
  })

  /// #755: / が削除され、project/alpha が projectalpha になっていた。
  it.each([
    ['project/alpha', 'project/alpha'],
    ['Dev／Rust', 'dev/rust'],
    ['//a///b//', 'a/b'],
    ['-a_/_b-', 'a/b'],
    ['a/***/b', 'a/b'],
    ['/', ''],
    [`${'a'.repeat(59)}/b`, 'a'.repeat(59)],
    [`${'a'.repeat(58)}_/b`, `${'a'.repeat(58)}/b`],
  ])('keeps the nested tag separator: %s', (input, expected) => {
    expect(normalizeTag(input)).toBe(expected)
  })

  it('trims leading/trailing hyphens and underscores', () => {
    expect(normalizeTag('--foo_')).toBe('foo')
  })

  it('keeps Japanese characters', () => {
    expect(normalizeTag('技術')).toBe('技術')
  })

  it('returns empty string for symbol-only input', () => {
    expect(normalizeTag('***')).toBe('')
  })

  /// #756: 数字だけのタグは Obsidian で無効なので捨てる。
  it.each([
    ['2026', ''],
    ['２０２６', ''],
    ['1️⃣', ''],
    ['٢٠٢٦', ''],
    ['-2026-', ''],
    [`${'1'.repeat(60)}a`, ''],
    ['2024-01', '2024-01'],
    ['y2026', 'y2026'],
    ['2026年', '2026年'],
  ])('drops tags made only of digits: %s', (input, expected) => {
    expect(normalizeTag(input)).toBe(expected)
  })

  /// #676: 許可範囲外の文字が 1 文字ずつ黙って削除され、佐々木が佐木になっていた。
  it.each([
    ['佐々木', '佐々木'],
    ['人々', '人々'],
    ['𠮷野家', '𠮷野家'],
    ['山﨑', '山﨑'],
    ['café', 'café'],
    ['ＡＩ', 'ai'],
    ['ﾒﾓ', 'メモ'],
    ['ア・イ', 'ア・イ'],
    ['हिन्दी', 'हिन्दी'],
  ])('keeps letters of any script: %s', (input, expected) => {
    expect(normalizeTag(input)).toBe(expected)
  })

  it.each([
    ['❤️', ''],
    ['a❤️', 'a'],
    ['a1️⃣', 'a1'],
    ['葛\u{E0100}', '葛'],
    ['´', ''],
    ['a-́b', 'a-b'],
  ])('strips emoji and orphan marks: %j', (input, expected) => {
    expect(normalizeTag(input)).toBe(expected)
  })

  it('recomposes characters after removing a variation selector', () => {
    expect(normalizeTag('a️́')).toBe('á')
  })

  it('does not split a surrogate pair when truncating', () => {
    expect(normalizeTag(`${'a'.repeat(59)}𠮷`)).toBe('a'.repeat(59))
    expect(normalizeTag(`${'a'.repeat(58)}𠮷b`)).toBe(`${'a'.repeat(58)}𠮷`)
  })

  /// #180: tags 配列の各要素にはサイズ上限が無く、frontmatter に巨大な値が
  /// そのまま書き込まれていた。正規化後の長さを 60 文字に切り詰める。
  it('truncates normalized output at 60 characters', () => {
    const long = 'a'.repeat(200)
    const result = normalizeTag(long)
    expect(result).toHaveLength(60)
    expect(result).toBe('a'.repeat(60))
  })

  /// 正規化前の入力が極端に大きい場合は、regex を回すコストを避けるため
  /// 正規化を行わず無効なタグ(空文字)として扱う。
  it('rejects extremely large input before normalizing', () => {
    const huge = 'a'.repeat(5_000_000)
    expect(normalizeTag(huge)).toBe('')
  })
})

describe('mergeTags', () => {
  it('normalizes, dedupes and preserves order', () => {
    expect(mergeTags(['clipped', 'Tech', 'tech', 'AI'])).toEqual([
      'clipped',
      'tech',
      'ai',
    ])
  })

  it('drops empty-after-normalize entries', () => {
    expect(mergeTags(['clipped', '***', 'ok'])).toEqual(['clipped', 'ok'])
  })

  it('caps total tags at the limit (8)', () => {
    const many = Array.from({ length: 20 }, (_, i) => `tag${i}`)
    expect(mergeTags(many)).toHaveLength(8)
  })

  /// #180: 巨大な単一タグが frontmatter にそのまま保存されないこと。
  it('drops a huge single tag instead of storing it verbatim', () => {
    const huge = 'a'.repeat(5_000_000)
    expect(mergeTags(['clipped', huge])).toEqual(['clipped'])
  })

  /// #478: 合成形 (NFC) と分解形 (NFD) の同一タグが別枠を使わないこと。
  it('treats NFC and NFD forms of the same tag as one', () => {
    const guide = 'ガイド'
    const out = mergeTags([
      'clipped',
      guide,
      guide.normalize('NFD'),
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
    ])
    expect(out).toEqual(['clipped', guide, 'a', 'b', 'c', 'd', 'e', 'f'])
  })
})

describe('parseTagList（#507）', () => {
  it('無効候補が先頭に並んでも後続の有効タグを落とさない', () => {
    expect(parseTagList('***, ***, ***, Obsidian')).toEqual(['Obsidian'])
  })

  it('数字だけの候補は枠を消費せず、有効な手動タグにも数えない (#756)', () => {
    expect(parseTagList('2024, rust')).toEqual(['rust'])
    expect(mergeTags(['clipped', '2026'])).toEqual(['clipped'])
    expect(hasValidTag(['2026'])).toBe(false)
  })

  it('重複が枠を消費せず、重複排除後に3件まで採用する', () => {
    expect(
      parseTagList('Obsidian, Obsidian, Obsidian, Markdown, Dataview, Extra'),
    ).toEqual(['Obsidian', 'Markdown', 'Dataview'])
  })

  it('有効候補がゼロなら空配列を返す', () => {
    expect(parseTagList('***, ,、')).toEqual([])
  })

  it.each([
    ['CR', '\r'],
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('%s 区切りの候補を別々のタグとして扱う (#553)', (_name, eol) => {
    expect(
      parseTagList(['Obsidian', 'Markdown', 'Dataview'].join(eol)),
    ).toEqual(['Obsidian', 'Markdown', 'Dataview'])
  })

  it.each([
    ['半角カンマ', ','],
    ['全角カンマ', '，'],
    ['読点', '、'],
  ])('%s 区切りの候補を別々のタグとして扱う (#736)', (_name, sep) => {
    expect(parseTagList(['読書', '技術'].join(sep))).toEqual(['読書', '技術'])
  })

  it('区切りが混在しても重複排除後の先頭3件を採用する (#736)', () => {
    expect(parseTagList('読書，技術、読書,開発，余り')).toEqual([
      '読書',
      '技術',
      '開発',
    ])
  })

  it.each([
    ['番号付きリスト (.)', '1. AI\n2. Rust\n3. Cloudflare'],
    ['番号付きリスト ())', '1) AI\n2) Rust\n3) Cloudflare'],
    ['英語ラベル', 'Tags: AI, Rust, Cloudflare'],
    ['日本語ラベル', 'タグ: AI, Rust, Cloudflare'],
    ['全角コロンのラベル', 'タグ：AI, Rust, Cloudflare'],
    ['ラベル行と番号付きリスト', 'タグ:\n1. AI\n2. Rust\n3. Cloudflare'],
  ])('%s の番号やラベルをタグに含めない (#842)', (_name, response) => {
    expect(mergeTags(parseTagList(response))).toEqual([
      'ai',
      'rust',
      'cloudflare',
    ])
  })

  it('直後に空白の無い数字や途中のラベル風の語は変えない (#842)', () => {
    expect(parseTagList('3.5版, 1)a, html-tags')).toEqual([
      '3.5版',
      '1)a',
      'html-tags',
    ])
  })
})

describe('hostTagsFor', () => {
  it('matches exact host', () => {
    expect(hostTagsFor('https://zenn.dev/foo/articles/bar')).toEqual(['zenn'])
  })

  it('matches subdomain via suffix', () => {
    expect(hostTagsFor('https://blog.hatenablog.com/entry/1')).toEqual([
      'hatena',
    ])
  })

  it('normalizes twitter→x is out of scope here; matches x.com', () => {
    expect(hostTagsFor('https://x.com/user/status/1')).toEqual(['x'])
  })

  it('returns empty for unknown hosts', () => {
    expect(hostTagsFor('https://example.com/a')).toEqual([])
  })

  it.each(['例え.example', 'xn--r8jz45g.example'])(
    'matches an internationalized domain configured as %s (#615)',
    (host) => {
      const env = { AUTO_TAGS_ALLOWLIST: `${host}:custom` } as Bindings
      expect(hostTagsFor('https://例え.example/article', env)).toEqual([
        'custom',
      ])
      expect(
        hostTagsFor('https://sub.xn--r8jz45g.example./article', env),
      ).toEqual(['custom'])
    },
  )

  it('does not widen an allowlist host containing URL delimiters (#615)', () => {
    const env = { AUTO_TAGS_ALLOWLIST: '例え.example/path:custom' } as Bindings
    expect(hostTagsFor('https://例え.example/path', env)).toEqual([])
  })

  it('applies AUTO_TAGS_ALLOWLIST env rules (host:tag,...)', () => {
    const env = {
      AUTO_TAGS_ALLOWLIST: 'example.com:demo,foo.test:bar',
    } as unknown as Bindings
    expect(hostTagsFor('https://example.com/a', env)).toEqual(['demo'])
    expect(hostTagsFor('https://sub.foo.test/a', env)).toEqual(['bar'])
  })

  it('matches a www-prefixed allowlist host and its subdomains (#497)', () => {
    const env = {
      AUTO_TAGS_ALLOWLIST: 'www.example.com:demo',
    } as unknown as Bindings
    expect(hostTagsFor('https://www.example.com/article', env)).toEqual([
      'demo',
    ])
    expect(hostTagsFor('https://docs.www.example.com/article', env)).toEqual([
      'demo',
    ])
    expect(hostTagsFor('https://example.com/article', env)).toEqual([])
    expect(hostTagsFor('https://evilwww.example.com/article', env)).toEqual([])
  })

  it('ignores a trailing dot on the URL host and allowlist host (#582)', () => {
    expect(hostTagsFor('https://www.youtube.com./watch?v=abc')).toEqual([
      'youtube',
    ])
    expect(hostTagsFor('https://notyoutube.com./watch')).toEqual([])
    const env = {
      AUTO_TAGS_ALLOWLIST: 'example.com.:demo',
    } as unknown as Bindings
    expect(hostTagsFor('https://example.com/a', env)).toEqual(['demo'])
    expect(hostTagsFor('https://example.com./a', env)).toEqual(['demo'])
  })

  it('keeps default rules matching www subdomains', () => {
    expect(hostTagsFor('https://www.zenn.dev/x')).toEqual(['zenn'])
  })

  it('merges env allowlist on top of defaults', () => {
    const env = {
      AUTO_TAGS_ALLOWLIST: 'example.com:demo',
    } as unknown as Bindings
    // default rule still applies
    expect(hostTagsFor('https://zenn.dev/x', env)).toEqual(['zenn'])
    // env rule applies too
    expect(hostTagsFor('https://example.com/x', env)).toEqual(['demo'])
  })
})

describe('resolveHostTagRules', () => {
  it('returns defaults when allowlist is undefined', () => {
    const rules = resolveHostTagRules(undefined)
    expect(rules.some(([h, t]) => h === 'zenn.dev' && t === 'zenn')).toBe(true)
  })

  it('parses host:tag pairs and normalizes the tag', () => {
    const rules = resolveHostTagRules('Example.COM: Demo Tag ')
    expect(rules).toContainEqual(['example.com', 'demo-tag'])
  })

  it('ignores malformed entries (missing colon / empty parts)', () => {
    const before = resolveHostTagRules(undefined).length
    const rules = resolveHostTagRules('nocolon,:notag,host.com:,,good.com:ok')
    expect(rules).toContainEqual(['good.com', 'ok'])
    // only the one valid entry is appended
    expect(rules.length).toBe(before + 1)
  })

  it('dedupes entries already present in defaults', () => {
    const before = resolveHostTagRules(undefined).length
    const rules = resolveHostTagRules('zenn.dev:zenn')
    expect(rules.length).toBe(before)
  })

  it.each([
    'example.org=docs',
    'example.org：docs',
    'example.org:docs;example.net:x',
    'example.org:docs；example.net',
    'example.org:docs:x',
    'https://example.org:docs',
    'example.org/path:docs',
    '*.example.org:docs',
    ':docs',
    'example.org:',
  ])('warns once and ignores the malformed entry %s (#672)', (entry) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const before = resolveHostTagRules(undefined).length
    const rules = resolveHostTagRules(`${entry},nocolon,good.com:ok`)
    expect(rules.length).toBe(before + 1)
    expect(rules).toContainEqual(['good.com', 'ok'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('AUTO_TAGS_ALLOWLIST')
    expect(warn.mock.calls[0][0]).toContain(JSON.stringify(entry))
    warn.mockRestore()
  })

  it('does not warn for valid entries or empty elements (#672)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolveHostTagRules(undefined)
    resolveHostTagRules('example.org:docs, ,例え.example.:タグ,zenn.dev:zenn,')
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('autoTagsEnabled', () => {
  it('true when ENABLE_AUTO_TAGS is "true"', () => {
    expect(autoTagsEnabled({ ENABLE_AUTO_TAGS: 'true' } as Bindings)).toBe(true)
  })

  it('true when legacy ENABLE_AUTO_TAG is "true" (back-compat)', () => {
    expect(autoTagsEnabled({ ENABLE_AUTO_TAG: 'true' } as Bindings)).toBe(true)
  })

  it('false when neither is set', () => {
    expect(autoTagsEnabled({} as Bindings)).toBe(false)
  })

  it('ENABLE_AUTO_TAGS="false" wins over legacy "true" (#540)', () => {
    expect(
      autoTagsEnabled({
        ENABLE_AUTO_TAGS: 'false',
        ENABLE_AUTO_TAG: 'true',
      } as Bindings),
    ).toBe(false)
  })

  it('ENABLE_AUTO_TAGS="true" wins over legacy "false" (#540)', () => {
    expect(
      autoTagsEnabled({
        ENABLE_AUTO_TAGS: 'true',
        ENABLE_AUTO_TAG: 'false',
      } as Bindings),
    ).toBe(true)
  })
})

// ─────────────────────────── fetchArticle (retry + fallback) ───────────────────────────

describe('fetchArticle', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // Browser Rendering を無効にした最小 env (Jina のみ)
  const jinaOnlyEnv = {} as Bindings
  // Browser Rendering を有効にした env
  const brEnv = {
    CF_ACCOUNT_ID: 'acc-123',
    BROWSER_RENDERING_API_TOKEN: 'br-token',
  } as Bindings

  it('returns md and via=jina on first-try 200', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('Title: Hello\n\nBody.', { status: 200 })
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/a', jinaOnlyEnv)
    expect(r.md).toContain('Body.')
    expect(r.title).toBe('Hello')
    expect(r.via).toBe('jina')
    expect(r.err).toBeUndefined()
  })

  // 応答本文の読み取り上限 (#222)。境界値: ちょうど maxBytes は許可、+1 は拒否。
  it('accepts a Jina body of exactly maxBytes and rejects maxBytes + 1', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('x'.repeat(100), { status: 200 }),
    )
    const ok = await fetchArticle('https://example.com/edge', jinaOnlyEnv, 100)
    expect(ok.err).toBeUndefined()
    expect(ok.md).toHaveLength(100)

    const over = await fetchArticle('https://example.com/edge', jinaOnlyEnv, 99)
    expect(over.md).toBe('')
    expect(over.err).toContain('article body too large')
  })

  it('stops reading the Jina stream once maxBytes is exceeded, without retry or fallback', async () => {
    let pulled = 0
    let cancelled = false
    let calls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++
      const chunk = new TextEncoder().encode('x'.repeat(100))
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++
          controller.enqueue(chunk)
        },
        cancel() {
          cancelled = true
        },
      })
      return new Response(stream, { status: 200 })
    })

    const r = await fetchArticle(
      'https://example.com/huge',
      {
        CF_ACCOUNT_ID: 'acc-123',
        BROWSER_RENDERING_API_TOKEN: 'br-token',
      } as Bindings,
      250,
    )
    expect(r.md).toBe('')
    expect(r.err).toContain('article body too large')
    expect(cancelled).toBe(true)
    // 無限ストリームでも数チャンクで止まる
    expect(pulled).toBeLessThan(10)
    // リトライ・Browser Rendering フォールバックは発火しない
    expect(calls).toBe(1)
  })

  it('rejects an oversized Content-Length without reading the body', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('x'.repeat(50), {
          status: 200,
          headers: { 'content-length': '5000' },
        }),
    )
    const r = await fetchArticle('https://example.com/cl', jinaOnlyEnv, 100)
    expect(r.md).toBe('')
    expect(r.err).toContain('article body too large')
  })

  it('rejects an oversized Browser Rendering response', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('busy', { status: 503 })
      }
      return new Response(
        JSON.stringify({ success: true, result: 'y'.repeat(500) }),
        { status: 200 },
      )
    })
    const brEnv2 = {
      CF_ACCOUNT_ID: 'acc-123',
      BROWSER_RENDERING_API_TOKEN: 'br-token',
    } as Bindings
    const r = await fetchArticle('https://example.com/br', brEnv2, 200)
    expect(r.md).toBe('')
    expect(r.err).toContain('browser-rendering article body too large')
  })

  // 本文上限は Markdown 本体で判定し、JSON エンベロープ/エスケープ分は含めない (#327)
  it('accepts a Browser Rendering body of exactly maxBytes despite JSON envelope and escapes', async () => {
    const brFetch = (result: string) =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) {
          return new Response('busy', {
            status: 503,
            headers: { 'retry-after': '0' },
          })
        }
        return new Response(JSON.stringify({ success: true, result }), {
          status: 200,
        })
      })
    const brEnv3 = {
      CF_ACCOUNT_ID: 'acc-123',
      BROWSER_RENDERING_API_TOKEN: 'br-token',
    } as Bindings

    brFetch('a'.repeat(100))
    const ok = await fetchArticle('https://example.com/br', brEnv3, 100)
    expect(ok.err).toBeUndefined()
    expect(ok.via).toBe('browser-rendering')
    expect(ok.md).toHaveLength(100)

    // 改行・引用符はエスケープで JSON 上 2 倍になるが本文は 100 バイト
    brFetch(`${'a"\n'.repeat(33)}a`)
    const esc = await fetchArticle('https://example.com/br', brEnv3, 100)
    expect(esc.err).toBeUndefined()
    expect(esc.md).toHaveLength(100)

    brFetch('a'.repeat(101))
    const over = await fetchArticle('https://example.com/br', brEnv3, 100)
    expect(over.md).toBe('')
    expect(over.err).toContain('browser-rendering article body too large')
  })

  it('sends Authorization: Bearer header when JINA_API_KEY is set', async () => {
    let capturedHeaders: HeadersInit | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        capturedHeaders = init?.headers
        return new Response('Title: Keyed\n\nBody.', { status: 200 })
      }
      return new Response('nope', { status: 404 })
    })

    const keyedEnv = { JINA_API_KEY: 'test-key' } as Bindings
    await fetchArticle('https://example.com/g', keyedEnv)
    expect(capturedHeaders).toMatchObject({
      Accept: 'text/plain',
      Authorization: 'Bearer test-key',
    })
  })

  it('omits Authorization header when JINA_API_KEY is unset', async () => {
    let capturedHeaders: HeadersInit | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        capturedHeaders = init?.headers
        return new Response('Title: NoKey\n\nBody.', { status: 200 })
      }
      return new Response('nope', { status: 404 })
    })

    await fetchArticle('https://example.com/h', jinaOnlyEnv)
    expect(capturedHeaders).toMatchObject({ Accept: 'text/plain' })
    expect(
      (capturedHeaders as Record<string, string>).Authorization,
    ).toBeUndefined()
  })

  it('retries on 429 then succeeds (via=jina-retry)', async () => {
    let calls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        calls++
        if (calls === 1) return new Response('rate', { status: 429 })
        return new Response('Title: Retried\n\nOK.', { status: 200 })
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/b', jinaOnlyEnv)
    expect(calls).toBe(2)
    expect(r.md).toContain('OK.')
    expect(r.via).toBe('jina-retry')
  })

  it('falls back to browser-rendering after jina keeps failing', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('rate', { status: 429 })
      }
      if (u.includes('/browser-rendering/markdown')) {
        return new Response(
          JSON.stringify({ success: true, result: 'Title: BR\n\nFrom BR.' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/c', brEnv)
    expect(r.md).toContain('From BR.')
    expect(r.via).toBe('browser-rendering')
    expect(r.err).toBeUndefined()
  })

  it('sends the account-scoped authenticated POST to browser-rendering (#775)', async () => {
    const brCalls: { url: string; init?: RequestInit }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('busy', {
          status: 503,
          headers: { 'retry-after': '0' },
        })
      }
      brCalls.push({ url: u, init })
      return new Response(JSON.stringify({ success: true, result: 'BR.' }), {
        status: 200,
      })
    })

    await fetchArticle('https://example.com/req', brEnv)

    expect(brCalls).toHaveLength(1)
    expect(brCalls[0]?.url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acc-123/browser-rendering/markdown',
    )
    expect(brCalls[0]?.init?.method).toBe('POST')
    expect(brCalls[0]?.init?.headers).toEqual({
      Authorization: 'Bearer br-token',
      'content-type': 'application/json',
    })
    expect(brCalls[0]?.init?.body).toBe(
      JSON.stringify({ url: 'https://example.com/req' }),
    )
  })

  it('does not take a Title line in browser-rendering markdown as the title (#552)', async () => {
    const markdown = '# Heading\n\n```\nTitle: Example record\n```\n'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.includes('/browser-rendering/markdown')) {
        return new Response(
          JSON.stringify({ success: true, result: markdown }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('unavailable', {
        status: 503,
        headers: { 'retry-after': '0' },
      })
    })

    const r = await fetchArticle('https://example.com/c', brEnv)

    expect(r.via).toBe('browser-rendering')
    expect(r.md).toBe(markdown)
    expect(r.title).toBeUndefined()
  })

  it('does not apply jina title extraction to browser-rendering markdown shaped like a jina response (#838)', async () => {
    const markdown =
      'Title: Meta\n\nURL Source: https://example.com/c\n\nMarkdown Content:\nBody.'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.includes('/browser-rendering/markdown')) {
        return new Response(
          JSON.stringify({ success: true, result: markdown }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('unavailable', {
        status: 503,
        headers: { 'retry-after': '0' },
      })
    })

    const r = await fetchArticle('https://example.com/c', brEnv)

    expect(r).toEqual({ md: markdown, via: 'browser-rendering' })
  })

  // ハッシュルートは Jina にフラグメントが届かないので使わない (#664)
  for (const url of [
    'https://example.com/#/articles/1',
    'https://example.com/#!/articles/2',
  ]) {
    it(`does not accept a Jina body for the hash route ${url} (#664)`, async () => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('Root page.'))

      const r = await fetchArticle(url, jinaOnlyEnv)

      expect(r).toEqual({ md: '', err: 'jina unsupported hash route' })
      expect(spy).not.toHaveBeenCalled()
    })

    it(`sends the whole hash route ${url} to browser-rendering (#664)`, async () => {
      const calls: Array<{ url: string; body: unknown }> = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        calls.push({ url: input.toString(), body: init?.body })
        return new Response(
          JSON.stringify({ success: true, result: 'Article.' }),
        )
      })

      const r = await fetchArticle(url, brEnv)

      expect(r).toEqual({ md: 'Article.', via: 'browser-rendering' })
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toContain('/browser-rendering/markdown')
      expect(JSON.parse(calls[0]?.body as string)).toEqual({ url })
    })
  }

  it('keeps using Jina for an ordinary anchor URL (#664)', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('Body.'))

    const r = await fetchArticle('https://example.com/a#section', brEnv)

    expect(r.via).toBe('jina')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[0]).toBe(
      'https://r.jina.ai/https://example.com/a#section',
    )
  })

  const partialEnvs: Array<[string, Bindings]> = [
    ['only CF_ACCOUNT_ID', { CF_ACCOUNT_ID: 'acc-123' } as Bindings],
    [
      'only BROWSER_RENDERING_API_TOKEN',
      { BROWSER_RENDERING_API_TOKEN: 'br-token' } as Bindings,
    ],
  ]
  for (const [label, partialEnv] of partialEnvs) {
    it(`warns once and fails the fetch when ${label} is set (#476)`, async () => {
      let brCalled = false
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const u = input.toString()
        if (u.includes('/browser-rendering/markdown')) brCalled = true
        return new Response('rate', { status: 429 })
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const r = await fetchArticle(
        'https://example.com/p?token=secret',
        partialEnv,
      )

      expect(brCalled).toBe(false)
      expect(r.md).toBe('')
      expect(r.err).toContain('jina 429')
      const lines = warn.mock.calls.map((c) => c.join(' '))
      expect(lines).toEqual([
        'browser-rendering fallback skipped: CF_ACCOUNT_ID and BROWSER_RENDERING_API_TOKEN must both be set',
      ])
    })
  }

  it('does not warn when neither browser-rendering secret is set (#476)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('rate', { status: 429 }),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const r = await fetchArticle('https://example.com/p', jinaOnlyEnv)

    expect(r.md).toBe('')
    expect(warn).not.toHaveBeenCalled()
  })

  it('does not log the full clip URL on browser-rendering fallback (#224)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('rate', { status: 429 })
      }
      return new Response(
        JSON.stringify({ success: true, result: 'Title: BR\n\nFrom BR.' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await fetchArticle('https://example.com/c?token=secret-value', brEnv)

    const lines = log.mock.calls.map((c) => c.join(' '))
    expect(lines).toContain(
      'fetch fallback: browser-rendering succeeded for example.com',
    )
    expect(lines.join('\n')).not.toContain('secret-value')
  })

  it('returns empty md + err when every path fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('rate', { status: 429 })
      }
      if (u.includes('/browser-rendering/markdown')) {
        return new Response('boom', { status: 500 })
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/d', brEnv)
    expect(r.md).toBe('')
    expect(r.via).toBeUndefined()
    expect(r.err).toBeTruthy()
  })

  it('treats browser-rendering success=false as a failure even with a non-empty result (#329)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('rate', { status: 429 })
      }
      if (u.includes('/browser-rendering/markdown')) {
        return new Response(
          JSON.stringify({
            success: false,
            result: 'Title: BR\n\nPartial.',
            errors: [{ code: 1, message: 'render failed' }],
          }),
          { status: 200 },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/sf', brEnv)
    expect(r.md).toBe('')
    expect(r.via).toBeUndefined()
    expect(r.err).toContain('browser-rendering success=false (code 1)')
    expect(r.err).not.toContain('render failed')
  })

  it('does not copy browser-rendering free text into logs or err (#363)', async () => {
    const MARKER = 'PRIVATE_ARTICLE_TEXT demo-token'
    for (const brRes of [
      () =>
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 1, message: MARKER }],
          }),
          { status: 200 },
        ),
      () => new Response(MARKER, { status: 500 }),
    ]) {
      vi.restoreAllMocks()
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const u = input.toString()
        if (u.startsWith('https://r.jina.ai/')) {
          return new Response('rate', { status: 429 })
        }
        if (u.includes('/browser-rendering/markdown')) return brRes()
        return new Response('nope', { status: 404 })
      })
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})

      const r = await fetchArticle('https://example.com/leak', brEnv)

      expect(r.md).toBe('')
      expect(r.err).toContain('browser-rendering')
      expect(r.err).not.toContain(MARKER)
      expect(log.mock.calls.map((c) => c.join(' ')).join('\n')).not.toContain(
        MARKER,
      )
    }
  })

  it('treats browser-rendering 200 with invalid UTF-8 as a failure (#347)', async () => {
    const enc = new TextEncoder()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('rate', { status: 429 })
      }
      if (u.includes('/browser-rendering/markdown')) {
        return new Response(
          new Uint8Array([
            ...enc.encode('{"success":true,"result":"before'),
            0xff,
            ...enc.encode('after"}'),
          ]),
          { status: 200 },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/br-bad-utf8', brEnv)
    expect(r.md).toBe('')
    expect(r.via).toBeUndefined()
    expect(r.err).toContain('browser-rendering invalid UTF-8')
  })

  it('treats browser-rendering result with a lone surrogate as a failure but keeps valid emoji and U+FFFD (#360)', async () => {
    const respond = (result: string) =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const u = input.toString()
        if (u.startsWith('https://r.jina.ai/')) {
          return new Response('rate', {
            status: 429,
            headers: { 'retry-after': '0' },
          })
        }
        if (u.includes('/browser-rendering/markdown')) {
          return Response.json({ success: true, result })
        }
        return new Response('nope', { status: 404 })
      })

    for (const lone of [0xd800, 0xdbff, 0xdc00, 0xdfff]) {
      respond(`before${String.fromCharCode(lone)}after`)
      const r = await fetchArticle('https://example.com/br-lone', brEnv)
      expect(r.md).toBe('')
      expect(r.via).toBeUndefined()
      expect(r.err).toContain('browser-rendering')
      expect(r.err).toContain('lone surrogate')
    }

    respond('ok 😀 � end')
    const ok = await fetchArticle('https://example.com/br-emoji', brEnv)
    expect(ok.via).toBe('browser-rendering')
    expect(ok.md).toBe('ok 😀 � end')
  })

  it('keeps leading indentation of browser-rendering markdown and treats whitespace-only as empty (#520)', async () => {
    const respond = (result: string) =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) {
          return new Response('rate', {
            status: 429,
            headers: { 'retry-after': '0' },
          })
        }
        return Response.json({ success: true, result })
      })

    const indented = '    const a = 1\n    const b = 2\n'
    respond(indented)
    const ok = await fetchArticle('https://example.com/br-indent', brEnv)
    expect(ok.via).toBe('browser-rendering')
    expect(ok.md).toBe(indented)

    respond('  \n\t\n  ')
    const empty = await fetchArticle('https://example.com/br-blank', brEnv)
    expect(empty.md).toBe('')
    expect(empty.via).toBeUndefined()
    expect(empty.err).toContain('browser-rendering empty')
  })

  it('treats jina 200 with empty body as a failure, not success (#149)', async () => {
    let calls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        calls++
        return new Response('', { status: 200 })
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/empty', jinaOnlyEnv)
    expect(calls).toBe(1)
    expect(r.md).toBe('')
    expect(r.via).toBeUndefined()
    expect(r.err).toContain('empty')
  })

  it('treats jina 200 with whitespace-only body as a failure (#149)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('   \n\t  ', { status: 200 })
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/whitespace', jinaOnlyEnv)
    expect(r.md).toBe('')
    expect(r.err).toContain('empty')
  })

  it('treats jina 200 with invalid UTF-8 as a failure without retry or fallback (#345)', async () => {
    let jinaCalls = 0
    let brCalled = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        jinaCalls++
        return new Response(new Uint8Array([65, 255, 66]), { status: 200 })
      }
      if (u.includes('/browser-rendering/markdown')) brCalled = true
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/bad-utf8', brEnv)
    expect(jinaCalls).toBe(1)
    expect(brCalled).toBe(false)
    expect(r.md).toBe('')
    expect(r.via).toBeUndefined()
    expect(r.err).toContain('invalid UTF-8')
  })

  it('accepts valid Japanese, a legitimate U+FFFD, and UTF-8 split across chunks (#345)', async () => {
    const enc = new TextEncoder()
    const text = '日本語の本文�'
    const bytes = enc.encode(text)
    // 3 バイト文字の途中 (2 バイト目) でチャンクを分割する
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 1))
        controller.enqueue(bytes.slice(1, 5))
        controller.enqueue(bytes.slice(5))
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(stream, { status: 200 }),
    )

    const r = await fetchArticle('https://example.com/ja', jinaOnlyEnv)
    expect(r.err).toBeUndefined()
    expect(r.md).toBe(text)
    expect(r.via).toBe('jina')
  })

  it('does not fall back to browser-rendering on jina empty body (not a retryable status)', async () => {
    let brCalled = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('', { status: 200 })
      }
      if (u.includes('/browser-rendering/markdown')) {
        brCalled = true
        return new Response(
          JSON.stringify({ success: true, result: 'Title: BR\n\nFrom BR.' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/empty-br', brEnv)
    expect(brCalled).toBe(false)
    expect(r.md).toBe('')
    expect(r.err).toContain('empty')
  })

  it('treats a jina header-only response with blank Markdown Content as empty body (#498)', async () => {
    for (const tail of ['\n', '   \n\n', '\r\n  ']) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          new Response(
            `Title: Example article\n\nURL Source: https://example.com/empty\n\nMarkdown Content:${tail}`,
            { status: 200 },
          ),
      )
      const r = await fetchArticle('https://example.com/empty', jinaOnlyEnv)
      expect(r.md).toBe('')
      expect(r.err).toBe('jina empty body')
      vi.restoreAllMocks()
    }
  })

  it('treats a jina target error warning as a fetch failure without fallback (#777)', async () => {
    for (const [status, eol] of [
      [404, '\n'],
      [403, '\r\n'],
      [503, '\n'],
    ] as const) {
      const body = [
        'Title: Not Found',
        '',
        'URL Source: https://example.com/missing',
        '',
        `Warning: Target URL returned error ${status}: Error`,
        '',
        'Markdown Content:',
        'error page body',
      ].join(eol)
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response(body, { status: 200 }))
      const r = await fetchArticle('https://example.com/missing', brEnv)
      expect(r.md).toBe('')
      expect(r.err).toBe(`jina target error ${status}`)
      expect(spy).toHaveBeenCalledTimes(1)
      vi.restoreAllMocks()
    }
  })

  it('keeps a jina response that only mentions the target error in the article (#777)', async () => {
    const warning = 'Warning: Target URL returned error 404: Not Found'
    for (const body of [
      `Title: T\n\nURL Source: https://example.com/a\n\nMarkdown Content:\n${warning}`,
      `Intro paragraph.\n\nURL Source: x\n${warning}\nMarkdown Content:\nBody`,
      `${warning}\n\nBody without Jina metadata`,
    ]) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(body, { status: 200 }),
      )
      const r = await fetchArticle('https://example.com/a', jinaOnlyEnv)
      expect(r.err).toBeUndefined()
      expect(r.md).toBe(body)
      vi.restoreAllMocks()
    }
  })

  it('keeps a jina response that has real content after Markdown Content (#498)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          'Title: T\n\nURL Source: https://example.com/a\n\nMarkdown Content:\nHello body',
          { status: 200 },
        ),
    )
    const r = await fetchArticle('https://example.com/a', jinaOnlyEnv)
    expect(r.err).toBeUndefined()
    expect(r.title).toBe('T')
  })

  it('keeps headerless bodies that merely mention Markdown Content: (#498)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('Intro paragraph.\n\nMarkdown Content:\n', {
          status: 200,
        }),
    )
    const r = await fetchArticle('https://example.com/b', jinaOnlyEnv)
    expect(r.err).toBeUndefined()
  })

  it('keeps a plain body of label lines ending with Markdown Content: (#627)', async () => {
    const body = 'Status: ready\nMarkdown Content:\n'
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(body, { status: 200 }),
    )
    const r = await fetchArticle('https://example.com/c', jinaOnlyEnv)
    expect(r.err).toBeUndefined()
    expect(r.md).toContain('Status: ready')
  })

  it('does not fall back to browser-rendering when a 503 retry is followed by an empty body (#153)', async () => {
    let brCalled = false
    let jinaCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        jinaCalls++
        if (jinaCalls === 1) {
          return new Response('error', {
            status: 503,
            headers: { 'Retry-After': '0' },
          })
        }
        return new Response('', { status: 200 })
      }
      if (u.includes('/browser-rendering/markdown')) {
        brCalled = true
        return new Response(
          JSON.stringify({ success: true, result: 'Title: BR\n\nFrom BR.' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/retry-then-empty', brEnv)
    expect(jinaCalls).toBe(2)
    expect(brCalled).toBe(false)
    expect(r.md).toBe('')
    expect(r.err).toContain('empty')
  })

  it('does not retry on non-retryable status (404)', async () => {
    let calls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        calls++
        return new Response('gone', { status: 404 })
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/e', jinaOnlyEnv)
    expect(calls).toBe(1)
    expect(r.md).toBe('')
    expect(r.err).toContain('404')
  })

  describe('jina 非2xx 応答本文の解放 (#383)', () => {
    // body.cancel を差し替えた Response を作る
    function responseWithCancel(
      status: number,
      cancel: () => Promise<void>,
    ): { res: Response; cancel: ReturnType<typeof vi.fn> } {
      const res = new Response('body', { status })
      const spy = vi.fn(cancel)
      Object.defineProperty(res.body, 'cancel', { value: spy })
      return { res, cancel: spy }
    }

    it('429 を再試行する前に本文を cancel する', async () => {
      const first = responseWithCancel(429, async () => {})
      let calls = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) {
          calls++
          if (calls === 1) return first.res
          return new Response('Title: T\n\nOK.', { status: 200 })
        }
        return new Response('nope', { status: 404 })
      })

      const r = await fetchArticle('https://example.com/r1', jinaOnlyEnv)
      expect(first.cancel).toHaveBeenCalledTimes(1)
      expect(r.via).toBe('jina-retry')
    })

    it('404 で終了する前に本文を cancel する', async () => {
      const gone = responseWithCancel(404, async () => {})
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) return gone.res
        return new Response('nope', { status: 404 })
      })

      const r = await fetchArticle('https://example.com/r2', jinaOnlyEnv)
      expect(gone.cancel).toHaveBeenCalledTimes(1)
      expect(r.err).toContain('404')
    })

    it('cancel が reject しても処理を継続する', async () => {
      const gone = responseWithCancel(404, async () => {
        throw new Error('cancel failed')
      })
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) return gone.res
        return new Response('nope', { status: 404 })
      })

      const r = await fetchArticle('https://example.com/r3', jinaOnlyEnv)
      expect(gone.cancel).toHaveBeenCalledTimes(1)
      expect(r.err).toContain('404')
    })

    it('cancel が完了しなくても処理を継続する', async () => {
      const gone = responseWithCancel(404, () => new Promise<void>(() => {}))
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) return gone.res
        return new Response('nope', { status: 404 })
      })

      const r = await fetchArticle('https://example.com/r4', jinaOnlyEnv)
      expect(gone.cancel).toHaveBeenCalledTimes(1)
      expect(r.err).toContain('404')
    })

    // #391: Browser Rendering の非2xx でも cancel の完了を待たない
    it('Browser Rendering の非2xx で cancel が完了しなくても失敗を返す', async () => {
      const bad = responseWithCancel(500, () => new Promise<void>(() => {}))
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) {
          return new Response('x', {
            status: 503,
            headers: { 'Retry-After': '0' },
          })
        }
        return bad.res
      })

      const r = await fetchArticle('https://example.com/r5', brEnv)
      expect(bad.cancel).toHaveBeenCalledTimes(1)
      expect(r.md).toBe('')
      expect(r.err).toContain('browser-rendering 500')
    })
  })

  // #554: Retry-After は秒数と HTTP 日付の両方を受ける (RFC 9110 10.2.3)
  it.each([
    ['秒数', '5', 5000],
    ['上限超過の秒数', '100', 10_000],
    // #612: Number() が Infinity になる桁数でも上限に丸める
    ['数値範囲外の秒数', '9'.repeat(309), 10_000],
    ['IMF-fixdate', 'Sat, 05 Dec 2026 00:00:05 GMT', 5000],
    ['rfc850', 'Saturday, 05-Dec-26 00:00:05 GMT', 5000],
    ['asctime', 'Sat Dec  5 00:00:05 2026', 5000],
    ['上限超過の日付', 'Sat, 05 Dec 2026 00:01:00 GMT', 10_000],
    ['過去の日付', 'Fri, 04 Dec 2026 23:59:00 GMT', 0],
    ['解釈できない値', 'soon', 500],
    ['負の秒数', '-1', 500],
    // #563: 十進数字列でない値は秒数として扱わない
    ['指数表記', '1e1', 500],
    ['16進表記', '0x0', 500],
    ['小数', '1.5', 500],
    ['ゼロ秒', '0', 0],
    ['存在しない月', 'Sat, 05 Foo 2026 00:00:05 GMT', 500],
    ['存在しない暦日', 'Tue, 31 Nov 2026 00:00:05 GMT', 500],
    ['存在しない暦日 (asctime)', 'Tue Nov 31 00:00:05 2026', 500],
  ])('Retry-After が%sのときの待機時間', async (_label, header, expected) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 5))
    const realSetTimeout = globalThis.setTimeout
    const delays: number[] = []
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms: number,
    ) => {
      // 20_000 は Jina の abort タイマーなので記録も短縮もしない
      if (ms === 20_000) return realSetTimeout(fn, ms)
      delays.push(ms)
      return realSetTimeout(fn, 0)
    }) as typeof setTimeout)
    let calls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++
      if (calls === 1) {
        return new Response('x', {
          status: 429,
          headers: { 'Retry-After': header },
        })
      }
      return new Response('Title: T\n\nOK.', { status: 200 })
    })

    const r = await fetchArticle('https://example.com/ra', jinaOnlyEnv)
    expect(delays).toEqual([expected])
    expect(r.via).toBe('jina-retry')
  })

  it('does not fall back to browser-rendering on non-retryable status (404) even when BR is enabled', async () => {
    let brCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('gone', { status: 404 })
      }
      if (u.includes('/browser-rendering/markdown')) {
        brCalls++
        return new Response(
          JSON.stringify({ success: true, result: 'Title: BR\n\nFrom BR.' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const r = await fetchArticle('https://example.com/f', brEnv)
    expect(brCalls).toBe(0)
    expect(r.md).toBe('')
    expect(r.via).toBeUndefined()
    expect(r.err).toContain('404')
  })

  // #141: fetch がヘッダーを返した後、res.text() が停止するケース。
  // タイムアウトの AbortController がヘッダー受信直後に解除されていると、
  // 本文読み取りは JINA_TIMEOUT_MS (20s) を過ぎても abort されず fetchArticle が
  // 完了しない。fake timers で 20s 分の経過をシミュレートし、abort によって
  // res.text() が reject され、最終的に fetchArticle が失敗として解決することを確認する。
  it('does not leak URL path/query from fetch exception messages into logs or err (#353)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error(
        'request failed for https://example.com/private?token=LOCAL_SENTINEL',
      )
    })
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.join(' '))
    })

    vi.useFakeTimers()
    try {
      const promise = fetchArticle(
        'https://example.com/private?token=LOCAL_SENTINEL',
        brEnv,
      )
      await vi.advanceTimersByTimeAsync(120_000)
      const r = await promise

      expect(r.md).toBe('')
      expect(r.err).toBeTruthy()
      expect(r.err).not.toContain('LOCAL_SENTINEL')
      expect(r.err).not.toContain('/private')
      expect(logs.length).toBeGreaterThan(0)
      for (const l of logs) {
        expect(l).not.toContain('LOCAL_SENTINEL')
        expect(l).not.toContain('/private')
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not copy non-URL free text from fetch exceptions into logs or err (#369)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error(
        'Authorization: Bearer SYNTHETIC_SECRET_TEST article=SYNTHETIC_PRIVATE_TEXT https://example.com/private?token=hidden',
      )
    })
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logs.push(a.join(' '))
    })

    vi.useFakeTimers()
    try {
      const promise = fetchArticle('https://example.com/article', brEnv)
      await vi.advanceTimersByTimeAsync(120_000)
      const r = await promise

      expect(r.md).toBe('')
      expect(r.err).toBeTruthy()
      expect(logs.length).toBeGreaterThan(0)
      for (const text of [r.err ?? '', ...logs]) {
        expect(text).not.toContain('SYNTHETIC_SECRET_TEST')
        expect(text).not.toContain('SYNTHETIC_PRIVATE_TEXT')
        expect(text).not.toContain('Bearer')
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts a stalled response body read once the per-attempt timeout elapses', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const u = input.toString()
        if (u.startsWith('https://r.jina.ai/')) {
          const signal = init?.signal as AbortSignal
          // 本文が永久に届かないストリーム。abort されたら error にする。
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              signal.addEventListener('abort', () =>
                controller.error(new DOMException('aborted', 'AbortError')),
              )
            },
          })
          return new Response(stream, { status: 200 })
        }
        return new Response('nope', { status: 404 })
      })

      const promise = fetchArticle('https://example.com/stall', jinaOnlyEnv)
      // JINA_MAX_RETRIES=2 attempts, each with a 20s timeout plus backoff sleeps
      // in between; advance well past the total to let every attempt settle.
      await vi.advanceTimersByTimeAsync(120_000)
      const r = await promise

      expect(r.md).toBe('')
      expect(r.err).toContain('aborted')
    } finally {
      vi.useRealTimers()
    }
  })
})

// ─────────────────── summarizeWithProvider / generateTags ───────────────────

describe('buildSummaryUserPrompt（#409: サロゲートペアを分断しない）', () => {
  const lone =
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

  it('上限境界をまたぐ絵文字は丸ごと切り落とし、孤立サロゲートを残さない', () => {
    const md = `${'a'.repeat(SUMMARY_EXCERPT_LIMIT - 1)}\u{1F600}tail`
    const prompt = buildSummaryUserPrompt(md, undefined)
    expect(lone.test(prompt)).toBe(false)
    expect(prompt.endsWith('a')).toBe(true)
  })

  it('境界の手前で完結する絵文字は保持する', () => {
    const md = `${'a'.repeat(SUMMARY_EXCERPT_LIMIT - 2)}\u{1F600}tail`
    const prompt = buildSummaryUserPrompt(md, undefined)
    expect(prompt.endsWith('\u{1F600}')).toBe(true)
    expect(lone.test(prompt)).toBe(false)
  })

  it('長いタイトルは上限で切り詰め、プロンプト全体を抑える (#485)', () => {
    const prompt = buildSummaryUserPrompt('body', 't'.repeat(20000))
    expect(prompt).toBe(
      `タイトル: ${'t'.repeat(SUMMARY_TITLE_LIMIT)}\n本文:\nbody`,
    )
  })

  it('タイトルの切断位置にある絵文字は丸ごと切り落とす (#485)', () => {
    const title = `${'a'.repeat(SUMMARY_TITLE_LIMIT - 1)}\u{1F600}tail`
    const prompt = buildSummaryUserPrompt('body', title)
    expect(lone.test(prompt)).toBe(false)
    expect(prompt).toContain(
      `タイトル: ${'a'.repeat(SUMMARY_TITLE_LIMIT - 1)}\n`,
    )
  })
})

describe('summarizeWithProvider', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // AI.run を spy にして**呼び出し回数**まで見る。結果値だけを検証すると、
  // anthropic 経路のつもりが workers-ai にフォールバックしていても気づけない
  // （どちらも同じ文字列を返しうる）。
  const workersAiEnv = (response: string) => {
    const run = vi.fn(async () => ({ response }))
    return {
      env: {
        SUMMARY_MODEL: '@cf/meta/llama-3.1-8b-instruct-fp8',
        AI: { run },
      } as unknown as Bindings,
      run,
    }
  }

  it('uses workers-ai when SUMMARY_PROVIDER is unset', async () => {
    const { env: testEnv, run } = workersAiEnv('workers-ai summary')
    const result = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(result).toBe('workers-ai summary')
    expect(run).toHaveBeenCalledTimes(1)
  })

  // #213: SUMMARY_PROVIDER=anthropic だが ANTHROPIC_API_KEY が未設定のとき、
  // 従来は無警告で workers-ai に直行していた。運用者が設定漏れに気づけるよう
  // console.warn することを確認する。
  it('warns and falls back to workers-ai when SUMMARY_PROVIDER=anthropic but key is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { env: testEnv, run } = workersAiEnv('workers-ai summary')
    const onFallback = vi.fn()
    const result = await summarizeWithProvider(
      { ...testEnv, SUMMARY_PROVIDER: 'anthropic' } as Bindings,
      'body text',
      'Title',
      onFallback,
    )

    expect(result).toBe('workers-ai summary')
    expect(run).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/ANTHROPIC_API_KEY.*not set/),
    )
    // #449: 設定ミスも縮退通知の経路 (固定分類の理由) に載せる
    expect(onFallback).toHaveBeenCalledExactlyOnceWith('api key not set')
  })

  it('reports unknown SUMMARY_PROVIDER via onFallback, accepts case variants (#449)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { env: testEnv } = workersAiEnv('s')
    const onFallback = vi.fn()
    await summarizeWithProvider(
      { ...testEnv, SUMMARY_PROVIDER: 'claude' } as Bindings,
      'body text',
      'Title',
      onFallback,
    )
    expect(onFallback).toHaveBeenCalledExactlyOnceWith('unknown provider')

    // 大文字違いは anthropic として解釈される (キー未設定ならその理由で通知)
    const onFallback2 = vi.fn()
    await summarizeWithProvider(
      { ...testEnv, SUMMARY_PROVIDER: ' Anthropic ' } as Bindings,
      'body text',
      'Title',
      onFallback2,
    )
    expect(onFallback2).toHaveBeenCalledExactlyOnceWith('api key not set')
  })

  it('uses anthropic when SUMMARY_PROVIDER=anthropic and key is present', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (input.toString() === 'https://api.anthropic.com/v1/messages') {
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'anthropic summary' }],
          }),
          { status: 200 },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const { env, run } = workersAiEnv('should not be used')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const result = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(result).toBe('anthropic summary')
    // anthropic が成功したので workers-ai へは落ちていない。
    expect(run).not.toHaveBeenCalled()
  })

  it('falls back to workers-ai once when anthropic fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response('server error', { status: 500 })
    })

    const { env, run } = workersAiEnv('fallback summary')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const onFallback = vi.fn()
    const result = await summarizeWithProvider(
      testEnv,
      'body text',
      'Title',
      onFallback,
    )

    expect(result).toBe('fallback summary')
    // anthropic が失敗したぶんを workers-ai が 1 回だけ肩代わりする。
    expect(run).toHaveBeenCalledTimes(1)
    // #442: 縮退は分類済みの理由つきで呼び出し側へ通知される。
    expect(onFallback).toHaveBeenCalledWith('anthropic 500')
  })

  // #152: response 欠落/空文字は例外ではなく正常終了として素通りしていたため、
  // 呼び出し側 (index.ts) の catch に繋がらず webhook 通知・フォールバックが
  // どちらも発火しなかった。空応答を明示的な失敗として throw することを確認する。
  it('throws when workers-ai returns an empty summary', async () => {
    const { env: testEnv } = workersAiEnv('   ')
    await expect(
      summarizeWithProvider(testEnv, 'body text', 'Title'),
    ).rejects.toThrow(/empty summary/)
  })

  // #167: response が文字列以外 (object/number/boolean/array) のとき、以前は
  // `.toString().trim()` で文字列化して正常な要約として返してしまっていた。
  // 非文字列を明示的な失敗として throw することを確認する。
  it.each([
    ['object', { unexpected: 'value' }],
    ['number', 42],
    ['boolean', false],
    ['array', ['one', 'two']],
  ])(
    'throws when workers-ai returns a non-string response (%s)',
    async (_label, response) => {
      const run = vi.fn(async () => ({ response }))
      const testEnv = {
        SUMMARY_MODEL: '@cf/meta/llama-3.1-8b-instruct-fp8',
        AI: { run },
      } as unknown as Bindings

      await expect(
        summarizeWithProvider(testEnv, 'body text', 'Title'),
      ).rejects.toThrow(/non-string response/)
    },
  )

  it('falls back to workers-ai when anthropic returns an empty summary', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ content: [] }), { status: 200 })
    })

    const { env, run } = workersAiEnv('fallback summary')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const result = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(result).toBe('fallback summary')
    expect(run).toHaveBeenCalledTimes(1)
  })

  // #458: stop_reason=max_tokens の未完要約は成功扱いにせず workers-ai へフォールバックする。
  // end_turn は従来通り Anthropic の結果を採用し、代替も失敗する場合は throw する。
  it('falls back to workers-ai when anthropic stops with max_tokens (#458)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'This summary is cut off because' }],
          stop_reason: 'max_tokens',
        }),
        { status: 200 },
      )
    })

    const { env, run } = workersAiEnv('fallback summary')
    const onFallback = vi.fn()
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const result = await summarizeWithProvider(
      testEnv,
      'body text',
      'Title',
      onFallback,
    )

    expect(result).toBe('fallback summary')
    expect(run).toHaveBeenCalledTimes(1)
    expect(onFallback).toHaveBeenCalledWith(
      'anthropic response truncated (max_tokens)',
    )
  })

  it('keeps the anthropic summary when stop_reason is end_turn (#458)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'complete summary' }],
          stop_reason: 'end_turn',
        }),
        { status: 200 },
      )
    })

    const { env, run } = workersAiEnv('fallback summary')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const result = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(result).toBe('complete summary')
    expect(run).not.toHaveBeenCalled()
  })

  it('throws when anthropic stops with max_tokens and the workers-ai fallback is empty (#458)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'cut off' }],
          stop_reason: 'max_tokens',
        }),
        { status: 200 },
      )
    })

    const { env } = workersAiEnv('')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    await expect(
      summarizeWithProvider(testEnv, 'body text', 'Title'),
    ).rejects.toThrow(/workers-ai returned empty summary/)
  })

  // #349: Anthropic 成功応答の不正 UTF-8 は U+FFFD 置換で成功扱いにせず、
  // 失敗として workers-ai へフォールバックする。要約・タグの両方を確認する。
  it('falls back to workers-ai when anthropic returns invalid UTF-8 (summary and tags)', async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ content: [{ type: 'text', text: 'alphaXbeta' }] }),
    )
    bytes[bytes.indexOf(88)] = 255
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(bytes, { status: 200 }),
    )

    const { env, run } = workersAiEnv('fallbackTag')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings

    const summary = await summarizeWithProvider(testEnv, 'body text', 'Title')
    expect(summary).toBe('fallbackTag')
    expect(summary).not.toContain('�')
    expect(run).toHaveBeenCalledTimes(1)

    const tags = await generateTags(testEnv, 'body text', 'Title')
    expect(tags).toEqual(['fallbackTag'])
    expect(run).toHaveBeenCalledTimes(2)
  })

  // #356: JSON エスケープ由来の孤立サロゲートは生バイトが正常 UTF-8 でも失敗扱いにし、
  // workers-ai へフォールバックする。正常なペアと明示的な U+FFFD は通す。
  it.each(['\uD800', '\uDC00'])(
    'falls back to workers-ai when anthropic returns a lone surrogate (summary and tags)',
    async (lone) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              content: [{ type: 'text', text: `broken${lone}summary` }],
            }),
            { status: 200 },
          ),
      )
      const { env, run } = workersAiEnv('fallbackTag')
      const testEnv = {
        ...env,
        SUMMARY_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'sk-test',
      } as Bindings

      expect(await summarizeWithProvider(testEnv, 'body', 'Title')).toBe(
        'fallbackTag',
      )
      expect(await generateTags(testEnv, 'body', 'Title')).toEqual([
        'fallbackTag',
      ])
      expect(run).toHaveBeenCalledTimes(2)
    },
  )

  it('keeps valid surrogate pairs and explicit U+FFFD in anthropic summaries (#356)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'ok 😀 � end' }],
          }),
          { status: 200 },
        ),
    )
    const { env, run } = workersAiEnv('unused')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    expect(await summarizeWithProvider(testEnv, 'body', 'Title')).toBe(
      'ok 😀 � end',
    )
    expect(run).not.toHaveBeenCalled()
  })

  // #391: 非2xx の本文 cancel が完了しなくても workers-ai へフォールバックする。
  it('falls back to workers-ai even if cancelling the anthropic error body never settles', async () => {
    const res = new Response('err', { status: 503 })
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    Object.defineProperty(res.body, 'cancel', { value: cancel })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => res)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { env, run } = workersAiEnv('fallbackSummary')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings

    expect(await summarizeWithProvider(testEnv, 'body text', 'Title')).toBe(
      'fallbackSummary',
    )
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledTimes(1)
  })

  // #355: 非2xx のエラー本文 (上流の自由文) を警告ログへ複製しない。
  it('does not log the anthropic error body when falling back (summary and tags)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          'upstream rejected PRIVATE_ARTICLE_TEXT token=PRIVATE_TOKEN',
          {
            status: 400,
          },
        ),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { env } = workersAiEnv('fallbackTag')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings

    expect(await summarizeWithProvider(testEnv, 'body text', 'Title')).toBe(
      'fallbackTag',
    )
    expect(await generateTags(testEnv, 'body text', 'Title')).toEqual([
      'fallbackTag',
    ])

    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).toContain('anthropic 400')
    expect(logged).not.toContain('PRIVATE_ARTICLE_TEXT')
    expect(logged).not.toContain('PRIVATE_TOKEN')
  })

  it('accepts a legitimate U+FFFD and chunk-split multibyte text from anthropic', async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ content: [{ type: 'text', text: '日本語�要約' }] }),
    )
    // マルチバイト文字の途中で分割した 2 チャンクのストリーム
    const mid = bytes.indexOf(0xe6) + 1
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, mid))
        controller.enqueue(bytes.slice(mid))
        controller.close()
      },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(stream, { status: 200 }),
    )

    const { env, run } = workersAiEnv('should not be used')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const summary = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(summary).toBe('日本語�要約')
    expect(run).not.toHaveBeenCalled()
  })

  it('throws when anthropic returns empty and the workers-ai fallback is also empty', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ content: [] }), { status: 200 })
    })

    const { env } = workersAiEnv('')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings

    await expect(
      summarizeWithProvider(testEnv, 'body text', 'Title'),
    ).rejects.toThrow(/empty summary/)
  })

  // #270: 成功応答でもサイズ上限を設け、超過は anthropic 失敗として workers-ai へ
  // フォールバックする。ストリームは上限超過時点で cancel される。
  it('falls back to workers-ai when the anthropic success response exceeds the size limit (no content-length)', async () => {
    const cancel = vi.fn()
    const chunk = new TextEncoder().encode('x'.repeat(40 * 1024))
    let sent = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 8) {
            controller.close()
            return
          }
          sent++
          controller.enqueue(chunk)
        },
        cancel,
      })
      return new Response(body, { status: 200 })
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { env, run } = workersAiEnv('fallback summary')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const result = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(result).toBe('fallback summary')
    expect(run).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalled()
    expect(sent).toBeLessThan(8)
  })

  it('falls back to workers-ai without reading the body when anthropic content-length exceeds the limit', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response('{}', {
        status: 200,
        headers: { 'content-length': String(10 * 1024 * 1024) },
      })
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { env, run } = workersAiEnv('fallback summary')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const result = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(result).toBe('fallback summary')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('falls back to workers-ai when the anthropic summary exceeds SUMMARY_MAX_CHARS', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'x'.repeat(SUMMARY_MAX_CHARS + 1) }],
        }),
        { status: 200 },
      )
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { env, run } = workersAiEnv('fallback summary')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const result = await summarizeWithProvider(testEnv, 'body text', 'Title')

    expect(result).toBe('fallback summary')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('throws when the workers-ai summary exceeds SUMMARY_MAX_CHARS', async () => {
    const { env: testEnv } = workersAiEnv('x'.repeat(SUMMARY_MAX_CHARS + 1))
    await expect(
      summarizeWithProvider(testEnv, 'body text', 'Title'),
    ).rejects.toThrow(/summary too long/)
  })
})

describe('generateTags', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // AI.run を spy にして**呼び出し回数**まで見る。結果値だけを検証すると、
  // anthropic 経路のつもりが workers-ai にフォールバックしていても気づけない
  // （どちらも同じ文字列を返しうる）。
  const workersAiEnv = (response: string) => {
    const run = vi.fn(async () => ({ response }))
    return {
      env: {
        SUMMARY_MODEL: '@cf/meta/llama-3.1-8b-instruct-fp8',
        AI: { run },
      } as unknown as Bindings,
      run,
    }
  }

  // #778: usage が無い応答 (上のテスト群) と上限未満の応答は従来どおり受理する。
  it.each([
    ['summary', summarizeWithProvider, SUMMARY_MAX_TOKENS],
    ['tags', generateTags, AUTO_TAG_MAX_TOKENS],
  ] as const)(
    'accepts %s below max_tokens and rejects it at max_tokens (#778)',
    async (_label, call, maxTokens) => {
      const run = vi.fn()
      const testEnv = { AI: { run } } as unknown as Bindings

      run.mockResolvedValueOnce({
        response: 'alpha',
        usage: { completion_tokens: maxTokens - 1 },
      })
      await expect(call(testEnv, 'body text', 'Title')).resolves.toBeTruthy()

      run.mockResolvedValueOnce({
        response: 'alpha',
        usage: { completion_tokens: maxTokens },
      })
      await expect(call(testEnv, 'body text', 'Title')).rejects.toThrow(
        'workers-ai response truncated (max_tokens)',
      )
    },
  )

  it('uses workers-ai when SUMMARY_PROVIDER is unset', async () => {
    const { env: testEnv, run } = workersAiEnv('tag1, tag2')
    const tags = await generateTags(testEnv, 'body text', 'Title')

    expect(tags).toEqual(['tag1', 'tag2'])
    expect(run).toHaveBeenCalledTimes(1)
  })

  // #213: summarizeWithProvider と同じく、キー欠落時は無警告で workers-ai に
  // 直行していた。console.warn することを確認する。
  it('warns and falls back to workers-ai when SUMMARY_PROVIDER=anthropic but key is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { env: testEnv, run } = workersAiEnv('tag1, tag2')
    const onFallback = vi.fn()
    const tags = await generateTags(
      { ...testEnv, SUMMARY_PROVIDER: 'anthropic' } as Bindings,
      'body text',
      'Title',
      onFallback,
    )

    expect(tags).toEqual(['tag1', 'tag2'])
    expect(run).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/ANTHROPIC_API_KEY.*not set/),
    )
    // #449: 設定ミスも縮退通知の経路 (固定分類の理由) に載せる
    expect(onFallback).toHaveBeenCalledExactlyOnceWith('api key not set')
  })

  it('reports unknown SUMMARY_PROVIDER via onFallback (#449)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { env: testEnv } = workersAiEnv('tag1, tag2')
    const onFallback = vi.fn()
    await generateTags(
      { ...testEnv, SUMMARY_PROVIDER: 'claude' } as Bindings,
      'body text',
      'Title',
      onFallback,
    )
    expect(onFallback).toHaveBeenCalledExactlyOnceWith('unknown provider')
  })

  it('uses anthropic when SUMMARY_PROVIDER=anthropic and key is present', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (input.toString() === 'https://api.anthropic.com/v1/messages') {
        return new Response(
          JSON.stringify({ content: [{ type: 'text', text: 'tagA, tagB' }] }),
          { status: 200 },
        )
      }
      return new Response('nope', { status: 404 })
    })

    const { env, run } = workersAiEnv('should not be used')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const tags = await generateTags(testEnv, 'body text', 'Title')

    expect(tags).toEqual(['tagA', 'tagB'])
    // anthropic が成功したので workers-ai へは落ちていない。
    expect(run).not.toHaveBeenCalled()
  })

  it('falls back to workers-ai when anthropic fails (does not throw)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response('server error', { status: 500 })
    })

    const { env, run } = workersAiEnv('fallbackTag')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const onFallback = vi.fn()
    const tags = await generateTags(testEnv, 'body text', 'Title', onFallback)

    expect(tags).toEqual(['fallbackTag'])
    // anthropic が失敗したぶんを workers-ai が 1 回だけ肩代わりする。
    expect(run).toHaveBeenCalledTimes(1)
    expect(onFallback).toHaveBeenCalledWith('anthropic 500')
  })

  // #158: 空応答・記号のみの応答が正常終了扱いになると、呼び出し側の
  // .catch (失敗通知経路) に到達せずタグ生成失敗が握り潰される。
  it('throws when workers-ai returns an empty response', async () => {
    const { env: testEnv } = workersAiEnv('')
    await expect(generateTags(testEnv, 'body text', 'Title')).rejects.toThrow()
  })

  it('throws when workers-ai returns a punctuation-only response', async () => {
    const { env: testEnv } = workersAiEnv('!!!')
    await expect(generateTags(testEnv, 'body text', 'Title')).rejects.toThrow()
  })

  // #379: 有効なタグ文字と孤立サロゲートが混在する応答を成功扱いにすると、
  // 正規化時に不正文字だけが黙って欠落する。要約経路と同じく失敗として throw する。
  it.each([
    ['上位', 0xd800],
    ['下位', 0xdc00],
  ])(
    'throws when workers-ai tags contain a lone %s surrogate (#379)',
    async (_label, code) => {
      const { env: testEnv } = workersAiEnv(`tech${String.fromCharCode(code)}`)
      await expect(generateTags(testEnv, 'body text', 'Title')).rejects.toThrow(
        'lone surrogate',
      )
    },
  )

  it('falls back to workers-ai when anthropic returns an empty response', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ content: [] }), { status: 200 })
    })

    const { env, run } = workersAiEnv('fallbackTag')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const tags = await generateTags(testEnv, 'body text', 'Title')

    expect(tags).toEqual(['fallbackTag'])
    expect(run).toHaveBeenCalledTimes(1)
  })

  // #458: max_tokens で打ち切られたタグ列 (末尾が欠けうる) も失敗として workers-ai へ落とす。
  it('falls back to workers-ai when anthropic tags stop with max_tokens (#458)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'alpha, be' }],
          stop_reason: 'max_tokens',
        }),
        { status: 200 },
      )
    })

    const { env, run } = workersAiEnv('fallbackTag')
    const onFallback = vi.fn()
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings
    const tags = await generateTags(testEnv, 'body text', 'Title', onFallback)

    expect(tags).toEqual(['fallbackTag'])
    expect(run).toHaveBeenCalledTimes(1)
    expect(onFallback).toHaveBeenCalledWith(
      'anthropic response truncated (max_tokens)',
    )
  })

  it('throws when both anthropic and the workers-ai fallback return no usable tags', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ content: [] }), { status: 200 })
    })

    const { env } = workersAiEnv('')
    const testEnv = {
      ...env,
      SUMMARY_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'sk-test',
    } as Bindings

    await expect(generateTags(testEnv, 'body text', 'Title')).rejects.toThrow()
  })

  // #185: response が文字列以外 (object/number/boolean/array) のとき、以前は
  // `.toString()` で文字列化して有効なタグ生成結果として保存してしまっていた
  // (例: `object-object` タグ)。非文字列を明示的な失敗として throw し、
  // 呼び出し側 (index.ts) の catch (失敗通知経路) に到達することを確認する。
  it.each([
    ['object', { unexpected: 'value' }],
    ['number', 123],
    ['boolean', true],
    ['array', ['tech', 'ai']],
  ])(
    'throws when workers-ai returns a non-string response (%s)',
    async (_label, response) => {
      const run = vi.fn(async () => ({ response }))
      const testEnv = {
        SUMMARY_MODEL: '@cf/meta/llama-3.1-8b-instruct-fp8',
        AI: { run },
      } as unknown as Bindings

      await expect(generateTags(testEnv, 'body text', 'Title')).rejects.toThrow(
        /non-string response/,
      )
    },
  )
})

// ─────────────────── モデル指定の反映（#771） ───────────────────

describe('SUMMARY_MODEL / ANTHROPIC_MODEL の反映（#771）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // 要約とタグ生成は別々にモデル名を参照するので、両方の経路を同じ条件で通す。
  const calls = [
    ['summarizeWithProvider', summarizeWithProvider],
    ['generateTags', generateTags],
  ] as const

  describe.each(calls)('%s', (_name, call) => {
    const DEFAULT_WORKERS_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8'
    const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-4-5-20251001'

    it.each([
      ['指定あり', '@cf/test/custom-model', '@cf/test/custom-model'],
      ['未指定', undefined, DEFAULT_WORKERS_AI_MODEL],
      ['空文字', '', DEFAULT_WORKERS_AI_MODEL],
    ])(
      'env.AI.run に渡すモデル: SUMMARY_MODEL %s',
      async (_label, model, expected) => {
        const run = vi.fn(async () => ({ response: 'tag1' }))
        const testEnv = {
          SUMMARY_MODEL: model,
          AI: { run },
        } as unknown as Bindings

        await call(testEnv, 'body text', 'Title')

        expect(run).toHaveBeenCalledExactlyOnceWith(expected, expect.anything())
      },
    )

    it.each([
      ['指定あり', 'claude-test-model', 'claude-test-model'],
      ['未指定', undefined, DEFAULT_ANTHROPIC_MODEL],
      ['空文字', '', DEFAULT_ANTHROPIC_MODEL],
    ])(
      'Anthropic リクエストのヘッダーと model: ANTHROPIC_MODEL %s',
      async (_label, model, expected) => {
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(
            async () =>
              new Response(
                JSON.stringify({ content: [{ type: 'text', text: 'tag1' }] }),
                { status: 200 },
              ),
          )
        const run = vi.fn()
        const testEnv = {
          SUMMARY_PROVIDER: 'anthropic',
          ANTHROPIC_API_KEY: 'sk-test',
          ANTHROPIC_MODEL: model,
          AI: { run },
        } as unknown as Bindings

        await call(testEnv, 'body text', 'Title')

        expect(fetchSpy).toHaveBeenCalledTimes(1)
        const [url, init] = fetchSpy.mock.calls[0]
        expect(String(url)).toBe('https://api.anthropic.com/v1/messages')
        const headers = new Headers(init?.headers)
        expect(headers.get('x-api-key')).toBe('sk-test')
        expect(headers.get('anthropic-version')).toBe('2023-06-01')
        expect(JSON.parse(String(init?.body))).toMatchObject({
          model: expected,
        })
        expect(run).not.toHaveBeenCalled()
      },
    )
  })
})

// ─────────────────── LLM への送信内容（#785） ───────────────────

describe('LLM に渡すプロンプトと本文（#785）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  const BODY = '記事本文の目印テキスト'
  const TITLE = '記事タイトルの目印'

  describe.each([
    [
      'summarizeWithProvider',
      summarizeWithProvider,
      SUMMARY_SYSTEM_PROMPT,
      SUMMARY_MAX_TOKENS,
    ],
    ['generateTags', generateTags, AUTO_TAG_SYSTEM_PROMPT, AUTO_TAG_MAX_TOKENS],
  ] as const)('%s', (_name, call, systemPrompt, maxTokens) => {
    // 期待値を関数の戻り値だけにすると、組み立て側が本文を落としても一致するため、
    // 本文とタイトルが含まれることも別に確認する。
    const userPrompt = buildSummaryUserPrompt(BODY, TITLE)

    it('workers-ai: system / user / max_tokens を渡す', async () => {
      expect(userPrompt).toContain(BODY)
      expect(userPrompt).toContain(TITLE)
      const run = vi.fn(async () => ({ response: 'tag1' }))
      const testEnv = { AI: { run } } as unknown as Bindings

      await call(testEnv, BODY, TITLE)

      expect(run).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        max_tokens: maxTokens,
      })
    })

    it('anthropic: system / messages / max_tokens を渡す', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
          async () =>
            new Response(
              JSON.stringify({ content: [{ type: 'text', text: 'tag1' }] }),
              { status: 200 },
            ),
        )
      const run = vi.fn()
      const testEnv = {
        SUMMARY_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'sk-test',
        AI: { run },
      } as unknown as Bindings

      await call(testEnv, BODY, TITLE)

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [, init] = fetchSpy.mock.calls[0]
      expect(JSON.parse(String(init?.body))).toEqual({
        model: expect.any(String),
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      })
      expect(run).not.toHaveBeenCalled()
    })
  })
})

// ─────────────────── Workers AI の待機期限（#249） ───────────────────

describe('Workers AI の待機期限（#249）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // 応答しない AI。期限が無いと await が永久に完了せず、本文保存へ進めない。
  const hangingEnv = () => {
    const run = vi.fn(() => new Promise<never>(() => {}))
    return {
      env: {
        SUMMARY_MODEL: '@cf/meta/llama-3.1-8b-instruct-fp8',
        AI: { run },
      } as unknown as Bindings,
      run,
    }
  }

  it('summarizeWithProvider は期限超過で reject する', async () => {
    vi.useFakeTimers()
    try {
      const { env: testEnv } = hangingEnv()
      const assertion = expect(
        summarizeWithProvider(testEnv, 'body text', 'Title'),
      ).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(WORKERS_AI_TIMEOUT_MS + 1)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('generateTags は期限超過で reject する', async () => {
    vi.useFakeTimers()
    try {
      const { env: testEnv } = hangingEnv()
      const assertion = expect(
        generateTags(testEnv, 'body text', 'Title'),
      ).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(WORKERS_AI_TIMEOUT_MS + 1)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('Anthropic 失敗後のフォールバックでも Workers AI の待機が打ち切られる', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response('server error', { status: 500 }),
      )
      const { env: base } = hangingEnv()
      const testEnv = {
        ...base,
        SUMMARY_PROVIDER: 'anthropic',
        ANTHROPIC_API_KEY: 'sk-test',
      } as Bindings
      const assertion = expect(
        summarizeWithProvider(testEnv, 'body text', 'Title'),
      ).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(WORKERS_AI_TIMEOUT_MS + 1)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })

  it('期限内に応答すれば従来どおり結果を返す', async () => {
    const run = vi.fn(async () => ({ response: 'ok summary' }))
    const testEnv = { AI: { run } } as unknown as Bindings
    expect(await summarizeWithProvider(testEnv, 'body text', 'Title')).toBe(
      'ok summary',
    )
  })
})

// ─────────────────────────── notifyWebhook ───────────────────────────

describe('notifyWebhook', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // ─── HTTP ステータスの検証（#72）───
  //
  // 以前は fetch の例外だけを catch しており、webhook 側が 401/404/500 を
  // 返しても成功として素通りしていた。「本文取得失敗」等の通知が届いていない
  // ことに誰も気づけない — **通知の仕組み自体が silent fallback** だった。

  it('非 2xx を受けたら警告を出す', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('bad token', { status: 401 }),
    )

    await notifyWebhook('https://webhook.test/x', 'msg')

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('401')
  })

  it('警告にレスポンス本文・statusText を含めない（機密を記録しない, #365）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('channel not found token=SECRET-123', {
          status: 404,
          statusText: 'Custom-Status-Text',
        }),
    )

    await notifyWebhook('https://webhook.test/x', 'msg')

    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(logged).toContain('404')
    expect(logged).not.toContain('channel not found')
    expect(logged).not.toContain('SECRET-123')
    expect(logged).not.toContain('Custom-Status-Text')
  })

  it('本文は読まずに cancel して破棄する', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let pulled = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)))
      },
      cancel() {
        cancelled = true
      },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(body, { status: 500 }),
    )

    await notifyWebhook('https://webhook.test/x', 'msg')

    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThan(3)
  })

  it('2xx の本文も cancel して破棄し、cancel が未完了でも完了する（#397）', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('ok'))
      },
      cancel() {
        cancelled = true
        return new Promise<void>(() => {})
      },
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(body, { status: 200 }),
    )

    await notifyWebhook('https://webhook.test/x', 'msg')

    expect(cancelled).toBe(true)
  })

  it('fetch 例外のメッセージを警告に含めない（#365）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('boom https://hooks.test/SECRET-PATH')
    })

    await notifyWebhook('https://webhook.test/x', 'msg')

    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(logged).not.toContain('SECRET-PATH')
  })

  it('2xx なら警告を出さない', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('ok', { status: 200 }),
    )

    await notifyWebhook('https://webhook.test/x', 'msg')

    expect(warn).not.toHaveBeenCalled()
  })

  it('POSTs the message as text/content JSON to the webhook url', async () => {
    let capturedUrl = ''
    let capturedBody = ''
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      capturedUrl = input.toString()
      capturedBody = String((init as RequestInit | undefined)?.body ?? '')
      return new Response('ok', { status: 200 })
    })

    await notifyWebhook('https://webhook.test/notify', 'hello world')

    expect(capturedUrl).toBe('https://webhook.test/notify')
    expect(JSON.parse(capturedBody)).toEqual({
      text: 'hello world',
      content: 'hello world',
    })
  })

  // ─── 時間上限（#243）───

  it('エラー本文が止まってもステータスを警告し、完了する', async () => {
    vi.useFakeTimers()
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const body = new ReadableStream<Uint8Array>({ pull() {} })
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(body, { status: 500 }),
      )

      const done = notifyWebhook('https://webhook.test/x', 'msg')
      await vi.advanceTimersByTimeAsync(WEBHOOK_TIMEOUT_MS + 1)
      await done

      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain('500')
    } finally {
      vi.useRealTimers()
    }
  })

  it('ヘッダーが返らなくても期限で abort され、警告して完了する', async () => {
    vi.useFakeTimers()
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let signal: AbortSignal | undefined
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            signal = (init as RequestInit | undefined)?.signal ?? undefined
            signal?.addEventListener('abort', () =>
              reject(new Error('aborted')),
            )
          }),
      )

      const done = notifyWebhook('https://webhook.test/x', 'msg')
      await vi.advanceTimersByTimeAsync(WEBHOOK_TIMEOUT_MS + 1)
      await done

      expect(signal?.aborted).toBe(true)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('swallows fetch errors without rejecting the caller', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('network down')
    })

    await expect(
      notifyWebhook('https://webhook.test/notify', 'hello'),
    ).resolves.toBeUndefined()
  })
})

// ─────────────────────────── Integration: POST /clip ───────────────────────────

describe('POST /clip integration', () => {
  beforeEach(() => {
    // Reset fetch mock before each test
    vi.restoreAllMocks()
  })

  it('returns 401 when no Authorization header is provided', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/article' }),
    })
    expect(res.status).toBe(401)
  })

  it('returns 401 when wrong Bearer token is provided', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-secret',
      },
      body: JSON.stringify({ url: 'https://example.com/article' }),
    })
    expect(res.status).toBe(401)
  })

  // 未設定の env 値は timingSafeEqual 内で 'undefined' / 'null' として
  // ハッシュされるため、同じ文字列のトークンで認証が通ってしまっていた。
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['anything', ''],
  ])(
    'SHARED_SECRET が未設定なら Bearer %s を 401 で拒否する',
    async (token, secret) => {
      const res = await app.request(
        '/clip',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: '{}',
        },
        { ...env, SHARED_SECRET: secret } as unknown as Bindings,
      )
      expect(res.status).toBe(401)
    },
  )

  it('returns 400 for invalid JSON body', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: 'not-json',
    })
    expect(res.status).toBe(400)
  })

  it('returns 400 for invalid UTF-8 bytes in JSON body (#309)', async () => {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.SHARED_SECRET}`,
    }
    // 不正な単独バイト 0xFF / 途中で切れた多バイト列 (あ の先頭2バイト)
    const bodies = [
      Uint8Array.from([123, 34, 116, 101, 120, 116, 34, 58, 34, 255, 34, 125]),
      Uint8Array.from([
        123, 34, 116, 101, 120, 116, 34, 58, 34, 0xe3, 0x81, 34, 125,
      ]),
    ]
    for (const body of bodies) {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers,
        body,
      })
      expect(res.status).toBe(400)
    }
  })

  it('accepts a literal U+FFFD in JSON body (#309)', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({ text: '日本語�テキスト' }),
    })
    expect(res.status).toBe(200)
  })

  it('returns 400 when url is missing', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({ title: 'No URL here' }),
    })
    expect(res.status).toBe(400)
  })

  it('returns 400 when url has a non-http(s) scheme (javascript:)', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({ url: 'javascript:alert(1)' }),
    })
    expect(res.status).toBe(400)
  })

  /// title/note/selection は URL クリップにもサイズ上限が存在しなかった（#178）。
  /// URL 自体 (27 バイト) は上限内に収め、対象フィールドだけを超過させる (#830)。
  it.each(['title', 'note', 'selection'])(
    'MAX_TEXT_CLIP_BYTES を超える %s を url クリップで 413 で拒否する',
    async (field) => {
      const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
      const original = testEnv.MAX_TEXT_CLIP_BYTES
      testEnv.MAX_TEXT_CLIP_BYTES = '32'
      // 検査が抜けた場合に実ネットワークへ出ないようにする。
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('should not be called'))
      try {
        const res = await SELF.fetch('http://example.com/clip', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify({
            url: 'https://example.com/article',
            [field]: 'a'.repeat(33),
          }),
        })
        expect(res.status).toBe(413)
        const json = (await res.json()) as { ok: boolean; error: string }
        expect(json.ok).toBe(false)
        expect(json.error).toBe(`${field} too large`)
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        testEnv.MAX_TEXT_CLIP_BYTES = original
        fetchSpy.mockRestore()
      }
    },
  )

  /// tags 配列は要素単体の長さ上限（#180/#181）はあるが、配列全体のサイズ上限が
  /// 無かった（#183）。title/note/selection と同じく本文取得より前に弾く。
  it('MAX_TEXT_CLIP_BYTES を超える tags を url クリップで 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://example.com/article',
          tags: ['a', 'b', 'c', 'd', 'e'],
        }),
      })
      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('tags too large')
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })

  /// url はサイズ検証の対象外で、title 等と同規模の入力でも本文取得・保存
  /// 処理まで到達していた（#189）。title/note/selection と同じ上限を境界値まで
  /// 検証し、超過時は fetch も VAULT.put も呼ばれないことを確認する。
  it('MAX_TEXT_CLIP_BYTES を超える url を url クリップで 413 で拒否し、fetch も VAULT.put も呼ばない', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '32'
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('should not be called'))
    const putSpy = vi.spyOn(env.VAULT, 'put')
    try {
      const longUrl = `https://example.com/${'a'.repeat(40)}`
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url: longUrl }),
      })
      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('url too large')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(putSpy).not.toHaveBeenCalled()
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
      fetchSpy.mockRestore()
      putSpy.mockRestore()
    }
  })

  // 正規化前後の検査は片方を消しても上の両超過の例では検出できないため、
  // 片側だけが超過する入力で個別に確認する (#831)。
  it.each([
    {
      stage: '正規化前',
      url: `https://example.com/?utm_source=${'a'.repeat(40)}`,
      beforeOver: true,
      afterOver: false,
    },
    {
      stage: '正規化後',
      url: 'https://example.com/ああ',
      beforeOver: false,
      afterOver: true,
    },
  ])(
    '$stageだけ上限を超える url を 413 で拒否し、fetch も VAULT.put も呼ばない',
    async ({ url, beforeOver, afterOver }) => {
      const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
      const original = testEnv.MAX_TEXT_CLIP_BYTES
      testEnv.MAX_TEXT_CLIP_BYTES = '32'
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('should not be called'))
      const putSpy = vi.spyOn(env.VAULT, 'put')
      try {
        const byteLength = (value: string) =>
          new TextEncoder().encode(value).length
        expect(byteLength(url) > 32).toBe(beforeOver)
        expect(byteLength(normalizeUrl(url)) > 32).toBe(afterOver)
        const res = await SELF.fetch('http://example.com/clip', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify({ url }),
        })
        expect(res.status).toBe(413)
        const json = (await res.json()) as { ok: boolean; error: string }
        expect(json.ok).toBe(false)
        expect(json.error).toContain('url too large')
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(putSpy).not.toHaveBeenCalled()
      } finally {
        testEnv.MAX_TEXT_CLIP_BYTES = original
        fetchSpy.mockRestore()
        putSpy.mockRestore()
      }
    },
  )

  it('上限ちょうどの url を url クリップで受け付けて保存する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '32'
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = input.toString()
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response('Title: Example\n\nBody.', { status: 200 })
        }
        return new Response('Not Found', { status: 404 })
      })
    try {
      // 境界値 32 バイトちょうどになるよう path 長を調整する。
      let exactUrl = 'https://example.com/'
      while (new TextEncoder().encode(exactUrl).length < 32) exactUrl += 'a'
      expect(new TextEncoder().encode(exactUrl).length).toBe(32)
      const res = await SELF.fetch('http://example.com/clip?refresh=1', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url: exactUrl }),
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { ok: boolean; path: string }
      expect(json.ok).toBe(true)
      const saved = await env.VAULT.get(json.path)
      expect(await saved?.text()).toContain(exactUrl)
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
      fetchSpy.mockRestore()
    }
  })

  it('saves clip to R2 and returns ok: true', async () => {
    // Mock the outbound Jina fetch so the test is self-contained
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        const url = input.toString()
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response(
            'Title: Example Article\n\nThis is the article body.',
            { status: 200 },
          )
        }
        // Pass through unexpected calls
        return new Response('Not Found', { status: 404 })
      },
    )

    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({
        url: 'https://example.com/article?utm_source=test',
        tags: ['test'],
      }),
    })

    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      path: string
      bytes: number
    }
    expect(json.ok).toBe(true)
    // Path should be under Inbox/ with a .md extension
    expect(json.path).toMatch(/Inbox\/.*\.md$/)
    // Verify R2 PUT actually happened by retrieving the object
    const stored = await env.VAULT.get(json.path)
    expect(stored).not.toBeNull()
    // biome-ignore lint/style/noNonNullAssertion: expect() assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source: web-clip')
    expect(content).toContain('source_url:')
    // UTM param should be stripped
    expect(content).not.toContain('utm_source')
  })

  it('does not overwrite an existing note when title extraction fails for two different URLs on the same host (#103)', async () => {
    // No "Title:" line in the Jina response, so articleTitle stays undefined
    // and the filename slug falls back to hostname(url) — identical for both
    // URLs below, which used to make the filename collide within the same
    // second and silently overwrite the first note.
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        const url = input.toString()
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response('First article body.', { status: 200 })
        }
        return new Response('Not Found', { status: 404 })
      },
    )

    const clip = async (url: string) =>
      SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url }),
      })

    const res1 = await clip('https://example.com/collision-article-one')
    expect(res1.status).toBe(200)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)

    const res2 = await clip('https://example.com/collision-article-two')
    expect(res2.status).toBe(200)
    const json2 = (await res2.json()) as { ok: boolean; path: string }
    expect(json2.ok).toBe(true)

    // Different filenames despite identical slug/hostname fallback.
    expect(json2.path).not.toBe(json1.path)

    // Both notes still exist independently — the second clip must not have
    // overwritten the first.
    const stored1 = await env.VAULT.get(json1.path)
    const stored2 = await env.VAULT.get(json2.path)
    expect(stored1).not.toBeNull()
    expect(stored2).not.toBeNull()
    // biome-ignore lint/style/noNonNullAssertion: expect() assertions above guarantee non-null
    const content1 = await stored1!.text()
    // biome-ignore lint/style/noNonNullAssertion: expect() assertions above guarantee non-null
    const content2 = await stored2!.text()
    expect(content1).toContain('collision-article-one')
    expect(content2).toContain('collision-article-two')
  })

  it('saves a plain body of label lines ending with Markdown Content: (#627)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        if (input.toString().startsWith('https://r.jina.ai/')) {
          return new Response('Status: ready\nMarkdown Content:\n', {
            status: 200,
          })
        }
        return new Response('Not Found', { status: 404 })
      },
    )
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({ url: 'https://example.com/plain-body-627' }),
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string; fetchFailed?: boolean }
    expect(json.fetchFailed).toBeFalsy()
    const stored = await env.VAULT.get(json.path)
    expect(await stored?.text()).toContain('Status: ready')
  })

  it.each([
    [
      'LF',
      'Title:\nURL Source: https://example.com/article\n\nMarkdown Content:\nBody',
    ],
    [
      'CRLF',
      'Title:\r\nURL Source: https://example.com/article\r\n\r\nMarkdown Content:\r\nBody',
    ],
    [
      'whitespace only',
      'Title:  \t\nURL Source: https://example.com/article\n\nMarkdown Content:\nBody',
    ],
  ])(
    'does not take the next line as the title when the Title line is empty (%s, #280)',
    async (_label, jinaBody) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async (input: RequestInfo | URL) => {
          if (input.toString().startsWith('https://r.jina.ai/')) {
            return new Response(jinaBody, { status: 200 })
          }
          return new Response('Not Found', { status: 404 })
        },
      )
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url: 'https://example.com/empty-title-280' }),
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { ok: boolean; path: string }
      const stored = await env.VAULT.get(json.path)
      expect(stored).not.toBeNull()
      // biome-ignore lint/style/noNonNullAssertion: expect() assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).not.toContain('source_title: "URL Source')
      expect(content).not.toContain('# URL Source')
    },
  )

  it('returns bytes as actual UTF-8 byte length (not UTF-16 code unit count)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        const url = input.toString()
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response('Title: 日本語記事\n\nこれは日本語の本文です。', {
            status: 200,
          })
        }
        return new Response('Not Found', { status: 404 })
      },
    )

    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({ url: 'https://example.com/ja-article' }),
    })

    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      path: string
      bytes: number
    }
    expect(json.ok).toBe(true)
    const stored = await env.VAULT.get(json.path)
    expect(stored).not.toBeNull()
    // biome-ignore lint/style/noNonNullAssertion: expect() assertion above guarantees non-null
    const content = await stored!.text()
    const utf16Length = content.length
    const utf8Length = new TextEncoder().encode(content).length
    // Japanese text: UTF-8 byte length must exceed UTF-16 code unit count,
    // and the response must report the UTF-8 byte length.
    expect(utf8Length).toBeGreaterThan(utf16Length)
    expect(json.bytes).toBe(utf8Length)
  })
})

// ─────────────────────────── Integration: duplicate detection ───────────────────────────

describe('POST /clip - duplicate detection', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  const mockJina = () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL) => {
        const url = input.toString()
        if (url.startsWith('https://r.jina.ai/')) {
          return new Response('Title: Test Article\n\nBody content.', {
            status: 200,
          })
        }
        return new Response('Not Found', { status: 404 })
      },
    )
  }

  const clipUrl = async (url: string, query = '') => {
    return SELF.fetch(`http://example.com/clip${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({ url }),
    })
  }

  it('returns duplicate:true on second clip of the same URL', async () => {
    mockJina()
    const url = 'https://example.com/dedup-test-unique-1'

    const res1 = await clipUrl(url)
    expect(res1.status).toBe(200)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)

    const res2 = await clipUrl(url)
    expect(res2.status).toBe(200)
    const json2 = (await res2.json()) as {
      ok: boolean
      duplicate: boolean
      path: string
    }
    expect(json2.ok).toBe(false)
    expect(json2.duplicate).toBe(true)
    expect(json2.path).toBe(json1.path)
  })

  it('末尾ドット付きの旧 Twitter URL は x.com として保存し重複判定する (#585)', async () => {
    mockJina()
    const post = '/user/status/585'

    const res1 = await clipUrl(`https://twitter.com.${post}?s=20`)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)
    const note = await (await env.VAULT.get(json1.path))?.text()
    expect(note).toContain(`https://x.com${post}`)
    expect(note).not.toContain('twitter.com')
    expect(note).toContain('tags:\n  - "clipped"\n  - "x"\n---')

    for (const host of ['mobile.twitter.com.', 'x.com']) {
      const res = await clipUrl(`https://${host}${post}`)
      const json = (await res.json()) as { duplicate: boolean; path: string }
      expect(json.duplicate).toBe(true)
      expect(json.path).toBe(json1.path)
    }
  })

  it('末尾ドット付きの x.com は通常表記と重複判定する (#684)', async () => {
    mockJina()
    const post = '/user/status/684'

    const res1 = await clipUrl(`https://x.com${post}?s=20`)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)
    const noteKeys = async () =>
      (await env.VAULT.list()).objects
        .map((object) => object.key)
        .filter((key) => key.endsWith('.md'))
    const before = await noteKeys()

    const res2 = await clipUrl(`https://x.com.${post}?s=20`)
    const json2 = (await res2.json()) as { duplicate: boolean; path: string }
    expect(await noteKeys()).toEqual(before)
    expect(json2.duplicate).toBe(true)
    expect(json2.path).toBe(json1.path)
  })

  it('追跡パラメータと末尾の & が付いた再クリップを重複と判定する (#624)', async () => {
    mockJina()
    const url = 'https://example.com/dedup-trailing-amp-624'

    const res1 = await clipUrl(url)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)

    const res2 = await clipUrl(`${url}?utm_source=mail&`)
    const json2 = (await res2.json()) as { duplicate: boolean; path: string }
    expect(json2.duplicate).toBe(true)
    expect(json2.path).toBe(json1.path)
  })

  it('saves successfully with ?refresh=1 even if duplicate', async () => {
    mockJina()
    const url = 'https://example.com/dedup-refresh-unique-1'

    const res1 = await clipUrl(url)
    expect(((await res1.json()) as { ok: boolean }).ok).toBe(true)

    const res2 = await clipUrl(url, '?refresh=1')
    expect(res2.status).toBe(200)
    const json2 = (await res2.json()) as { ok: boolean }
    expect(json2.ok).toBe(true)
  })

  it('updates index path after refresh, so next clip reports duplicate with new path', async () => {
    mockJina()
    const url = 'https://example.com/dedup-refresh-index-unique-1'

    // Initial clip
    await clipUrl(url)

    // Refresh — saves a new file and updates the index
    const res2 = await clipUrl(url, '?refresh=1')
    const json2 = (await res2.json()) as { ok: boolean; path: string }
    expect(json2.ok).toBe(true)

    // Next duplicate should point to the refreshed path
    const res3 = await clipUrl(url)
    const json3 = (await res3.json()) as {
      ok: boolean
      duplicate: boolean
      path: string
    }
    expect(json3.ok).toBe(false)
    expect(json3.duplicate).toBe(true)
    expect(json3.path).toBe(json2.path)
  })

  it('saves the note even if the pre-save duplicate-index GET fails when refresh=1 (#160)', async () => {
    mockJina()
    const url = 'https://example.com/refresh-index-get-fails-1'
    const throwingVault = {
      ...env.VAULT,
      get: async () => {
        throw new Error('simulated index read failure')
      },
      put: env.VAULT.put.bind(env.VAULT),
      head: env.VAULT.head.bind(env.VAULT),
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only put/head are exercised by the save path
    } as any

    const res = await app.request(
      `http://example.com/clip?refresh=1`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url }),
      },
      { ...env, VAULT: throwingVault },
      { waitUntil() {} } as unknown as ExecutionContext,
    )

    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean }
    expect(json.ok).toBe(true)
  })

  it('空白だけの markdown より有効な text を本文に採用し、前後の空白は保つ (#506)', async () => {
    const post = (payload: unknown) =>
      app.request(
        'http://example.com/clip',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify(payload),
        },
        env,
        { waitUntil() {} } as unknown as ExecutionContext,
      )

    const res = await post({ markdown: ' \n\t', text: '  保存したい本文  ' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }
    const saved = await env.VAULT.get(json.path)
    expect(await saved?.text()).toContain('  保存したい本文  ')

    // 逆順: markdown が有効で text が空白だけなら markdown を採用
    const res2 = await post({ markdown: '# 見出し', text: ' ' })
    const json2 = (await res2.json()) as { path: string }
    expect(await (await env.VAULT.get(json2.path))?.text()).toContain(
      '# 見出し',
    )
  })

  it('does not skip the duplicate-index read when refresh is unset, even if it would throw', async () => {
    mockJina()
    const url = 'https://example.com/no-refresh-index-get-fails-1'
    const throwingVault = {
      ...env.VAULT,
      get: async () => {
        throw new Error('simulated index read failure')
      },
      put: env.VAULT.put.bind(env.VAULT),
      head: env.VAULT.head.bind(env.VAULT),
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only get/put/head are exercised by the duplicate-check path
    } as any

    const res = await app.request(
      `http://example.com/clip`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url }),
      },
      { ...env, VAULT: throwingVault },
      { waitUntil() {} } as unknown as ExecutionContext,
    )

    expect(res.status).toBe(500)
  })

  it('does not leak unhandled exception text into the 500 response or logs (#371)', async () => {
    mockJina()
    const MARKER = 'SECRET-MARKER-371'
    const throwingVault = {
      ...env.VAULT,
      get: async () => {
        throw new Error(MARKER)
      },
      put: env.VAULT.put.bind(env.VAULT),
      head: env.VAULT.head.bind(env.VAULT),
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub
    } as any
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const res = await app.request(
        `http://example.com/clip`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify({ url: 'https://example.com/onerror-371' }),
        },
        { ...env, VAULT: throwingVault },
        { waitUntil() {} } as unknown as ExecutionContext,
      )

      expect(res.status).toBe(500)
      const text = await res.text()
      expect(text).not.toContain(MARKER)
      expect(JSON.parse(text)).toEqual({ ok: false, error: 'internal error' })
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(MARKER)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('allows re-clipping when the indexed file no longer exists in R2 (ADR 0010)', async () => {
    mockJina()
    const url = 'https://example.com/dedup-deleted-file-unique-1'

    const res1 = await clipUrl(url)
    expect(res1.status).toBe(200)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)

    // Simulate the user moving/deleting the clipped file from Obsidian.
    await env.VAULT.delete(json1.path)

    // Re-clipping the same URL should NOT be treated as a duplicate anymore,
    // since the indexed file no longer exists.
    const res2 = await clipUrl(url)
    expect(res2.status).toBe(200)
    const json2 = (await res2.json()) as {
      ok: boolean
      duplicate?: boolean
      path: string
    }
    expect(json2.ok).toBe(true)
    expect(json2.duplicate).toBeUndefined()

    // The new file should actually exist in R2.
    const stored = await env.VAULT.get(json2.path)
    expect(stored).not.toBeNull()
  })
})

// ─────────── Integration: fetch-failure invariant (200 + URL/memo saved) ───────────

describe('POST /clip - fetch failure invariant', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('still returns 200 and saves URL + note when fetch fails entirely', async () => {
    // Jina always 429; Browser Rendering not configured in test env → no fallback
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('rate', { status: 429 })
      }
      return new Response('nope', { status: 404 })
    })

    const url = 'https://example.com/fetch-fail-invariant-unique-1'
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({ url, note: 'keep me' }),
    })

    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; path: string }
    expect(json.ok).toBe(true)

    const stored = await env.VAULT.get(json.path)
    expect(stored).not.toBeNull()
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    // URL is preserved
    expect(content).toContain(url)
    // user note is preserved
    expect(content).toContain('keep me')
    // fetch error is recorded in body section
    expect(content).toContain('jina 429')
  })
})

// ─────────── Integration: article body size limit (#203) ───────────
//
// title/note/selection/url/tags は MAX_TEXT_CLIP_BYTES 超過時に 413 で
// 拒否するが (#178/#189)、Jina/Browser Rendering から取得する記事本文
// articleMd にはこのチェックが漏れていた。取得元は第三者サイトで
// クライアントが制御できないため、超過時は 413 ではなく fetch 失敗と
// 同じ「URL とメモだけ保存」フォールバック(200 + webhook 通知)に倒す。
describe('POST /clip - article body size limit (#203)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('falls back to URL/note-only save (200) when the fetched article body exceeds MAX_TEXT_CLIP_BYTES, and notifies the webhook', async () => {
    const testEnv = env as typeof env & {
      MAX_TEXT_CLIP_BYTES?: string
      NOTIFY_WEBHOOK_URL?: string
    }
    const original = {
      maxBytes: testEnv.MAX_TEXT_CLIP_BYTES,
      notify: testEnv.NOTIFY_WEBHOOK_URL,
    }
    testEnv.MAX_TEXT_CLIP_BYTES = '200'
    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response(`Title: T\n\n${'x'.repeat(1000)}`, {
          status: 200,
        })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    // クエリ値は通知 (webhook) に載せない (#231)
    const url = 'https://example.com/article-body-too-large-1?token=SECRET231'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url, note: 'keep me' }),
      })

      expect(res.status).toBe(200)
      const json = (await res.json()) as { ok: boolean; path: string }
      expect(json.ok).toBe(true)

      const stored = await env.VAULT.get(json.path)
      expect(stored).not.toBeNull()
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(url)
      expect(content).toContain('keep me')
      // oversized article body itself must not be written to R2
      expect(content).not.toContain('x'.repeat(1000))
      expect(content).toContain('article body too large')

      expect(
        notified.some((b) => b.includes('本文取得失敗')),
        `本文取得失敗の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
      expect(notified.some((b) => b.includes('SECRET231'))).toBe(false)
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original.maxBytes
      testEnv.NOTIFY_WEBHOOK_URL = original.notify
    }
  })

  it('saves the article body as-is when it is within MAX_TEXT_CLIP_BYTES', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '1000000'

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('Title: T\n\nsmall body', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    const url = 'https://example.com/article-body-within-limit-1'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({ url }),
      })

      expect(res.status).toBe(200)
      const json = (await res.json()) as { ok: boolean; path: string }
      expect(json.ok).toBe(true)

      const stored = await env.VAULT.get(json.path)
      expect(stored).not.toBeNull()
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain('small body')
      expect(content).not.toContain('article body too large')
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })
})

// ─────────── Integration: auto-tagging (allowlist, ENABLE_AUTO_TAGS off in test env) ───────────

describe('POST /clip - auto tagging', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  const clip = async (url: string, tags?: string[]) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('Title: T\n\nBody content here.', { status: 200 })
      }
      return new Response('nope', { status: 404 })
    })
    return SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify(tags ? { url, tags } : { url }),
    })
  }

  it('adds allowlist host tag and keeps clipped + user tags', async () => {
    // ENABLE_AUTO_TAGS is unset in test env → no LLM call, allowlist still applies
    const res = await clip('https://zenn.dev/foo/articles/tag-test-1', ['mine'])
    const json = (await res.json()) as { ok: boolean; path: string }
    expect(json.ok).toBe(true)
    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('- "clipped"')
    expect(content).toContain('- "mine"')
    expect(content).toContain('- "zenn"')
  })

  it('keeps allowlist host tag even when many manual tags would overflow the cap (#104)', async () => {
    // clipped(1) + zenn(1) + 6 manual = 8 == cap. A 7th manual tag must be
    // dropped, not the host allowlist tag.
    const manualTags = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const res = await clip(
      'https://zenn.dev/foo/articles/tag-test-2',
      manualTags,
    )
    const json = (await res.json()) as { ok: boolean; tags: string[] }
    expect(json.ok).toBe(true)
    expect(json.tags).toContain('zenn')
    expect(json.tags).toHaveLength(8)
    expect(json.tags).not.toContain('g')
  })

  /// タグ生成が失敗したとき、要約・本文取得と同じく webhook へ通知すること（#70）。
  ///
  /// ADR 0006 は「失敗を無音にしない」としており本文取得・要約は通知していたが、
  /// 後発の ADR 0008 で足したタグ生成パスだけ `console.warn` 止まりだった。
  /// LLM 障害でタグが付かなくなっても、ログを能動的に見ない限り気づけない。
  ///
  /// テスト env には `NOTIFY_WEBHOOK_URL` / `ENABLE_AUTO_TAGS` が無いので、
  /// **この 2 つをその場で注入する**。注入しないとタグ生成自体が走らず、
  /// 「通知が来ない」を合格と読み違える（実際、最初はそうなっていて
  /// 通知処理を消す変異が素通りした）。
  it('notifies the webhook when auto-tagging fails', async () => {
    // `cloudflare:test` の `env` の型は worker-configuration.d.ts の
    // Cloudflare.Env (src/bindings.ts の Bindings を継承) で決まる。
    // ここでは AI を差し替えるため、緩めた型で見る。
    const testEnv = env as typeof env & {
      NOTIFY_WEBHOOK_URL?: string
      ENABLE_AUTO_TAGS?: string
      AI: unknown
    }

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        // タグ生成は本文 200 文字超でしか走らない（wantTags の条件）。
        // 短い本文だと生成自体がスキップされ、通知が無いことを合格と
        // 読み違える。
        return new Response(`Title: T\n\n${'Body content here. '.repeat(20)}`, {
          status: 200,
        })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    const original = {
      notify: testEnv.NOTIFY_WEBHOOK_URL,
      autoTags: testEnv.ENABLE_AUTO_TAGS,
      ai: testEnv.AI,
    }
    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    testEnv.ENABLE_AUTO_TAGS = 'true'
    // anthropic 経路は失敗しても workers-ai へフォールバックするだけで throw しない。
    // generateTags を実際に reject させるには最終段の AI バインディングを落とす。
    testEnv.AI = {
      run: async () => {
        throw new Error('AI unavailable')
      },
    } as unknown as typeof testEnv.AI
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/tag-notify-1',
        }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ ok: true, tagsFailed: true })
      expect(
        notified.some((b) => b.includes('タグ生成失敗')),
        `タグ生成失敗の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original.notify
      testEnv.ENABLE_AUTO_TAGS = original.autoTags
      testEnv.AI = original.ai
    }
  })

  /// #809: 固定タグ (clipped + ホストタグ) で上限 8 件に達したら、保存できない
  /// LLM タグは生成しない。重複排除後に枠が残るなら生成する。
  it.each([
    {
      name: 'skips tag generation when fixed tags fill the cap',
      hostTags: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      expectedCalls: 0,
      expectedTags: ['clipped', 'a', 'b', 'c', 'd', 'e', 'f', 'g'],
    },
    {
      name: 'generates tags when deduplication leaves one slot',
      hostTags: ['a', 'b', 'c', 'd', 'e', 'f', 'clipped'],
      expectedCalls: 1,
      expectedTags: ['clipped', 'a', 'b', 'c', 'd', 'e', 'f', 'llm'],
    },
  ])('$name (#809)', async ({ hostTags, expectedCalls, expectedTags }) => {
    const testEnv = env as typeof env & {
      ENABLE_AUTO_TAGS?: string
      AUTO_TAGS_ALLOWLIST?: string
      AI: unknown
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(`Title: T\n\n${'a'.repeat(201)}`, { status: 200 }),
    )
    const run = vi.fn(async () => ({ response: 'llm' }))

    const original = {
      autoTags: testEnv.ENABLE_AUTO_TAGS,
      allowlist: testEnv.AUTO_TAGS_ALLOWLIST,
      ai: testEnv.AI,
    }
    testEnv.ENABLE_AUTO_TAGS = 'true'
    testEnv.AUTO_TAGS_ALLOWLIST = hostTags
      .map((t) => `example.com:${t}`)
      .join(',')
    testEnv.AI = { run } as unknown as typeof testEnv.AI
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: `https://example.com/a/tag-cap-${expectedCalls}`,
        }),
      })
      const json = (await res.json()) as {
        ok: boolean
        path: string
        tags: string[]
        tagsFailed?: boolean
      }
      expect(json.ok).toBe(true)
      expect(json.tagsFailed).toBeUndefined()
      expect(json.tags).toEqual(expectedTags)
      expect(run).toHaveBeenCalledTimes(expectedCalls)
      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion guarantees non-null
      const content = await stored!.text()
      for (const tag of expectedTags) {
        expect(content).toContain(`- "${tag}"`)
      }
    } finally {
      testEnv.ENABLE_AUTO_TAGS = original.autoTags
      testEnv.AUTO_TAGS_ALLOWLIST = original.allowlist
      testEnv.AI = original.ai
    }
  })

  /// #821: 要約とタグ生成は別々の条件で、本文長 (UTF-16) が 200 を超える
  /// ときだけ呼ぶ。絵文字はコードポイント数 (100) と区別するために使う。
  it.each([
    { length: 200, body: '😀'.repeat(100), expectedPrompts: [] },
    {
      length: 201,
      body: `${'😀'.repeat(100)}a`,
      expectedPrompts: [SUMMARY_SYSTEM_PROMPT, AUTO_TAG_SYSTEM_PROMPT],
    },
  ])(
    'calls the LLM for summary and tags only above 200 chars: $length (#821)',
    async ({ length, body, expectedPrompts }) => {
      const testEnv = env as typeof env & {
        ENABLE_SUMMARY?: string
        ENABLE_AUTO_TAGS?: string
        AI: unknown
      }
      expect(body.length).toBe(length)
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(body, { status: 200 }),
      )
      const run = vi.fn(
        async (
          _model: string,
          _input: { messages: { role: string; content: string }[] },
        ) => ({ response: 'llm' }),
      )

      const original = {
        summary: testEnv.ENABLE_SUMMARY,
        autoTags: testEnv.ENABLE_AUTO_TAGS,
        ai: testEnv.AI,
      }
      testEnv.ENABLE_SUMMARY = 'true'
      testEnv.ENABLE_AUTO_TAGS = 'true'
      testEnv.AI = { run } as unknown as typeof testEnv.AI
      try {
        const res = await SELF.fetch('http://example.com/clip', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify({
            url: `https://unknown-host-xyz.example/a/llm-boundary-${length}`,
          }),
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ ok: true })
        const prompts = run.mock.calls.map(
          ([, input]) => input.messages[0].content,
        )
        expect(prompts).toEqual(expectedPrompts)
      } finally {
        testEnv.ENABLE_SUMMARY = original.summary
        testEnv.ENABLE_AUTO_TAGS = original.autoTags
        testEnv.AI = original.ai
      }
    },
  )

  /// #828: Jina のメタデータ部は本文長に数えない。
  const jinaHeader = `Title: ${'T'.repeat(100)}\n\nURL Source: https://example.com/${'p'.repeat(100)}\n\nMarkdown Content:\n`
  it.each([
    { length: 200, expectedPrompts: [] },
    {
      length: 201,
      expectedPrompts: [SUMMARY_SYSTEM_PROMPT, AUTO_TAG_SYSTEM_PROMPT],
    },
  ])(
    'excludes the jina metadata header from the LLM length check: $length (#828)',
    async ({ length, expectedPrompts }) => {
      const testEnv = env as typeof env & {
        ENABLE_SUMMARY?: string
        ENABLE_AUTO_TAGS?: string
        AI: unknown
      }
      const body = `${jinaHeader}${'a'.repeat(length)}\n`
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(body, { status: 200 }),
      )
      const run = vi.fn(
        async (
          _model: string,
          _input: { messages: { role: string; content: string }[] },
        ) => ({ response: 'llm' }),
      )

      const original = {
        summary: testEnv.ENABLE_SUMMARY,
        autoTags: testEnv.ENABLE_AUTO_TAGS,
        ai: testEnv.AI,
      }
      testEnv.ENABLE_SUMMARY = 'true'
      testEnv.ENABLE_AUTO_TAGS = 'true'
      testEnv.AI = { run } as unknown as typeof testEnv.AI
      try {
        const res = await SELF.fetch('http://example.com/clip', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify({
            url: `https://unknown-host-xyz.example/a/jina-header-${length}`,
          }),
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ ok: true })
        const prompts = run.mock.calls.map(
          ([, input]) => input.messages[0].content,
        )
        expect(prompts).toEqual(expectedPrompts)
      } finally {
        testEnv.ENABLE_SUMMARY = original.summary
        testEnv.ENABLE_AUTO_TAGS = original.autoTags
        testEnv.AI = original.ai
      }
    },
  )

  /// #834: 長いメタデータが抜粋枠を埋めず、要約・タグ生成に本文が渡る。
  it('sends the article body without the jina metadata header to the LLM (#834)', async () => {
    const testEnv = env as typeof env & {
      ENABLE_SUMMARY?: string
      ENABLE_AUTO_TAGS?: string
      AI: unknown
    }
    const article = 'B'.repeat(201)
    const body = `Title: T\n\nURL Source: https://example.com/${'a'.repeat(6000)}\n\nMarkdown Content:\n${article}`
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(body, { status: 200 }),
    )
    const run = vi.fn(
      async (
        _model: string,
        _input: { messages: { role: string; content: string }[] },
      ) => ({ response: 'llm' }),
    )

    const original = {
      summary: testEnv.ENABLE_SUMMARY,
      autoTags: testEnv.ENABLE_AUTO_TAGS,
      ai: testEnv.AI,
    }
    testEnv.ENABLE_SUMMARY = 'true'
    testEnv.ENABLE_AUTO_TAGS = 'true'
    testEnv.AI = { run } as unknown as typeof testEnv.AI
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/jina-long-header',
        }),
      })
      expect(res.status).toBe(200)
      const userPrompts = run.mock.calls.map(
        ([, input]) => input.messages[1].content,
      )
      expect(userPrompts).toHaveLength(2)
      for (const prompt of userPrompts) {
        expect(prompt).toContain(article)
        expect(prompt).not.toContain('URL Source')
        expect(prompt).toContain('タイトル: T')
      }
    } finally {
      testEnv.ENABLE_SUMMARY = original.summary
      testEnv.ENABLE_AUTO_TAGS = original.autoTags
      testEnv.AI = original.ai
    }
  })

  /// #838: Browser Rendering の応答は Jina と同じ形でも切り出さない。区切り後は
  /// 200 文字以下、全体は 200 文字超なので、切り出すと LLM が呼ばれなくなる。
  it('judges and sends the whole browser-rendering markdown to the LLM (#838)', async () => {
    const testEnv = env as typeof env & {
      CF_ACCOUNT_ID?: string
      BROWSER_RENDERING_API_TOKEN?: string
      ENABLE_SUMMARY?: string
      ENABLE_AUTO_TAGS?: string
      AI: unknown
    }
    const article = 'B'.repeat(150)
    const markdown = `Title: Meta\n\nURL Source: https://example.com/${'p'.repeat(100)}\n\nMarkdown Content:\n${article}`
    expect(article.length).toBeLessThanOrEqual(200)
    expect(markdown.length).toBeGreaterThan(200)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      input.toString().startsWith('https://r.jina.ai/')
        ? new Response('busy', { status: 503, headers: { 'retry-after': '0' } })
        : new Response(JSON.stringify({ success: true, result: markdown })),
    )
    const run = vi.fn(
      async (
        _model: string,
        _input: { messages: { role: string; content: string }[] },
      ) => ({ response: 'llm' }),
    )

    const original = {
      account: testEnv.CF_ACCOUNT_ID,
      token: testEnv.BROWSER_RENDERING_API_TOKEN,
      summary: testEnv.ENABLE_SUMMARY,
      autoTags: testEnv.ENABLE_AUTO_TAGS,
      ai: testEnv.AI,
    }
    testEnv.CF_ACCOUNT_ID = 'acc-838'
    testEnv.BROWSER_RENDERING_API_TOKEN = 'br-838'
    testEnv.ENABLE_SUMMARY = 'true'
    testEnv.ENABLE_AUTO_TAGS = 'true'
    testEnv.AI = { run } as unknown as typeof testEnv.AI
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/br-jina-shaped',
        }),
      })
      expect(res.status).toBe(200)
      expect(
        run.mock.calls.map(([, input]) => input.messages[0].content),
      ).toEqual([SUMMARY_SYSTEM_PROMPT, AUTO_TAG_SYSTEM_PROMPT])
      for (const [, input] of run.mock.calls) {
        expect(input.messages[1].content).toContain(markdown)
        expect(input.messages[1].content).not.toContain('タイトル: Meta')
      }
    } finally {
      testEnv.CF_ACCOUNT_ID = original.account
      testEnv.BROWSER_RENDERING_API_TOKEN = original.token
      testEnv.ENABLE_SUMMARY = original.summary
      testEnv.ENABLE_AUTO_TAGS = original.autoTags
      testEnv.AI = original.ai
    }
  })

  /// #778: Workers AI の応答が出力上限に達したら、要約・タグとも失敗として返す。
  it('reports summaryFailed and tagsFailed when workers-ai hits max_tokens (#778)', async () => {
    const testEnv = env as typeof env & {
      ENABLE_SUMMARY?: string
      ENABLE_AUTO_TAGS?: string
      AI: unknown
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(`Title: T\n\n${'Body content here. '.repeat(20)}`, {
          status: 200,
        }),
    )

    const original = {
      summary: testEnv.ENABLE_SUMMARY,
      autoTags: testEnv.ENABLE_AUTO_TAGS,
      ai: testEnv.AI,
    }
    testEnv.ENABLE_SUMMARY = 'true'
    testEnv.ENABLE_AUTO_TAGS = 'true'
    testEnv.AI = {
      run: async (_model: string, input: { max_tokens: number }) => ({
        response: 'alpha, beta',
        usage: { completion_tokens: input.max_tokens },
      }),
    } as unknown as typeof testEnv.AI
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/truncated-778',
        }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({
        ok: true,
        summaryFailed: true,
        tagsFailed: true,
      })
    } finally {
      testEnv.ENABLE_SUMMARY = original.summary
      testEnv.ENABLE_AUTO_TAGS = original.autoTags
      testEnv.AI = original.ai
    }
  })

  /// 手動タグが正規化で全て消える入力 (空白・記号のみ) のとき、自動タグ生成を
  /// スキップしないこと（#311）。有効な手動タグがあるときだけ生成を省略する。
  it.each([
    { name: 'empty array', tags: [], calls: 1, tag: 'typescript' },
    { name: 'whitespace only', tags: [' '], calls: 1, tag: 'typescript' },
    { name: 'symbols only', tags: ['!!!'], calls: 1, tag: 'typescript' },
    { name: 'valid manual tag', tags: ['mine'], calls: 0, tag: 'mine' },
  ])(
    'auto-tag generation with $name manual tags',
    async ({ tags, calls, tag }) => {
      const testEnv = env as typeof env & {
        ENABLE_AUTO_TAGS?: string
        AI: unknown
      }
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (input.toString().startsWith('https://r.jina.ai/')) {
          return new Response(
            `Title: T\n\n${'Body content here. '.repeat(20)}`,
            {
              status: 200,
            },
          )
        }
        return new Response('upstream error', { status: 500 })
      })
      const run = vi.fn(async () => ({ response: 'typescript' }))
      const original = { autoTags: testEnv.ENABLE_AUTO_TAGS, ai: testEnv.AI }
      testEnv.ENABLE_AUTO_TAGS = 'true'
      testEnv.AI = { run } as unknown as typeof testEnv.AI
      try {
        const res = await SELF.fetch('http://example.com/clip', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify({
            url: `https://unknown-host-xyz.example/a/tag-invalid-manual-${calls}-${tags.join('').length}-${tag}`,
            tags,
          }),
        })
        const body = (await res.json()) as { ok: boolean; tags: string[] }
        expect(body.ok).toBe(true)
        expect(run).toHaveBeenCalledTimes(calls)
        expect(body.tags).toContain(tag)
      } finally {
        testEnv.ENABLE_AUTO_TAGS = original.autoTags
        testEnv.AI = original.ai
      }
    },
  )

  /// urls.json が壊れていて writeUrlIndexCAS が書き込みをスキップしたとき、
  /// 本文取得/要約/タグ生成と同じく webhook へ通知すること（#101）。
  ///
  /// #92 で「空インデックスで上書きしない」対応は入ったが、通知は
  /// console.warn 止まりで追加されなかった。urls.json が一度壊れると、
  /// ノート自体は保存され続けるのに重複検知だけが気づかれずに劣化し続ける。
  it('notifies the webhook when the url index is corrupted and the write is skipped', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL

    // 他のテストが同じ本番 index key (Inbox/.index/urls.json) を共有しているため、
    // 壊す前の内容を退避して必ず復元する。復元しないと後続テストの重複検知が壊れる。
    const indexKey = 'Inbox/.index/urls.json'
    const previous = await env.VAULT.get(indexKey)
    const previousBody = previous ? await previous.text() : null
    await env.VAULT.put(indexKey, '{ this is not valid json')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('Title: T\n\nBody content here.', { status: 200 })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/index-corrupt-notify-1',
        }),
      })
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
      expect(
        notified.some((b) => b.includes(indexSkipMessage('corrupted', 'url'))),
        `index 破損の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)

      // index 自体は上書きされていない (#92 の不変条件を維持)。
      const stored = await env.VAULT.get(indexKey)
      expect(await stored?.text()).toBe('{ this is not valid json')
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      warnSpy.mockRestore()
      if (previousBody === null) {
        await env.VAULT.delete(indexKey)
      } else {
        await env.VAULT.put(indexKey, previousBody)
      }
    }
  })

  /// #145: index への put だけが reject する (JSON 破損ではなくストレージ書き込み
  /// 失敗) 場合、通知文言が「壊れている」と誤って断定しないこと。
  it('notifies the webhook with a storage-error message (not a corruption claim) when the index put rejects', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL
    const indexKey = 'Inbox/.index/urls.json'
    const originalPut = env.VAULT.put.bind(env.VAULT)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('Title: T\n\nBody content here.', { status: 200 })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })
    vi.spyOn(env.VAULT, 'put').mockImplementation(((
      key: string,
      value: unknown,
      options?: unknown,
    ) => {
      if (key === indexKey) {
        throw new Error('simulated R2 PUT unavailable')
      }
      // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
      return (originalPut as any)(key, value, options)
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only put is exercised
    }) as any)

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/index-storage-error-notify-1',
        }),
      })
      // #804: 応答・保存ノート・構造化イベントでも破損と区別する
      expect(res.status).toBe(200)
      const body = (await res.json()) as { path: string }
      expect(body).toMatchObject({
        ok: true,
        indexFailed: true,
        indexFailReason: 'storage-error',
      })
      expect(await env.VAULT.head(body.path)).not.toBeNull()
      const events = logSpy.mock.calls
        .map((args) => args[0] as unknown)
        .filter((a) => typeof a === 'object' && a !== null && 'event' in a)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'saved',
        indexFailed: true,
        indexFailReason: 'storage-error',
      })
      expect(
        notified.some((b) =>
          b.includes(indexSkipMessage('storage-error', 'url')),
        ),
        `ストレージエラーの通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
      expect(notified.some((b) => b.includes('壊れている'))).toBe(false)
      // #423: 通知に Vault パス (Inbox/ やファイル名) を含めない
      expect(notified.some((b) => b.includes('Inbox/'))).toBe(false)
      expect(notified.some((b) => b.includes('.md'))).toBe(false)
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      warnSpy.mockRestore()
      logSpy.mockRestore()
      vi.mocked(env.VAULT.put).mockRestore()
    }
  })

  /// #152: 要約プロバイダが空応答を返したとき、以前は summarized:false のまま
  /// HTTP 200/ok:true で無音終了していた (webhook 通知も workers-ai へのフォールバックも無し)。
  /// 空応答を失敗として扱い、既存の要約失敗通知経路に繋がることを確認する。
  it('notifies the webhook when the summary provider returns an empty response', async () => {
    const testEnv = env as typeof env & {
      NOTIFY_WEBHOOK_URL?: string
      ENABLE_SUMMARY?: string
    }
    const originalNotify = testEnv.NOTIFY_WEBHOOK_URL
    const originalEnableSummary = testEnv.ENABLE_SUMMARY
    const originalAi = testEnv.AI
    // 実 Workers AI ではなく、要約テキストを含まない応答を返すだけの stub を注入する
    // (wrangler.test.jsonc に AI binding は無いので、実行環境からは常に undefined)。
    testEnv.AI = {
      run: async () => ({ response: '' }),
    } as unknown as typeof testEnv.AI
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response(`Title: T\n\n${'article body text '.repeat(20)}`, {
          status: 200,
        })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    testEnv.ENABLE_SUMMARY = 'true'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/empty-summary-notify-1',
        }),
      })
      const body = (await res.json()) as {
        ok: boolean
        summarized: boolean
        summaryFailed?: boolean
        fetchFailed?: boolean
        tagsFailed?: boolean
      }
      expect(body.ok).toBe(true)
      expect(body.summarized).toBe(false)
      // #440: 失敗フラグは応答にも載る。失敗していないものは省略される。
      expect(body.summaryFailed).toBe(true)
      expect(body.fetchFailed).toBeUndefined()
      expect(body.tagsFailed).toBeUndefined()
      expect(
        notified.some((b) => b.includes('要約失敗')),
        `要約失敗の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = originalNotify
      testEnv.ENABLE_SUMMARY = originalEnableSummary
      testEnv.AI = originalAi
      warnSpy.mockRestore()
    }
  })

  /// #442: Anthropic が失敗して workers-ai フォールバックが成功しても、
  /// 縮退を webhook に通知する。応答本文は載せず、失敗フラグ (summaryFailed) は立てない。
  it('notifies the webhook when anthropic fails but workers-ai fallback succeeds (#442)', async () => {
    const testEnv = env as typeof env & {
      NOTIFY_WEBHOOK_URL?: string
      ENABLE_SUMMARY?: string
      SUMMARY_PROVIDER?: string
      ANTHROPIC_API_KEY?: string
    }
    const saved = {
      notify: testEnv.NOTIFY_WEBHOOK_URL,
      summary: testEnv.ENABLE_SUMMARY,
      provider: testEnv.SUMMARY_PROVIDER,
      key: testEnv.ANTHROPIC_API_KEY,
      ai: testEnv.AI,
    }
    testEnv.AI = {
      run: async () => ({ response: 'fallback summary' }),
    } as unknown as typeof testEnv.AI
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response(`Title: T\n\n${'article body text '.repeat(20)}`, {
          status: 200,
        })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      if (u.startsWith('https://api.anthropic.com/')) {
        return new Response('LEAK-BODY-442', { status: 404 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    testEnv.ENABLE_SUMMARY = 'true'
    testEnv.SUMMARY_PROVIDER = 'anthropic'
    testEnv.ANTHROPIC_API_KEY = 'test-key'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/fallback-notify-442-1',
        }),
      })
      const body = (await res.json()) as {
        ok: boolean
        summarized: boolean
        summaryFailed?: boolean
      }
      expect(body.ok).toBe(true)
      expect(body.summarized).toBe(true)
      expect(body.summaryFailed).toBeUndefined()
      expect(
        notified.some(
          (b) => b.includes('プロバイダ縮退') && b.includes('anthropic 404'),
        ),
        `縮退通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
      expect(JSON.stringify(notified)).not.toContain('LEAK-BODY')
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = saved.notify
      testEnv.ENABLE_SUMMARY = saved.summary
      testEnv.SUMMARY_PROVIDER = saved.provider
      testEnv.ANTHROPIC_API_KEY = saved.key
      testEnv.AI = saved.ai
      warnSpy.mockRestore()
    }
  })

  /// #449: SUMMARY_PROVIDER=anthropic でキー未設定 (設定ミス) でも、縮退を
  /// webhook に出す (summaryFallback は構造化イベント側のフラグ)。ENABLE_SUMMARY は大文字違い ('TRUE') も有効。
  it('notifies the webhook and sets the flag when the anthropic key is missing (#449)', async () => {
    const testEnv = env as typeof env & {
      NOTIFY_WEBHOOK_URL?: string
      ENABLE_SUMMARY?: string
      SUMMARY_PROVIDER?: string
      ANTHROPIC_API_KEY?: string
    }
    const saved = {
      notify: testEnv.NOTIFY_WEBHOOK_URL,
      summary: testEnv.ENABLE_SUMMARY,
      provider: testEnv.SUMMARY_PROVIDER,
      key: testEnv.ANTHROPIC_API_KEY,
      ai: testEnv.AI,
    }
    testEnv.AI = {
      run: async () => ({ response: 'fallback summary' }),
    } as unknown as typeof testEnv.AI
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response(`Title: T\n\n${'article body text '.repeat(20)}`, {
          status: 200,
        })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    testEnv.ENABLE_SUMMARY = 'TRUE'
    testEnv.SUMMARY_PROVIDER = 'anthropic'
    testEnv.ANTHROPIC_API_KEY = ''
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/misconfig-449-1',
        }),
      })
      const body = (await res.json()) as {
        ok: boolean
        summarized: boolean
      }
      expect(body.ok).toBe(true)
      expect(body.summarized).toBe(true)
      expect(
        notified.some(
          (b) => b.includes('プロバイダ縮退') && b.includes('api key not set'),
        ),
        `縮退通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = saved.notify
      testEnv.ENABLE_SUMMARY = saved.summary
      testEnv.SUMMARY_PROVIDER = saved.provider
      testEnv.ANTHROPIC_API_KEY = saved.key
      testEnv.AI = saved.ai
      warnSpy.mockRestore()
    }
  })

  /// #621: 縮退フラグと縮退通知は workers-ai への縮退が成功した場合だけ出す。
  /// 両プロバイダが失敗した場合は失敗フラグと失敗通知だけになる。
  /// #796: Anthropic を呼ばない設定ミス (キー未設定 / 未知のプロバイダ名) も同じ扱い。
  it.each(
    [
      {
        cause: 'anthropic-error',
        provider: 'anthropic',
        apiKey: 'test-key',
        reason: 'anthropic 503',
      },
      {
        cause: 'missing-key',
        provider: 'anthropic',
        apiKey: '',
        reason: 'api key not set',
      },
      {
        cause: 'unknown-provider',
        provider: 'antropic',
        apiKey: 'test-key',
        reason: 'unknown provider',
      },
    ].flatMap((c) => [
      { ...c, name: 'succeeds', aiResponse: 'example', ok: true },
      { ...c, name: 'fails', aiResponse: '', ok: false },
    ]),
  )(
    'marks summary/tags fallback only when workers-ai $name after $cause (#621, #796)',
    async ({ cause, provider, apiKey, reason, name, aiResponse, ok }) => {
      const testEnv = env as typeof env & {
        NOTIFY_WEBHOOK_URL?: string
        ENABLE_SUMMARY?: string
        ENABLE_AUTO_TAGS?: string
        SUMMARY_PROVIDER?: string
        ANTHROPIC_API_KEY?: string
      }
      const saved = {
        notify: testEnv.NOTIFY_WEBHOOK_URL,
        summary: testEnv.ENABLE_SUMMARY,
        tags: testEnv.ENABLE_AUTO_TAGS,
        provider: testEnv.SUMMARY_PROVIDER,
        key: testEnv.ANTHROPIC_API_KEY,
        ai: testEnv.AI,
      }
      testEnv.AI = {
        run: async () => ({ response: aiResponse }),
      } as unknown as typeof testEnv.AI
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      const notified: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const u = input.toString()
        if (u.startsWith('https://r.jina.ai/')) {
          return new Response(
            `Title: T\n\n${'article body text '.repeat(20)}`,
            { status: 200 },
          )
        }
        if (u.startsWith('https://webhook.test/')) {
          notified.push(String((init as RequestInit | undefined)?.body ?? ''))
          return new Response('ok', { status: 200 })
        }
        return new Response('upstream error', { status: 503 })
      })

      testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
      testEnv.ENABLE_SUMMARY = 'true'
      testEnv.ENABLE_AUTO_TAGS = 'true'
      testEnv.SUMMARY_PROVIDER = provider
      testEnv.ANTHROPIC_API_KEY = apiKey
      try {
        const res = await SELF.fetch('http://example.com/clip', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify({
            url: `https://unknown-host-xyz.example/a/fallback-621-${cause}-${name}`,
          }),
        })
        expect(res.status).toBe(200)
        const event = logSpy.mock.calls
          .map((call) => call[0] as Record<string, unknown>)
          .find((e) => e?.event === 'clip')
        expect(event?.summaryFallback).toBe(ok ? true : undefined)
        expect(event?.tagsFallback).toBe(ok ? true : undefined)
        expect(event?.summaryFailed).toBe(ok ? undefined : true)
        expect(event?.tagsFailed).toBe(ok ? undefined : true)
        const count = (s: string) =>
          notified.filter((b) => b.includes(s)).length
        expect(count('プロバイダ縮退')).toBe(ok ? 2 : 0)
        expect(count(`(${reason})`)).toBe(ok ? 2 : 0)
        expect(count('要約失敗')).toBe(ok ? 0 : 1)
        expect(count('タグ生成失敗')).toBe(ok ? 0 : 1)
      } finally {
        testEnv.NOTIFY_WEBHOOK_URL = saved.notify
        testEnv.ENABLE_SUMMARY = saved.summary
        testEnv.ENABLE_AUTO_TAGS = saved.tags
        testEnv.SUMMARY_PROVIDER = saved.provider
        testEnv.ANTHROPIC_API_KEY = saved.key
        testEnv.AI = saved.ai
        warnSpy.mockRestore()
        logSpy.mockRestore()
      }
    },
  )

  /// #367: LLM 例外の生 message (本文・URL クエリ・認証値を含みうる) を
  /// 警告ログと Webhook に転記しない。Workers AI reject と Anthropic fetch 例外の両経路。
  it('does not leak raw LLM exception messages to logs or webhook', async () => {
    const testEnv = env as typeof env & {
      NOTIFY_WEBHOOK_URL?: string
      ENABLE_SUMMARY?: string
      ENABLE_AUTO_TAGS?: string
      SUMMARY_PROVIDER?: string
      ANTHROPIC_API_KEY?: string
    }
    const saved = {
      notify: testEnv.NOTIFY_WEBHOOK_URL,
      summary: testEnv.ENABLE_SUMMARY,
      tags: testEnv.ENABLE_AUTO_TAGS,
      provider: testEnv.SUMMARY_PROVIDER,
      key: testEnv.ANTHROPIC_API_KEY,
      ai: testEnv.AI,
    }
    const SECRET = 'LEAK-SECRET-9f3a?token=abc123'
    testEnv.AI = {
      run: async () => {
        throw new Error(`workers-ai boom ${SECRET}`)
      },
    } as unknown as typeof testEnv.AI
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response(`Title: T\n\n${'article body text '.repeat(20)}`, {
          status: 200,
        })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      if (u.startsWith('https://api.anthropic.com/')) {
        throw new TypeError(`fetch failed ${SECRET}`)
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    testEnv.ENABLE_SUMMARY = 'true'
    testEnv.ENABLE_AUTO_TAGS = 'true'
    testEnv.SUMMARY_PROVIDER = 'anthropic'
    testEnv.ANTHROPIC_API_KEY = 'test-key'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/llm-leak-367-1',
        }),
      })
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
      expect(notified.some((b) => b.includes('要約失敗'))).toBe(true)
      const logged = JSON.stringify(warnSpy.mock.calls)
      expect(logged).not.toContain('LEAK-SECRET')
      expect(logged).not.toContain('abc123')
      expect(JSON.stringify(notified)).not.toContain('LEAK-SECRET')
      expect(JSON.stringify(notified)).not.toContain('abc123')
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = saved.notify
      testEnv.ENABLE_SUMMARY = saved.summary
      testEnv.ENABLE_AUTO_TAGS = saved.tags
      testEnv.SUMMARY_PROVIDER = saved.provider
      testEnv.ANTHROPIC_API_KEY = saved.key
      testEnv.AI = saved.ai
      warnSpy.mockRestore()
    }
  })

  /// tags に不正な値 (配列でない) が送られて droppedTags になったとき、
  /// 本文取得/要約/タグ生成/インデックス破損と同じく webhook へ通知すること (#133)。
  /// 以前は console.warn 止まりで、他の失敗系との扱いが不揃いだった。
  it('notifies the webhook when tags are invalid and dropped', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('Title: T\n\nBody content here.', { status: 200 })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/dropped-tags-notify-1?token=TEST_SECRET#frag',
          tags: 'not-an-array',
        }),
      })
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
      const dropped = notified.filter((b) => b.includes('tags に不正な値'))
      expect(
        dropped.length > 0,
        `droppedTags の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
      // 未加工 URL (パス・クエリ) を Webhook (ユーザー情報は #305 で入口拒否) へ送らない (#262)
      for (const b of dropped) {
        expect(b).toContain('unknown-host-xyz.example')
        expect(b).not.toContain('TEST_SECRET')
        expect(b).not.toContain('user:pw')
        expect(b).not.toContain('dropped-tags-notify-1')
      }
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      warnSpy.mockRestore()
    }
  })

  /// title/note/selection に非文字列が送られて droppedFields になったとき、
  /// tags と同じく webhook へ通知すること (#209)。以前は console.warn すら無く、
  /// 破棄の事実がどこにも残らなかった。
  it('notifies the webhook when title/note/selection are invalid and dropped', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://r.jina.ai/')) {
        return new Response('Title: T\n\nBody content here.', { status: 200 })
      }
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: 'https://unknown-host-xyz.example/a/dropped-fields-notify-1?token=TEST_SECRET#frag',
          title: 123,
        }),
      })
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
      const dropped = notified.filter(
        (b) => b.includes('title') && b.includes('不正な値'),
      )
      expect(
        dropped.length > 0,
        `droppedFields の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
      // 未加工 URL (パス・クエリ) を Webhook (ユーザー情報は #305 で入口拒否) へ送らない (#262)
      for (const b of dropped) {
        expect(b).toContain('unknown-host-xyz.example')
        expect(b).not.toContain('TEST_SECRET')
        expect(b).not.toContain('user:pw')
        expect(b).not.toContain('dropped-fields-notify-1')
      }
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      warnSpy.mockRestore()
    }
  })

  /// テキストクリップに非文字列の url が混ざると、url はノートに残らないので
  /// webhook へフィールド名を通知する。値は送らない (#666)。
  it('notifies the webhook when a non-string url is dropped from a text clip', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (input.toString().startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          url: ['https://dropped-url-value.example/a'],
          text: 'shared text 666',
        }),
      })
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
      const dropped = notified.filter(
        (b) => b.includes('url') && b.includes('不正な値'),
      )
      expect(
        dropped.length > 0,
        `droppedFields の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
      for (const b of notified) {
        expect(b).not.toContain('dropped-url-value')
      }
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      warnSpy.mockRestore()
    }
  })

  /// 内容のある文字列が種別の都合で保存されないときは、フィールド名だけを通知する (#671)。
  it('notifies the webhook when a text clip discards selection', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (input.toString().startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.SHARED_SECRET}`,
        },
        body: JSON.stringify({
          text: 'shared text 671',
          selection: 'discarded-selection-value',
        }),
      })
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
      const unused = notified.filter(
        (b) => b.includes('selection') && b.includes('使わないため'),
      )
      expect(
        unused.length > 0,
        `unusedFields の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)
      for (const b of notified) {
        expect(b).not.toContain('discarded-selection-value')
      }
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      warnSpy.mockRestore()
    }
  })

  /// 種別が使わないフィールドでも、非文字列値はフィールド名を警告・通知する (#692)。
  it.each([
    {
      clipKind: 'URL',
      payload: {
        url: 'https://unknown-host-xyz.example/a/unused-type-692',
        markdown: ['discarded-692-value'],
        text: 692,
      },
      fields: 'markdown, text',
    },
    {
      clipKind: 'text',
      payload: {
        text: 'shared text 692',
        selection: ['discarded-692-value'],
      },
      fields: 'selection',
    },
  ])(
    'notifies the webhook when a $clipKind clip drops non-string unused fields',
    async ({ payload, fields }) => {
      const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
      const original = testEnv.NOTIFY_WEBHOOK_URL
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const notified: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const u = input.toString()
        if (u.startsWith('https://r.jina.ai/')) {
          return new Response('Title: T\n\nBody content here.', { status: 200 })
        }
        if (u.startsWith('https://webhook.test/')) {
          notified.push(String((init as RequestInit | undefined)?.body ?? ''))
          return new Response('ok', { status: 200 })
        }
        return new Response('upstream error', { status: 500 })
      })

      testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
      try {
        const res = await SELF.fetch('http://example.com/clip', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${env.SHARED_SECRET}`,
          },
          body: JSON.stringify(payload),
        })
        expect(((await res.json()) as { ok: boolean }).ok).toBe(true)
        const message = `${fields} に不正な値が含まれていたため無視しました`
        expect(warnSpy).toHaveBeenCalledWith(`clip: ${message}`)
        expect(
          notified.some((b) => b.includes(message)),
          `droppedFields の通知が飛んでいない: ${JSON.stringify(notified)}`,
        ).toBe(true)
        for (const b of notified) {
          expect(b).not.toContain('discarded-692-value')
        }
      } finally {
        testEnv.NOTIFY_WEBHOOK_URL = original
        warnSpy.mockRestore()
      }
    },
  )

  it('only clipped tag for unknown host without user tags', async () => {
    const res = await clip('https://unknown-host-xyz.example/a/tag-test-2')
    const json = (await res.json()) as { ok: boolean; path: string }
    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('- "clipped"')
    // frontmatter tags block should only contain clipped (no host/user tags)
    const fmTags = content.slice(
      content.indexOf('tags:'),
      content.indexOf('summary:') > -1
        ? content.indexOf('summary:')
        : content.indexOf('---', 4),
    )
    expect(fmTags).not.toContain('- "zenn"')
  })
})

// ─────────── Integration: text/markdown clip (ADR 0011) ───────────

describe('POST /clip - text/markdown clip', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  const postJson = (body: unknown) =>
    SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify(body),
    })

  it('saves a markdown body under Inbox/ with source: text-clip', async () => {
    const res = await postJson({
      markdown: '# Hello\n\nSome body content.',
      tags: ['test'],
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; path: string }
    expect(json.ok).toBe(true)
    expect(json.path).toMatch(/Inbox\/.*\.md$/)

    const stored = await env.VAULT.get(json.path)
    expect(stored).not.toBeNull()
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source: text-clip')
    expect(content).not.toContain('source_url:')
    expect(content).toContain('Some body content.')
    expect(content).toContain('- "clipped"')
    expect(content).toContain('- "test"')
  })

  it('応答の tags が保存ノートの tags と一致し、上限超過分は切り捨てられる (#240)', async () => {
    const manual = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']
    const res = await postJson({ text: 'offline', tags: manual })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string; tags: string[] }
    expect(json.tags).toEqual(['clipped', 'a', 'b', 'c', 'd', 'e', 'f', 'g'])

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    for (const tag of json.tags) expect(content).toContain(`- "${tag}"`)
    expect(content).not.toContain('- "h"')
    expect(content).not.toContain('- "i"')
  })

  it('saves a plaintext body via the text field', async () => {
    const res = await postJson({ text: 'just a plain note', note: 'memo' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; path: string }
    expect(json.ok).toBe(true)

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source: text-clip')
    expect(content).toContain('just a plain note')
    expect(content).toContain('memo')
  })

  it('本文もメモも空白だけなら 400 にして保存しない (#524)', async () => {
    const put = vi.spyOn(env.VAULT, 'put')
    for (const body of [
      { markdown: ' \n\t ' },
      { text: '   ' },
      { markdown: ' ', text: '\n', note: ' \n ' },
      { text: ' ', title: 'title only' },
    ]) {
      const res = await postJson(body)
      expect(res.status).toBe(400)
    }
    expect(put).not.toHaveBeenCalled()
  })

  it('空白の markdown と有効な text の組み合わせは保存する (#524)', async () => {
    const res = await postJson({ markdown: ' \n\t ', text: 'valid body 524' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }
    const stored = await env.VAULT.get(json.path)
    expect(await stored?.text()).toContain('valid body 524')
  })

  it('title 省略時は本文の最初の非空行を source_title と見出しにも使う (#268)', async () => {
    const res = await postJson({ text: '\nFirst line\nBody' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }
    expect(json.path).toContain('First line')

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source_title: ')
    expect(content).toContain('First line')
    expect(content).toMatch(/^# First line$/m)
  })

  it('ATX 見出しから補うタイトルは空白で区切られた閉じ記号を除き、本文は保持する (#564)', async () => {
    const cases = [
      { line: '## 見出し ##', title: '見出し' },
      { line: '# 見出し\t#### ', title: '見出し' },
      { line: '# C#', title: 'C#' },
      { line: '## F# ##', title: 'F#' },
      { line: 'Issue ##', title: 'Issue ##' },
    ]
    for (const { line, title } of cases) {
      const res = await postJson({ markdown: `${line}\n本文` })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: "${title}"\n`)
      expect(content).toContain(`${line.trimEnd()}`)
    }
  })

  it('インデントされたコード行は ATX 見出しとみなさず記号を保持する (#567)', async () => {
    const cases = [
      { line: '    ## Sample ##', title: '## Sample ##' },
      { line: '\t## Sample ##', title: '## Sample ##' },
      { line: '  \t## Sample ##', title: '## Sample ##' },
      { line: '   ## Sample ##', title: 'Sample' },
      { line: '﻿## Sample ##', title: 'Sample' },
    ]
    for (const { line, title } of cases) {
      const res = await postJson({ markdown: `${line}\n本文` })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: "${title}"\n`)
    }
  })

  it('ATX 見出しの区切りは半角スペースかタブだけで、NBSP の通常行は記号を保持する (#573)', async () => {
    const cases = [
      { line: '# Release notes', title: '# Release notes' },
      { line: '##　議事録', title: '##　議事録' },
      { line: '# Release notes', title: 'Release notes' },
      { line: '#\tRelease notes', title: 'Release notes' },
      { line: '#  Release notes', title: 'Release notes' },
    ]
    for (const { line, title } of cases) {
      const res = await postJson({ markdown: `${line}\n本文` })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: "${title}"\n`)
    }
  })

  it('閉じ記号の後ろが半角スペース・タブ以外なら記号を保持する (#577)', async () => {
    const cases = [
      { line: '## Release notes ## ', title: 'Release notes ##' },
      { line: '## Release notes ##　', title: 'Release notes ##' },
      { line: '## Release notes ## ', title: 'Release notes' },
      { line: '## Release notes ## \t', title: 'Release notes' },
    ]
    for (const { line, title } of cases) {
      const res = await postJson({ markdown: `${line}\n本文` })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: "${title}"\n`)
    }
  })

  it('text の先頭の # は見出しとみなさず、自動タイトルに残す (#591)', async () => {
    const line = '# 123 新規案件 #'
    for (const body of [
      { text: `${line}\n詳細` },
      { markdown: ' ', text: `${line}\n詳細` },
    ]) {
      const res = await postJson(body)
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: "${line}"\n`)
    }
  })

  it('Markdown の空の ATX 見出しは読み飛ばして次の行をタイトルにする (#603)', async () => {
    for (const line of ['#', '# ###', '## ', '   ###### #\t', '﻿#']) {
      const res = await postJson({ markdown: `${line}\n購入リスト` })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }
      expect(json.path).toContain('購入リスト')

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain('source_title: "購入リスト"\n')
      expect(content).toMatch(/^# 購入リスト$/m)
      expect(content).toContain(`${line.trim()}`)
    }
  })

  it('Markdown の frontmatter・区切り線・コードフェンス行は自動タイトルにしない (#657)', async () => {
    const cases = [
      {
        markdown: '---\ntitle: 会議メモ\n---\n\n# 本当の見出し',
        title: '本当の見出し',
      },
      { markdown: '﻿---\r\ntags: [a]\r\n---\r\n本文行', title: '本文行' },
      { markdown: '***\n\n区切り線の後', title: '区切り線の後' },
      { markdown: '___\n- - -\n本文行', title: '本文行' },
      { markdown: '---\n閉じの無い区切り線', title: '閉じの無い区切り線' },
      { markdown: '```js\nconst a = 1\n```', title: 'const a = 1' },
      { markdown: '~~~\n# comment\n~~~', title: '# comment' },
      { markdown: '```\n```\n# 後の見出し', title: '後の見出し' },
      { markdown: '````\n```\n````', title: '```' },
      { markdown: '```a``` は行内コード', title: '```a``` は行内コード' },
      // コードブロック内でも記号だけの行はタイトルにしない。
      { markdown: '```yaml\n---\nkey: value\n```', title: 'key: value' },
    ]
    for (const { markdown, title } of cases) {
      const res = await postJson({ markdown })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: ${JSON.stringify(title)}\n`)
      // 保存する本文は原文のまま。
      expect(content).toContain(`## 本文\n${markdown}`)
    }
  })

  it('区切り線で囲んだだけの本文は frontmatter とみなさない (#682)', async () => {
    const cases = [
      {
        markdown: '---\n\n# 正しい見出し\n\n本文です\n\n---\n\n後書き',
        title: '正しい見出し',
      },
      {
        markdown: '---\n\n# 見出し\n\n- 項目: 値\n\n---\n後書き',
        title: '見出し',
      },
      // 字下げされたリスト行や引用行はマッピングキーではない (#688)。
      {
        markdown: '---\n# Before\n  1. item: value\n---\n# After',
        title: 'Before',
      },
      {
        markdown: '---\n# Before\n  > Quote: value\n---\n# After',
        title: 'Before',
      },
      {
        markdown: '---\n# Before\n  -\titem: value\n---\n# After',
        title: 'Before',
      },
      // 対照: コメント行やリスト値を含む YAML frontmatter は従来どおり飛ばす。
      {
        markdown:
          '---\n# comment\ntitle: 会議メモ\ntags:\n  - a\n---\n\n# 正しい見出し',
        title: '正しい見出し',
      },
    ]
    for (const { markdown, title } of cases) {
      const res = await postJson({ markdown })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }
      expect(json.path).toContain(`_${title}_`)

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: ${JSON.stringify(title)}\n`)
      // 保存する本文は原文のまま。
      expect(content).toContain(`## 本文\n${markdown}`)
    }
  })

  it('字下げされた frontmatter も自動タイトルにしない (#688)', async () => {
    for (const indent of ['', '  ']) {
      const markdown = `---\n${indent}tags: [work]\n---\n# Meeting notes`
      const res = await postJson({ markdown })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }
      expect(json.path).toContain('_Meeting notes_')

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain('source_title: "Meeting notes"\n')
      // 生成されるノート見出しは本文より前にある。
      expect(content.slice(0, content.indexOf('## 本文'))).toContain(
        '\n# Meeting notes\n',
      )
      // 保存する本文は原文のまま。
      expect(content).toContain(`## 本文\n${markdown}`)
    }
  })

  it('text の区切り線やフェンス行はそのまま自動タイトルにする (#657)', async () => {
    for (const line of ['---', '***', '```js']) {
      const res = await postJson({ text: `${line}\n詳細` })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: ${JSON.stringify(line)}\n`)
    }
  })

  it('NBSP に続く番号記号は見出し本文としてタイトルに残す (#609)', async () => {
    const res = await postJson({
      markdown: '# \u00a0###\n次の段落',
      note: 'メモ見出し',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source_title: "###"\n')
    expect(content).toMatch(/^# \\###$/m)
  })

  it('閉じ記号を外すと空になる見出しは飛ばして次の見出しを使う (#642)', async () => {
    const res = await postJson({
      markdown: '#   ###\n\n# Main title\nBody',
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source_title: "Main title"\n')
  })

  it('text の記号だけの先頭行は読み飛ばさない (#603)', async () => {
    const res = await postJson({ text: '# ###\n購入リスト' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source_title: "# ###"\n')
  })

  it('明示 title の閉じ記号は保持する (#564)', async () => {
    const res = await postJson({ markdown: '本文', title: '## 見出し ##' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source_title: "## 見出し ##"\n')
  })

  it('行区切りが LF・CRLF・単独 CR のどれでも最初の非空行だけをタイトルにする (#479)', async () => {
    for (const sep of ['\n', '\r\n', '\r']) {
      const res = await postJson({ text: `日記${sep}本文です` })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }
      expect(json.path).toContain('日記')
      expect(json.path).not.toContain('本文です')

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toMatch(/^# 日記$/m)
      expect(content).toContain('本文です')
    }
  })

  it('title も本文も無い場合は note を source_title にフォールバックする (#268)', async () => {
    const res = await postJson({ text: '   ', note: 'memo only' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toMatch(/^# memo only$/m)
  })

  it('複数行の note だけがタイトル候補のとき最初の非空行だけをタイトルにし、全文は callout に1回だけ残す (#516)', async () => {
    const res = await postJson({ text: ' ', note: '議事メモ\n\n次の作業' })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }
    expect(json.path).toContain('議事メモ')
    expect(json.path).not.toContain('次の作業')

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toMatch(/^source_title: .*議事メモ/m)
    expect(content).not.toMatch(/^source_title: .*次の作業/m)
    expect(content).toMatch(/^# 議事メモ$/m)
    expect(content.split('次の作業').length - 1).toBe(1)
    expect(content).toContain('> 次の作業')
  })

  it('自動補完したタイトルは 100 コードポイントに切り詰め、本文は変えない (#763)', async () => {
    const long = '🍣'.repeat(150)
    const head = '🍣'.repeat(100)
    for (const payload of [{ text: long }, { text: ' ', note: long }]) {
      const res = await postJson(payload)
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toContain(`source_title: "${head}"\n`)
      expect(content).toContain(`\n# ${head}\n`)
      expect(content).toContain(long)
    }
  })

  it('明示した title は 100 コードポイントを超えても切り詰めない (#763)', async () => {
    const title = 'a'.repeat(150)
    const res = await postJson({ text: 'body', title })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { path: string }

    const stored = await env.VAULT.get(json.path)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain(`source_title: "${title}"\n`)
  })

  it('空白だけの title は無視して本文の最初の非空行にフォールバックする (#307)', async () => {
    for (const title of ['   ', '\n\t']) {
      const res = await postJson({ text: 'hello', title })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string }
      expect(json.path).toContain('hello')

      const stored = await env.VAULT.get(json.path)
      // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
      const content = await stored!.text()
      expect(content).toMatch(/^# hello$/m)
      expect(content).toMatch(/^source_title: .*hello/m)
    }
  })

  it('returns 400 when neither url nor markdown/text is present', async () => {
    const res = await postJson({ title: 'nothing useful' })
    expect(res.status).toBe(400)
  })

  /// MAX_TEXT_CLIP_BYTES を超える markdown/text を 413 で拒否すること（#176）。
  /// 画像クリップの MAX_IMAGE_BYTES テスト（#77）と同様、テスト env の上限を
  /// 一時的に小さくして境界を跨がせる。
  it('MAX_TEXT_CLIP_BYTES を超える markdown を 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const res = await postJson({ markdown: 'too long' })

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('too large')
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })

  it('MAX_TEXT_CLIP_BYTES を超える text を 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const res = await postJson({ text: 'too long' })

      expect(res.status).toBe(413)
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })

  /// title/note は markdown/text と同じく renderNote() 経由でそのまま R2 に
  /// 書き込まれるが、サイズ検証の対象外だった（#178）。
  it('MAX_TEXT_CLIP_BYTES を超える title を 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const res = await postJson({ text: 'ok', title: 'too long title' })

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('too large')
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })

  it('MAX_TEXT_CLIP_BYTES を超える note を 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const res = await postJson({ text: 'ok', note: 'too long note' })

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('too large')
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })

  /// tags 配列は要素単体の長さ上限（#180/#181）はあるが、配列全体のサイズ上限が
  /// テキスト/Markdown クリップにも無かった（#183）。
  it('MAX_TEXT_CLIP_BYTES を超える tags を 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const res = await postJson({
        text: 'ok',
        tags: ['a', 'b', 'c', 'd', 'e'],
      })

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('tags too large')
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })

  /// バイト数の合計だけでは空文字列の巨大配列が 0 バイトで通過していた（#237）。
  it('空文字列を大量に並べた tags を要素数上限で 413 にする', async () => {
    const res = await postJson({
      text: 'ok',
      tags: new Array(MAX_TAGS_COUNT + 1).fill(''),
    })

    expect(res.status).toBe(413)
    const json = (await res.json()) as { ok: boolean; error: string }
    expect(json.ok).toBe(false)
    expect(json.error).toContain('too many tags')
  })

  /// 非文字列要素を除いた後で数えると、101件の入力が上限を通過した（#595）。
  it.each([
    ['text', { text: 'ok' }],
    ['url', { url: 'https://example.com/tags-595' }],
  ])('非文字列を含む tags も入力件数で判定する: %s (#595)', async (_, base) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('body'))
    const putSpy = vi.spyOn(env.VAULT, 'put')
    const tagsOf = (count: number) => [
      ...new Array(count - 1).fill('valid'),
      null,
    ]
    try {
      const over = await postJson({
        ...base,
        tags: tagsOf(MAX_TAGS_COUNT + 1),
      })
      expect(over.status).toBe(413)
      const json = (await over.json()) as { error: string }
      expect(json.error).toBe('too many tags')
      expect(putSpy).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()

      const atLimit = await postJson({
        ...base,
        tags: tagsOf(MAX_TAGS_COUNT),
      })
      expect(atLimit.status).toBe(200)
    } finally {
      putSpy.mockRestore()
      fetchSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  /// 保存されない未使用フィールドでも解析前の総サイズ上限で弾く（#237）。
  it('巨大な未使用フィールドを含む JSON を解析前に 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const res = await postJson({
        text: 'ok',
        ignored: 'x'.repeat(jsonBodyLimit(4) + 1),
      })

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.error).toContain('request body too large')
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })
})

describe('readJsonWithLimit（#237）', () => {
  it('Unicode エスケープで膨らんだ同一内容も通常表記と同じく受理する（#337）', async () => {
    const maxFieldBytes = 1024
    const value = 'a'.repeat(maxFieldBytes)
    const plain = JSON.stringify({ text: value, title: value })
    const escaped = plain.replaceAll(/a+/g, (m) => '\\u0061'.repeat(m.length))
    expect(JSON.parse(escaped)).toEqual(JSON.parse(plain))

    const limit = jsonBodyLimit(maxFieldBytes)
    for (const body of [plain, escaped]) {
      const req = new Request('http://example.com/clip', {
        method: 'POST',
        body,
      })
      await expect(readJsonWithLimit(req, limit)).resolves.toEqual({
        text: value,
        title: value,
      })
    }
  })

  it('Content-Length が無くても読み取り中に上限を超えたら 413 を投げる', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"a":"'))
        controller.enqueue(encoder.encode('x'.repeat(100)))
        controller.enqueue(encoder.encode('"}'))
        controller.close()
      },
    })
    const req = new Request('http://example.com/clip', {
      method: 'POST',
      body: stream,
      // @ts-expect-error duplex は lib.dom 型に未収録
      duplex: 'half',
    })

    await expect(readJsonWithLimit(req, 50)).rejects.toMatchObject({
      status: 413,
    })
  })

  describe('cancel が reject しても 413 を維持する（#289）', () => {
    function failingCancelRequest(headers: Record<string, string>): Request {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(2))
        },
        cancel() {
          throw new Error('cancel failed')
        },
      })
      return new Request('http://example.com/clip', {
        method: 'POST',
        headers,
        body: stream,
        // @ts-expect-error duplex は lib.dom 型に未収録
        duplex: 'half',
      })
    }

    it('Content-Length による早期拒否', async () => {
      const req = failingCancelRequest({ 'content-length': '2' })
      await expect(readJsonWithLimit(req, 1)).rejects.toMatchObject({
        status: 413,
      })
    })

    it('実読込量による拒否', async () => {
      const req = failingCancelRequest({})
      await expect(readJsonWithLimit(req, 1)).rejects.toMatchObject({
        status: 413,
      })
    })
  })

  describe('cancel が永久に pending でも完了する（#291）', () => {
    function pendingCancelStream(): ReadableStream<Uint8Array> {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(2))
        },
        cancel() {
          return new Promise<void>(() => {})
        },
      })
    }

    it('readJsonWithLimit: Content-Length 超過で 413', async () => {
      const req = new Request('http://example.com/clip', {
        method: 'POST',
        headers: { 'content-length': '2' },
        body: pendingCancelStream(),
        // @ts-expect-error duplex は lib.dom 型に未収録
        duplex: 'half',
      })
      await expect(readJsonWithLimit(req, 1)).rejects.toMatchObject({
        status: 413,
      })
    })

    it('readJsonWithLimit: 実読込量超過で 413', async () => {
      const req = new Request('http://example.com/clip', {
        method: 'POST',
        body: pendingCancelStream(),
        // @ts-expect-error duplex は lib.dom 型に未収録
        duplex: 'half',
      })
      await expect(readJsonWithLimit(req, 1)).rejects.toMatchObject({
        status: 413,
      })
    })

    it('readTextWithLimit: 実読込量超過で null', async () => {
      const res = new Response(pendingCancelStream())
      await expect(readTextWithLimit(res, 1)).resolves.toBeNull()
    })

    it('readTextWithLimit: Content-Length 超過で null', async () => {
      const res = new Response(pendingCancelStream(), {
        headers: { 'content-length': '2' },
      })
      await expect(readTextWithLimit(res, 1)).resolves.toBeNull()
    })

    it('readTextWithLimit: strictUtf8 でもストリーム読み取りの TypeError は不正 UTF-8 扱いにしない (#381)', async () => {
      const err = new TypeError('stream failed')
      const res = new Response(
        new ReadableStream({
          pull(c) {
            c.error(err)
          },
        }),
      )
      await expect(
        readTextWithLimit(res, 100, { strictUtf8: true }),
      ).rejects.toBe(err)
    })

    it('readTextWithLimit: strictUtf8 で不正バイトは InvalidUtf8Error', async () => {
      const res = new Response(new Uint8Array([0xff, 0xfe]))
      await expect(
        readTextWithLimit(res, 100, { strictUtf8: true }),
      ).rejects.toMatchObject({ name: 'InvalidUtf8Error' })
    })
  })

  it('上限内の JSON はそのまま解析し、不正な JSON は 400 を投げる', async () => {
    const ok = new Request('http://example.com/clip', {
      method: 'POST',
      body: '{"a":1}',
    })
    await expect(readJsonWithLimit(ok, 100)).resolves.toEqual({ a: 1 })

    const bad = new Request('http://example.com/clip', {
      method: 'POST',
      body: '{',
    })
    await expect(readJsonWithLimit(bad, 100)).rejects.toMatchObject({
      status: 400,
    })
  })

  it('孤立サロゲートは 400、正しいペアと U+FFFD は受理する (#323)', async () => {
    const read = (body: string) =>
      readJsonWithLimit(
        new Request('http://example.com/clip', { method: 'POST', body }),
        1000,
      )
    for (const esc of ['\\ud800', '\\udc00', 'a\\ud800b', '\\udc00\\ud800']) {
      await expect(read(`{"text":["x${esc}y"]}`)).rejects.toMatchObject({
        status: 400,
      })
    }
    await expect(read('{"text":"😀\\ud83d\\ude00\\ufffd"}')).resolves.toEqual({
      text: '😀😀�',
    })
  })
})

// ─────────── Integration: image clip (multipart/form-data, ADR 0011) ───────────

describe('エラーレスポンスの形（#77）', () => {
  // README は全エラーを `{ ok: false, error: ... }` と明記しているが、
  // onError が HTTPException をそのまま返していたため **4xx はプレーンテキスト**
  // だった（500 だけが JSON という非対称）。クライアントは成功時に JSON を
  // 読むので、エラー時だけ形が変わるとパースに失敗して原因不明の失敗になる。
  it('400 が JSON で返る', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify({}),
    })

    expect(res.status).toBe(400)
    const json = (await res.json()) as { ok: boolean; error: string }
    expect(json.ok).toBe(false)
    expect(json.error).toBeTruthy()
  })

  it('401 が JSON で返る', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/a' }),
    })

    expect(res.status).toBe(401)
    const json = (await res.json()) as { ok: boolean; error: string }
    expect(json.ok).toBe(false)
  })

  it.each([
    [undefined, 401, 'Unauthorized', 'Bearer realm=""'],
    ['Bearer wrong', 401, 'Unauthorized', 'Bearer error="invalid_token"'],
    ['Basic wrong', 400, 'Bad Request', 'Bearer error="invalid_request"'],
    ['Bearer abc def', 400, 'Bad Request', 'Bearer error="invalid_request"'],
  ])(
    '認証エラー (%s) は error と WWW-Authenticate を返す (#623)',
    async (authorization, status, error, challenge) => {
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authorization ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify({ url: 'https://example.com/a' }),
      })

      expect(res.status).toBe(status)
      expect(res.headers.get('WWW-Authenticate')).toBe(challenge)
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(await res.json()).toEqual({ ok: false, error })
    },
  )
})

describe('CORS preflight（#768）', () => {
  // ブックマークレットは任意のページから Authorization と JSON の Content-Type を
  // 付けて POST するため、ブラウザは認証ヘッダーなしの OPTIONS を先に送る。
  it('OPTIONS /clip が認証なしで通り、POST と必要なヘッダーを許可する', async () => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://other.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    })
    const list = (name: string) =>
      (res.headers.get(name) ?? '').split(',').map((v) => v.trim())

    expect(res.status).toBe(204)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(list('Access-Control-Allow-Methods')).toContain('POST')
    expect(list('Access-Control-Allow-Headers')).toEqual(
      expect.arrayContaining(['Authorization', 'Content-Type']),
    )
  })
})

describe('resolveMaxImageBytes', () => {
  // 不正な値でも既定へ倒れる（#77）。env の設定ミスで画像クリップ全体が
  // 壊れるより、既定の 10 MiB で動き続けるほうがよい、という判断の固定。
  it('未設定なら既定値', () => {
    expect(resolveMaxImageBytes(undefined)).toBe(DEFAULT_MAX_IMAGE_BYTES)
  })

  it('数値として解釈できない値なら既定値', () => {
    expect(resolveMaxImageBytes('abc')).toBe(DEFAULT_MAX_IMAGE_BYTES)
    expect(resolveMaxImageBytes('')).toBe(DEFAULT_MAX_IMAGE_BYTES)
  })

  it('0 以下なら既定値（全画像を拒否する設定にしない）', () => {
    expect(resolveMaxImageBytes('0')).toBe(DEFAULT_MAX_IMAGE_BYTES)
    expect(resolveMaxImageBytes('-1')).toBe(DEFAULT_MAX_IMAGE_BYTES)
  })

  it('正の数はそのまま使う', () => {
    expect(resolveMaxImageBytes('1024')).toBe(1024)
  })

  it('不正な値が設定されているときは console.warn で可視化する（#210）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolveMaxImageBytes('abc')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('MAX_IMAGE_BYTES')
    warn.mockRestore()
  })

  it('未設定/空文字なら console.warn を出さない（通常運用のログを汚さない）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolveMaxImageBytes(undefined)
    resolveMaxImageBytes('')
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('resolveMaxTextClipBytes', () => {
  // resolveMaxImageBytes (#77) と同じフォールバック方針 (#176)。
  it('未設定なら既定値', () => {
    expect(resolveMaxTextClipBytes(undefined)).toBe(DEFAULT_MAX_TEXT_CLIP_BYTES)
  })

  it('数値として解釈できない値なら既定値', () => {
    expect(resolveMaxTextClipBytes('abc')).toBe(DEFAULT_MAX_TEXT_CLIP_BYTES)
    expect(resolveMaxTextClipBytes('')).toBe(DEFAULT_MAX_TEXT_CLIP_BYTES)
  })

  it('0 以下なら既定値（全クリップを拒否する設定にしない）', () => {
    expect(resolveMaxTextClipBytes('0')).toBe(DEFAULT_MAX_TEXT_CLIP_BYTES)
    expect(resolveMaxTextClipBytes('-1')).toBe(DEFAULT_MAX_TEXT_CLIP_BYTES)
  })

  it('正の数はそのまま使う', () => {
    expect(resolveMaxTextClipBytes('1024')).toBe(1024)
  })

  it('不正な値が設定されているときは console.warn で可視化する（#210）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolveMaxTextClipBytes('abc')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('MAX_TEXT_CLIP_BYTES')
    warn.mockRestore()
  })

  it('未設定/空文字なら console.warn を出さない（通常運用のログを汚さない）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    resolveMaxTextClipBytes(undefined)
    resolveMaxTextClipBytes('')
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('POST /clip - image clip', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  // 実バイト検証(#105)が通るよう、PNG シグネチャ(8バイト)をそのまま含める。
  // seed はハッシュを変えて画像ごとに一意にするための付加分。
  const pngBytes = (seed: number) =>
    new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      seed,
      seed + 1,
      seed + 2,
    ])

  const postImage = (
    fields: Record<string, string> = {},
    filename = 'shot.png',
    bytes: Uint8Array<ArrayBufferLike> = pngBytes(1),
  ) => {
    const form = new FormData()
    form.set('image', new File([bytes], filename, { type: 'image/png' }))
    for (const [k, v] of Object.entries(fields)) form.set(k, v)
    return SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
      body: form,
    })
  }

  /// MAX_IMAGE_BYTES を超える画像を 413 で拒否すること（#77）。
  ///
  /// README が API レスポンスとして明記している分岐だが、テストが無かった。
  /// テスト env の MAX_IMAGE_BYTES は 10 MiB なので、10 MiB のダミーを送るより
  /// **env を一時的に小さくして**境界を跨がせる（巨大なバッファを作らない）。
  it('MAX_IMAGE_BYTES を超える画像を 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_IMAGE_BYTES?: string }
    const original = testEnv.MAX_IMAGE_BYTES
    testEnv.MAX_IMAGE_BYTES = '4'
    try {
      // 11 バイト > 4 バイト。
      const res = await postImage({}, 'too-large-1.png', pngBytes(20))

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('too large')
    } finally {
      testEnv.MAX_IMAGE_BYTES = original
    }
  })

  /// 画像クリップの title/note/tags は #176/#178 のどちらの対象にもならず、
  /// サイズ検証自体が存在しなかった（#180）。text-clip / URL クリップと同じ
  /// MAX_TEXT_CLIP_BYTES を適用して 413 で拒否する。
  it('MAX_TEXT_CLIP_BYTES を超える title/note/tags を画像クリップで 413 で拒否する', async () => {
    const testEnv = env as typeof env & { MAX_TEXT_CLIP_BYTES?: string }
    const original = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const titleRes = await postImage(
        { title: 'too long title' },
        'title-too-large.png',
      )
      expect(titleRes.status).toBe(413)
      const titleJson = (await titleRes.json()) as {
        ok: boolean
        error: string
      }
      expect(titleJson.ok).toBe(false)
      expect(titleJson.error).toContain('too large')

      const noteRes = await postImage(
        { note: 'too long note' },
        'note-too-large.png',
      )
      expect(noteRes.status).toBe(413)

      const tagsRes = await postImage(
        { tags: 'too,long,tags' },
        'tags-too-large.png',
      )
      expect(tagsRes.status).toBe(413)
    } finally {
      testEnv.MAX_TEXT_CLIP_BYTES = original
    }
  })

  /// multipart の文字列パートに不正な UTF-8 があると U+FFFD に置換されて保存成功に
  /// なっていた（#331）。生バイトの multipart を組み立てて 400 で拒否する。
  describe('文字列パートの UTF-8 検証（#331）', () => {
    const enc = new TextEncoder()
    const postRaw = (
      titleBytes: number[],
      titleHeaders = 'Content-Disposition: form-data; name="title"',
      contentType = 'multipart/form-data; boundary=local',
    ) => {
      const parts: Uint8Array[] = [
        enc.encode(
          '--local\r\nContent-Disposition: form-data; name="image"; filename="sample.png"\r\nContent-Type: image/png\r\n\r\n',
        ),
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]),
        enc.encode(`\r\n--local\r\n${titleHeaders}\r\n\r\n`),
        new Uint8Array(titleBytes),
        enc.encode('\r\n--local--\r\n'),
      ]
      const total = parts.reduce((n, p) => n + p.length, 0)
      const body = new Uint8Array(total)
      let off = 0
      for (const p of parts) {
        body.set(p, off)
        off += p.length
      }
      return SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.SHARED_SECRET}`,
          'Content-Type': contentType,
        },
        body,
      })
    }

    it('他パラメータの引用符内の boundary= を実境界と誤認せず 400 で拒否する (#432)', async () => {
      const res = await postRaw(
        [...enc.encode('before'), 0xff],
        'Content-Disposition: form-data; name="title"',
        'multipart/form-data; extra="; boundary=fake"; boundary=local',
      )
      expect(res.status).toBe(400)
    })

    it('引用符付きの実 boundary も解釈して検証する (#432)', async () => {
      const res = await postRaw(
        [...enc.encode('before'), 0xff],
        'Content-Disposition: form-data; name="title"',
        'multipart/form-data; boundary="local"',
      )
      expect(res.status).toBe(400)
    })

    it('title に不正な UTF-8 (0xFF) があれば 400 で拒否する', async () => {
      const res = await postRaw([
        ...enc.encode('before'),
        0xff,
        ...enc.encode('after'),
      ])
      expect(res.status).toBe(400)
    })

    it('追加ヘッダーの filename= では検証を迂回できない (#333)', async () => {
      const res = await postRaw(
        [...enc.encode('before'), 0xff],
        'Content-Disposition: form-data; name="title"\r\nX-Info: filename=fake',
      )
      expect(res.status).toBe(400)
    })

    it('引用符内の filename= でも検証を迂回できない (#333)', async () => {
      const res = await postRaw(
        [...enc.encode('before'), 0xff],
        'Content-Disposition: form-data; name="title"; x="; filename=fake"',
      )
      expect(res.status).toBe(400)
    })

    it('filename* のみの title パートでも不正バイトを拒否する (#407)', async () => {
      const res = await postRaw(
        [...enc.encode('before'), 0xff],
        'Content-Disposition: form-data; name="title"; filename*=utf-8\'\'ignored.txt',
      )
      expect(res.status).toBe(400)
    })

    it('title 本文中の偽の終端行 (--local--not-a-boundary) 以降の不正バイトも拒否する (#335)', async () => {
      const res = await postRaw([
        ...enc.encode('hello\r\n--local--not-a-boundary\r\n'),
        0xff,
      ])
      expect(res.status).toBe(400)
    })

    it('title 本文中の偽の区切り行 (--localX) 以降の不正バイトも拒否する (#335)', async () => {
      const res = await postRaw([...enc.encode('hello\r\n--localX\r\n'), 0xff])
      expect(res.status).toBe(400)
    })

    it('正常な日本語と正当な U+FFFD の title は受理する', async () => {
      const res = await postRaw([...enc.encode('日本語�ok')])
      expect(res.status).toBe(200)
    })

    /// 画像パートの filename ヘッダーの不正バイトも拒否する (#377)。
    const postFilename = (filenameBytes: number[]) => {
      const body = new Uint8Array([
        ...enc.encode(
          '--local\r\nContent-Disposition: form-data; name="image"; filename="',
        ),
        ...filenameBytes,
        ...enc.encode('"\r\nContent-Type: image/png\r\n\r\n'),
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...enc.encode('\r\n--local--\r\n'),
      ])
      return SELF.fetch('http://example.com/clip?refresh=1', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.SHARED_SECRET}`,
          'Content-Type': 'multipart/form-data; boundary=local',
        },
        body,
      })
    }

    it('filename に不正な UTF-8 (0xFF) があれば 400 で拒否する (#377)', async () => {
      const res = await postFilename([
        ...enc.encode('secret-'),
        0xff,
        ...enc.encode('.png'),
      ])
      expect(res.status).toBe(400)
    })

    it('正常な日本語と正当な U+FFFD の filename は受理する (#377)', async () => {
      expect((await postFilename([...enc.encode('日本語.png')])).status).toBe(
        200,
      )
      expect((await postFilename([...enc.encode('a�b.png')])).status).toBe(200)
    })

    /// 文字列パート (filename なし) のヘッダー (フィールド名) の不正バイトも拒否する (#403)。
    const postFieldName = (nameBytes: number[]) => {
      const body = new Uint8Array([
        ...enc.encode('--local\r\nContent-Disposition: form-data; name="'),
        ...nameBytes,
        ...enc.encode(
          '"\r\n\r\nImportant title\r\n--local\r\nContent-Disposition: form-data; name="image"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n',
        ),
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...enc.encode('\r\n--local--\r\n'),
      ])
      return SELF.fetch('http://example.com/clip?refresh=1', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.SHARED_SECRET}`,
          'Content-Type': 'multipart/form-data; boundary=local',
        },
        body,
      })
    }

    it('文字列パートのフィールド名に不正な UTF-8 (0xFF) があれば 400 で拒否する (#403)', async () => {
      const res = await postFieldName([
        ...enc.encode('tit'),
        0xff,
        ...enc.encode('le'),
      ])
      expect(res.status).toBe(400)
    })

    it('正常な title と日本語・正当な U+FFFD のフィールド名は受理する (#403)', async () => {
      expect((await postFieldName([...enc.encode('title')])).status).toBe(200)
      expect((await postFieldName([...enc.encode('日本語')])).status).toBe(200)
      expect((await postFieldName([...enc.encode('a�b')])).status).toBe(200)
    })
  })

  /// 申告 MIME/拡張子が image/png でも、実バイト列が SVG(や他の任意バイト列)なら
  /// 415 で拒否すること（#105）。ADR 0011 の SVG 除外方針を MIME 偽装で回避できない
  /// ようにする実バイト検証(matchesImageMagicBytes)の統合テスト。
  it('申告 MIME が image/png でも実バイトが SVG なら 415 で拒否する', async () => {
    const svgBytes = new TextEncoder().encode('<svg></svg>')
    const res = await postImage({}, 'disguised.png', svgBytes)

    expect(res.status).toBe(415)
    const json = (await res.json()) as { ok: boolean; error: string }
    expect(json.ok).toBe(false)
    expect(json.error).toContain('unsupported')
  })

  /// urls.json が壊れていて writeUrlIndexCAS が書き込みをスキップしたとき、
  /// image clip でも webhook へ通知すること（#101）。URL clip と同じ index
  /// (`Inbox/.index/urls.json`) を共有しているため、破損の影響は両経路に及ぶ。
  it('notifies the webhook when the url index is corrupted and the write is skipped', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL

    // 他のテストが同じ本番 index key (Inbox/.index/urls.json) を共有しているため、
    // 壊す前の内容を退避して必ず復元する。復元しないと後続テストの重複検知が壊れる。
    const indexKey = 'Inbox/.index/urls.json'
    const previous = await env.VAULT.get(indexKey)
    const previousBody = previous ? await previous.text() : null
    await env.VAULT.put(indexKey, '{ this is not valid json')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const u = input.toString()
      if (u.startsWith('https://webhook.test/')) {
        notified.push(String((init as RequestInit | undefined)?.body ?? ''))
        return new Response('ok', { status: 200 })
      }
      return new Response('upstream error', { status: 500 })
    })

    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await postImage(
        {},
        'index-corrupt-notify-1.png',
        pngBytes(30),
      )
      expect(res.status).toBe(200)
      expect(
        notified.some((b) =>
          b.includes('重複検知インデックスの更新をスキップ'),
        ),
        `index 破損の通知が飛んでいない: ${JSON.stringify(notified)}`,
      ).toBe(true)

      const stored = await env.VAULT.get(indexKey)
      expect(await stored?.text()).toBe('{ this is not valid json')
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      warnSpy.mockRestore()
      if (previousBody === null) {
        await env.VAULT.delete(indexKey)
      } else {
        await env.VAULT.put(indexKey, previousBody)
      }
    }
  })

  it('上限ちょうどのサイズは受け入れる（境界は > で判定）', async () => {
    const testEnv = env as typeof env & { MAX_IMAGE_BYTES?: string }
    const original = testEnv.MAX_IMAGE_BYTES
    // pngBytes は 11 バイト。ちょうど 11 なら通る。
    testEnv.MAX_IMAGE_BYTES = '11'
    try {
      const res = await postImage({}, 'exactly-max-1.png', pngBytes(21))
      expect(res.status).toBe(200)
    } finally {
      testEnv.MAX_IMAGE_BYTES = original
    }
  })

  /// 宣言された Content-Length が (MAX_IMAGE_BYTES + テキストフィールド上限 ×3 +
  /// マージン) を明らかに超える場合、multipart 全体のパース前に 413 を返すこと
  /// (#215)。MAX_IMAGE_BYTES/MAX_TEXT_CLIP_BYTES を小さく縮めて閾値を下げ、
  /// 実際に閾値を超えるサイズの (正しい形式の) 画像を送って確認する。
  it('宣言サイズが上限を超える場合、multipart パース前に 413 を返す', async () => {
    const testEnv = env as typeof env & {
      MAX_IMAGE_BYTES?: string
      MAX_TEXT_CLIP_BYTES?: string
    }
    const originalImage = testEnv.MAX_IMAGE_BYTES
    const originalText = testEnv.MAX_TEXT_CLIP_BYTES
    // precheck の閾値は 4 + 3*4 + 8192 = 8208 バイト。20000 バイトの画像を
    // 乗せた multipart 本体は Content-Length がこれを大きく超える。
    testEnv.MAX_IMAGE_BYTES = '4'
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const bigBytes = new Uint8Array(20000)
      bigBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const res = await postImage({}, 'precheck-too-large.png', bigBytes)

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('too large')
    } finally {
      testEnv.MAX_IMAGE_BYTES = originalImage
      testEnv.MAX_TEXT_CLIP_BYTES = originalText
    }
  })

  /// Content-Length が無い (チャンク転送) multipart でも、読み取り中の累積
  /// バイト数で総本文サイズを制限すること。保存されない巨大な未使用フィールドを
  /// 含めても 413 になる (#239)。
  it('Content-Length が無い multipart でも総本文サイズ上限で 413 を返す', async () => {
    const testEnv = env as typeof env & {
      MAX_IMAGE_BYTES?: string
      MAX_TEXT_CLIP_BYTES?: string
    }
    const originalImage = testEnv.MAX_IMAGE_BYTES
    const originalText = testEnv.MAX_TEXT_CLIP_BYTES
    testEnv.MAX_IMAGE_BYTES = '8'
    testEnv.MAX_TEXT_CLIP_BYTES = '4'
    try {
      const form = new FormData()
      form.set(
        'image',
        new File([pngBytes(1)], 'nolen.png', { type: 'image/png' }),
      )
      form.set('ignored', 'x'.repeat(20000))
      const encoded = new Request('http://example.com/clip', {
        method: 'POST',
        body: form,
      })
      const contentType = encoded.headers.get('content-type') ?? ''
      const raw = new Uint8Array(await encoded.arrayBuffer())
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < raw.length; i += 1024) {
            controller.enqueue(raw.slice(i, i + 1024))
          }
          controller.close()
        },
      })
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.SHARED_SECRET}`,
          'Content-Type': contentType,
        },
        body: stream,
        duplex: 'half',
      } as RequestInit)

      expect(res.status).toBe(413)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.error).toContain('request body too large')
    } finally {
      testEnv.MAX_IMAGE_BYTES = originalImage
      testEnv.MAX_TEXT_CLIP_BYTES = originalText
    }
  })

  it('saves an image under Attachments/ without an embed note by default', async () => {
    const res = await postImage({}, 'unique-shot-1.png', pngBytes(10))
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      path: string
      embedded: boolean
      bytes: number
    }
    expect(json.ok).toBe(true)
    expect(json.path).toMatch(/Attachments\/.*\.png$/)
    expect(json.embedded).toBe(false)

    const stored = await env.VAULT.get(json.path)
    expect(stored).not.toBeNull()
    expect(stored?.httpMetadata?.contentType).toBe('image/png')
  })

  /// 申告 MIME が未知/空でも、拡張子判定(extForMime)+実バイト検証を通った以上は
  /// 正規 MIME で保存すること（#166）。修正前は file.type をそのまま使っていたため
  /// application/octet-stream や空文字列が R2 metadata に残っていた。
  it('未知/空の申告 MIME でも正規化した MIME で保存する（#166）', async () => {
    const postWithType = (
      filename: string,
      bytes: Uint8Array,
      type: string,
    ) => {
      const form = new FormData()
      form.set('image', new File([bytes], filename, { type }))
      return SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
        body: form,
      })
    }

    const pngRes = await postWithType(
      'octet-stream-1.png',
      pngBytes(40),
      'application/octet-stream',
    )
    expect(pngRes.status).toBe(200)
    const pngJson = (await pngRes.json()) as { path: string }
    const pngStored = await env.VAULT.get(pngJson.path)
    expect(pngStored?.httpMetadata?.contentType).toBe('image/png')

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
    const jpegRes = await postWithType('empty-type-1.jpeg', jpegBytes, '')
    expect(jpegRes.status).toBe(200)
    const jpegJson = (await jpegRes.json()) as { path: string }
    const jpegStored = await env.VAULT.get(jpegJson.path)
    expect(jpegStored?.httpMetadata?.contentType).toBe('image/jpeg')
  })

  it('generates an embed note under Inbox/ when embed=1 is set', async () => {
    const res = await postImage(
      { embed: '1', title: 'My Screenshot' },
      'unique-shot-2.png',
      pngBytes(20),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      ok: boolean
      embedded: boolean
      notePath?: string
    }
    expect(json.ok).toBe(true)
    expect(json.embedded).toBe(true)
    expect(json.notePath).toMatch(/Inbox\/.*\.md$/)

    const stored = await env.VAULT.get(json.notePath as string)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source: image-clip')
    expect(content).toContain('![[Attachments/')
    expect(content).toContain('My Screenshot')
  })

  it('空白だけの title は source_title と見出しを省いて埋め込みノートを作る (#547)', async () => {
    const res = await postImage(
      { embed: '1', title: ' \t ' },
      'blank-title-547.png',
      pngBytes(147),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { embedded: boolean; notePath: string }
    expect(json.embedded).toBe(true)

    const stored = await env.VAULT.get(json.notePath)
    // biome-ignore lint/style/noNonNullAssertion: embedded:true なのでノートは存在する
    const content = await stored!.text()
    expect(content).not.toContain('source_title')
    expect(content).not.toMatch(/^# /m)
    expect(content).toContain('![[Attachments/')
  })

  it('title は前後の空白を除いてノート名と source_title に使う。新規・重複の両経路 (#843)', async () => {
    for (const duplicate of [false, true]) {
      const res = await postImage(
        { title: '  レシート 12月  ' },
        'image.png',
        pngBytes(184),
      )
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        duplicate?: boolean
        path: string
        notePath: string
      }
      expect(json.duplicate ?? false).toBe(duplicate)
      expect(json.notePath).toMatch(
        /Inbox\/\d{4}-\d{2}-\d{2}_\d{6}_レシート 12月_[0-9a-f]{8}\.md$/,
      )
      expect(json.path).toMatch(/_image_[0-9a-f]{8}\.png$/)

      const stored = await env.VAULT.get(json.notePath)
      // biome-ignore lint/style/noNonNullAssertion: notePath が返るのでノートは存在する
      const content = await stored!.text()
      expect(content).toContain('source_title: "レシート 12月"\n')
    }
  })

  it('空白だけの title では画像のファイル名をノート名に使う (#843)', async () => {
    const res = await postImage(
      { embed: '1', title: ' 　 ' },
      'receipt-843.png',
      pngBytes(185),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { notePath: string }
    expect(json.notePath).toMatch(/_receipt-843_[0-9a-f]{8}\.md$/)
  })

  it('ATTACHMENTS_FOLDER に Wiki リンク特殊文字があり埋め込み指定なら画像 PUT 前に 400 (#426)', async () => {
    const testEnv = env as typeof env & { ATTACHMENTS_FOLDER?: string }
    const original = testEnv.ATTACHMENTS_FOLDER
    testEnv.ATTACHMENTS_FOLDER = 'Screens#shots'
    const putSpy = vi.spyOn(env.VAULT, 'put')
    try {
      const res = await postImage(
        { embed: '1' },
        'wikilink-special-426.png',
        pngBytes(77),
      )
      expect(res.status).toBe(400)
      const json = (await res.json()) as { ok: boolean; error: string }
      expect(json.ok).toBe(false)
      expect(json.error).toContain('wiki links')
      expect(putSpy).not.toHaveBeenCalled()

      // 埋め込みなしなら従来どおり保存できる (リンクを作らないため)
      const plain = await postImage(
        {},
        'wikilink-special-426b.png',
        pngBytes(78),
      )
      expect(plain.status).toBe(200)
    } finally {
      testEnv.ATTACHMENTS_FOLDER = original
      putSpy.mockRestore()
    }
  })

  it('重複画像の埋め込みは現在の ATTACHMENTS_FOLDER ではなく既存パスで検証する (#494)', async () => {
    const first = await postImage({}, 'dup-494.png', pngBytes(94))
    expect(first.status).toBe(200)
    const firstJson = (await first.json()) as { path: string }

    const testEnv = env as typeof env & { ATTACHMENTS_FOLDER?: string }
    const original = testEnv.ATTACHMENTS_FOLDER
    testEnv.ATTACHMENTS_FOLDER = 'Screens#shots'
    try {
      const res = await postImage({ embed: '1' }, 'dup-494.png', pngBytes(94))
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        duplicate: boolean
        embedded: boolean
        path: string
      }
      expect(json.duplicate).toBe(true)
      expect(json.embedded).toBe(true)
      expect(json.path).toBe(firstJson.path)
    } finally {
      testEnv.ATTACHMENTS_FOLDER = original
    }
  })

  it('image パートが複数ある multipart は何も保存せず 400 を返す (#665)', async () => {
    const putSpy = vi.spyOn(env.VAULT, 'put')
    const form = new FormData()
    for (const [name, seed] of [
      ['first-665.png', 65],
      ['second-665.png', 66],
    ] as const) {
      form.append(
        'image',
        new File([pngBytes(seed)], name, { type: 'image/png' }),
      )
    }
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
      body: form,
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      ok: false,
      error: 'only one image file is allowed',
    })
    expect(putSpy).not.toHaveBeenCalled()
    putSpy.mockRestore()
  })

  it.each(['embed', 'title', 'note', 'tags'])(
    '%s パートが複数ある multipart は何も保存せず 400 を返す (#670)',
    async (name) => {
      const putSpy = vi.spyOn(env.VAULT, 'put')
      const form = new FormData()
      form.append(
        'image',
        new File([pngBytes(67)], 'dup-670.png', { type: 'image/png' }),
      )
      form.append(name, '1')
      form.append(name, '2')
      const res = await SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
        body: form,
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        ok: false,
        error: `only one ${name} field is allowed`,
      })
      expect(putSpy).not.toHaveBeenCalled()
      putSpy.mockRestore()
    },
  )

  it('tags の要素数が上限を超える multipart は画像 PUT 前に 413 を返す (#274)', async () => {
    const putSpy = vi.spyOn(env.VAULT, 'put')
    const tooMany = Array.from(
      { length: MAX_TAGS_COUNT + 1 },
      (_, i) => `tag${i}`,
    ).join(',')
    const res = await postImage(
      { tags: tooMany },
      'tags-too-many-274.png',
      pngBytes(61),
    )
    expect(res.status).toBe(413)
    const json = (await res.json()) as { error: string }
    expect(json.error).toContain('too many tags')
    expect(putSpy).not.toHaveBeenCalled()

    const commas = `${'a,'.repeat(50000)}a`
    const res2 = await postImage(
      { tags: commas },
      'tags-many-commas-274.png',
      pngBytes(62),
    )
    expect(res2.status).toBe(413)
    putSpy.mockRestore()
  })

  it('tags の要素数が上限ちょうどの multipart は保存できる (#274)', async () => {
    const atLimit = Array.from(
      { length: MAX_TAGS_COUNT },
      (_, i) => `tag${i}`,
    ).join(',')
    const res = await postImage(
      { tags: atLimit },
      'tags-at-limit-274.png',
      pngBytes(63),
    )
    expect(res.status).toBe(200)
  })

  it.each([
    ['半角カンマ', '読書,技術', 64],
    ['読点', '読書、技術', 65],
    ['全角カンマ', '読書，技術', 66],
  ])('画像クリップの tags は%sで区切る (#730)', async (_, tags, seed) => {
    const res = await postImage(
      { tags },
      `tags-delimiter-730-${seed}.png`,
      pngBytes(seed),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { tags: string[] }
    expect(json.tags).toEqual(['clipped', '読書', '技術'])
  })

  it('混在した区切り文字もすべて要素数上限に数える (#730)', async () => {
    const putSpy = vi.spyOn(env.VAULT, 'put')
    const delimiters = [',', '、', '，']
    const tooMany = Array.from(
      { length: MAX_TAGS_COUNT + 1 },
      (_, i) => `tag${i}${delimiters[i % 3]}`,
    )
      .join('')
      .slice(0, -1)
    const res = await postImage(
      { tags: tooMany },
      'tags-mixed-delimiters-730.png',
      pngBytes(67),
    )
    expect(res.status).toBe(413)
    const json = (await res.json()) as { error: string }
    expect(json.error).toBe('too many tags')
    expect(putSpy).not.toHaveBeenCalled()
    putSpy.mockRestore()
  })

  it('embed note の PUT だけ失敗しても保存済み画像の path を 200 で返す (#255)', async () => {
    const originalPut = env.VAULT.put.bind(env.VAULT)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(env.VAULT, 'put').mockImplementation(((
      key: string,
      value: unknown,
      options?: { customMetadata?: Record<string, string> },
    ) => {
      if (options?.customMetadata?.kind === 'image-note') {
        throw new Error('simulated note PUT failure')
      }
      // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
      return (originalPut as any)(key, value, options)
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only put is exercised
    }) as any)
    try {
      const res = await postImage(
        { embed: '1' },
        'note-put-fail-255.png',
        pngBytes(55),
      )
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        ok: boolean
        path: string
        embedded: boolean
        noteFailed?: boolean
        notePath?: string
      }
      expect(json.ok).toBe(true)
      expect(json.embedded).toBe(false)
      expect(json.noteFailed).toBe(true)
      expect(json.notePath).toBeUndefined()
      expect(await env.VAULT.head(json.path)).not.toBeNull()
      expect(warnSpy).toHaveBeenCalled()
      const warned = JSON.stringify(warnSpy.mock.calls)
      expect(warned).not.toContain('note-put-fail-255')
      expect(warned).not.toContain(json.path)
      const events = logSpy.mock.calls
        .map((args) => args[0])
        .filter(
          (a): a is Record<string, unknown> =>
            typeof a === 'object' && a !== null && 'event' in a,
        )
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'image',
        outcome: 'saved',
        noteFailed: true,
      })
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('embed note 失敗時に任意の Error.name を警告ログへ出さない: 新規・重複 (#373)', async () => {
    const marker = 'private/path?token=EXAMPLE373'
    const bytes = pngBytes(73)
    const originalPut = env.VAULT.put.bind(env.VAULT)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(env.VAULT, 'put').mockImplementation(((
      key: string,
      value: unknown,
      options?: { customMetadata?: Record<string, string> },
    ) => {
      if (options?.customMetadata?.kind === 'image-note') {
        const err = new Error('simulated note PUT failure')
        err.name = marker
        throw err
      }
      // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
      return (originalPut as any)(key, value, options)
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only put is exercised
    }) as any)
    try {
      const first = await postImage({ embed: '1' }, 'name-leak-373.png', bytes)
      expect(first.status).toBe(200)
      expect(
        ((await first.json()) as { noteFailed?: boolean }).noteFailed,
      ).toBe(true)
      const dup = await postImage({ embed: '1' }, 'name-leak-373.png', bytes)
      expect(dup.status).toBe(200)
      const dupJson = (await dup.json()) as {
        duplicate: boolean
        noteFailed?: boolean
      }
      expect(dupJson.duplicate).toBe(true)
      expect(dupJson.noteFailed).toBe(true)
      expect(warnSpy).toHaveBeenCalledTimes(2)
      const warned = JSON.stringify(warnSpy.mock.calls)
      expect(warned).not.toContain(marker)
      expect(warned).not.toContain('private/path')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('重複画像の再送で embed note の PUT が失敗しても既存画像の path を 200 で返す (#257)', async () => {
    const bytes = pngBytes(57)
    const first = await postImage({}, 'dup-note-put-fail-257.png', bytes)
    const firstJson = (await first.json()) as { path: string }

    const originalPut = env.VAULT.put.bind(env.VAULT)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(env.VAULT, 'put').mockImplementation(((
      key: string,
      value: unknown,
      options?: { customMetadata?: Record<string, string> },
    ) => {
      if (options?.customMetadata?.kind === 'image-note') {
        throw new Error('simulated note PUT failure')
      }
      // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
      return (originalPut as any)(key, value, options)
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only put is exercised
    }) as any)
    try {
      const res = await postImage(
        { embed: '1' },
        'dup-note-put-fail-257.png',
        bytes,
      )
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        duplicate: boolean
        path: string
        embedded: boolean
        noteFailed?: boolean
        notePath?: string
      }
      expect(json.duplicate).toBe(true)
      expect(json.path).toBe(firstJson.path)
      expect(json.embedded).toBe(false)
      expect(json.noteFailed).toBe(true)
      expect(json.notePath).toBeUndefined()
      expect(warnSpy).toHaveBeenCalled()
      const warned = JSON.stringify(warnSpy.mock.calls)
      expect(warned).not.toContain('dup-note-put-fail-257')
      expect(warned).not.toContain(json.path)
      const events = logSpy.mock.calls
        .map((args) => args[0])
        .filter(
          (a): a is Record<string, unknown> =>
            typeof a === 'object' && a !== null && 'event' in a,
        )
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'image',
        outcome: 'duplicate',
        noteFailed: true,
      })
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('index と embed note の PUT が両方失敗しても画像の path と両フラグを返す (#803)', async () => {
    const originalPut = env.VAULT.put.bind(env.VAULT)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(env.VAULT, 'put').mockImplementation(((
      key: string,
      value: unknown,
      options?: { customMetadata?: Record<string, string> },
    ) => {
      if (
        key === 'Inbox/.index/urls.json' ||
        options?.customMetadata?.kind === 'image-note'
      ) {
        throw new Error('simulated PUT failure')
      }
      // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
      return (originalPut as any)(key, value, options)
      // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only put is exercised
    }) as any)
    try {
      const res = await postImage(
        { embed: '1' },
        'index-and-note-put-fail-803.png',
        pngBytes(203),
      )
      expect(res.status).toBe(200)
      const json = (await res.json()) as { path: string; notePath?: string }
      expect(json).toMatchObject({
        ok: true,
        embedded: false,
        noteFailed: true,
        indexFailed: true,
        indexFailReason: 'storage-error',
      })
      expect(json.notePath).toBeUndefined()
      expect(await env.VAULT.head(json.path)).not.toBeNull()
      const events = logSpy.mock.calls
        .map((args) => args[0])
        .filter(
          (a): a is Record<string, unknown> =>
            typeof a === 'object' && a !== null && 'event' in a,
        )
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'image',
        outcome: 'saved',
        noteFailed: true,
        indexFailed: true,
        indexFailReason: 'storage-error',
      })
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('embed note を作る画像クリップは保存後の tags を応答に含める (#240)', async () => {
    const res = await postImage(
      { tags: 'a,b,c,d,e,f,g,h,i' },
      'unique-shot-tags-240.png',
      pngBytes(21),
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      notePath: string
      tags: string[]
    }
    expect(json.tags).toEqual(['clipped', 'a', 'b', 'c', 'd', 'e', 'f', 'g'])

    const stored = await env.VAULT.get(json.notePath)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    for (const tag of json.tags) expect(content).toContain(`- "${tag}"`)
    expect(content).not.toContain('- "h"')
  })

  it('embed note を作らない画像クリップの応答には tags を含めない (#240)', async () => {
    const res = await postImage({}, 'unique-shot-no-tags-240.png', pngBytes(22))
    const json = (await res.json()) as { tags?: string[] }
    expect(json.tags).toBeUndefined()
  })

  it('title/note/tags が File で送られたら警告してフィールド名だけ報告し、画像は保存する (#252)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const form = new FormData()
    form.set(
      'image',
      new File([pngBytes(150)], 'file-fields-252.png', { type: 'image/png' }),
    )
    form.set('title', new File(['SECRET-TITLE'], 't.txt'))
    form.set('note', new File(['SECRET-NOTE'], 'n.txt'))
    form.set('tags', new File(['SECRET-TAG'], 'g.txt'))
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
      body: form,
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { ok: boolean; embedded: boolean }
    expect(json.ok).toBe(true)
    expect(json.embedded).toBe(false)
    const messages = warn.mock.calls.map((c) => String(c[0]))
    expect(messages).toContain(
      'clip: title, note, tags に不正な値が含まれていたため無視しました',
    )
    expect(messages.join('\n')).not.toContain('SECRET')
  })

  it('文字列の title/note/tags では警告しない (#252)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await postImage(
      { title: 't', note: 'n', tags: 'a,b' },
      'string-fields-252.png',
      pngBytes(160),
    )
    expect(res.status).toBe(200)
    expect(warn).not.toHaveBeenCalled()
  })

  it('使わない url/selection/markdown/text は保存せず、フィールド名だけを警告・通知する (#759)', async () => {
    const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
    const original = testEnv.NOTIFY_WEBHOOK_URL
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const notified: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      notified.push(String((init as RequestInit | undefined)?.body ?? ''))
      return new Response('ok', { status: 200 })
    })
    testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
    try {
      const res = await postImage(
        {
          url: 'https://example.com/SECRET-URL',
          selection: 'SECRET-SELECTION',
          markdown: 'SECRET-MARKDOWN',
          text: 'SECRET-TEXT',
        },
        'unused-fields-759.png',
        pngBytes(190),
      )
      expect(res.status).toBe(200)
      const json = (await res.json()) as { ok: boolean; embedded: boolean }
      expect(json.ok).toBe(true)
      expect(json.embedded).toBe(false)
      const message =
        'url, selection, markdown, text はこのクリップ種別では使わないため保存しませんでした'
      const warned = warn.mock.calls.map((c) => String(c[0]))
      expect(warned).toContain(`clip: ${message}`)
      expect(notified.some((b) => b.includes(message))).toBe(true)
      expect(warned.join('\n') + notified.join('\n')).not.toContain('SECRET')
    } finally {
      testEnv.NOTIFY_WEBHOOK_URL = original
      vi.restoreAllMocks()
    }
  })

  it.each([
    { embed: 'true', warns: true },
    { embed: 'on', warns: true },
    { embed: ' 1', warns: true },
    { embed: '1', warns: false },
    { embed: '0', warns: false },
    { embed: '', warns: false },
  ])(
    'embed="$embed" の画像クリップは 1/0/空以外のときだけ警告・通知する (#700)',
    async ({ embed, warns }) => {
      const testEnv = env as typeof env & { NOTIFY_WEBHOOK_URL?: string }
      const original = testEnv.NOTIFY_WEBHOOK_URL
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const notified: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (input.toString().startsWith('https://webhook.test/')) {
          notified.push(String((init as RequestInit | undefined)?.body ?? ''))
          return new Response('ok', { status: 200 })
        }
        return new Response('upstream error', { status: 500 })
      })
      testEnv.NOTIFY_WEBHOOK_URL = 'https://webhook.test/notify'
      try {
        const res = await postImage(
          { embed },
          `embed-value-700-${warns}-${embed.trim() || 'empty'}.png`,
          pngBytes(170 + ['true', 'on', ' 1', '1', '0', ''].indexOf(embed)),
        )
        expect(res.status).toBe(200)
        const json = (await res.json()) as { embedded: boolean }
        expect(json.embedded).toBe(embed === '1')
        const message = 'embed に不正な値が含まれていたため無視しました'
        const warned = warn.mock.calls.map((c) => String(c[0]))
        expect(warned.includes(`clip: ${message}`)).toBe(warns)
        expect(notified.some((b) => b.includes(message))).toBe(warns)
      } finally {
        testEnv.NOTIFY_WEBHOOK_URL = original
        vi.restoreAllMocks()
      }
    },
  )

  it('returns 415 for unsupported image types', async () => {
    const form = new FormData()
    form.set(
      'image',
      new File([new Uint8Array([1, 2, 3])], 'doc.pdf', {
        type: 'application/pdf',
      }),
    )
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
      body: form,
    })
    expect(res.status).toBe(415)
  })

  it('returns 400 when no image field is present', async () => {
    const form = new FormData()
    form.set('title', 'no image here')
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
      body: form,
    })
    expect(res.status).toBe(400)
  })

  it('returns duplicate:true when the same image bytes are posted twice', async () => {
    const bytes = pngBytes(99)
    const res1 = await postImage({}, 'dup-shot-1.png', bytes)
    expect(res1.status).toBe(200)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)

    // Different filename, same bytes → same content hash.
    const res2 = await postImage({}, 'dup-shot-2.png', bytes)
    expect(res2.status).toBe(200)
    const json2 = (await res2.json()) as {
      ok: boolean
      duplicate: boolean
      path: string
    }
    expect(json2.ok).toBe(false)
    expect(json2.duplicate).toBe(true)
    expect(json2.path).toBe(json1.path)
  })

  it('duplicate bytes with an embed intent still create an embed note referencing the existing image (#99)', async () => {
    const bytes = pngBytes(120)
    const res1 = await postImage({}, 'dup-embed-1.png', bytes)
    expect(res1.status).toBe(200)
    const json1 = (await res1.json()) as { ok: boolean; path: string }
    expect(json1.ok).toBe(true)

    const res2 = await postImage(
      { title: 'メモ追記' },
      'dup-embed-2.png',
      bytes,
    )
    expect(res2.status).toBe(200)
    const json2 = (await res2.json()) as {
      ok: boolean
      duplicate: boolean
      path: string
      embedded: boolean
      notePath?: string
    }
    expect(json2.ok).toBe(false)
    expect(json2.duplicate).toBe(true)
    expect(json2.path).toBe(json1.path)
    expect(json2.embedded).toBe(true)
    expect(json2.notePath).toMatch(/Inbox\/.*\.md$/)

    // The image itself was not re-uploaded; the note references the existing path.
    const stored = await env.VAULT.get(json2.notePath as string)
    // biome-ignore lint/style/noNonNullAssertion: assertion above guarantees non-null
    const content = await stored!.text()
    expect(content).toContain('source: image-clip')
    expect(content).toContain('メモ追記')
    expect(content).toContain(
      `![[${json1.path.replace(/^.*Attachments\//, 'Attachments/')}]]`,
    )
  })

  it('duplicate bytes without an embed intent report embedded:false (#99)', async () => {
    const bytes = pngBytes(140)
    const res1 = await postImage({}, 'dup-no-embed-1.png', bytes)
    expect(res1.status).toBe(200)

    const res2 = await postImage({}, 'dup-no-embed-2.png', bytes)
    const json2 = (await res2.json()) as {
      ok: boolean
      duplicate: boolean
      embedded: boolean
      notePath?: string
    }
    expect(json2.ok).toBe(false)
    expect(json2.duplicate).toBe(true)
    expect(json2.embedded).toBe(false)
    expect(json2.notePath).toBeUndefined()
  })

  it('saves the image again after the stored image was deleted, then reuses the new path (#802)', async () => {
    const bytes = pngBytes(231)
    type Saved = {
      ok: boolean
      duplicate: boolean
      path: string
      embedded: boolean
      notePath?: string
    }
    const first = (await (
      await postImage({}, 'resave-802.png', bytes)
    ).json()) as Saved
    expect(first.ok).toBe(true)

    // 削除するのは画像だけで、重複インデックスのエントリは残る。
    await env.VAULT.delete(first.path)

    const res = await postImage({ embed: '1' }, 'resave-802.png', bytes)
    expect(res.status).toBe(200)
    const second = (await res.json()) as Saved
    expect(second.ok).toBe(true)
    // 新規保存の応答には duplicate が付かない。
    expect(second.duplicate).toBeUndefined()
    expect(second.embedded).toBe(true)
    expect(second.path).not.toBe(first.path)
    expect(await env.VAULT.head(second.path)).not.toBeNull()

    const stored = await env.VAULT.get(second.notePath as string)
    // biome-ignore lint/style/noNonNullAssertion: embedded:true asserted above
    const content = await stored!.text()
    expect(content).toContain(
      `![[${second.path.replace(/^.*Attachments\//, 'Attachments/')}]]`,
    )

    const third = (await (
      await postImage({}, 'resave-802.png', bytes)
    ).json()) as Saved
    expect(third.duplicate).toBe(true)
    expect(third.path).toBe(second.path)
  })

  it('returns 401 when Authorization header is missing (multipart too)', async () => {
    const form = new FormData()
    form.set(
      'image',
      new File([pngBytes(1)], 'shot.png', { type: 'image/png' }),
    )
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      body: form,
    })
    expect(res.status).toBe(401)
  })
})

// ─────────── 観測性: クリップ 1 件 1 行の構造化イベント (ADR 0012) ───────────
describe('buildClipEvent', () => {
  it('derives outcome from status and duplicate flag', () => {
    const base = { details: { kind: 'url' as const }, durationMs: 5 }
    expect(
      buildClipEvent({ ...base, status: 200, duplicate: false }).outcome,
    ).toBe('saved')
    expect(
      buildClipEvent({ ...base, status: 200, duplicate: true }).outcome,
    ).toBe('duplicate')
    expect(
      buildClipEvent({ ...base, status: 413, duplicate: false }).outcome,
    ).toBe('error')
  })

  it('drops undefined fields and defaults kind to unknown', () => {
    const ev = buildClipEvent({
      details: { host: undefined },
      status: 400,
      duplicate: false,
      durationMs: 1,
    })
    expect(ev.kind).toBe('unknown')
    expect('host' in ev).toBe(false)
  })
})

describe('POST /clip - structured clip event (ADR 0012)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  const post = (body: unknown) =>
    SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify(body),
    })

  const clipEvents = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map((args) => args[0])
      .filter(
        (a): a is Record<string, unknown> =>
          typeof a === 'object' && a !== null && 'event' in a,
      )

  it('logs one event without URL path, query, title or body', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      input.toString().startsWith('https://r.jina.ai/')
        ? new Response('Title: SECRET-TITLE\n\nSECRET-BODY', { status: 200 })
        : new Response('nope', { status: 404 }),
    )
    const res = await post({
      url: 'https://example.com/private/path?token=SECRET-QUERY',
      note: 'SECRET-NOTE',
      tags: ['SECRET-TAG'],
    })
    expect(res.status).toBe(200)
    const events = clipEvents(logSpy)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'clip',
      kind: 'url',
      outcome: 'saved',
      status: 200,
      host: 'example.com',
      fetchVia: 'jina',
      fetchFailed: false,
    })
    expect(typeof events[0].durationMs).toBe('number')
    const serialized = JSON.stringify(events[0])
    for (const secret of ['SECRET', '/private', env.SHARED_SECRET, 'Bearer']) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('records host on the duplicate response event without path or query (#321)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('Title: T\n\nBODY', { status: 200 }),
    )
    const url = 'https://example.com/obs-dup-host-321/SECRET-PATH?q=SECRET-Q'
    expect((await post({ url })).status).toBe(200)
    const dup = await post({ url })
    expect(((await dup.json()) as { duplicate?: boolean }).duplicate).toBe(true)
    const events = clipEvents(logSpy)
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ kind: 'url', host: 'example.com' })
    const serialized = JSON.stringify(events[1])
    expect(serialized).not.toContain('SECRET')
  })

  it('flags fetchFailed and still reports saved', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('rate', { status: 429 }),
    )
    const res = await post({ url: 'https://example.com/obs-fetch-fail-1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, fetchFailed: true })
    expect(clipEvents(logSpy)[0]).toMatchObject({
      outcome: 'saved',
      fetchFailed: true,
    })
  })

  it('keeps note and selection when the article body cannot be fetched (#839)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    // ハッシュルートかつ Browser Rendering 未設定なので、外部取得は一度も走らない
    const res = await post({
      url: 'https://example.com/#/obs-fetch-fail-839',
      note: 'MEMO-839',
      selection: 'SELECTION-839',
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { path: string }
    expect(body).toMatchObject({ ok: true, fetchFailed: true })
    expect(fetchSpy).not.toHaveBeenCalled()
    const stored = await env.VAULT.get(body.path)
    const content = await stored!.text()
    expect(content).toContain('MEMO-839')
    expect(content).toContain('> SELECTION-839')
    expect(content).toContain('本文取得に失敗しました')
  })

  it('flags indexFailed in the response and event when the index write is skipped (#456), and omits it normally', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('Title: T\n\nBODY', { status: 200 }),
    )

    // 正常時は省略される
    const okRes = await post({ url: 'https://example.com/obs-index-ok-456' })
    const okBody = (await okRes.json()) as Record<string, unknown>
    expect(okBody.ok).toBe(true)
    expect(okBody).not.toHaveProperty('indexFailed')
    expect(clipEvents(logSpy)[0]).not.toHaveProperty('indexFailed')

    // index を壊すと writeUrlIndexCAS が corrupted でスキップする
    const indexKey = 'Inbox/.index/urls.json'
    const previous = await env.VAULT.get(indexKey)
    const previousBody = previous ? await previous.text() : null
    await env.VAULT.put(indexKey, '{ this is not valid json')
    try {
      const res = await post({ url: 'https://example.com/obs-index-fail-456' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
      expect(body).toMatchObject({
        ok: true,
        indexFailed: true,
        indexFailReason: 'corrupted',
      })
      const events = clipEvents(logSpy)
      expect(events[events.length - 1]).toMatchObject({
        outcome: 'saved',
        indexFailed: true,
        indexFailReason: 'corrupted',
      })
    } finally {
      if (previousBody === null) {
        await env.VAULT.delete(indexKey)
      } else {
        await env.VAULT.put(indexKey, previousBody)
      }
    }
  })

  it('reports both fetchFailed and indexFailed when they happen in one URL clip (#808)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('rate', { status: 429 }),
    )

    const url = 'https://example.com/obs-fetch-and-index-fail-808'
    const indexKey = 'Inbox/.index/urls.json'
    const previous = await env.VAULT.get(indexKey)
    const previousBody = previous ? await previous.text() : null
    await env.VAULT.put(indexKey, '{ this is not valid json')
    try {
      const res = await post({ url, note: 'MEMO-808' })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { path: string }
      expect(body).toMatchObject({
        ok: true,
        fetchFailed: true,
        indexFailed: true,
        indexFailReason: 'corrupted',
      })
      const events = clipEvents(logSpy)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        outcome: 'saved',
        fetchFailed: true,
        indexFailed: true,
        indexFailReason: 'corrupted',
      })
      const stored = await env.VAULT.get(body.path)
      const content = await stored!.text()
      expect(content).toContain(url)
      expect(content).toContain('MEMO-808')
      expect(content).toContain('本文取得に失敗しました')
    } finally {
      if (previousBody === null) {
        await env.VAULT.delete(indexKey)
      } else {
        await env.VAULT.put(indexKey, previousBody)
      }
    }
  })

  it('flags indexFailed in the image clip response and event for corrupted and storage-error, and omits it normally (#742)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const png = (seed: number) =>
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed])
    const postImg = (name: string, seed: number) => {
      const form = new FormData()
      form.set('image', new File([png(seed)], name, { type: 'image/png' }))
      return SELF.fetch('http://example.com/clip', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
        body: form,
      })
    }
    const lastEvent = () => {
      const events = clipEvents(logSpy)
      return events[events.length - 1]
    }

    // 正常時は応答にもイベントにも出ない
    const okRes = await postImg('idx-742-ok.png', 101)
    const okBody = (await okRes.json()) as Record<string, unknown>
    expect(okRes.status).toBe(200)
    expect(okBody.ok).toBe(true)
    expect(okBody).not.toHaveProperty('indexFailed')
    expect(okBody).not.toHaveProperty('indexFailReason')
    expect(lastEvent()).toMatchObject({ kind: 'image', outcome: 'saved' })
    expect(lastEvent()).not.toHaveProperty('indexFailed')
    expect(lastEvent()).not.toHaveProperty('indexFailReason')

    const indexKey = 'Inbox/.index/urls.json'
    const previous = await env.VAULT.get(indexKey)
    const previousBody = previous ? await previous.text() : null
    try {
      // index 破損 → corrupted
      await env.VAULT.put(indexKey, '{ this is not valid json')
      const corruptRes = await postImg('idx-742-corrupt.png', 102)
      expect(corruptRes.status).toBe(200)
      expect(await corruptRes.json()).toMatchObject({
        ok: true,
        indexFailed: true,
        indexFailReason: 'corrupted',
      })
      expect(lastEvent()).toMatchObject({
        outcome: 'saved',
        indexFailed: true,
        indexFailReason: 'corrupted',
      })

      // index の PUT だけ失敗 → storage-error
      await env.VAULT.put(indexKey, previousBody ?? '{}')
      const originalPut = env.VAULT.put.bind(env.VAULT)
      vi.spyOn(env.VAULT, 'put').mockImplementation(((
        key: string,
        value: unknown,
        options?: unknown,
      ) => {
        if (key === indexKey) {
          throw new Error('simulated R2 PUT unavailable')
        }
        // biome-ignore lint/suspicious/noExplicitAny: forwarding to the real R2Bucket.put overload set
        return (originalPut as any)(key, value, options)
        // biome-ignore lint/suspicious/noExplicitAny: minimal R2Bucket stub, only put is exercised
      }) as any)
      const storageRes = await postImg('idx-742-storage.png', 103)
      vi.mocked(env.VAULT.put).mockRestore()
      expect(storageRes.status).toBe(200)
      expect(await storageRes.json()).toMatchObject({
        ok: true,
        indexFailed: true,
        indexFailReason: 'storage-error',
      })
      expect(lastEvent()).toMatchObject({
        outcome: 'saved',
        indexFailed: true,
        indexFailReason: 'storage-error',
      })
    } finally {
      vi.restoreAllMocks()
      if (previousBody === null) {
        await env.VAULT.delete(indexKey)
      } else {
        await env.VAULT.put(indexKey, previousBody)
      }
    }
  })

  it('reports outcome=error with kind=unknown for a rejected request', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const res = await post({ nothing: true })
    expect(res.status).toBe(400)
    expect(clipEvents(logSpy)[0]).toMatchObject({
      kind: 'unknown',
      outcome: 'error',
      status: 400,
    })
  })

  it('reports text clip kind and no event for unauthenticated requests', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const ok = await post({ text: 'hello obs' })
    expect(ok.status).toBe(200)
    const unauth = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x' }),
    })
    expect(unauth.status).toBe(401)
    const events = clipEvents(logSpy)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'text', outcome: 'saved' })
  })
})

// README の Browser Rendering の節と ADR 0007 は、取得経路が R2 の
// customMetadata.via に残ると案内している。本文にも応答にも出ない値なので、
// 保存したオブジェクトを読み出して固定する (#772)。
describe('R2 customMetadata（#772）', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  const post = async (init: RequestInit) => {
    const res = await SELF.fetch('http://example.com/clip', {
      method: 'POST',
      ...init,
    })
    expect(res.status).toBe(200)
    return (await res.json()) as { path: string }
  }

  const postJson = (body: unknown) =>
    post({
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.SHARED_SECRET}`,
      },
      body: JSON.stringify(body),
    })

  const metadataOf = async (path: string) =>
    (await env.VAULT.head(path))?.customMetadata

  const jinaBusy = () =>
    new Response('busy', { status: 503, headers: { 'retry-after': '0' } })
  const jinaOk = () => new Response('Title: Meta\n\nBody.', { status: 200 })

  it('URL クリップは source / 正規化後の url / via=jina を記録する', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jinaOk())

    const { path } = await postJson({
      url: 'https://example.com/meta-772-jina?utm_source=x&id=1',
    })

    expect(await metadataOf(path)).toEqual({
      source: 'obsidian-clipper',
      url: 'https://example.com/meta-772-jina?id=1',
      via: 'jina',
    })
  })

  // R2 の customMetadata はキーと値の合計 8,192 バイトが上限 (#800)。
  // via=jina のとき URL 以外が 32 バイトなので、URL は 8,160 文字まで載る。
  const urlOfLength = (length: number) => {
    const base = 'https://example.com/'
    return base + 'a'.repeat(length - base.length)
  }

  it.each([
    { length: 8160, kept: true },
    { length: 8161, kept: false },
    { length: 9000, kept: false },
  ])(
    '$length 文字の URL も保存し、customMetadata.url の有無は $kept（#800）',
    async ({ length, kept }) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jinaOk())

      const url = urlOfLength(length)
      const { path } = await postJson({ url })

      expect(await metadataOf(path)).toEqual({
        source: 'obsidian-clipper',
        ...(kept ? { url } : {}),
        via: 'jina',
      })
      expect(await (await env.VAULT.get(path))?.text()).toContain(url)
    },
  )

  it('リトライ後に成功した場合は via=jina-retry を記録する', async () => {
    let calls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      ++calls === 1 ? jinaBusy() : jinaOk(),
    )

    const url = 'https://example.com/meta-772-retry'
    const { path } = await postJson({ url })

    expect(await metadataOf(path)).toEqual({
      source: 'obsidian-clipper',
      url,
      via: 'jina-retry',
    })
  })

  it('フォールバックで取得した場合は via=browser-rendering を記録する', async () => {
    const testEnv = env as typeof env & {
      CF_ACCOUNT_ID?: string
      BROWSER_RENDERING_API_TOKEN?: string
    }
    const original = {
      account: testEnv.CF_ACCOUNT_ID,
      token: testEnv.BROWSER_RENDERING_API_TOKEN,
    }
    testEnv.CF_ACCOUNT_ID = 'acc-772'
    testEnv.BROWSER_RENDERING_API_TOKEN = 'br-772'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      input.toString().startsWith('https://r.jina.ai/')
        ? jinaBusy()
        : new Response(JSON.stringify({ success: true, result: 'Body.' })),
    )
    try {
      const url = 'https://example.com/meta-772-br'
      const { path } = await postJson({ url })

      expect(await metadataOf(path)).toEqual({
        source: 'obsidian-clipper',
        url,
        via: 'browser-rendering',
      })
    } finally {
      testEnv.CF_ACCOUNT_ID = original.account
      testEnv.BROWSER_RENDERING_API_TOKEN = original.token
    }
  })

  it('本文取得に失敗した場合は via キーを付けない', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('nope', { status: 404 }),
    )

    const url = 'https://example.com/meta-772-failed'
    const { path } = await postJson({ url })

    expect(await metadataOf(path)).toStrictEqual({
      source: 'obsidian-clipper',
      url,
    })
  })

  it('テキストクリップは source / kind=text を記録する', async () => {
    const { path } = await postJson({ text: 'metadata 772' })

    expect(await metadataOf(path)).toEqual({
      source: 'obsidian-clipper',
      kind: 'text',
    })
  })

  it('画像本体は source / kind=image を記録する', async () => {
    const form = new FormData()
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x07, 0x07, 0x02,
    ])
    form.set('image', new File([png], 'meta-772.png', { type: 'image/png' }))

    const { path } = await post({
      headers: { Authorization: `Bearer ${env.SHARED_SECRET}` },
      body: form,
    })

    expect(await metadataOf(path)).toEqual({
      source: 'obsidian-clipper',
      kind: 'image',
    })
  })
})
