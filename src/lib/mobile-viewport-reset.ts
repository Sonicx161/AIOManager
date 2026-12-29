/**
 * iOS Safari / standalone PWA keyboard-dismiss viewport reset.
 *
 * On iOS WebKit, focusing a text input scrolls the outer `window`
 * (`window.scrollY > 0`) to keep the input visible, even though the mobile
 * shell pins `html, body` with `overflow: hidden`. When the keyboard (and
 * any palette/sheet hosting the input) closes, WebKit does NOT scroll the
 * window back to 0 — the whole `h-[100dvh]` app shell stays shifted up,
 * lifting the bottom nav off the edge (exposing a black bar) and pushing
 * the header into the Dynamic Island.
 *
 * This helper resets ONLY the outer window/document scroll back to 0 once
 * no text input is focused. It never touches `#main-content.scrollTop`
 * (the app's real scroller) and never fires while a text input is focused,
 * so typing with the keyboard open is unaffected.
 */

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'range',
  'color',
  'file',
  'hidden',
  'image',
])

export function isTextInputElement(el: Element | null | undefined): boolean {
  if (!el) return false
  const anyEl = el as unknown as {
    tagName?: string
    type?: string
    isContentEditable?: boolean
    contentEditable?: string
  }
  if (anyEl.isContentEditable === true) return true
  if (anyEl.contentEditable === '' || anyEl.contentEditable === 'true') return true
  const tag = (anyEl.tagName ?? '').toUpperCase()
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') {
    const type = (anyEl.type ?? 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  return false
}

/** Minimal structural view of the window/document this helper needs. */
export interface MobileViewportResetEnv {
  win: {
    scrollX: number
    scrollY: number
    innerHeight: number
    scrollTo: (x: number, y: number) => void
    matchMedia: (query: string) => { matches: boolean }
    addEventListener: (type: string, listener: () => void, options?: unknown) => void
    removeEventListener: (type: string, listener: () => void) => void
    visualViewport: {
      height: number
      addEventListener: (type: string, listener: () => void) => void
      removeEventListener: (type: string, listener: () => void) => void
    } | null
    requestAnimationFrame?: (cb: () => void) => number
    cancelAnimationFrame?: (id: number) => void
  }
  doc: {
    activeElement: Element | null
    documentElement: { scrollTop: number }
    body: { scrollTop: number } | null
    addEventListener: (type: string, listener: () => void) => void
    removeEventListener: (type: string, listener: () => void) => void
  }
  setTimeout?: (cb: () => void, ms: number) => unknown
  clearTimeout?: (id: unknown) => void
}

function defaultEnv(): MobileViewportResetEnv | null {
  const g = globalThis as unknown as {
    window?: MobileViewportResetEnv['win']
    document?: MobileViewportResetEnv['doc']
    setTimeout?: MobileViewportResetEnv['setTimeout']
    clearTimeout?: MobileViewportResetEnv['clearTimeout']
  }
  if (!g.window || !g.document) return null
  return {
    win: g.window,
    doc: g.document,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  }
}

export function resetDocumentScroll(env?: MobileViewportResetEnv): void {
  const e = env ?? defaultEnv()
  if (!e) return
  const { win, doc } = e
  if (!win.matchMedia('(max-width: 767px)').matches) return
  if (
    win.scrollY !== 0 ||
    win.scrollX !== 0 ||
    doc.documentElement.scrollTop !== 0 ||
    (doc.body?.scrollTop ?? 0) !== 0
  ) {
    win.scrollTo(0, 0)
    doc.documentElement.scrollTop = 0
    if (doc.body) doc.body.scrollTop = 0
  }
}

/**
 * Attach the focusout / visualViewport / window-scroll listeners that pull
 * the outer window back to (0, 0) after the iOS keyboard dismisses.
 * Returns a cleanup function that removes every listener and cancels any
 * pending timers / animation frame.
 */
export function attachMobileViewportReset(env?: MobileViewportResetEnv): () => void {
  const e = env ?? defaultEnv()
  if (!e) return () => {}
  const { win, doc } = e
  const schedule = e.setTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
  const cancel = e.clearTimeout ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))

  let timers: unknown[] = []
  let rafId: number | null = null

  const clearTimers = () => {
    for (const t of timers) cancel(t)
    timers = []
  }

  const resetIfNoTextFocus = () => {
    if (!isTextInputElement(doc.activeElement)) resetDocumentScroll(e)
  }

  const onFocusOut = () => {
    clearTimers()
    timers = [
      schedule(resetIfNoTextFocus, 60),
      schedule(resetIfNoTextFocus, 260),
    ]
  }

  const onViewportResize = () => {
    const vv = win.visualViewport
    const nearFullHeight = vv ? vv.height >= win.innerHeight - 40 : false
    if (nearFullHeight || !isTextInputElement(doc.activeElement)) {
      resetDocumentScroll(e)
      if (win.requestAnimationFrame) {
        if (rafId !== null && win.cancelAnimationFrame) win.cancelAnimationFrame(rafId)
        rafId = win.requestAnimationFrame(() => {
          rafId = null
          const vvNow = win.visualViewport
          const fullNow = vvNow ? vvNow.height >= win.innerHeight - 40 : false
          if (fullNow || !isTextInputElement(doc.activeElement)) resetDocumentScroll(e)
        })
      }
    }
  }

  const onWindowScroll = () => {
    if (!isTextInputElement(doc.activeElement)) resetDocumentScroll(e)
  }

  doc.addEventListener('focusout', onFocusOut)
  win.visualViewport?.addEventListener('resize', onViewportResize)
  win.addEventListener('scroll', onWindowScroll, { passive: true })

  return () => {
    clearTimers()
    if (rafId !== null && win.cancelAnimationFrame) {
      win.cancelAnimationFrame(rafId)
      rafId = null
    }
    doc.removeEventListener('focusout', onFocusOut)
    win.visualViewport?.removeEventListener('resize', onViewportResize)
    win.removeEventListener('scroll', onWindowScroll)
  }
}
