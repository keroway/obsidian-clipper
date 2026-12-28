import { describe, expect, it } from 'vitest'
import source from '../client/bookmarklet.js?raw'

// ブックマークレットを偽のグローバルで実行し、表示されたトーストを集める
async function run(
  status: number,
  body: string,
  selection = '',
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = async () =>
    new Response(body, { status }),
) {
  const toasts: { text: string; background: string }[] = []
  const win = { getSelection: () => selection }
  const loc = { href: 'https://example.com/a' }
  const doc = {
    title: 'T',
    createElement: () => ({
      style: {} as Record<string, string>,
      textContent: '',
      remove() {},
    }),
    body: {
      appendChild(el: { textContent: string; style: Record<string, string> }) {
        toasts.push({ text: el.textContent, background: el.style.background })
      },
    },
  }
  const fn = new Function(
    'window',
    'location',
    'document',
    'fetch',
    'setTimeout',
    source,
  )
  fn(win, loc, doc, fetchImpl, () => 0)
  await new Promise((r) => setTimeout(r, 20))
  return toasts
}

describe('bookmarklet の結果表示', () => {
  it('ok:true と path があれば Saved を緑で表示する', async () => {
    const t = await run(200, '{"ok":true,"path":"Inbox/example.md"}')
    expect(t).toEqual([
      { text: 'Saved: Inbox/example.md', background: '#16a34a' },
    ])
  })

  it.each([
    ['fetchFailed', '本文取得'],
    ['summaryFailed', '要約'],
    ['tagsFailed', 'タグ生成'],
  ])('%s が真なら保存済みと失敗内容を警告色で表示する', async (flag, label) => {
    const t = await run(
      200,
      JSON.stringify({ ok: true, path: 'Inbox/example.md', [flag]: true }),
    )
    expect(t).toEqual([
      {
        text: `Saved (${label}失敗): Inbox/example.md`,
        background: '#dc2626',
      },
    ])
  })

  it.each(['storage-error', 'corrupted'])(
    'indexFailed (%s) が真なら保存済みとインデックス更新失敗を警告色で表示する',
    async (reason) => {
      const t = await run(
        200,
        JSON.stringify({
          ok: true,
          path: 'Inbox/example.md',
          indexFailed: true,
          indexFailReason: reason,
        }),
      )
      expect(t).toEqual([
        {
          text: 'Saved (重複検知インデックス更新失敗): Inbox/example.md',
          background: '#dc2626',
        },
      ])
    },
  )

  it('indexFailed が他の部分失敗フラグと併発してもまとめて表示する', async () => {
    const t = await run(
      200,
      '{"ok":true,"path":"Inbox/example.md","summaryFailed":true,"indexFailed":true}',
    )
    expect(t[0].text).toBe(
      'Saved (要約・重複検知インデックス更新失敗): Inbox/example.md',
    )
    expect(t[0].background).toBe('#dc2626')
  })

  it('複数の部分失敗フラグをまとめて表示する', async () => {
    const t = await run(
      200,
      '{"ok":true,"path":"Inbox/example.md","fetchFailed":true,"summaryFailed":true,"tagsFailed":true}',
    )
    expect(t[0].text).toBe(
      'Saved (本文取得・要約・タグ生成失敗): Inbox/example.md',
    )
    expect(t[0].background).toBe('#dc2626')
  })

  it('重複応答は Already saved を表示する', async () => {
    const t = await run(
      200,
      '{"ok":false,"duplicate":true,"path":"Inbox/x.md"}',
    )
    expect(t[0].text).toBe('Already saved: Inbox/x.md')
    expect(t[0].background).toBe('#dc2626')
  })

  it('選択範囲がある重複応答は抜粋が未保存であることを示す', async () => {
    const t = await run(
      200,
      '{"ok":false,"duplicate":true,"path":"Inbox/x.md"}',
      '別の箇所の抜粋',
    )
    expect(t).toEqual([
      {
        text: 'Already saved (今回の選択範囲は未保存): Inbox/x.md',
        background: '#dc2626',
      },
    ])
  })

  it('空白だけの選択は重複応答で従来どおりの表示にする', async () => {
    const t = await run(
      200,
      '{"ok":false,"duplicate":true,"path":"Inbox/x.md"}',
      ' \n ',
    )
    expect(t[0].text).toBe('Already saved: Inbox/x.md')
  })

  it.each([
    [200, '{"ok":false,"duplicate":"false"}'],
    [200, '{"ok":false,"duplicate":"true","path":"Inbox/x.md"}'],
    [200, '{"ok":false,"duplicate":true}'],
    [200, '{"ok":false,"duplicate":true,"path":""}'],
    [200, '{"ok":false,"duplicate":true,"path":1}'],
    [200, '{"duplicate":true,"path":"Inbox/x.md"}'],
    [200, '{"ok":true,"duplicate":true,"path":"Inbox/x.md"}'],
    [502, '{"ok":false,"duplicate":true,"path":"Inbox/x.md"}'],
  ])('異常な重複応答 (%i %s) はエラー表示にする', async (status, body) => {
    const t = await run(status, body)
    expect(t).toEqual([
      { text: `Error ${status}: ${body}`, background: '#dc2626' },
    ])
  })

  it('HTTP 200 でも ok:false なら成功表示にしない', async () => {
    const t = await run(200, '{"ok":false,"error":"storage failed"}')
    expect(t[0].text).toContain('Error 200')
    expect(t[0].background).toBe('#dc2626')
  })

  it.each([
    [200, '{"ok":true}'],
    [200, '{"ok":true,"path":""}'],
    [200, '{"ok":true,"path":1}'],
    [502, '{"ok":true,"path":"Inbox/x.md"}'],
  ])('成功条件を欠く応答 (%i %s) は Saved にしない', async (status, body) => {
    const t = await run(status, body)
    expect(t).toEqual([
      { text: `Error ${status}: ${body}`, background: '#dc2626' },
    ])
  })

  it('HTTP 200 の空オブジェクトは成功表示にしない', async () => {
    const t = await run(200, '{}')
    expect(t[0].text).toContain('Error 200')
    expect(t[0].background).toBe('#dc2626')
  })

  it('非 JSON の応答は HTTP ステータスと本文先頭 200 文字を表示する', async () => {
    const html = `<html>${'x'.repeat(300)}</html>`
    const t = await run(502, html)
    expect(t).toEqual([
      { text: `Error 502: ${html.slice(0, 200)}`, background: '#dc2626' },
    ])
  })

  it('fetch が reject したら Network error を表示する', async () => {
    const t = await run(200, '', '', async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(t).toEqual([
      { text: 'Network error: Failed to fetch', background: '#dc2626' },
    ])
  })
})

describe('bookmarklet の送信内容', () => {
  it.each([
    ['選択あり', '抜粋', { selection: '抜粋' }],
    ['選択なし', '', {}],
  ])(
    '%s: POST /clip に認証ヘッダーと JSON 本文を送る',
    async (_, sel, extra) => {
      const calls: { url: string; init: RequestInit }[] = []
      await run(200, '', sel, async (url, init) => {
        calls.push({ url, init })
        return new Response('{"ok":true,"path":"Inbox/example.md"}')
      })
      expect(calls).toHaveLength(1)
      const { url, init } = calls[0]
      expect(url).toBe(
        'https://obsidian-clipper.<your-subdomain>.workers.dev/clip',
      )
      expect(init.method).toBe('POST')
      expect(init.headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer REPLACE_WITH_SHARED_SECRET',
      })
      expect(JSON.parse(init.body as string)).toStrictEqual({
        url: 'https://example.com/a',
        title: 'T',
        ...extra,
      })
    },
  )
})
