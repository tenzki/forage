import {
  boundsOf,
  focusApplication,
  hasPageOverlay,
  observePageGeometry,
  type PageLease,
} from './pagePeek'

// Both webviews paint independently. Give the replacement a frame to paint
// before taking the previous surface away.
function afterPaint(callback: () => void) {
  let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(callback) })
  return () => cancelAnimationFrame(frame)
}

export function presentPage(
  resource: PageLease,
  surface: HTMLElement,
  still: HTMLImageElement,
  isActive: () => boolean,
  onError: (error: unknown) => void,
) {
  let phase: 'live' | 'capturing' | 'covered' | 'restoring' = 'live'
  let generation = 0
  let cancelPaint: (() => void) | undefined
  let url: string | null = null
  let placement = ''
  let presentation = 0
  let presented = false
  let focus: 'app' | 'page' | undefined

  function release() {
    cancelPaint?.()
    cancelPaint = undefined
    still.hidden = true
    still.removeAttribute('src')
    if (url) URL.revokeObjectURL(url)
    url = null
  }

  function finishCapture() {
    if (hasPageOverlay(boundsOf(surface))) phase = 'covered'
    else {
      release()
      phase = 'live'
    }
    update()
  }

  async function capture(turn: number) {
    try {
      const picture = await resource.snapshot()
      if (turn !== generation) {
        if (picture) URL.revokeObjectURL(picture)
        return
      }
      if (picture) {
        url = picture
        still.src = picture
        await still.decode()
        if (turn !== generation) return
        still.hidden = false
        cancelPaint = afterPaint(finishCapture)
        return
      }
    } catch {
      // Even when WebKit cannot capture the page, the menu must remain usable.
      if (turn !== generation) return
      release()
    }
    finishCapture()
  }

  function updateFocus() {
    if (!isActive()) {
      focus = undefined
      return
    }
    if (hasPageOverlay()) {
      if (focus !== 'app') void focusApplication().catch(() => undefined)
      focus = 'app'
    } else if (presented && focus !== 'page') {
      focus = 'page'
      void resource.focus().catch(() => undefined)
    }
  }

  function update() {
    const bounds = boundsOf(surface)
    const covered = hasPageOverlay(bounds)
    if (covered && phase === 'live') {
      phase = 'capturing'
      void capture(++generation)
    } else if (covered && phase === 'restoring') {
      // Reopening during restore can reuse the still already on screen.
      cancelPaint?.()
      phase = 'covered'
    } else if (!covered && phase === 'capturing') {
      generation++
      release()
      phase = 'live'
    } else if (!covered && phase === 'covered') {
      phase = 'restoring'
    }

    const show = phase !== 'covered' && !surface.closest('[hidden]')
    const key = JSON.stringify([bounds, show])
    updateFocus()
    if (key === placement) return
    placement = key
    const sequence = ++presentation
    presented = false
    void resource.present(bounds, show).then(() => {
      if (sequence !== presentation) return
      presented = show
      updateFocus()
      if (show && phase === 'restoring') {
        cancelPaint?.()
        cancelPaint = afterPaint(() => {
          release()
          phase = 'live'
        })
      }
    }).catch(error => { if (sequence === presentation) onError(error) })
  }

  const stop = observePageGeometry(surface, update)
  return () => {
    stop()
    generation++
    presentation++
    release()
    void resource.present(boundsOf(surface), false).catch(() => undefined)
  }
}
