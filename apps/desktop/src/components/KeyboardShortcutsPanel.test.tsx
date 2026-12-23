import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { applicationCommandForKey, applicationCommands } from '../application/commands'
import { commandForKey, paneCommands } from '../workspace/commands'
import { KeyboardShortcutsPanel } from './KeyboardShortcutsPanel'

function rows(): Array<{ id: string; label: string; keys: string[] }> {
  return [...document.querySelectorAll<HTMLElement>('[data-command-id]')].map((row) => ({
    id: row.dataset.commandId!,
    label: row.querySelector('dt')!.textContent ?? '',
    keys: [...row.querySelectorAll('kbd')].map((key) => key.textContent ?? ''),
  }))
}

describe('keyboard shortcuts panel', () => {
  afterEach(cleanup)

  it('lists exactly the commands the keyboard handlers resolve, under the labels of their tables', () => {
    render(<KeyboardShortcutsPanel onClose={() => undefined} />)
    const listed = rows()

    expect(listed.map((row) => row.id).sort()).toEqual(
      [...paneCommands, ...applicationCommands].map((command) => command.id).sort(),
    )
    for (const command of [...paneCommands, ...applicationCommands]) {
      expect(listed.find((row) => row.id === command.id)?.label).toBe(command.label)
    }
  })

  it('shows for every application command a key that the handler resolves to that command', () => {
    render(<KeyboardShortcutsPanel onClose={() => undefined} />)
    const listed = rows()

    for (const command of applicationCommands) {
      const shown = listed.find((row) => row.id === command.id)!
      expect(shown.keys).toEqual(['Ctrl', command.keyLabel])
      for (const chord of command.chords) {
        const event = {
          key: chord.key ?? command.keyLabel, code: chord.code ?? '',
          shiftKey: chord.shift ?? false, altKey: chord.alt ?? false,
        }
        expect(applicationCommandForKey({ ...event, ctrlKey: true, metaKey: false })).toBe(command.id)
        expect(applicationCommandForKey({ ...event, ctrlKey: false, metaKey: true })).toBe(command.id)
        // Without the primary modifier the key belongs to the editor.
        expect(applicationCommandForKey({ ...event, ctrlKey: false, metaKey: false })).toBeNull()
      }
    }
  })

  it('resolves no application command for a key the panel does not list', () => {
    const base = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }
    expect(applicationCommandForKey({ ...base, key: 'k', code: 'KeyK' })).toBeNull()
    // Shift or Alt turns the sidebar chords into something else.
    expect(applicationCommandForKey({ ...base, key: '|', code: 'Backslash', shiftKey: true })).toBeNull()
    expect(applicationCommandForKey({ ...base, key: '/', code: 'Slash', altKey: true })).toBeNull()
    // Shift+/ is the shortcuts panel, not the activity sidebar.
    expect(applicationCommandForKey({ ...base, key: '/', code: 'Slash', shiftKey: true })).toBe('toggleShortcuts')
  })

  it('shows for every pane command the binding its handler resolves', () => {
    render(<KeyboardShortcutsPanel onClose={() => undefined} />)
    const listed = rows()

    for (const command of paneCommands) {
      const shown = listed.find((row) => row.id === command.id)!
      expect(shown.keys).toEqual(['Ctrl', ...(command.shift ? ['Shift'] : []), ...(command.alt ? ['Alt'] : []), command.key])
      const event = new KeyboardEvent('keydown', {
        key: command.key, code: command.code, ctrlKey: true, shiftKey: command.shift, altKey: command.alt,
      })
      expect(commandForKey(event)).toBe(command.id)
    }
  })
})
