// Application-wide keyboard commands: the one table read by the keyboard handler
// and by the keyboard-shortcuts panel. Pane commands have their own table in
// `workspace/paneCommands.json`; editor keymaps belong to the editor.

export type ApplicationCommandId = 'toggleSidebar' | 'toggleActivitySidebar' | 'toggleSettings' | 'toggleShortcuts'

/** One key combination, pressed with the primary modifier (Command or Control). */
export interface ApplicationKeyChord {
  /** Matches `KeyboardEvent.key`. */
  key?: string
  /** Matches `KeyboardEvent.code`, for keys whose character depends on the layout. */
  code?: string
  /** Required Shift state; any when omitted. */
  shift?: boolean
  /** Required Alt state; any when omitted. */
  alt?: boolean
}

export interface ApplicationCommand {
  id: ApplicationCommandId
  label: string
  /** The key shown beside the primary modifier in the shortcuts panel. */
  keyLabel: string
  chords: readonly ApplicationKeyChord[]
}

// The chords are mutually exclusive, so the order here is only the order shown.
export const applicationCommands: readonly ApplicationCommand[] = [
  { id: 'toggleSidebar', label: 'Show or hide the outline sidebar', keyLabel: '\\', chords: [{ code: 'Backslash', shift: false, alt: false }] },
  { id: 'toggleActivitySidebar', label: 'Show or hide the activity sidebar', keyLabel: '/', chords: [{ code: 'Slash', shift: false, alt: false }] },
  { id: 'toggleSettings', label: 'Open Settings', keyLabel: ',', chords: [{ key: ',' }] },
  { id: 'toggleShortcuts', label: 'Open keyboard shortcuts', keyLabel: '?', chords: [{ key: '?' }, { key: '/', shift: true }] },
]

export interface ApplicationKeyEvent {
  key: string
  code: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}

function chordMatches(chord: ApplicationKeyChord, event: ApplicationKeyEvent): boolean {
  if (chord.key !== undefined && event.key !== chord.key) return false
  if (chord.code !== undefined && event.code !== chord.code) return false
  if (chord.shift !== undefined && event.shiftKey !== chord.shift) return false
  if (chord.alt !== undefined && event.altKey !== chord.alt) return false
  return true
}

/** The application command a key press asks for, or null. */
export function applicationCommandForKey(event: ApplicationKeyEvent): ApplicationCommandId | null {
  if (!event.metaKey && !event.ctrlKey) return null
  return applicationCommands.find((command) => command.chords.some((chord) => chordMatches(chord, event)))?.id ?? null
}
