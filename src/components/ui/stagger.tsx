import { useEffect, useMemo, useRef, useState, createContext, useContext } from 'react'
import { cn } from '@/lib/utils'

// Rows beyond this band start visible so a fast scroll never reaches a dim row.
const REVEAL_MARGIN_PX = 800

interface StaggerContainerProps {
  children: React.ReactNode
  className?: string
  staggerDelay?: number
}

type ObserveReveal = (element: Element, onReveal: (inViewport: boolean) => void) => () => void

const StaggerContext = createContext<{ delay: number, nextIndex: () => number, observe: ObserveReveal }>({
  delay: 0.02,
  nextIndex: () => 0,
  observe: (_element, onReveal) => { onReveal(true); return () => {} },
})

let appBootSettled = false
setTimeout(() => { appBootSettled = true }, 1500)

function StaggerContainer({
  children,
  className,
  staggerDelay = 0.02,
}: StaggerContainerProps) {
  const counterRef = useRef(0)
  counterRef.current = 0
  const observerRef = useRef<IntersectionObserver | null>(null)
  const callbacksRef = useRef(new Map<Element, (inViewport: boolean) => void>())

  // One shared observer for every row: deciding visibility never reads layout,
  // so a 20-card grid no longer forces 20 synchronous reflows.
  const value = useMemo(() => {
    const observe: ObserveReveal = (element, onReveal) => {
      if (typeof IntersectionObserver === 'undefined') { onReveal(true); return () => {} }
      let observer = observerRef.current
      if (!observer) {
        observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            const callback = callbacksRef.current.get(entry.target)
            if (!callback) continue
            callbacksRef.current.delete(entry.target)
            observerRef.current?.unobserve(entry.target)
            callback(entry.isIntersecting)
          }
        }, { rootMargin: `${REVEAL_MARGIN_PX}px 0px` })
        observerRef.current = observer
      }
      callbacksRef.current.set(element, onReveal)
      observer.observe(element)
      return () => { callbacksRef.current.delete(element); observerRef.current?.unobserve(element) }
    }
    return { delay: staggerDelay, nextIndex: () => counterRef.current++, observe }
  }, [staggerDelay])

  useEffect(() => () => {
    observerRef.current?.disconnect()
    observerRef.current = null
  }, [])

  return (
    <StaggerContext.Provider value={value}>
      <div className={cn(className)}>
        {children}
      </div>
    </StaggerContext.Provider>
  )
}

function StaggerItem({
  children,
  className,
  animate = true,
  'data-theme-part': themePart,
}: {
  children: React.ReactNode
  className?: string
  /** Filtered results mount fresh: skip the entrance fade so they render at full opacity. */
  animate?: boolean
  'data-theme-part'?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(() => !animate || !appBootSettled)
  const [settled, setSettled] = useState(() => !animate || !appBootSettled)
  const { delay, nextIndex, observe } = useContext(StaggerContext)
  const indexRef = useRef<number | null>(null)
  if (indexRef.current === null) {
    indexRef.current = nextIndex()
  }
  const index = indexRef.current
  const cascadeRef = useRef<boolean | undefined>(appBootSettled ? undefined : true)
  const animDelay = cascadeRef.current === false ? 0 : Math.min(index * delay, 0.24)

  useEffect(() => {
    if (!animate) {
      setVisible(true)
      setSettled(true)
      return
    }
    const el = ref.current
    if (!el) return

    if (!appBootSettled) return

    return observe(el, (inViewport) => {
      if (inViewport) {
        cascadeRef.current = true
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            setVisible(true)
          })
        })
        return
      }
      cascadeRef.current = false
      setVisible(true)
    })
  }, [animate, observe])

  useEffect(() => {
    if (visible) {
      const totalMs = (animDelay + 0.3) * 1000 + 50
      const timer = setTimeout(() => setSettled(true), totalMs)
      return () => clearTimeout(timer)
    }
  }, [visible, animDelay])

  const style = settled ? undefined : visible
    ? { opacity: 1, transform: 'none', transition: `opacity 0.3s ease ${animDelay}s, transform 0.3s ease ${animDelay}s` }
    : { opacity: 0, transform: 'translateY(12px) scale(0.97)', transition: 'none' }

  return (
    <div
      ref={ref}
      data-theme-part={themePart}
      className={cn('h-full', className)}
      style={style}
    >
      {children}
    </div>
  )
}

export { StaggerContainer, StaggerItem }
