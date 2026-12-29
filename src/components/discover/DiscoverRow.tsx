import { m } from 'framer-motion'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DiscoverCard } from './DiscoverCard'
import type { DiscoverAddon } from '@/api/discover'

interface DiscoverRowProps {
  title: string
  icon?: ReactNode
  addons: DiscoverAddon[]
  isSaved: (addon: DiscoverAddon) => boolean
  savingKey: string | null
  onSeeAll?: () => void
  onSave: (addon: DiscoverAddon) => void
  onDeploy: (addon: DiscoverAddon) => void
  onConfigure: (addon: DiscoverAddon) => void
  onOpenDetail: (addon: DiscoverAddon) => void
  isFavorite?: (addon: DiscoverAddon) => boolean
  onToggleFavorite?: (addon: DiscoverAddon) => void
  deployedCount?: (addon: DiscoverAddon) => number
  accountTotal?: number
  onInjectAIOStreams?: (addon: DiscoverAddon) => void
  hasAIOStreams?: boolean
}

export function DiscoverRow({
  title,
  icon,
  addons,
  isSaved,
  savingKey,
  onSeeAll,
  onSave,
  onDeploy,
  onConfigure,
  onOpenDetail,
  isFavorite,
  onToggleFavorite,
  deployedCount,
  accountTotal,
  onInjectAIOStreams,
  hasAIOStreams,
}: DiscoverRowProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ left: false, right: false })

  // Same edge pattern as ContentRail: 2px tolerances, live on scroll/resize
  // and when the row's addons change; arrows disable at the boundaries.
  useEffect(() => {
    const row = scrollRef.current
    if (!row) return
    let frame = 0
    const update = () => {
      frame = 0
      const max = row.scrollWidth - row.clientWidth
      const next = max <= 2
        ? { left: false, right: false }
        : { left: row.scrollLeft > 2, right: row.scrollLeft < max - 2 }
      setEdges(prev => (prev.left === next.left && prev.right === next.right ? prev : next))
    }
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update) }
    update()
    row.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(onScroll)
    ro.observe(row)
    return () => {
      row.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
      ro.disconnect()
    }
  }, [addons])

  if (addons.length === 0) return null

  // Scroll by roughly one viewport of the row so it adapts to card width and screen size.
  const scroll = (dir: 1 | -1) => {
    const el = scrollRef.current
    if (!el) return
    el.scrollBy({ left: dir * Math.max(el.clientWidth * 0.9, 320), behavior: 'smooth' })
  }

  return (
    <section data-theme-part="panel" className="group/row space-y-3 rounded-2xl border border-border/40 bg-card/50 p-3 shadow-sm sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-base font-semibold tracking-tight">
          {icon}
          {title}
          <span data-theme-part="badge" className="rounded-full border border-border/40 bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground">{addons.length}</span>
        </h3>
        {onSeeAll && (
          <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={onSeeAll}>
            See all →
          </Button>
        )}
      </div>

      <div className="relative">
        <button
          type="button"
          data-theme-part="button"
          aria-label="Scroll left"
          disabled={!edges.left}
          onClick={() => scroll(-1)}
          className="absolute left-0 top-1/2 z-10 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full border border-border/40 bg-card/80 text-foreground/80 shadow-lg backdrop-blur transition-colors hover:bg-muted/60 hover:border-foreground/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 sm:flex"
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
        <button
          type="button"
          data-theme-part="button"
          aria-label="Scroll right"
          disabled={!edges.right}
          onClick={() => scroll(1)}
          className="absolute right-0 top-1/2 z-10 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full border border-border/40 bg-card/80 text-foreground/80 shadow-lg backdrop-blur transition-colors hover:bg-muted/60 hover:border-foreground/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 sm:flex"
        >
          <ChevronRight className="h-5 w-5" />
        </button>

        <div ref={scrollRef} className="-mx-3 flex snap-x gap-4 overflow-x-auto px-3 py-3 [scrollbar-width:thin]">
          {addons.map((addon, i) => (
          <m.div
            key={addon.uuid}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3, delay: Math.min(i * 0.04, 0.4), ease: 'easeOut' }}
            className="w-[290px] sm:w-[330px] shrink-0 snap-start"
          >
            <DiscoverCard
              addon={addon}
              saved={isSaved(addon)}
              saving={savingKey === addon.uuid}
              favorite={isFavorite?.(addon)}
              onSave={onSave}
              onDeploy={onDeploy}
              onConfigure={onConfigure}
              onOpenDetail={onOpenDetail}
              onToggleFavorite={onToggleFavorite}
              deployedCount={deployedCount}
              accountTotal={accountTotal}
              onInjectAIOStreams={onInjectAIOStreams}
              hasAIOStreams={hasAIOStreams}
            />
          </m.div>
        ))}
        </div>
      </div>
    </section>
  )
}
