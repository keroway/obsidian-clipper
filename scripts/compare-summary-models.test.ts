import { describe, expect, it, vi } from 'vitest'
import { SUMMARY_MAX_CHARS } from '../src/prompts'
import {
  buildReport,
  classifyResult,
  fetchMarkdown,
  type ModelResult,
  main,
  parseArgs,
  parseSampleUrls,
  runModel,
  uniqueUrls,
} from './compare-summary-models'

describe('サンプルファイルの URL 検証 (#537)', () => {
  it('補完される形式は直列化し、コメントと空行は無視する', () => {
    const r = parseSampleUrls(
      '# comment\n\nhttps:example.invalid/needs-serialization\r\n  https://example.invalid  \n',
    )
    expect(r.urls).toEqual([
      'https://example.invalid/needs-serialization',
      'https://example.invalid/',
    ])
    expect(r.errors).toEqual([])
  })

  it('スキーム欠落と http / https 以外は行番号付きのエラーにする', () => {
    const r = parseSampleUrls(
      '# comment\n\nexample.invalid/missing-scheme\nhttps://example.invalid/valid\nftp://example.invalid/a\n',
    )
    expect(r.urls).toEqual(['https://example.invalid/valid'])
    expect(r.errors).toHaveLength(2)
    expect(r.errors[0]).toContain('3 行目')
    expect(r.errors[0]).not.toContain('example.invalid/missing-scheme')
    expect(r.errors[1]).toContain('5 行目')
  })

  it('LF・CRLF・CR のどの改行でも件数・順序・不正行の行番号が一致する (#741)', () => {
    const lines = [
      '# comment',
      '',
      'https://example.invalid/a',
      'example.invalid/missing-scheme',
      'https://example.invalid/b',
    ]
    for (const eol of ['\n', '\r\n', '\r']) {
      const r = parseSampleUrls(lines.join(eol) + eol)
      expect(r.urls).toEqual([
        'https://example.invalid/a',
        'https://example.invalid/b',
      ])
      expect(r.errors).toHaveLength(1)
      expect(r.errors[0]).toContain('4 行目')
    }
  })
})

describe('認証情報付き記事 URL の拒否 (#710)', () => {
  const credentialUrls = [
    'https://dummyuser@example.invalid/a',
    'https://dummyuser:dummypass@example.invalid/a',
    'https://dummy%75ser:dummy%40pass@example.invalid/a',
    'https://:dummypass@example.invalid/a',
  ]
  // 解析に失敗する入力も、診断へ値を出さない
  const invalidUrls = [
    'https://dummyuser:dummypass@[invalid',
    'ftp://dummyuser:dummypass@example.invalid/a',
  ]

  it.each([...credentialUrls, ...invalidUrls])(
    '引数とサンプル行の %s は受理せず、診断に値を出さない',
    (url) => {
      for (const r of [parseArgs([url]), parseSampleUrls(url)]) {
        expect(r.urls).toEqual([])
        expect(r.errors).toHaveLength(1)
        expect(r.errors[0]).not.toContain('dummy')
      }
    },
  )

  it.each(credentialUrls)(
    '%s は取得を呼ばずにエラー終了し、標準エラーに値を出さない',
    async (url) => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('', { status: 500 }))
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('exit')
      })
      try {
        await expect(
          main([url], { CF_ACCOUNT_ID: 'a', CF_API_TOKEN: 't' }),
        ).rejects.toThrow('exit')
        expect(exitSpy).toHaveBeenCalledWith(1)
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(errorSpy.mock.calls.join('\n')).not.toContain('dummy')
      } finally {
        fetchSpy.mockRestore()
        logSpy.mockRestore()
        errorSpy.mockRestore()
        exitSpy.mockRestore()
      }
    },
  )

  it('認証情報のない URL はパスの @ も含めて受理する', () => {
    const url = 'https://example.invalid/@user/post'
    for (const r of [parseArgs([url]), parseSampleUrls(url)]) {
      expect(r.urls).toEqual([url])
      expect(r.errors).toEqual([])
    }
  })
})

describe('サンプルファイルの読み取り失敗の診断 (#711)', () => {
  async function runMainWithSampleFile(text: () => Promise<string>) {
    vi.stubGlobal('Bun', { file: () => ({ text }) })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('', { status: 500 }))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit')
    })
    try {
      await expect(
        main([], { CF_ACCOUNT_ID: 'a', CF_API_TOKEN: 't' }),
      ).rejects.toThrow('exit')
      expect(exitSpy).toHaveBeenCalledWith(1)
      expect(fetchSpy).not.toHaveBeenCalled()
      return errorSpy.mock.calls.join('\n')
    } finally {
      vi.unstubAllGlobals()
      fetchSpy.mockRestore()
      errorSpy.mockRestore()
      exitSpy.mockRestore()
    }
  }

  it('読み取り例外はファイル名と読み取り失敗を示し、記事取得を開始しない', async () => {
    const output = await runMainWithSampleFile(async () => {
      throw new Error('ENOENT dummy')
    })
    expect(output).toContain('sample-articles.txt の読み取りに失敗しました')
    expect(output).toContain('ENOENT dummy')
    expect(output).not.toContain('URL がありません')
  })

  it.each(['', '# comment\n\n'])(
    '正常に読めた空入力 %j は URL 未記載と診断し、記事取得を開始しない',
    async (content) => {
      const output = await runMainWithSampleFile(async () => content)
      expect(output).toContain('URL がありません')
      expect(output).not.toContain('読み取りに失敗')
    },
  )
})

