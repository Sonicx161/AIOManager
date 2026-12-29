export type RouteNavigationType = 'POP' | 'PUSH' | 'REPLACE'

// Forward navigation opens a new page at the top; POP keeps the browser's
// restored position and hash links jump to their anchor instead.
export function shouldResetRouteScroll(
  previousPathname: string,
  pathname: string,
  hash: string,
  navigationType: RouteNavigationType,
): boolean {
  if (previousPathname === pathname) return false
  if (navigationType === 'POP') return false
  return hash === ''
}

interface ScrollWindow {
  scrollTo(options?: ScrollToOptions): void
  scrollTo(x: number, y: number): void
}

interface ScrollRoot {
  scrollTop: number
}

export interface RouteScrollTargets {
  win: ScrollWindow
  roots: Array<ScrollRoot | null | undefined>
}

export interface PageScrollerLike {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  scrollTo?(options?: ScrollToOptions): void
}

export interface PageScrollWindowLike {
  scrollY: number
  innerHeight: number
  scrollTo(options?: ScrollToOptions): void
  scrollTo(x: number, y: number): void
  matchMedia?(query: string): { matches: boolean }
}

export interface PageScrollTargets {
  win?: PageScrollWindowLike
  main?: PageScrollerLike | null
  mainOverflowY?: string
  rootClips?: boolean
}

function defaultPageScrollTargets(): Required<Omit<PageScrollTargets, 'win' | 'main'>> & { win: PageScrollWindowLike; main: PageScrollerLike | null } {
  const main = typeof document !== 'undefined' ? document.getElementById('main-content') : null
  return {
    win: window,
    main,
    mainOverflowY: main && typeof getComputedStyle !== 'undefined' ? getComputedStyle(main).overflowY : '',
    rootClips: typeof document !== 'undefined'
      ? getComputedStyle(document.documentElement).overflowY === 'hidden' || getComputedStyle(document.body).overflowY === 'hidden'
      : false,
  }
}

// The compact shell scrolls #main-content, wide screens scroll the document:
// return the element that actually moves, or null for the window. This is the
// single copy shared by the page-window virtualizer and the scroll helpers.
export function resolveActivePageScroller(targets?: PageScrollTargets): PageScrollerLike | null {
  const resolved = targets?.main !== undefined && targets?.win
    ? targets as Required<PageScrollTargets>
    : { ...defaultPageScrollTargets(), ...targets }
  const { main, mainOverflowY, rootClips, win } = resolved
  if (!main) return null
  if (mainOverflowY !== 'auto' && mainOverflowY !== 'scroll') return null
  if (main.scrollHeight > main.clientHeight + 1) return main
  // A short page inside the clipped shell still scrolls #main-content once it
  // grows: height alone must not hand the list to a window scroller.
  return rootClips || main.clientHeight <= win.innerHeight ? main : null
}

export function readPageScrollTop(targets?: PageScrollTargets): number {
  const scroller = resolveActivePageScroller(targets)
  if (scroller) return scroller.scrollTop
  const win = targets?.win ?? window
  return win.scrollY
}

export function scrollPageTo(top: number, behavior: ScrollBehavior = 'auto', targets?: PageScrollTargets): void {
  const scroller = resolveActivePageScroller(targets)
  const win = targets?.win ?? window
  if (scroller) {
    if (behavior === 'auto') scroller.scrollTop = top
    else if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top, behavior })
    else scroller.scrollTop = top
    return
  }
  try {
    win.scrollTo({ top, behavior })
  } catch {
    win.scrollTo(0, top)
  }
}

export function preferredScrollBehavior(requested: ScrollBehavior, targets?: PageScrollTargets): ScrollBehavior {
  if (requested !== 'smooth') return requested
  const win = targets?.win ?? window
  try {
    if (typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches) return 'auto'
  } catch {
    // Fall through to the requested behavior.
  }
  return requested
}

export function scrollPageToTop(behavior: ScrollBehavior = 'smooth', targets?: PageScrollTargets): void {
  scrollPageTo(0, preferredScrollBehavior(behavior, targets), targets)
}

// The compact shell scrolls #main-content while wide screens scroll the
// document, so reset every root that can hold the old page's offset.
export function resetRouteScroll(targets?: RouteScrollTargets): void {
  const win: ScrollWindow = targets?.win ?? window
  const roots = targets?.roots ?? [
    document.scrollingElement,
    document.documentElement,
    document.body,
    document.getElementById('main-content'),
  ]
  try {
    win.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior })
  } catch {
    win.scrollTo(0, 0)
  }
  for (const root of roots) {
    if (root) root.scrollTop = 0
  }
}
