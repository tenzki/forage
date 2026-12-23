import { describe, expect, it } from 'vitest'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Transform } from '@tiptap/pm/transform'
import { createOutlineSchema } from './schema'
import { applySerializedSteps, captureStepBatch, documentRegionSteps, rebaseStepBatches } from './steps'

const schema = createOutlineSchema()

interface Bullet { id: string; text: string; collapsed?: boolean; children?: Bullet[] }

const list = (bullets: Bullet[]): object => ({ type: 'bulletList', content: bullets.map((bullet) => ({
  type: 'listItem',
  attrs: { nodeId: bullet.id, nodeType: 'user', collapsed: bullet.collapsed ?? false, bulletKind: 'bullet', completed: false },
  content: [
    { type: 'paragraph', ...(bullet.text ? { content: [{ type: 'text', text: bullet.text }] } : {}) },
    ...(bullet.children ? [list(bullet.children)] : []),
  ],
})) })
const outline = (...bullets: Bullet[]) => schema.nodeFromJSON({ type: 'doc', content: [list(bullets)] })
const a = { id: 'a', text: 'Alpha' }
const b = { id: 'b', text: 'Bravo' }
const c = { id: 'c', text: 'Charlie' }

/** Position after the last character of `text`. */
function endOf(doc: ProseMirrorNode, text: string): number {
  let end = -1
  doc.descendants((node, pos) => { if (node.isText && node.text === text) end = pos + node.nodeSize })
  return end
}

describe('documentRegionSteps', () => {
  const cases: Array<[string, ProseMirrorNode, ProseMirrorNode]> = [
    ['no change', outline(a, b), outline(a, b)],
    ['repeated characters', outline({ id: 'a', text: 'xx' }), outline({ id: 'a', text: 'xxx' })],
    ['removed repeated characters', outline({ id: 'a', text: 'abab' }), outline({ id: 'a', text: 'ab' })],
    ['emptied text', outline(a, b), outline({ id: 'a', text: '' }, b)],
    ['separate bullets', outline(a, b, c), outline({ ...a, text: 'Alpha1' }, b, { ...c, text: '3Charlie' })],
    ['attributes with text', outline(a, b), outline({ ...a, text: 'Alpha!', collapsed: true }, b)],
    ['added children', outline(a, b), outline({ ...a, children: [c] }, b)],
    ['removed children', outline({ ...a, children: [c] }, b), outline(a, b)],
    ['moved bullet', outline(a, b, c), outline(c, a, b)],
    ['indented bullet', outline(a, b, c), outline({ ...a, children: [b] }, c)],
    ['everything replaced', outline(a), outline(b, c)],
  ]
  it.each(cases)('reproduces the target document: %s', (_name, before, after) => {
    expect(applySerializedSteps(before, documentRegionSteps(before, after)).eq(after)).toBe(true)
  })

  it('leaves unchanged bullets between two changes untouched', () => {
    const before = outline(a, b, c)
    const after = outline({ ...a, text: 'Alpha1' }, b, { ...c, text: 'Charlie3' })
    const position = endOf(before, 'Bravo')
    const local = captureStepBatch(before, new Transform(before).insert(position, schema.text('2')).steps)

    const [rebased] = rebaseStepBatches(before, [local], documentRegionSteps(before, after))

    expect(rebased.doc.eq(outline({ ...a, text: 'Alpha1' }, { ...b, text: 'Bravo2' }, { ...c, text: 'Charlie3' }))).toBe(true)
  })

  it('keeps an edit in a bullet whose attributes changed', () => {
    const before = outline(a)
    const local = captureStepBatch(before, new Transform(before).insert(endOf(before, 'Alpha'), schema.text('!')).steps)
    const [rebased] = rebaseStepBatches(before, [local], documentRegionSteps(before, outline({ ...a, collapsed: true })))
    expect(rebased.doc.eq(outline({ ...a, text: 'Alpha!', collapsed: true }))).toBe(true)
  })
})
