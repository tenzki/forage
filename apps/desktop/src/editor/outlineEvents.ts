// Requests the outline raises for whoever owns the surface that answers them:
// the workspace opens panes, the pane chrome opens menus and search, the sidebar
// takes drops. Emitters and listeners share these payload types; nothing travels
// through `window`.

import { createTypedBus } from '../lib/typedBus'
import type { LinkPeekRequest } from './externalLinks'
import type { InternalLinkRequest } from './internalLinks'
import type { DailyDateRequest, NodeMenuRequest, PointerDragEventDetail, SearchRequest } from './outlinerUi'
import type { TagRequest } from './tags'

export interface OutlineEvents {
  /** Open an external link in a web pane beside the outline. */
  linkPeek: LinkPeekRequest
  /** Navigate to a bullet, in place or in a pane to the right. */
  internalLink: InternalLinkRequest
  /** Search for a tag in the pane it was clicked in. */
  tag: TagRequest
  /** Open the bullet menu at a position. */
  nodeMenu: NodeMenuRequest
  /** A bullet is being dragged by pointer. */
  pointerDrag: PointerDragEventDetail
  /** Open search with a query and scope. */
  openSearch: SearchRequest
  /** Open or create the daily note of a date. */
  dailyDate: DailyDateRequest
}

export const outlineEvents = createTypedBus<OutlineEvents>('outline-events')
