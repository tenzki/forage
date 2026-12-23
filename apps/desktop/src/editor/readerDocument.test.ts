import { describe, expect, it } from 'vitest'
import { parseInline, parseReaderMarkdown, parseReaderResponse } from './readerDocument'

const BASE = 'https://zettelkasten.de/introduction/'

describe('reader document', () => {
  it.each(['', '# Just a title', '![Hero](/hero.jpg)', '[Home](/)\n\n[Pricing](/pricing)', 'Join us\n\nGet started'])(
    'rejects an extraction without article text (%s)', body => {
      expect(() => parseReaderResponse(body, BASE)).toThrow(/readable article/u)
    },
  )

  it('recognizes a landing page with paragraphs interspersed with labels and calls to action', () => {
    const body = [
      'Title: Studio • Software Development',
      'Markdown Content:',
      'Software Development',
      '## Digital products.Built faster.',
      'We build products from concept to launch with a team of designers and engineers.',
      '50+ products shipped 5/5 on Clutch Since 2017',
      'RESULTS',
      '## What we shipped',
      'We partnered with a growing company to design a new app and help them scale.',
      '[View project](/project)',
      '[All projects](/work)',
      'WHO WE WORK WITH',
      '## Startups',
      'We help founders launch a first version, learn from users and improve the product.',
      '[Our services](/services)',
    ].join('\n\n')
    expect(() => parseReaderResponse(body, BASE)).toThrow(/readable article/u)
  })

  it('keeps short posts on a root URL and removes a repeated title with a site suffix', () => {
    const doc = parseReaderResponse('Title: A brief note | Blog\nMarkdown Content:\n# A brief note\n\nToday I learned to [make tea](/tea).', 'https://example.com/')
    expect(doc.blocks.map(block => block.type)).toEqual(['paragraph'])
    expect(doc.blocks[0]).toMatchObject({ content: expect.arrayContaining([expect.objectContaining({ type: 'link' })]) })
  })

  it('reads the title, source and body from a Jina response', () => {
    const doc = parseReaderResponse([
      'Title: Introduction to the Zettelkasten Method',
      'URL Source: https://zettelkasten.de/introduction/',
      'Published Time: 2026-03-01',
      '',
      'Markdown Content:',
      '# Introduction to the Zettelkasten Method',
      '',
      'A Zettelkasten is a personal tool for thinking and writing.',
      '',
      '## The principle of atomicity',
      '',
      '- One idea per note',
      '- Links earn their place',
    ].join('\n'), BASE, 0)

    expect(doc.title).toBe('Introduction to the Zettelkasten Method')
    expect(doc.host).toBe('zettelkasten.de')
    expect(doc.published).toBe('2026-03-01')
    // The repeated title heading is dropped; the header already shows it.
    expect(doc.blocks.map((block) => block.type)).toEqual(['paragraph', 'heading', 'list'])
    expect(doc.minutes).toBe(1)
  })

  it('keeps safe links, drops images and unsafe schemes', () => {
    expect(parseInline('See [the guide](/guide) ![logo](/logo.png) and [bad](javascript:alert(1))', BASE)).toEqual([
      { type: 'text', text: 'See ' },
      { type: 'link', href: 'https://zettelkasten.de/guide', children: [{ type: 'text', text: 'the guide' }] },
      { type: 'text', text: '  and ' },
      { type: 'text', text: 'bad' },
      { type: 'text', text: ')' },
    ])
  })

  it('parses emphasis, code, quotes, rules and fenced code', () => {
    const blocks = parseReaderMarkdown([
      'Some **bold** and *soft* with `code`.',
      '',
      '> Quoted line',
      '',
      '---',
      '',
      '```',
      'const x = 1',
      '```',
    ].join('\n'), BASE)
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'quote', 'rule', 'code'])
    expect(blocks[0]).toEqual({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Some ' },
        { type: 'strong', children: [{ type: 'text', text: 'bold' }] },
        { type: 'text', text: ' and ' },
        { type: 'em', children: [{ type: 'text', text: 'soft' }] },
        { type: 'text', text: ' with ' },
        { type: 'code', text: 'code' },
        { type: 'text', text: '.' },
      ],
    })
  })
})