describe('比較対象 URL の一意化 (#532)', () => {
  it('直列化すると同じ URL は最初の出現順で 1 件にする', () => {
    expect(
      uniqueUrls([
        'https://example.com/b',
        'https://example.com',
        'https://example.com/',
        'https://example.com/b',
      ]),
    ).toEqual(['https://example.com/b', 'https://example.com'])
  })

  it('アンカーだけが異なる URL は 1 件にする (#616)', async () => {
    const base = 'https://example.invalid/article'
    const urls = ['one', 'two', 'three', 'four', 'five'].map(
      (a) => `${base}#${a}`,
    )
    expect(uniqueUrls([...urls, base, `${base}#`])).toEqual([urls[0]])
    const fetchStub = vi.fn(async () => '本文')
    const report = await buildReport(urls, ['@cf/x'], {
      fetchMarkdown: fetchStub,
      runModel: async (model) => ({
        model,
        summary: '要約',
        latencyMs: 1,
        foreign: [],
      }),
    })
    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect(report).toContain('| `@cf/x` | 1/1 | 0 | 0 | 0 | 1 | 1ms | 0/1 |')
  })

  it('空クエリの有無だけが異なる URL は 1 件にし、値付きクエリは別件で残す (#643)', async () => {
    const base = 'https://example.invalid/a'
    const urls = [base, `${base}?`, `${base}?#part`, `${base}?v=1`]
    expect(uniqueUrls(urls)).toEqual([base, `${base}?v=1`])
    const fetchStub = vi.fn(async () => '本文')
    const report = await buildReport(urls, ['@cf/x'], {
      fetchMarkdown: fetchStub,
      runModel: async (model) => ({
        model,
        summary: '要約',
        latencyMs: 1,
        foreign: [],
      }),
    })
    expect(fetchStub).toHaveBeenCalledTimes(2)
    expect(report).toContain('| `@cf/x` | 2/2 |')
  })

  it('クエリ値の末尾の疑問符は落とさず別件で残す (#650)', async () => {
    const a = 'https://example.invalid/a?q=what'
    const b = 'https://example.invalid/a?q=what?'
    expect(uniqueUrls([a, b])).toEqual([a, b])
    expect(uniqueUrls([b, a])).toEqual([b, a])
    const fetchStub = vi.fn(async () => '本文')
    const report = await buildReport([a, b], ['@cf/x'], {
      fetchMarkdown: fetchStub,
      runModel: async (model) => ({
        model,
        summary: '要約',
        latencyMs: 1,
        foreign: [],
      }),
    })
    expect(fetchStub).toHaveBeenCalledTimes(2)
    expect(report).toContain('| `@cf/x` | 2/2 |')
  })

  it('パスやクエリが異なる URL は別件のまま扱う (#616)', () => {
    const urls = [
      'https://example.invalid/a#x',
      'https://example.invalid/b#x',
      'https://example.invalid/a?q=1#x',
      'https://example.invalid/a?q=%23x',
    ]
    expect(uniqueUrls(urls)).toEqual(urls)
  })

  it('ハッシュルートはルートページと同一視しない (#689)', () => {
    const root = 'https://example.invalid/'
    const urls = [`${root}#/articles/1`, root, `${root}#!/articles/2`]
    expect(uniqueUrls(urls)).toEqual(urls)
  })

  it('ハッシュルートは Jina もモデルも呼ばず取得失敗として記録する (#689)', async () => {
    const urls = [
      'https://example.invalid/#/articles/1',
      'https://example.invalid/#!/articles/2',
    ]
    const fetchSpy = vi.fn(async () => new Response('Home page body'))
    vi.stubGlobal('fetch', fetchSpy)
    try {
      const runStub = vi.fn()
      const report = await buildReport(urls, ['@cf/x'], {
        fetchMarkdown,
        runModel: runStub,
      })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(runStub).not.toHaveBeenCalled()
      expect(report).toContain('本文取得失敗: jina unsupported hash route')
      expect(report).toContain('- 本文取得失敗: 2/2')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('通常のアンカーは従来どおり Jina で取得する (#689)', async () => {
    const fetchSpy = vi.fn(async () => new Response('本文'))
    vi.stubGlobal('fetch', fetchSpy)
    try {
      await expect(
        fetchMarkdown('https://example.invalid/a#section'),
      ).resolves.toBe('本文')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('重複入力で取得・実行・有効評価件数が増えない', async () => {
    const url = 'https://example.com/article'
    const fetchStub = vi.fn(async () => '本文')
    const runStub = vi.fn(
      async (model: string): Promise<ModelResult> => ({
        model,
        summary: '要約',
        latencyMs: 1,
        foreign: [],
      }),
    )
    const report = await buildReport(Array(5).fill(url), ['@cf/x'], {
      fetchMarkdown: fetchStub,
      runModel: runStub,
    })
    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect(runStub).toHaveBeenCalledTimes(1)
    expect(report).toContain('| `@cf/x` | 1/1 | 0 | 0 | 0 | 1 | 1ms | 0/1 |')
  })
})

describe('parseArgs (#480)', () => {
  it('--models 省略時は既定候補で modelsSpecified=false', () => {
    const r = parseArgs(['https://example.com/a'])
    expect(r.modelsSpecified).toBe(false)
    expect(r.models.length).toBeGreaterThan(0)
  })

  it('値のない --models は空配列かつ modelsSpecified=true', () => {
    const r = parseArgs(['https://example.com/a', '--models'])
    expect(r.modelsSpecified).toBe(true)
    expect(r.models).toEqual([])
  })

  it('空要素だけの --models も空配列になる', () => {
    expect(parseArgs(['--models', ' , ,']).models).toEqual([])
  })

  it('--models の直後が記事 URL ならモデル名にせず URL として残す (#486)', () => {
    const r = parseArgs(['--models', 'https://example.test/article'])
    expect(r.modelsSpecified).toBe(true)
    expect(r.models).toEqual([])
    expect(r.urls).toEqual(['https://example.test/article'])
  })

  it('--models に値があればその候補を返す', () => {
    const r = parseArgs(['--models', '@cf/x, @cf/y'])
    expect(r.models).toEqual(['@cf/x', '@cf/y'])
    expect(r.modelsSpecified).toBe(true)
  })

  it('--models=値 の等号形式を解釈する (#510)', () => {
    const r = parseArgs(['--models=@cf/example/model', 'https://example.com/a'])
    expect(r.modelsSpecified).toBe(true)
    expect(r.models).toEqual(['@cf/example/model'])
    expect(r.urls).toEqual(['https://example.com/a'])
    expect(r.errors).toEqual([])
  })

  it('大文字スキームの URL も記事として受理する (#510)', () => {
    const r = parseArgs(['HTTPS://example.com/article'])
    expect(r.urls).toEqual(['https://example.com/article'])
    expect(r.errors).toEqual([])
  })

  it('受理した URL は解析済みの直列化結果にして取得へ渡す (#517)', () => {
    const r = parseArgs(['https:example.com/article', 'https://example.com'])
    expect(r.urls).toEqual([
      'https://example.com/article',
      'https://example.com/',
    ])
    expect(r.errors).toEqual([])
  })

  it('--models の直後がオプションならモデル名にしない (#510)', () => {
    const r = parseArgs(['--models', '--typo', 'https://example.com/a'])
    expect(r.models).toEqual([])
    expect(r.modelsSpecified).toBe(true)
    expect(r.errors).toEqual(['未知のオプション: --typo'])
  })

  it('未知のオプションは引数エラーにする (#510)', () => {
    expect(parseArgs(['--model', 'x']).errors.length).toBeGreaterThan(0)
  })

  it('http / https 以外や URL でない記事引数は引数エラーにする (#510)', () => {
    expect(parseArgs(['ftp://example.com/a']).errors.length).toBe(1)
    expect(parseArgs(['example.com/a']).errors.length).toBe(1)
    expect(parseArgs(['httpfoo']).errors.length).toBe(1)
  })

  it.each([
    [['--models', '@cf/a', '--models=@cf/b']],
    [['--models=@cf/a', '--models', '@cf/b']],
    [['--models', '--models=@cf/b']],
    [['--models=', '--models', '@cf/b']],
  ])('--models の複数回指定 %j は引数エラーにする (#560)', (args) => {
    const r = parseArgs([...args, 'https://example.com/a'])
    expect(r.errors).toEqual([
      '--models は 1 回だけ指定してください。複数の候補はカンマ区切りで指定できます。',
    ])
    expect(r.urls).toEqual(['https://example.com/a'])
  })

  it.each([
    [['--models=https://example.test/article']],
    [['--models=@cf/a,https://example.test/article']],
    [['--models=@cf/a, HTTP://example.test/article']],
    [['--models=https:example.test/article']],
    [['--models', '@cf/a,https://example.test/article']],
  ])(
    '--models の候補に URL がある %j は値を出さず引数エラー (#846)',
    (args) => {
      const r = parseArgs(args)
      expect(r.errors).toEqual([
        '--models に http / https の URL が含まれています。モデル ID だけを指定し、記事 URL は独立した引数にしてください。',
      ])
    },
  )

  it('正常な引数では errors が空 (#510)', () => {
    const r = parseArgs(['--models', '@cf/x', 'https://example.com/a'])
    expect(r.errors).toEqual([])
    expect(r.urls).toEqual(['https://example.com/a'])
  })
})

// #164: 本文取得失敗・空要約がエラー0件として集計される不具合の回帰テスト。
// fetchMarkdown / runModel を通信モックで差し替え、実ネットワークには一切触れない。

// 本文読み取りが signal の abort まで完了しない応答 (#287)。実 fetch と同様に abort で本文ストリームが失敗する。
function hangingBodyResponse(
  signal: AbortSignal | null | undefined,
  status = 200,
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () =>
        controller.error(new DOMException('aborted', 'AbortError')),
      )
    },
  })
  return new Response(body, { status })
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status })
}

