// Tests for the bridge between the Codex stream and the TipTap document.
//
// Two behaviours matter and both were broken:
//   - agent output arrives as one idea per line and must become one bullet per
//     line (a single text node collapses the newlines in HTML)
//   - starting a generation must not steal the caret from the user

import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { BulletAttributes, OutlinerKeymap } from '../editor/extensions'
import { collectBullets } from '../editor/outlineModel'
import { BulletNote } from '../editor/bulletNote'
import { InternalLink } from '../editor/internalLinks'
import { AgentStreamingText } from '../editor/agentStreamingText'
import {
  GeneratedImage,
  GeneratedImageItem,
  OutlineBulletList,
  OutlineListItem,
} from '../editor/generatedImage'
import {
  commitExtensionSkillResult,
  commitStructuredAgentResult,
  commitStructuredAgentResultInto,
  currentListItemId,
  insertAiChildUnder,
  insertExtensionSkillResult,
  removeAiList,
  setCurrentBulletText,
  writeAiText,
} from './insertIntoEditor'

function makeEditor(text: string): Editor {
  return new Editor({
    element: document.createElement('div'),
    extensions: [
      StarterKit.configure({ bulletList: false, listItem: false, trailingNode: false }),
      OutlineListItem,
      OutlineBulletList,
      GeneratedImageItem,
      GeneratedImage,
      BulletAttributes,
      BulletNote,
      InternalLink,
      AgentStreamingText,
      OutlinerKeymap,
    ],
    content: {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              attrs: { nodeType: 'user' },
              content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
            },
          ],
        },
      ],
    },
  })
}

/** Text of every listItem in the document, in document order. */
function bulletTexts(editor: Editor): string[] {
  const out: string[] = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'listItem') out.push(node.firstChild?.textContent ?? '')
  })
  return out
}

function insertAiChild(editor: Editor): string | null {
  const parentId = currentListItemId(editor)
  return parentId ? insertAiChildUnder(editor, parentId) : null
}

