// Module-level ref-counted scroll lock. Nested dialogs each acquire; the page
// scroll stays locked until the last one releases.
interface ScrollLockView {
  innerWidth: number
  documentElement: {
    clientWidth: number
    style: { overflow: string; paddingRight: string }
  }
  body?: { getBoundingClientRect?: () => { width: number } } | null
  getComputedStyle?: (el: ScrollLockView['documentElement']) => { scrollbarGutter?: string } | null | undefined
}

let openDialogs = 0
let prevOverflow = ''
let prevPaddingRight = ''

export function acquireScrollLock(view: ScrollLockView): void {
  openDialogs++
  if (openDialogs > 1) return
  prevOverflow = view.documentElement.style.overflow
  prevPaddingRight = view.documentElement.style.paddingRight
  // Measure actual layout expansion, not just clientWidth: with
  // html { scrollbar-gutter: stable } Chromium keeps the gutter reserved,
  // so body layout width is unchanged when overflow flips to hidden even
  // though documentElement.clientWidth grows by the scrollbar width.
  // Compensating by that clientWidth delta would shrink the body.
  let hasStableGutter = false
  try {
    if (view.getComputedStyle) {
      hasStableGutter = view.getComputedStyle(view.documentElement)?.scrollbarGutter?.includes('stable') ?? false
    } else if (typeof getComputedStyle === 'function' && view.documentElement instanceof Element) {
      hasStableGutter = getComputedStyle(view.documentElement).scrollbarGutter?.includes('stable') ?? false
    }
  } catch {
    hasStableGutter = false
  }
  const bodyBeforeWidth = typeof view.body?.getBoundingClientRect === 'function'
    ? view.body.getBoundingClientRect().width
    : undefined
  const beforeWidth = view.documentElement.clientWidth
  view.documentElement.style.overflow = 'hidden'
  let delta = 0
  if (!hasStableGutter) {
    if (bodyBeforeWidth !== undefined && typeof view.body?.getBoundingClientRect === 'function') {
      delta = view.body.getBoundingClientRect().width - bodyBeforeWidth
    } else {
      delta = view.documentElement.clientWidth - beforeWidth
    }
  }
  if (delta > 0) {
    const basePadding = parseFloat(prevPaddingRight) || 0
    view.documentElement.style.paddingRight = `${basePadding + delta}px`
  }
}

export function releaseScrollLock(view: ScrollLockView): void {
  if (openDialogs === 0) return
  openDialogs--
  if (openDialogs > 0) return
  view.documentElement.style.overflow = prevOverflow
  view.documentElement.style.paddingRight = prevPaddingRight
  prevOverflow = ''
  prevPaddingRight = ''
}