// 指定チャンクを順に流し、何チャンク pull されたかを数える応答 (#398)。
function chunkedResponse(
  chunks: Uint8Array[],
  onCancel?: () => void,
): { res: Response; pulled: () => number } {
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const c = chunks[i++]
      if (c) controller.enqueue(c)
      else controller.close()
    },
    cancel() {
      onCancel?.()
    },
  })
  return { res: new Response(body, { status: 200 }), pulled: () => i }
}

function okResult(model: string, summary: string): ModelResult {
  return { model, summary, latencyMs: 10, foreign: [] }
}

describe('fetchMarkdown', () => {
  it('キーの有無にかかわらず Accept: text/plain を指定する (#611)', async () => {
    const original = globalThis.fetch
    const sent: Headers[] = []
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers))
      return new Response('本文', { status: 200 })
    }) as unknown as typeof fetch
    try {
      await fetchMarkdown('https://example.invalid')
      await fetchMarkdown('https://example.invalid', 'key')
      expect(sent.map((h) => h.get('accept'))).toEqual([
        'text/plain',
        'text/plain',
      ])
      expect(sent[1].get('authorization')).toBe('Bearer key')
    } finally {
      globalThis.fetch = original
    }
  })

  it('空白のみの 200 応答を取得失敗にする (#245)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('  \n ', { status: 200 })) as unknown as typeof fetch
    try {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'jina empty body',
      )
    } finally {
      globalThis.fetch = original
    }
  })

  it('Markdown Content が空のヘッダーのみ応答を取得失敗にする (#503)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        'Title: Example article\n\nURL Source: https://example.com/empty\n\nMarkdown Content:\n  \n',
        { status: 200 },
      )) as unknown as typeof fetch
    try {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'jina empty body',
      )
    } finally {
      globalThis.fetch = original
    }
  })

  it('対象ページのエラー警告がある応答を取得失敗にする (#777)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        'Title: Not Found\n\nURL Source: https://example.com/missing\n\nWarning: Target URL returned error 404: Not Found\n\nMarkdown Content:\nerror page',
        { status: 200 },
      )) as unknown as typeof fetch
    try {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'jina target error 404',
      )
    } finally {
      globalThis.fetch = original
    }
  })

  it('ラベル行だけのプレーン本文は受理する (#627)', async () => {
    const original = globalThis.fetch
    const text = 'Status: ready\nMarkdown Content:\n'
    globalThis.fetch = (async () =>
      new Response(text, { status: 200 })) as unknown as typeof fetch
    try {
      await expect(fetchMarkdown('https://example.invalid')).resolves.toBe(text)
    } finally {
      globalThis.fetch = original
    }
  })

  it('ヘッダー付きで本文がある応答は受理する (#503)', async () => {
    const original = globalThis.fetch
    const text =
      'Title: Example article\n\nURL Source: https://example.com/a\n\nMarkdown Content:\n本文です'
    globalThis.fetch = (async () =>
      new Response(text, { status: 200 })) as unknown as typeof fetch
    try {
      await expect(fetchMarkdown('https://example.invalid')).resolves.toBe(text)
    } finally {
      globalThis.fetch = original
    }
  })

  it('先頭がインデント付きの本文は、インデントを保ってモデルのプロンプトに渡す (#525)', async () => {
    const original = globalThis.fetch
    const text = '    first()\n    second()\n'
    let prompt = ''
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Response(text, { status: 200 })
      prompt = JSON.parse(init.body as string).messages[1].content
      return jsonResponse({ success: true, result: { response: '要約' } })
    }) as unknown as typeof fetch
    try {
      const md = await fetchMarkdown('https://example.invalid')
      expect(md).toBe(text)
      await runModel('acc', 'tok', 'model', md, undefined)
      expect(prompt).toContain('    first()\n    second()')
    } finally {
      globalThis.fetch = original
    }
  })

  it('非2xx 応答では未読の本文ストリームを cancel して HTTP エラーを返す (#405)', async () => {
    const original = globalThis.fetch
    let cancelled = 0
    globalThis.fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('error'))
        },
        cancel() {
          cancelled++
        },
      })
      return new Response(body, { status: 503 })
    }) as unknown as typeof fetch
    try {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'jina 503',
      )
      await Promise.resolve()
      expect(cancelled).toBe(1)
    } finally {
      globalThis.fetch = original
    }
  })

  it('非2xx 応答の cancel が拒否されても元の HTTP エラーを返す (#405)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('error'))
        },
        cancel() {
          throw new Error('cancel failed')
        },
      })
      return new Response(body, { status: 502 })
    }) as unknown as typeof fetch
    try {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'jina 502',
      )
    } finally {
      globalThis.fetch = original
    }
  })
})

