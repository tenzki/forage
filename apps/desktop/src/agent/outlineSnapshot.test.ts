import { describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import {
  BulletAttributes,
  OutlinerKeymap,
} from '../editor/extensions'
import { BulletNote } from '../editor/bulletNote'
import {
  GeneratedImage,
  GeneratedImageItem,
  OutlineBulletList,
  OutlineListItem,
} from '../editor/generatedImage'
import { buildOutlineSnapshot } from './outlineSnapshot'

function makeEditor(content: object): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: [
      StarterKit.configure({ bulletList: false, listItem: false }),
      OutlineListItem,
      OutlineBulletList,
      GeneratedImageItem,
      GeneratedImage,
      BulletAttributes,
      BulletNote,
      OutlinerKeymap,
    ],
    content,
  })
}

describe('buildOutlineSnapshot', () => {
  it('serialises all text bullets with correct depth and ancestry', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              attrs: { nodeId: 'a', nodeType: 'user' },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Root note' }] }],
            },
            {
              type: 'listItem',
              attrs: { nodeId: 'b', nodeType: 'user' },
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Second root' }] },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      attrs: { nodeId: 'c', nodeType: 'user' },
                      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Child of second' }] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })

    const snapshot = buildOutlineSnapshot(editor.state.doc)

    expect(snapshot).toEqual([
      { nodeId: 'a', text: 'Root note', depth: 0, ancestorTexts: [] },
      { nodeId: 'b', text: 'Second root', depth: 0, ancestorTexts: [] },
      { nodeId: 'c', text: 'Child of second', depth: 1, ancestorTexts: ['Second root'] },
    ])
  })

  it('skips empty AI placeholder bullets', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              attrs: { nodeId: 'x', nodeType: 'ai' },
              content: [{ type: 'paragraph' }],
            },
            {
              type: 'listItem',
              attrs: { nodeId: 'y', nodeType: 'user' },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Real note' }] }],
            },
          ],
        },
      ],
    })

    const snapshot = buildOutlineSnapshot(editor.state.doc)

    expect(snapshot).toHaveLength(1)
    expect(snapshot[0].nodeId).toBe('y')
  })

  it('includes non-empty AI bullets', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              attrs: { nodeId: 'ai1', nodeType: 'ai' },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Generated content' }] }],
            },
          ],
        },
      ],
    })

    const snapshot = buildOutlineSnapshot(editor.state.doc)

    expect(snapshot).toHaveLength(1)
    expect(snapshot[0].text).toBe('Generated content')
  })

  it('respects the byte budget', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: Array.from({ length: 50 }, (_, i) => ({
            type: 'listItem',
            attrs: { nodeId: `n${i}`, nodeType: 'user' },
            content: [{ type: 'paragraph', text: `Bullet ${i}` }],
          })),
        },
      ],
    })

    // Tiny budget should yield a small snapshot
    const snapshot = buildOutlineSnapshot(editor.state.doc, 50)
    expect(snapshot.length).toBeLessThan(10)
  })
})