describe('agent output insertion', () => {
  let editor: Editor

  beforeEach(() => {
    editor = makeEditor('Research topic')
    // Put the caret inside the user bullet's text.
    editor.commands.setTextSelection(3)
  })

  afterEach(() => {
    editor.destroy()
  })

  it('can complete a slash command and place the caret after it', () => {
    setCurrentBulletText(editor, '/research ', true)

    expect(bulletTexts(editor)).toEqual(['/research '])
    expect(editor.state.selection.$from.parentOffset).toBe('/research '.length)
  })

  it('leaves the caret in the trigger bullet when the AI child is inserted', () => {
    const before = editor.state.selection.from

    insertAiChild(editor)

    expect(editor.state.selection.from).toBe(before)
  })

  it('writes each line of agent output into its own bullet', () => {
    const nodeId = insertAiChild(editor)!

    writeAiText(editor, nodeId, 'First finding\nSecond finding\nThird finding')

    expect(bulletTexts(editor)).toEqual([
      'Research topic',
      'First finding',
      'Second finding',
      'Third finding',
    ])
  })

  it('drops blank separator lines instead of rendering empty AI bullets', () => {
    const nodeId = insertAiChild(editor)!

    writeAiText(editor, nodeId, 'First finding\n\n  \nSecond finding\n')

    expect(bulletTexts(editor)).toEqual([
      'Research topic',
      'First finding',
      'Second finding',
    ])
  })

  it('grows the bullet list as more lines stream in', () => {
    const nodeId = insertAiChild(editor)!

    writeAiText(editor, nodeId, 'First find')
    writeAiText(editor, nodeId, 'First finding\nSecond fin')
    writeAiText(editor, nodeId, 'First finding\nSecond finding')

    expect(bulletTexts(editor)).toEqual([
      'Research topic',
      'First finding',
      'Second finding',
    ])
  })

  it('decorates only the newly received text without persisting presentation markup', () => {
    const nodeId = insertAiChild(editor)!
    writeAiText(editor, nodeId, 'Hello', '')
    expect(editor.view.dom.querySelector('.t-stream-w')?.textContent).toBe('Hello')

    writeAiText(editor, nodeId, 'Hello world', 'Hello')
    expect(editor.view.dom.querySelector('.t-stream-w')?.textContent).toBe(' world')
    expect(JSON.stringify(editor.getJSON())).not.toContain('t-stream-w')
  })

  it('keeps the whole generation out of the undo history', () => {
    const nodeId = insertAiChild(editor)!
    writeAiText(editor, nodeId, 'One\nTwo\nThree')

    editor.commands.undo()

    // A single undo removes the entire generation, leaving the original bullet.
    expect(bulletTexts(editor)).toEqual(['Research topic'])
  })

  it('commits only the terminal structured result as one coherent undo change', () => {
    editor.destroy()
    editor = makeEditor('/research Compare options')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!

    commitStructuredAgentResult(editor, invocationNodeId, 'research', {
      version: 1,
      nodes: [{ type: 'text', text: 'Summary', children: [{ type: 'text', text: 'Evidence' }] }],
      sources: [],
    })

    expect(bulletTexts(editor)).toEqual(['Compare options', 'Summary', 'Evidence'])
    editor.commands.undo()
    expect(bulletTexts(editor)).toEqual(['/research Compare options'])
  })

  it('rejects reference-bearing results until the reference-aware formatter is installed', () => {
    editor.destroy()
    editor = makeEditor('/research Compare options')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!

    expect(() => commitStructuredAgentResult(editor, invocationNodeId, 'research', {
      version: 2,
      nodes: [{
        type: 'text',
        segments: [{ type: 'internal-reference', nodeId: 'idea-1', label: 'Idea one' }],
      }],
      sources: [],
    })).toThrow(/reference-aware materialization/i)
    expect(bulletTexts(editor)).toEqual(['/research Compare options'])
  })

  it('materializes generic text and references atomically as ordinary linked bullets', () => {
    editor.destroy()
    editor = makeEditor('/label Compare options')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
      type: 'listItem',
      attrs: { nodeId: 'idea-1' },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original idea' }] }],
    })

    const nodeIds = commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-one', {
      version: 2,
      nodes: [{
        type: 'text',
        segments: [
          { type: 'text', text: 'Selected: ' },
          { type: 'internal-reference', nodeId: 'idea-1', label: 'Idea one' },
        ],
        children: [{ type: 'text', segments: [{ type: 'text', text: 'Static detail' }] }],
      }],
      sources: [],
    }, ['idea-1'])

    expect(nodeIds).toEqual(['extension-result-run-one-0'])
    expect(bulletTexts(editor)).toEqual(['Compare options', 'Selected: Idea one', 'Static detail', 'Original idea'])
    const link = editor.view.dom.querySelector<HTMLAnchorElement>('a[data-internal-node-id="idea-1"]')
    expect(link?.textContent).toBe('Idea one')
    expect(link?.getAttribute('href')).toBe('#node=idea-1')
    expect(JSON.stringify(editor.getJSON())).not.toContain('label_notes')

    editor.commands.undo()
    expect(bulletTexts(editor)).toEqual(['/label Compare options', 'Original idea'])
    editor.commands.redo()
    expect(bulletTexts(editor)).toEqual(['Compare options', 'Selected: Idea one', 'Static detail', 'Original idea'])
  })

  it('replaces an empty invocation with a single result root and places its children under it', () => {
    editor.destroy()
    editor = makeEditor('/label')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
      type: 'listItem',
      attrs: { nodeId: 'idea-1' },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original idea' }] }],
    })
    const result = {
      version: 2 as const,
      nodes: [{
        type: 'text' as const,
        segments: [{ type: 'text' as const, text: 'How promising is this?' }],
        children: [{
          type: 'text' as const,
          segments: [
            { type: 'internal-reference' as const, nodeId: 'idea-1', label: 'Idea one' },
            { type: 'text' as const, text: ' - Strong (1.62); confidence: 90.00%' },
          ],
        }],
      }],
      sources: [],
    }

    expect(commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-hoist', result, ['idea-1']))
      .toEqual([invocationNodeId])
    expect(bulletTexts(editor)).toEqual(['How promising is this?', 'Idea one - Strong (1.62); confidence: 90.00%', 'Original idea'])
    expect(editor.state.doc.firstChild?.firstChild?.attrs.nodeId).toBe(invocationNodeId)
    expect(insertExtensionSkillResult(editor, 'idea-1', 'run-hoist', result, ['idea-1']))
      .toEqual(['extension-result-run-hoist-0'])
    expect(bulletTexts(editor)).toHaveLength(3)

    editor.commands.undo()
    expect(bulletTexts(editor)).toEqual(['/label', 'Original idea'])
    editor.commands.redo()
    expect(bulletTexts(editor)).toEqual(['How promising is this?', 'Idea one - Strong (1.62); confidence: 90.00%', 'Original idea'])
  })

  it('writes result notes as bullet notes, both hoisted and under a prompted invocation', () => {
    const notes = (target: Editor): Array<[string, string]> => {
      const out: Array<[string, string]> = []
      target.state.doc.descendants((node) => {
        if (node.type.name !== 'listItem') return
        const note = Array.from({ length: node.childCount }, (_, index) => node.child(index))
          .find((child) => child.type.name === 'bulletNote')
        if (note) out.push([node.firstChild?.textContent ?? '', note.textContent])
      })
      return out
    }
    const row = {
      type: 'text' as const,
      segments: [
        { type: 'internal-reference' as const, nodeId: 'idea-1', label: 'Idea one' },
        { type: 'text' as const, text: ' Strong' },
      ],
      note: 'Score 1.62 of 2 · confidence 90%',
    }

    editor.destroy()
    editor = makeEditor('/label')
    editor.commands.setTextSelection(3)
    commitExtensionSkillResult(editor, currentListItemId(editor)!, 'label', 'run-hoisted-note', {
      version: 2,
      nodes: [{ type: 'text', segments: [{ type: 'text', text: 'How promising?' }], children: [row] }],
      sources: [],
    }, ['idea-1'])
    expect(bulletTexts(editor)).toEqual(['How promising?', 'Idea one Strong'])
    expect(notes(editor)).toEqual([['Idea one Strong', 'Score 1.62 of 2 · confidence 90%']])

    editor.destroy()
    editor = makeEditor('/label Which ships first?')
    editor.commands.setTextSelection(3)
    commitExtensionSkillResult(editor, currentListItemId(editor)!, 'label', 'run-prompted-note', {
      version: 2, nodes: [row], sources: [],
    }, ['idea-1'])
    expect(bulletTexts(editor)).toEqual(['Which ships first?', 'Idea one Strong'])
    expect(notes(editor)).toEqual([['Idea one Strong', 'Score 1.62 of 2 · confidence 90%']])
  })

  it('reorders admitted siblings in place and removes an empty invocation in one undoable step', () => {
    editor.destroy()
    editor = makeEditor('/label')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!
    ;['idea-1', 'idea-2', 'idea-3'].forEach((nodeId, index) => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
        type: 'listItem',
        attrs: { nodeId },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `Idea ${index + 1}` }] }],
      })
    })
    const result = { version: 2 as const, nodes: [], sources: [], reorder: { nodeIds: ['idea-3', 'idea-1'] } }

    expect(commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-reorder', result, ['idea-1', 'idea-3']))
      .toEqual(['idea-3', 'idea-1'])
    // Idea 2 was not reordered, so it keeps its slot between the moved bullets.
    expect(bulletTexts(editor)).toEqual(['Idea 3', 'Idea 2', 'Idea 1'])
    expect(insertExtensionSkillResult(editor, 'idea-2', 'run-reorder', result, ['idea-1', 'idea-3']))
      .toEqual(['idea-3', 'idea-1'])
    expect(bulletTexts(editor)).toEqual(['Idea 3', 'Idea 2', 'Idea 1'])

    editor.commands.undo()
    expect(bulletTexts(editor)).toEqual(['/label', 'Idea 1', 'Idea 2', 'Idea 3'])
    editor.commands.redo()
    expect(bulletTexts(editor)).toEqual(['Idea 3', 'Idea 2', 'Idea 1'])
  })

  it('keeps a prompted invocation and rejects reorders of unadmitted or separated bullets', () => {
    editor.destroy()
    editor = makeEditor('/label focus on cost')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!
    ;['idea-1', 'idea-2'].forEach((nodeId, index) => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
        type: 'listItem',
        attrs: { nodeId },
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `Idea ${index + 1}` }] }],
      })
    })
    const result = { version: 2 as const, nodes: [], sources: [], reorder: { nodeIds: ['idea-2', 'idea-1'] } }
    const before = editor.getJSON()
    expect(() => commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-bad', result, ['idea-1']))
      .toThrow(/unadmitted node/i)
    expect(() => commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-bad', {
      ...result, reorder: { nodeIds: ['idea-2', 'missing'] },
    }, ['idea-2', 'missing'])).toThrow(/no longer available/i)
    expect(editor.getJSON()).toEqual(before)

    commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-prompted', result, ['idea-1', 'idea-2'])
    expect(bulletTexts(editor)).toEqual(['focus on cost', 'Idea 2', 'Idea 1'])
  })

  it('edits inline tags of admitted bullets in place, idempotently, as one undoable step', () => {
    editor.destroy()
    editor = makeEditor('/label')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!
    const texts = ['Idea 1 #later', 'Idea 2 #build #later x', 'Idea 3', '#defer #build']
    texts.forEach((text, index) => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
        type: 'listItem',
        attrs: { nodeId: `idea-${index + 1}` },
        content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
      })
    })
    const admitted = ['idea-1', 'idea-2', 'idea-3', 'idea-4']
    const result = {
      version: 2 as const, nodes: [], sources: [],
      tags: [
        { nodeId: 'idea-1', add: ['build'], remove: ['later', 'defer'] },
        { nodeId: 'idea-2', add: ['later'], remove: ['build', 'later'] },
        { nodeId: 'idea-3', add: ['Build'] },
        { nodeId: 'idea-4', add: [], remove: ['defer', 'build'] },
      ],
    }
    const tagged = ['Idea 1 #build', 'Idea 2 #later x', 'Idea 3 #build', '']

    expect(commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-tags', result, admitted)).toEqual(admitted)
    expect(bulletTexts(editor)).toEqual(tagged)
    expect(insertExtensionSkillResult(editor, 'idea-1', 'run-tags', result, admitted)).toEqual(admitted)
    expect(bulletTexts(editor)).toEqual(tagged)

    editor.commands.undo()
    expect(bulletTexts(editor)).toEqual(['/label', ...texts])
    expect(() => commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-bad', result, ['idea-1']))
      .toThrow(/unadmitted node/i)
  })

  it('rejects an unadmitted generic reference without partially changing the outline', () => {
    editor.destroy()
    editor = makeEditor('/label Compare options')
    editor.commands.setTextSelection(3)
    const invocationNodeId = currentListItemId(editor)!
    const before = editor.getJSON()

    expect(() => commitExtensionSkillResult(editor, invocationNodeId, 'label', 'run-two', {
      version: 2,
      nodes: [{
        type: 'text',
        segments: [{ type: 'internal-reference', nodeId: 'outside', label: 'Outside' }],
      }],
      sources: [],
    }, ['inside'])).toThrow(/unadmitted reference/i)
    expect(editor.getJSON()).toEqual(before)
  })

  it('replaces live streamed text with the terminal structured result', () => {
    setCurrentBulletText(editor, '/research topic')
    const invocationNodeId = currentListItemId(editor)!
    const outputNodeId = insertAiChildUnder(editor, invocationNodeId)!
    writeAiText(editor, outputNodeId, 'Partial response', '')

    const [resultNodeId] = commitStructuredAgentResultInto(editor, invocationNodeId, outputNodeId, 'research', {
      version: 1,
      nodes: [{ type: 'text', text: 'Final response' }],
      sources: [],
    })

    expect(resultNodeId).toBe(outputNodeId)
    expect(bulletTexts(editor)).toEqual(['topic', 'Final response'])
  })

  it.each([0, 2])('runs under a bullet with existing children at depth %s without replacing their content', (depth) => {
    setCurrentBulletText(editor, '/research topic')
    const document: JSONContent = editor.getJSON()
    for (let level = 0; level < depth; level += 1) {
      document.content = [{ type: 'bulletList', content: [{
        type: 'listItem', attrs: { nodeId: `ancestor-${level}` }, content: [
          { type: 'paragraph', content: [{ type: 'text', text: `Ancestor ${level}` }] },
          ...document.content!,
        ],
      }] }]
    }
    editor.commands.setContent(document)
    const invocation = collectBullets(editor.state.doc).find((entry) => entry.text === '/research topic')!
    editor.commands.setTextSelection(invocation.pos + 2)
    const invocationNodeId = currentListItemId(editor)!
    const ancestors = Array.from({ length: depth }, (_, index) => `Ancestor ${depth - index - 1}`)
    const previous = insertAiChildUnder(editor, invocationNodeId)!
    writeAiText(editor, previous, 'Previous answer\nPrevious detail')
    const outputNodeId = insertAiChildUnder(editor, invocationNodeId)!
    expect(outputNodeId).toBeTruthy()
    expect(() => editor.state.doc.check()).not.toThrow()
    expect(collectBullets(editor.state.doc).find((entry) => entry.id === outputNodeId)?.ancestorIds)
      .toEqual([...invocation.ancestorIds, invocationNodeId])
    writeAiText(editor, outputNodeId, 'Partial response\nMore response')
    expect(bulletTexts(editor)).toEqual([...ancestors, '/research topic', 'Previous answer', 'Previous detail', 'Partial response', 'More response'])

    commitStructuredAgentResultInto(editor, invocationNodeId, outputNodeId, 'research', {
      version: 1, nodes: [{ type: 'text', text: 'Final response' }], sources: [],
    })
    expect(bulletTexts(editor)).toEqual([...ancestors, 'topic', 'Previous answer', 'Previous detail', 'Final response'])
  })

  it('keeps concurrent outputs separate when streaming and cleaning up a failed run', () => {
    const invocationNodeId = currentListItemId(editor)!
    const first = insertAiChildUnder(editor, invocationNodeId)!
    const second = insertAiChildUnder(editor, invocationNodeId)!
    expect(() => editor.state.doc.check()).not.toThrow()
    writeAiText(editor, first, 'First answer\nFirst detail')
    writeAiText(editor, second, 'Second answer\nSecond detail')
    writeAiText(editor, first, 'Updated first answer')
    expect(bulletTexts(editor)).toEqual(['Research topic', 'Updated first answer', 'Second answer', 'Second detail'])
    removeAiList(editor, first)
    expect(bulletTexts(editor)).toEqual(['Research topic', 'Second answer', 'Second detail'])
    removeAiList(editor, second)
    expect(bulletTexts(editor)).toEqual(['Research topic'])
  })

  it('preserves user bullets inserted among streaming output when the result replaces it', () => {
    const invocationNodeId = currentListItemId(editor)!
    const outputNodeId = insertAiChildUnder(editor, invocationNodeId)!
    writeAiText(editor, outputNodeId, 'First line\nSecond line')
    const output = collectBullets(editor.state.doc).find((entry) => entry.id === outputNodeId)!
    editor.view.dispatch(editor.state.tr.insert(output.pos + output.node.nodeSize,
      editor.schema.nodes.listItem.create({ nodeId: 'user-note' },
        editor.schema.nodes.paragraph.create(null, editor.schema.text('My note')))))

    commitStructuredAgentResultInto(editor, invocationNodeId, outputNodeId, 'research', {
      version: 1, nodes: [{ type: 'text', text: 'Final answer' }], sources: [],
    })
    expect(bulletTexts(editor)).toEqual(['Research topic', 'Final answer', 'My note'])
    expect(() => editor.state.doc.check()).not.toThrow()
  })

  it('does not move the caret while text streams in', () => {
    const nodeId = insertAiChild(editor)!
    const before = editor.state.selection.from

    writeAiText(editor, nodeId, 'First finding\nSecond finding')

    expect(editor.state.selection.from).toBe(before)
  })
})