// #287: signal が abort されたら reject する、永久に完了しない待機を作る。
function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () =>
      reject(new DOMException('aborted', 'AbortError')),
    )
  })
}

describe('通信タイムアウト (#287)', () => {
  it('fetchMarkdown: ヘッダー待機が期限を超えたら取得失敗にする', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      hang(init?.signal)) as unknown as typeof fetch
    try {
      await expect(
        fetchMarkdown('https://example.invalid', undefined, 20),
      ).rejects.toThrow('jina timeout after 20ms')
    } finally {
      globalThis.fetch = original
    }
  })

  it('fetchMarkdown: 本文読み取りが期限を超えたら取得失敗にする', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      Promise.resolve(
        hangingBodyResponse(init?.signal),
      )) as unknown as typeof fetch
    try {
      await expect(
        fetchMarkdown('https://example.invalid', undefined, 20),
      ).rejects.toThrow('jina timeout after 20ms')
    } finally {
      globalThis.fetch = original
    }
  })

  it('runModel: ヘッダー待機が期限を超えたら error 結果を返す', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      hang(init?.signal)) as unknown as typeof fetch
    try {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined, 20)
      expect(r.error).toBe('timeout after 20ms')
      expect(classifyResult(r)).toBe('error')
    } finally {
      globalThis.fetch = original
    }
  })

  it('runModel: 本文読み取りが期限を超えたら error 結果を返す', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      Promise.resolve(
        hangingBodyResponse(init?.signal),
      )) as unknown as typeof fetch
    try {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined, 20)
      expect(r.error).toBe('timeout after 20ms')
    } finally {
      globalThis.fetch = original
    }
  })

  it('runModel: 非2xx の本文読み取りが期限を超えてもステータスを残す (#571)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      Promise.resolve(
        hangingBodyResponse(init?.signal, 503),
      )) as unknown as typeof fetch
    try {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined, 20)
      expect(r.error).toBe('http 503: timeout after 20ms')
      expect(classifyResult(r)).toBe('error')
    } finally {
      globalThis.fetch = original
    }
  })

  it('runModel: 本番の期限 (30 秒) を超える応答は error にする (#758)', async () => {
    const original = globalThis.fetch
    vi.useFakeTimers()
    // 31 秒後に成功応答を返す。期限が先に来れば abort で reject する
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('aborted')),
        )
        setTimeout(
          () =>
            resolve(
              new Response(
                JSON.stringify({
                  success: true,
                  result: { response: '要約です。' },
                }),
              ),
            ),
          31_000,
        )
      })) as unknown as typeof fetch
    try {
      const pending = runModel('acc', 'tok', 'model', 'body', undefined)
      await vi.advanceTimersByTimeAsync(31_000)
      const r = await pending
      expect(r.error).toBe('timeout after 30000ms')
      expect(classifyResult(r)).toBe('error')
    } finally {
      vi.useRealTimers()
      globalThis.fetch = original
    }
  })

  it('取得がタイムアウトしても後続記事の処理を続ける', async () => {
    const report = await buildReport(
      ['https://a.test', 'https://b.test'],
      ['m'],
      {
        fetchMarkdown: async (url) => {
          if (url === 'https://a.test')
            throw new Error('jina timeout after 20ms')
          return 'Title: B\n本文'.repeat(10)
        },
        runModel: async (model) => okResult(model, '有効な要約'),
      },
    )
    expect(report).toContain('本文取得失敗: jina timeout after 20ms')
    expect(report).toContain('本文取得失敗: 1/2')
    expect(report).toContain('有効な要約')
  })
})

describe('受信バイト上限 (#398)', () => {
  const enc = new TextEncoder()

  async function withFetch<T>(res: Response, fn: () => Promise<T>): Promise<T> {
    const original = globalThis.fetch
    globalThis.fetch = (async () => res) as unknown as typeof fetch
    try {
      return await fn()
    } finally {
      globalThis.fetch = original
    }
  }

  it('fetchMarkdown: Content-Length が上限超過なら読まずに取得失敗にする', async () => {
    const { res, pulled } = chunkedResponse([enc.encode('x')])
    const big = new Response(res.body, {
      status: 200,
      headers: { 'content-length': String(10 * 1024 * 1024) },
    })
    await withFetch(big, async () => {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'jina response too large',
      )
    })
    expect(pulled()).toBeLessThanOrEqual(1)
  })

  it('fetchMarkdown: 複数チャンクの累計が上限を超えたら打ち切る', async () => {
    const chunk = new Uint8Array(600 * 1024).fill(0x61)
    const { res, pulled } = chunkedResponse([chunk, chunk, chunk, chunk])
    await withFetch(res, async () => {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'jina response too large',
      )
    })
    expect(pulled()).toBeLessThan(4)
  })

  it('fetchMarkdown: 上限以内の正常応答は受理する', async () => {
    const { res } = chunkedResponse([
      enc.encode('Title: A\n'),
      enc.encode('本文'),
    ])
    await withFetch(res, async () => {
      await expect(fetchMarkdown('https://example.invalid')).resolves.toBe(
        'Title: A\n本文',
      )
    })
  })

  it('runModel: 巨大な単一チャンクは error 結果にする', async () => {
    const { res } = chunkedResponse([new Uint8Array(1024 * 1024).fill(0x61)])
    await withFetch(res, async () => {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined)
      expect(r.error).toContain('response too large')
      expect(classifyResult(r)).toBe('error')
    })
  })

  it('runModel: 複数チャンクの累計超過は error 結果にする', async () => {
    const chunk = new Uint8Array(100 * 1024).fill(0x61)
    const { res, pulled } = chunkedResponse([chunk, chunk, chunk, chunk, chunk])
    await withFetch(res, async () => {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined)
      expect(r.error).toContain('response too large')
    })
    expect(pulled()).toBeLessThan(5)
  })
})

