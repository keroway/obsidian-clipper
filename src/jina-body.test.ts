import { describe, expect, it } from 'vitest'
import { extractJinaTitle, isJinaHeaderOnly } from './jina-body'

describe('isJinaHeaderOnly (#790)', () => {
  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('treats %s as a line break before the separator', (_name, eol) => {
    expect(
      isJinaHeaderOnly(
        ['Title: T', 'Actual article text', 'Markdown Content:'].join(eol),
      ),
    ).toBe(false)
    expect(
      isJinaHeaderOnly(
        [
          'Title: T',
          '',
          'URL Source: https://example.com/a',
          '',
          'Markdown Content:',
          '',
        ].join(eol),
      ),
    ).toBe(true)
  })
})

describe('extractJinaTitle (#512)', () => {
  it('takes the Title header', () => {
    expect(
      extractJinaTitle(
        'Title: Real\n\nURL Source: https://example.com/a\n\nMarkdown Content:\nBody',
      ),
    ).toBe('Real')
  })

  it('ignores a Title line in the body when the header has no Title', () => {
    expect(
      extractJinaTitle(
        'URL Source: https://example.com/a\n\nMarkdown Content:\nTitle: in body\nText',
      ),
    ).toBeUndefined()
  })

  it('ignores a body Title line when the header Title is empty (#280)', () => {
    expect(
      extractJinaTitle(
        'Title:\nURL Source: https://example.com/a\n\nMarkdown Content:\nTitle: in body',
      ),
    ).toBeUndefined()
  })

  it('takes a leading Title when there is no Markdown Content separator', () => {
    expect(extractJinaTitle('Title: Plain\n\nBody')).toBe('Plain')
    expect(extractJinaTitle('\n\nTitle: Plain\nAuthor: A\n\nBody')).toBe(
      'Plain',
    )
  })

  it('ignores a Title line after the first paragraph without a separator (#636)', () => {
    expect(
      extractJinaTitle(
        'An article about bibliographies.\n\nTitle: Example book\nAuthor: Example Author',
      ),
    ).toBeUndefined()
  })

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('treats %s as a line break without a separator (#693)', (_name, eol) => {
    expect(
      extractJinaTitle(
        ['Article introduction', '', 'Title: Sample field', 'Author: A'].join(
          eol,
        ),
      ),
    ).toBeUndefined()
    expect(
      extractJinaTitle(['Title: Plain', 'Author: A', '', 'Body'].join(eol)),
    ).toBe('Plain')
  })

  it('does not treat a body label with a value as the separator (#639)', () => {
    expect(
      extractJinaTitle(
        'Article introduction\n\nTitle: Sample field\nMarkdown Content: sample value\nActual article text',
      ),
    ).toBeUndefined()
  })

  it('does not adopt a later paragraph Title when only generic labels precede the separator (#646)', () => {
    expect(
      extractJinaTitle(
        'Status: ready\n\nTitle: Sample field\nMarkdown Content:\nActual article text',
      ),
    ).toBeUndefined()
  })

  it('keeps the Title of a real header with URL Source before the separator (#646)', () => {
    expect(
      extractJinaTitle(
        'Title: Actual title\n\nURL Source: https://example.com/a\n\nMarkdown Content:\nBody',
      ),
    ).toBe('Actual title')
  })
})
