import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { defaultRangeExtractor, useVirtualizer, useWindowVirtualizer, type Range } from '@tanstack/react-virtual'

// The compact shell scrolls #main-content, wide screens scroll the document:
// return the element that actually moves, or null for the window.
export function resolvePageScroller(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const main = document.getElementById('main-content')
  if (!main) return null
  const overflowY = getComputedStyle(main).overflowY
  if (overflowY !== 'auto' && overflowY !== 'scroll') return null
  if (main.scrollHeight > main.clientHeight + 1) return main
  // A short page inside the clipped shell still scrolls #main-content once it
  // grows: height alone must not hand the list to a window scroller.
  const rootClips =
    getComputedStyle(document.documentElement).overflowY === 'hidden' ||
    getComputedStyle(document.body).overflowY === 'hidden'
  return rootClips || main.clientHeight <= window.innerHeight ? main : null
}

interface PageWindowOptions {
  count: number
  estimateSize: () => number
  getItemKey: (index: number) => string
  keepIndex?: number
}

export function usePageWindow({ count, estimateSize, getItemKey, keepIndex = -1 }: PageWindowOptions) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const [listOffset, setListOffset] = useState(0)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const scrollerRef = useRef<HTMLElement | null>(null)
  const didResolveScrollerRef = useRef(false)
  const rangeExtractor = useCallback((range: Range) => {
    const next = defaultRangeExtractor(range)
    // Keep the focused row mounted when it scrolls out from under the keyboard.
    if (keepIndex >= 0 && keepIndex < count && !next.includes(keepIndex)) next.push(keepIndex)
    return next
  }, [keepIndex, count])
  const elementVirtualizer = useVirtualizer({
    count,
    estimateSize,
    overscan: 3,
    scrollMargin: listOffset,
    getItemKey,
    rangeExtractor,
    getScrollElement: () => scroller,
    initialOffset: () => (scroller ? scroller.scrollTop : 0),
    enabled: scroller != null,
  })
  const windowVirtualizer = useWindowVirtualizer({
    count,
    estimateSize,
    overscan: 3,
    scrollMargin: listOffset,
    getItemKey,
    rangeExtractor,
    initialOffset: () => window.scrollY,
    enabled: scroller == null,
  })
  const virtualizer = scroller != null ? elementVirtualizer : windowVirtualizer

  // Re-check on resizes that can cross the compact/wide breakpoint. A flip is
  // a reading hand-off: the offset follows to the new scroller, not back to 0.
  const syncScroller = useCallback(() => {
    const next = resolvePageScroller()
    const previous = scrollerRef.current
    if (next === previous) return
    scrollerRef.current = next
    if (didResolveScrollerRef.current) {
      const offset = previous ? previous.scrollTop : window.scrollY
      const previousTop = previous ? previous.getBoundingClientRect().top : 0
      const nextTop = next ? next.getBoundingClientRect().top : 0
      const target = Math.max(0, offset + previousTop - nextTop)
      if (next) next.scrollTop = target
      else window.scrollTo(0, target)
    }
    didResolveScrollerRef.current = true
    setScroller(next)
  }, [])

  useLayoutEffect(() => {
    syncScroller()
    window.addEventListener('resize', syncScroller)
    return () => window.removeEventListener('resize', syncScroller)
  }, [syncScroller])

  useEffect(() => {
    const el = listRef.current
    if (!el) return
    let raf = 0
    let lastWidth = -1
    const measure = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const node = listRef.current
        if (!node) return
        const rect = node.getBoundingClientRect()
        setListOffset(scroller
          ? rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop
          : rect.top + window.scrollY)
      })
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width
        if (width === lastWidth) continue
        lastWidth = width
        // Grid columns and wrapped row heights depend on width: drop the
        // cached measurements so rows re-measure without gaps or overlaps.
        measure()
        virtualizer.measure()
      }
      // The list height also changes with the item count: re-check whether
      // #main-content became (or stopped being) the real scroller.
      syncScroller()
    })
    observer.observe(el)
    measure()
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      cancelAnimationFrame(raf)
    }
  }, [scroller, count, virtualizer, syncScroller])

  return { listRef, virtualizer }
}