describe('不正 UTF-8 の拒否 (#401)', () => {
  const enc = new TextEncoder()

  async function withFetch<T>(res: Response, fn: () => Promise<T>): Promise<T> {
    const original = globalThis.fetch
    globalThis.fetch = (async () => res) as unknown as typeof fetch
    try {
      return await fn()
    } finally {
      globalThis.fetch = original
    }
  }

  const modelBody = (response: string) =>
    enc.encode(JSON.stringify({ success: true, result: { response } }))

  it('fetchMarkdown: 不正 UTF-8 の本文は取得失敗にする', async () => {
    const res = new Response(new Uint8Array([65, 255, 66]), { status: 200 })
    await withFetch(res, async () => {
      await expect(fetchMarkdown('https://example.invalid')).rejects.toThrow(
        'invalid UTF-8',
      )
    })
  })

  it('fetchMarkdown: 日本語・絵文字・明示的な U+FFFD は受理する', async () => {
    const res = new Response(enc.encode('本文 😀 �'), { status: 200 })
    await withFetch(res, async () => {
      await expect(fetchMarkdown('https://example.invalid')).resolves.toBe(
        '本文 😀 �',
      )
    })
  })

  it('runModel: 不正 UTF-8 の応答は error 結果にする', async () => {
    const head = enc.encode('{"success":true,"result":{"response":"')
    const tail = enc.encode('"}}')
    const bytes = new Uint8Array([...head, 255, ...tail])
    await withFetch(new Response(bytes, { status: 200 }), async () => {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined)
      expect(r.error).toContain('invalid UTF-8')
      expect(r.summary).toBe('')
      expect(classifyResult(r)).toBe('error')
    })
  })

  it.each([
    [299, undefined],
    [300, 'response truncated (max_tokens)'],
  ])(
    'runModel: completion_tokens=%i の判定は本番と同じ (#778)',
    async (used, error) => {
      const body = JSON.stringify({
        success: true,
        result: { response: '要約', usage: { completion_tokens: used } },
      })
      await withFetch(new Response(body, { status: 200 }), async () => {
        const r = await runModel('acc', 'tok', 'model', 'body', undefined)
        expect(r.error).toBe(error)
      })
    },
  )

  it('runModel: 日本語・絵文字・明示的な U+FFFD は受理する', async () => {
    const res = new Response(modelBody('要約 😀 �'), { status: 200 })
    await withFetch(res, async () => {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined)
      expect(r.error).toBeUndefined()
      expect(r.summary).toBe('要約 😀 �')
    })
  })
})

describe('runModel', () => {
  // #282: ヘッダー受信 (t=10) 後に本文読み取りが遅れる (t=110) 応答を再現する。
  async function latencyFor(res: {
    ok: boolean
    status: number
    body: unknown
  }): Promise<number> {
    let now = 0
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      now = 10
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          now = 110
          controller.enqueue(new TextEncoder().encode(JSON.stringify(res.body)))
          controller.close()
        },
      })
      return new Response(stream, { status: res.status })
    }) as unknown as typeof fetch
    try {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined)
      return r.latencyMs
    } finally {
      globalThis.fetch = original
      spy.mockRestore()
    }
  }

  it('成功時のレイテンシに本文読み取り時間を含める', async () => {
    expect(
      await latencyFor({
        ok: true,
        status: 200,
        body: { success: true, result: { response: 'ok' } },
      }),
    ).toBe(110)
  })

  it('API エラー時のレイテンシにも本文読み取り時間を含める', async () => {
    expect(
      await latencyFor({
        ok: false,
        status: 500,
        body: { success: false, errors: [{ message: 'boom' }] },
      }),
    ).toBe(110)
  })

  it.each([{ unexpected: 'payload' }, 42, true, ['a']])(
    '非文字列の response %j を要約として受理せずエラーにする (#285)',
    async (response) => {
      const original = globalThis.fetch
      globalThis.fetch = (async () =>
        jsonResponse({
          success: true,
          result: { response },
        })) as unknown as typeof fetch
      try {
        const r = await runModel('acc', 'tok', 'model', 'body', undefined)
        expect(r.error).toContain('non-string response')
        expect(classifyResult(r)).toBe('error')
      } finally {
        globalThis.fetch = original
      }
    },
  )

  it.each([
    [SUMMARY_MAX_CHARS, undefined],
    [SUMMARY_MAX_CHARS + 1, 'summary too long'],
  ])(
    '要約長 %i 文字を本番と同じ上限で判定する (#303)',
    async (length, expectedError) => {
      const original = globalThis.fetch
      globalThis.fetch = (async () =>
        jsonResponse({
          success: true,
          result: { response: 'a'.repeat(length) },
        })) as unknown as typeof fetch
      try {
        const r = await runModel('acc', 'tok', 'model', 'body', undefined)
        if (expectedError) {
          expect(r.error).toContain(expectedError)
          expect(classifyResult(r)).toBe('error')
        } else {
          expect(r.error).toBeUndefined()
          expect(classifyResult(r)).not.toBe('error')
        }
      } finally {
        globalThis.fetch = original
      }
    },
  )

  it.each([
    ['孤立上位サロゲート', `要約${String.fromCharCode(0xd800)}`, true],
    ['孤立下位サロゲート', `${String.fromCharCode(0xdc00)}要約`, true],
    ['正常なサロゲートペア', '要約😀', false],
    ['明示的な U+FFFD', '要約�', false],
  ])(
    '%s を本番と同じ基準で判定する (#395)',
    async (_name, response, rejected) => {
      const original = globalThis.fetch
      globalThis.fetch = (async () =>
        jsonResponse({
          success: true,
          result: { response },
        })) as unknown as typeof fetch
      try {
        const r = await runModel('acc', 'tok', 'model', 'body', undefined)
        if (rejected) {
          expect(r.error).toContain('lone surrogate')
          expect(r.summary).toBe('')
          expect(classifyResult(r)).toBe('error')
        } else {
          expect(r.error).toBeUndefined()
          expect(classifyResult(r)).toBe('ok')
        }
      } finally {
        globalThis.fetch = original
      }
    },
  )

  it.each([
    ['音節', '要約 가', ['Hangul']],
    ['字母', '要約 ᄀ', ['Hangul']],
    ['互換字母 1 文字', '要約 ㄱ', ['Hangul']],
    ['互換字母の連続', '要約 ㅋㅋㅋ', ['Hangul']],
    ['日本語のみ', '日本語の要約', []],
  ])(
    'Hangul の%sを判定してレポートに集計する (#847)',
    async (_name, response, foreign) => {
      const original = globalThis.fetch
      globalThis.fetch = (async () =>
        jsonResponse({
          success: true,
          result: { response },
        })) as unknown as typeof fetch
      try {
        const r = await runModel('acc', 'tok', 'model-a', 'body', undefined)
        expect(r.foreign).toEqual(foreign)

        const report = await buildReport(
          ['https://hangul.example'],
          ['model-a'],
          {
            fetchMarkdown: async () => 'Title: Hangul\n本文'.repeat(10),
            runModel: async () => r,
          },
        )
        const hit = foreign.length > 0
        expect(report.includes('⚠ 他言語混入: Hangul')).toBe(hit)
        expect(report).toMatch(
          new RegExp(`\\| \`model-a\` \\|.*\\| ${hit ? 1 : 0}/1 \\|`),
        )
      } finally {
        globalThis.fetch = original
      }
    },
  )

  it('response 欠落は空要約のまま扱う (#285)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      jsonResponse({ success: true, result: {} })) as unknown as typeof fetch
    try {
      const r = await runModel('acc', 'tok', 'model', 'body', undefined)
      expect(r.error).toBeUndefined()
      expect(classifyResult(r)).toBe('empty')
    } finally {
      globalThis.fetch = original
    }
  })

  it.each([
    [
      'message と code',
      [{ code: 1000, message: 'boom' }],
      'api success=false (http 200): boom (code 1000)',
    ],
    [
      'code のみ',
      [{ code: 1000 }],
      'api success=false (http 200): (code 1000)',
    ],
    [
      'message のみ',
      [{ message: 'boom' }],
      'api success=false (http 200): boom',
    ],
    ['空の errors', [], 'api success=false (http 200)'],
    ['errors なし', undefined, 'api success=false (http 200)'],
  ])(
    'HTTP 200 の API 失敗 (%s) は理由とコードを残す (#628)',
    async (_name, errors, expected) => {
      const original = globalThis.fetch
      globalThis.fetch = (async () =>
        jsonResponse({ success: false, errors })) as unknown as typeof fetch
      try {
        const r = await runModel('acc', 'tok', 'model', 'body', undefined)
        expect(r.error).toBe(expected)
        expect(classifyResult(r)).toBe('error')
      } finally {
        globalThis.fetch = original
      }
    },
  )

  it.each([
    ['HTML 本文', '<html>Bad Gateway</html>', 'http 502'],
    ['空本文', '', 'http 502'],
    ['JSON の null', 'null', 'http 502'],
    [
      'JSON の API エラー',
      '{"success":false,"errors":[{"message":"boom"}]}',
      'http 502: boom',
    ],
  ])(
    '非 2xx の %s はステータスと API メッセージを残す (#526, #542)',
    async (_name, body, expected) => {
      const original = globalThis.fetch
      globalThis.fetch = (async () =>
        new Response(body, { status: 502 })) as unknown as typeof fetch
      try {
        const r = await runModel('acc', 'tok', 'model', 'body', undefined)
        expect(r.error).toBe(expected)
        expect(classifyResult(r)).toBe('error')
      } finally {
        globalThis.fetch = original
      }
    },
  )
})

