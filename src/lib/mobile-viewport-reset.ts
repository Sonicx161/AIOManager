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
 * the keyboard dismisses. It never touches `#main-content.scrollTop` (the
 * app's real scroller). While the keyboard is open on a phone it instead
 * flags the shrunk visual viewport (`data-keyboard-open` / `--aioman-vvh` /
 * `--aioman-vvt`) and holds the outer document at (0, 0), so iOS cannot pan
 * the header behind the status bar; the focused input scrolls inside the app
 * shell, or inside its sheet when one is open.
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
    innerWidth?: number
    scrollTo: (x: number, y: number) => void
    matchMedia: (query: string) => { matches: boolean }
    addEventListener: (type: string, listener: () => void, options?: unknown) => void
    removeEventListener: (type: string, listener: () => void) => void
    visualViewport: {
      height: number
      offsetTop?: number
      addEventListener: (type: string, listener: () => void) => void
      removeEventListener: (type: string, listener: () => void) => void
    } | null
    requestAnimationFrame?: (cb: () => void) => number
    cancelAnimationFrame?: (id: number) => void
  }
  doc: {
    activeElement: Element | null
    documentElement: {
      scrollTop: number
      dataset?: Record<string, string | undefined>
      style?: {
        setProperty: (key: string, value: string) => void
        removeProperty: (key: string) => void
      }
    }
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
 * Attach the focusin / focusout / visualViewport / window-scroll listeners
 * that pull the outer window back to (0, 0) after the iOS keyboard dismisses
 * and flag the shrunk keyboard-open viewport (--aioman-vvh) while it is up.
 * Returns a cleanup function that removes every listener, cancels any
 * pending timers / animation frame, and clears the keyboard-open state.
 */
export function attachMobileViewportReset(env?: MobileViewportResetEnv): () => void {
  const e = env ?? defaultEnv()
  if (!e) return () => {}
  const { win, doc } = e
  const schedule = e.setTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
  const cancel = e.clearTimeout ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))

  let timers: unknown[] = []
  let rafId: number | null = null
  let revealedHeight = 0
  let revealedInput: Element | null = null

  const clearTimers = () => {
    for (const t of timers) cancel(t)
    timers = []
  }

  const clearKeyboardState = () => {
    const root = doc.documentElement
    if (root.dataset) delete root.dataset.keyboardOpen
    root.style?.removeProperty('--aioman-vvh')
    root.style?.removeProperty('--aioman-vvt')
    revealedHeight = 0
  }

  // Runs once per keyboard height, so it never fights the user's own scrolling.
  const revealFocusedSheetInput = (height: number) => {
    const input = doc.activeElement
    if (height === revealedHeight && input === revealedInput) return
    revealedHeight = height
    revealedInput = input
    if (input?.closest?.('[data-dialog-root]')) input.scrollIntoView({ block: 'nearest' })
  }

  // Baseline is captured before any shrink: standalone PWA shrinks
  // win.innerHeight together with vv.height on keyboard open, so comparing
  // vv.height against win.innerHeight would miss it entirely.
  let baselineWidth = win.innerWidth
  let baselineHeight = Math.max(win.innerHeight, win.visualViewport?.height ?? 0)

  const refreshBaseline = () => {
    const currentWidth = win.innerWidth
    if (currentWidth !== undefined && baselineWidth !== undefined && currentWidth !== baselineWidth) {
      baselineWidth = currentWidth
      baselineHeight = Math.max(win.innerHeight, win.visualViewport?.height ?? 0)
      return
    }
    if (currentWidth !== undefined) baselineWidth = currentWidth
    if (!isTextInputElement(doc.activeElement)) {
      const vv = win.visualViewport
      // Stable unfocused resizes re-baseline in both directions: keeping the
      // old taller height after a shrink (844 -> 520) would falsely flag the
      // keyboard open on the next focus. The 40px tolerance still ignores the
      // ~34px post-keyboard WebKit lag when vv.height trails win.innerHeight.
      if (!vv || Math.abs(win.innerHeight - vv.height) <= 40) {
        baselineHeight = Math.max(win.innerHeight, vv?.height ?? 0)
      } else {
        baselineHeight = Math.max(baselineHeight, win.innerHeight, vv.height)
      }
    }
  }

  const scheduleScrollResetViaRaf = () => {
    if (!win.requestAnimationFrame) return
    if (rafId !== null && win.cancelAnimationFrame) win.cancelAnimationFrame(rafId)
    rafId = win.requestAnimationFrame(() => {
      rafId = null
      resetDocumentScroll(e)
    })
  }

  // Keyboard-open is a phone-only, text-input-focused, substantially shrunk
  // visual viewport (or a panned offsetTop). The 120px threshold ignores
  // the ~34px iOS safe-area shrink that lingers after a keyboard cycle.
  // While open, index.css pins the shell to --aioman-vvh and hides the tab
  // bar, and the outer document is held at (0, 0) so iOS cannot pan the
  // header/editor up behind the status bar; the focused input scrolls
  // inside #main-content instead.
  const syncKeyboardState = (): boolean => {
    refreshBaseline()
    const vv = win.visualViewport
    const heightShrunk = !!vv && vv.height > 0 && vv.height < baselineHeight - 120
    const keyboardOpen =
      win.matchMedia('(max-width: 767px)').matches &&
      isTextInputElement(doc.activeElement) &&
      !!vv &&
      (heightShrunk || (vv.offsetTop ?? 0) > 40)
    if (keyboardOpen && vv) {
      const root = doc.documentElement
      if (root.dataset) root.dataset.keyboardOpen = 'true'
      if (heightShrunk) {
        root.style?.setProperty('--aioman-vvh', `${Math.round(vv.height)}px`)
        root.style?.setProperty('--aioman-vvt', `${Math.round(vv.offsetTop ?? 0)}px`)
        revealFocusedSheetInput(Math.round(vv.height))
      } else {
        root.style?.removeProperty('--aioman-vvh')
        root.style?.removeProperty('--aioman-vvt')
      }
      const needsRaf = win.scrollY > 0 || (vv.offsetTop ?? 0) > 0
      resetDocumentScroll(e)
      if (needsRaf) scheduleScrollResetViaRaf()
      return true
    }
    clearKeyboardState()
    return false
  }

  const resetIfNoTextFocus = () => {
    if (!syncKeyboardState() && !isTextInputElement(doc.activeElement)) resetDocumentScroll(e)
  }

  const onFocusIn = () => {
    syncKeyboardState()
    // focusin fires before the iOS keyboard finishes animating open
    // (~250ms), and visualViewport.resize may lag, so always re-check.
    clearTimers()
    timers = [
      schedule(syncKeyboardState, 100),
      schedule(syncKeyboardState, 300),
    ]
  }

  const onFocusOut = () => {
    clearTimers()
    timers = [
      schedule(resetIfNoTextFocus, 60),
      schedule(resetIfNoTextFocus, 260),
    ]
  }

  const onViewportResize = () => {
    if (syncKeyboardState()) return
    const vv = win.visualViewport
    const nearFullHeight = vv ? vv.height >= baselineHeight - 40 : false
    if (nearFullHeight || !isTextInputElement(doc.activeElement)) {
      resetDocumentScroll(e)
      if (win.requestAnimationFrame) {
        if (rafId !== null && win.cancelAnimationFrame) win.cancelAnimationFrame(rafId)
        rafId = win.requestAnimationFrame(() => {
          rafId = null
          if (syncKeyboardState()) return
          const vvNow = win.visualViewport
          const fullNow = vvNow ? vvNow.height >= baselineHeight - 40 : false
          if (fullNow || !isTextInputElement(doc.activeElement)) resetDocumentScroll(e)
        })
      }
    }
  }

  const onVisualViewportScroll = () => {
    // While the keyboard is open, iOS pans via visualViewport scroll; hold
    // the outer document at (0, 0) so the header stays put.
    if (syncKeyboardState()) return
    if (!isTextInputElement(doc.activeElement)) resetDocumentScroll(e)
  }

  const onWindowScroll = () => {
    if (syncKeyboardState()) return
    if (!isTextInputElement(doc.activeElement)) resetDocumentScroll(e)
  }

  doc.addEventListener('focusin', onFocusIn)
  doc.addEventListener('focusout', onFocusOut)
  win.visualViewport?.addEventListener('resize', onViewportResize)
  win.visualViewport?.addEventListener('scroll', onVisualViewportScroll)
  win.addEventListener('scroll', onWindowScroll, { passive: true })

  return () => {
    clearTimers()
    if (rafId !== null && win.cancelAnimationFrame) {
      win.cancelAnimationFrame(rafId)
      rafId = null
    }
    doc.removeEventListener('focusin', onFocusIn)
    doc.removeEventListener('focusout', onFocusOut)
    win.visualViewport?.removeEventListener('resize', onViewportResize)
    win.visualViewport?.removeEventListener('scroll', onVisualViewportScroll)
    win.removeEventListener('scroll', onWindowScroll)
    clearKeyboardState()
  }
}
