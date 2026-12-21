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
