import type { Node as ProseMirrorNode } from '@tiptap/pm/model'

export interface OutlineNodeSnapshot {
  nodeId: string
  text: string
  depth: number
  /** Texts of ancestor nodes, nearest first. */
  ancestorTexts: string[]
}

/**
 * Build a searchable snapshot of the outline at a given point. Each listItem
 * that has a nodeId and non-empty text becomes one entry with its ancestry.
 * The snapshot is bounded to `maxBytes` of JSON text (default 300 KB) so it
 * fits comfortably inside Pi's 512 KB payload limit after base64 encoding.
 */
export function buildOutlineSnapshot(
  doc: ProseMirrorNode,
  maxBytes = 300_000,
): OutlineNodeSnapshot[] {
  const entries: OutlineNodeSnapshot[] = []
  // Stack of ancestor listItem texts, tracked by node end position.
  const ancestors: Array<{ text: string; end: number }> = []

  doc.descendants((node, pos) => {
    if (node.type.name !== 'listItem' || typeof node.attrs.nodeId !== 'string') return
    // Pop ancestors that we've left.
    while (ancestors.length && pos >= ancestors[ancestors.length - 1].end)
      ancestors.pop()

    const text = node.firstChild?.textContent?.trim() ?? ''
    // Skip empty AI placeholder bullets.
    if (!text && node.attrs.nodeType === 'ai') return

    entries.push({
      nodeId: node.attrs.nodeId,
      text,
      depth: ancestors.length,
      ancestorTexts: ancestors.map((a) => a.text),
    })
    ancestors.push({ text, end: pos + node.nodeSize })
  })

  // Trim to byte budget (crude but fast — each char ≤ 1 byte in practice for
  // mostly-ASCII outlines, but JSON overhead + multi-byte chars mean we
  // overshoot slightly; the payload limit has headroom).
  let bytes = 2 // outer []
  let endIndex = entries.length
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    bytes += JSON.stringify(entry).length + (i > 0 ? 1 : 0) // comma
    if (bytes > maxBytes) {
      endIndex = i
      break
    }
  }
  return entries.slice(0, endIndex)
}
