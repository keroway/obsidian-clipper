import { describe, expect, it } from 'vitest'
import { extractJinaTitle } from './jina-body'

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
})
