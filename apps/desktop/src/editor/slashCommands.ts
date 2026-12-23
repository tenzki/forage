import { Extension, type Editor } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { OUTLINE_COMMANDS } from './commandDefinitions'
import { excludeFromHistory } from './transactionMeta'

const commandPluginKey = new PluginKey<CommandDecorationState>('outlineSlashCommands')
const commandPattern = /^\/([\p{L}\p{N}_-]+)/u
const outlineCommandLabels = OUTLINE_COMMANDS.map((command) => command.label)
// Skill labels come from the user's configured skills, which live above the editor layer.
// Whoever owns them calls `setSlashCommandSkillLabels`; the editor never imports them.
let commandLabels = new Set<string>(outlineCommandLabels)
let labelsVersion = 0

/**
 * Declares which skill labels are styled as commands, then restyles `editor` if given.
 * Labels are shared by every editor; other editors pick the change up on their next transaction.
 */
export function setSlashCommandSkillLabels(labels: Iterable<string>, editor?: Editor | null): void {
  const next = new Set<string>([...outlineCommandLabels, ...labels])
  const changed = next.size !== commandLabels.size || [...next].some((label) => !commandLabels.has(label))
  if (changed) {
    commandLabels = next
    labelsVersion += 1
  }
  if (editor && !editor.isDestroyed && commandPluginKey.getState(editor.state)?.version !== labelsVersion) {
    editor.view.dispatch(excludeFromHistory(editor.state.tr.setMeta(commandPluginKey, 'labels')))
  }
}

interface CommandDecorationState {
  version: number
  decorations: DecorationSet
}

function commandDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'paragraph') return
    const match = commandPattern.exec(node.textContent)
    if (!match || !commandLabels.has(match[1])) return
    const command = `/${match[1]}`
    decorations.push(Decoration.inline(pos + 1, pos + 1 + command.length, {
      class: 'outline-command',
      'data-command': match[1],
    }))
  })
  return DecorationSet.create(doc, decorations)
}

export const SlashCommandDecorations = Extension.create({
  name: 'slashCommandDecorations',

  addProseMirrorPlugins() {
    return [new Plugin({
      key: commandPluginKey,
      state: {
        init: (_, state): CommandDecorationState => ({ version: labelsVersion, decorations: commandDecorations(state.doc) }),
        apply: (transaction, previous): CommandDecorationState => transaction.docChanged || previous.version !== labelsVersion
          ? { version: labelsVersion, decorations: commandDecorations(transaction.doc) }
          : { version: previous.version, decorations: previous.decorations.map(transaction.mapping, transaction.doc) },
      },
      props: {
        decorations: (state) => commandPluginKey.getState(state)?.decorations,
      },
    })]
  },
})