describe('classifyResult', () => {
  it('空要約を成功 (日本語のみ) ではなく失敗として分類する', () => {
    expect(classifyResult(okResult('m', ''))).toBe('empty')
    expect(classifyResult(okResult('m', '   \n  '))).toBe('empty')
  })

  it('非空・他言語なしを成功として分類する', () => {
    expect(classifyResult(okResult('m', '要約本文'))).toBe('ok')
  })

  it('error フィールドがあればエラーとして分類する', () => {
    expect(
      classifyResult({
        model: 'm',
        summary: '',
        latencyMs: 5,
        foreign: [],
        error: 'boom',
      }),
    ).toBe('error')
  })
})

describe('buildReport', () => {
  const models = ['model-a', 'model-b']

  it('JSON の API エラーは HTTP ステータスとメッセージの両方をレポートに残す (#542)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('{"success":false,"errors":[{"message":"rate limit"}]}', {
        status: 429,
      })) as unknown as typeof fetch
    try {
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () => '本文',
        runModel: (model, md, title) =>
          runModel('acc', 'tok', model, md, title),
      })

      expect(report).toContain('❌ error: http 429: rate limit')
    } finally {
      globalThis.fetch = original
    }
  })

  it('単一行エラーの末尾の番号記号は引用に全文が残り「(空)」にならない (#632)', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ message: 'Unsupported model revision #' }],
        }),
        { status: 503 },
      )) as unknown as typeof fetch
    try {
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () => '本文',
        runModel: (model, md, title) =>
          runModel('acc', 'tok', model, md, title),
      })

      expect(report).toContain('\n> http 503: Unsupported model revision #\n')
      expect(report).not.toContain('> (空)')
    } finally {
      globalThis.fetch = original
    }
  })

  it.each([
    ['CR', '\r'],
    ['CRLF', '\r\n'],
    ['LF', '\n'],
  ])(
    '%s 区切りの API エラーは見出しを1行に保ち全文を引用する (#578)',
    async (_name, eol) => {
      const message = ['Model unavailable', 'Check status', 'Retry later'].join(
        eol,
      )
      const original = globalThis.fetch
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ message }] }),
          { status: 503 },
        )) as unknown as typeof fetch
      try {
        const report = await buildReport(
          ['https://example.com/a'],
          ['model-a'],
          {
            fetchMarkdown: async () => '本文',
            runModel: (model, md, title) =>
              runModel('acc', 'tok', model, md, title),
          },
        )

        expect(report).toMatch(
          /### `model-a` — \d+ms — ❌ error: http 503: Model unavailable\n\n> http 503: Model unavailable\n> Check status\n> Retry later\n\n## 集計/,
        )
      } finally {
        globalThis.fetch = original
      }
    },
  )

  it.each([
    ['CR', '\r'],
    ['CRLF', '\r\n'],
    ['LF', '\n'],
  ])('%s 区切りの要約は空行を含む全行を引用する (#546)', async (_name, eol) => {
    const summary = `First paragraph.${eol}${eol}Second paragraph.`
    const report = await buildReport(['https://example.com/a'], ['model-a'], {
      fetchMarkdown: async () => '本文',
      runModel: async (model) => okResult(model, summary),
    })

    expect(report).toContain('> First paragraph.\n> \n> Second paragraph.\n')
  })

  it('Title が空なら本文見出しは表示にだけ使い、モデルにはタイトルを渡さない (#536)', async () => {
    const runStub = vi.fn(async (model: string) => okResult(model, '要約'))
    const report = await buildReport(['https://example.com/a'], ['model-a'], {
      fetchMarkdown: async () =>
        'Title:\nURL Source: https://example.com/a\nMarkdown Content:\n# First Section\n本文',
      runModel: runStub,
    })

    expect(runStub).toHaveBeenCalledWith(
      'model-a',
      expect.any(String),
      undefined,
    )
    expect(report).toContain('## First Section')
  })

  it('ラベル行だけのプレーン本文はモデルへの入力に渡る (#627)', async () => {
    const original = globalThis.fetch
    const text = 'Status: ready\nMarkdown Content:\n'
    globalThis.fetch = (async () =>
      new Response(text, { status: 200 })) as unknown as typeof fetch
    const runStub = vi.fn(async (model: string) => okResult(model, '要約'))
    try {
      await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown,
        runModel: runStub,
      })
    } finally {
      globalThis.fetch = original
    }

    expect(runStub).toHaveBeenCalledWith(
      'model-a',
      expect.stringContaining('Status: ready'),
      undefined,
    )
  })

  it.each([
    ['Release #', 'Release \\#'],
    ['Release ##', 'Release \\##'],
    ['##', '\\##'],
    ['C#', 'C#'],
    ['Issue #1', 'Issue #1'],
  ])(
    '末尾の番号記号が見出しから消えないようにする: %j (#600)',
    async (title, heading) => {
      const runStub = vi.fn(async (model: string) => okResult(model, '要約'))
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () => `Title: ${title}\nMarkdown Content:\n本文`,
        runModel: runStub,
      })

      expect(report).toContain(`\n## ${heading}\n`)
      expect(runStub).toHaveBeenCalledWith('model-a', expect.any(String), title)
    },
  )

  it.each([
    ['# Release # ', 'Release \\#'],
    ['# Release ##　', 'Release \\##'],
    ['# # ', '\\#'],
    ['# Release # #', 'Release \\#'],
    ['# Release #', 'Release'],
    ['# Release ##  ', 'Release'],
    ['# C#', 'C#'],
    ['# Release \\#', 'Release \\#'],
  ])(
    '本文見出し由来の末尾の番号記号を閉じ記号と区別する: %j (#604)',
    async (body, heading) => {
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () => `Title:\nMarkdown Content:\n${body}\n本文`,
        runModel: async (model) => okResult(model, '要約'),
      })

      expect(report).toContain(`\n## ${heading}\n`)
    },
  )

  it.each([
    ['#\nOrdinary paragraph\n\n# Actual heading\nBody', 'Actual heading'],
    ['# \r\nOrdinary paragraph\r\n\r\n# Actual heading\r\n', 'Actual heading'],
    ['#  ##\nOrdinary paragraph\n# Actual heading', 'Actual heading'],
    ['#\nOrdinary paragraph', 'https://example.com/a'],
    ['#   ###\n\n# Main title\nBody', 'Main title'],
  ])(
    '空の見出しの次行を記事見出しにしない: %j (#581, #642)',
    async (body, heading) => {
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () => `Title:\nMarkdown Content:\n${body}`,
        runModel: async (model) => okResult(model, '要約'),
      })

      expect(report).toContain(`\n## ${heading}\n`)
    },
  )

  it.each([
    ['~~~sh\n# Enable debug logging\n~~~\n\n# Installation', 'Installation'],
    ['```sh\r\n# comment\r\n```\r\n# Installation\r\n', 'Installation'],
    ['  ````\n```\n# comment\n````\n# Installation', 'Installation'],
    [
      '~~~\n```\n# comment\n~~~ not-a-close\n# still code\n~~~\n# After',
      'After',
    ],
    ['``` inline ``` text\n# Installation', 'Installation'],
    ['~~~sh\n# comment\n~~~\nBody', 'https://example.com/a'],
    ['```sh\n# unclosed', 'https://example.com/a'],
  ])(
    'コードブロック内の行を記事見出しにしない: %j (#587)',
    async (body, heading) => {
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () => `Title:\nMarkdown Content:\n${body}`,
        runModel: async (model) => okResult(model, '要約'),
      })

      expect(report).toContain(`\n## ${heading}\n`)
    },
  )

  it.each([
    ['Intro\n\n # Article title', 'Article title'],
    ['Intro\n\n  # Article title', 'Article title'],
    ['Intro\n\n   # Article title', 'Article title'],
    ['Intro\n\n    # Indented code', 'https://example.com/a'],
    ['Intro\n\n\t# Indented code', 'https://example.com/a'],
    ['```\n   # comment\n```\nBody', 'https://example.com/a'],
  ])(
    '見出しの字下げは半角スペース3個まで受理する: %j (#592)',
    async (body, heading) => {
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () => `Title:\nMarkdown Content:\n${body}`,
        runModel: async (model) => okResult(model, '要約'),
      })

      expect(report).toContain(`\n## ${heading}\n`)
    },
  )

  it.each([
    ['~~~sh\n# shell comment\n~~~\n# Article'],
    ['\uFEFF~~~sh\n# shell comment\n~~~\n# Article'],
    ['# Article'],
    ['\uFEFF# Article'],
  ])(
    '本文先頭の BOM の有無によらず記事見出しを選ぶ: %j (#848)',
    async (body) => {
      const report = await buildReport(['https://example.com/a'], ['model-a'], {
        fetchMarkdown: async () =>
          `Title:\nURL Source: https://example.com/a\nMarkdown Content:\n${body}`,
        runModel: async (model) => okResult(model, '要約'),
      })

      expect(report).toContain('\n## Article\n')
    },
  )

  it.each([
    ['CRLF', '\r\n'],
    ['CR', '\r'],
    ['LF', '\n'],
  ])(
    '%s 区切りの本文取得エラーは空行を含め全行を単一の引用に収める (#596)',
    async (_name, eol) => {
      const report = await buildReport(['https://a.example'], models, {
        fetchMarkdown: async () => {
          throw new Error(['read failed', '', 'second line'].join(eol))
        },
        runModel: async (model) => okResult(model, '要約'),
      })

      expect(report).toContain(
        '\n\n> ⚠ 本文取得失敗: read failed\n> \n> second line\n\n## 集計',
      )
    },
  )

  it('全件本文取得失敗のとき、モデル実行0回・比較不成立を集計に反映する', async () => {
    const report = await buildReport(
      ['https://a.example', 'https://b.example'],
      models,
      {
        fetchMarkdown: async () => {
          throw new Error('jina 503')
        },
        runModel: async () => {
          throw new Error('runModel は呼ばれないはず')
        },
      },
    )

    expect(report).toContain('本文取得失敗: 2/2')
    expect(report).toContain('比較は不成立')
    // 実行0件なので平均レイテンシ・言語混入率は N/A、エラー欄は0のまま (未実行と混同しない)
    expect(report).toMatch(
      /\| `model-a` \| 0\/2 \| 2 \| 0 \| 0 \| 0 \| N\/A\(未実行\) \| N\/A・未評価 \|/,
    )
  })

  it('全件空要約のとき、有効評価0件・空要約カウントに反映し成功扱いしない', async () => {
    const urls = Array.from(
      { length: 5 },
      (_, i) => `https://example.invalid/${i}`,
    )
    const report = await buildReport(urls, ['test-model'], {
      fetchMarkdown: async () => 'Title: Offline fixture\n本文'.repeat(10),
      runModel: async (model) => okResult(model, ''),
    })

    expect(report).toContain('本文取得失敗: 0/5')
    expect(report).toContain('比較は不成立')
    expect(report).not.toContain('✅ 検査対象の文字混入なし')
    expect(report).toMatch(
      /\| `test-model` \| 5\/5 \| 0 \| 0 \| 5 \| 0 \| \d+ms \| N\/A・未評価 \|/,
    )
  })

  it('英語だけの要約を日本語のみと断定せず、検査範囲を明示する (#246)', async () => {
    const report = await buildReport(['https://en.example'], ['model-a'], {
      fetchMarkdown: async () => 'Title: English\n本文'.repeat(10),
      runModel: async (model) => okResult(model, 'This is an English summary.'),
    })

    expect(report).not.toContain('日本語のみ')
    expect(report).toContain('✅ 検査対象の文字混入なし')
  })

  it.each(['', '   \n  '])(
    '空本文 %j はモデルを呼ばず本文取得失敗として集計する (#245)',
    async (body) => {
      let calls = 0
      const report = await buildReport(['https://empty.example'], ['model-a'], {
        fetchMarkdown: async () => body,
        runModel: async (model) => {
          calls++
          return okResult(model, '要約')
        },
      })

      expect(calls).toBe(0)
      expect(report).toContain('本文取得失敗: 1/1')
      expect(report).toContain('比較は不成立')
      expect(report).not.toContain('✅ 検査対象の文字混入なし')
    },
  )

  it('本文取得成功・失敗が混在するとき、有効評価件数を正しい分母で集計する', async () => {
    const urls = [
      'https://ok.example/1',
      'https://fail.example',
      'https://ok.example/2',
    ]
    const report = await buildReport(urls, ['model-a'], {
      fetchMarkdown: async (url) => {
        if (url.includes('fail')) throw new Error('jina 503')
        return 'Title: OK\n本文'
      },
      runModel: async (model) => okResult(model, '有効な要約'),
    })

    expect(report).toContain('本文取得失敗: 1/3')
    expect(report).not.toContain('比較は不成立')
    // 実行は2回 (取得成功分のみ)、有効評価も2件、分母はurls.lengthの3ではない
    expect(report).toMatch(
      /\| `model-a` \| 2\/3 \| 1 \| 0 \| 0 \| 2 \| \d+ms \| 0\/2 \|/,
    )
  })

  it('本番の要約対象外の入力を取得失敗と区別し、モデル数で二重計上せず数える (#797)', async () => {
    const bodies: Record<string, string> = {
      at: 'a'.repeat(200),
      over: 'a'.repeat(201),
      // 絵文字は UTF-16 で 2 単位なので 101 個 = 202 単位は対象外にしない
      emoji: '😀'.repeat(101),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const body = bodies[input.split('/').at(-1) ?? '']
        return body === undefined
          ? new Response('', { status: 503 })
          : new Response(body)
      }),
    )
    const runModel = vi.fn(async (model: string) => okResult(model, '要約'))
    try {
      const report = await buildReport(
        ['at', 'over', 'emoji', 'fail'].map((p) => `https://example.com/${p}`),
        ['model-a', 'model-b'],
        { fetchMarkdown: (url) => fetchMarkdown(url), runModel },
      )

      expect(report).toContain('- 本文取得失敗: 1/4')
      expect(report).toContain(
        '- 本番の要約対象外 (本文 200 文字以下, UTF-16 コード単位): 1/3 (分母は取得成功件数。下表の集計に含む)',
      )
      // 対象外の入力もモデルに渡し、集計に含める
      expect(runModel).toHaveBeenCalledTimes(6)
      expect(report).toMatch(/\| `model-a` \| 3\/4 \| 1 \| 0 \| 0 \| 3 \|/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('要約対象外の判定に Jina のメタデータ部を数えない (#828)', async () => {
    const header = `Title: ${'T'.repeat(100)}\n\nURL Source: https://example.com/${'p'.repeat(100)}\n\nMarkdown Content:\n`
    const report = await buildReport(
      ['https://example.com/at', 'https://example.com/over'],
      ['model-a'],
      {
        fetchMarkdown: async (url) =>
          `${header}${'a'.repeat(url.endsWith('/at') ? 200 : 201)}\n`,
        runModel: async (model) => okResult(model, '要約'),
      },
    )

    expect(report).toContain(
      '- 本番の要約対象外 (本文 200 文字以下, UTF-16 コード単位): 1/2',
    )
  })

  it('モデルには Jina のメタデータ部を除いた本文を渡す (#834)', async () => {
    const article = 'B'.repeat(201)
    const runModel = vi.fn(async (model: string, _md: string) =>
      okResult(model, '要約'),
    )
    await buildReport(['https://example.com/article'], ['model-a'], {
      fetchMarkdown: async () =>
        `Title: T\n\nURL Source: https://example.com/${'a'.repeat(6000)}\n\nMarkdown Content:\n${article}`,
      runModel,
    })

    expect(runModel.mock.calls[0]?.[1]).toBe(article)
  })

  it('モデルの重複指定を一意化し、二重実行と負の未実行件数を防ぐ (#299)', async () => {
    const runModel = vi.fn(async (model: string) => okResult(model, '要約'))
    const report = await buildReport(
      ['https://example.com/article'],
      ['model-a', 'model-b', 'model-a'],
      { fetchMarkdown: async () => 'Title: Example\n本文', runModel },
    )

    expect(runModel).toHaveBeenCalledTimes(2)
    expect(report.match(/^\| `model-a` \|/gm)).toHaveLength(1)
    expect(report).toMatch(/\| `model-a` \| 1\/1 \| 0 \|/)
    expect(report).not.toContain('| -1 |')
  })
})
