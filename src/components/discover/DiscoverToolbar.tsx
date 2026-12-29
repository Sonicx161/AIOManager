import type { ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip } from '@/components/ui/tooltip'
import { ToolbarShell } from '@/components/ui/toolbar-shell'
import { cn } from '@/lib/utils'
import { LayoutGrid, Rows3, Search, SlidersHorizontal, Sparkles, Star, X } from 'lucide-react'
import { AnimatedRefreshIcon } from '@/components/ui/AnimatedIcons'
import { RESOURCE_LABELS, type DiscoverCategory, type DiscoverSortBy } from '@/api/discover'

// Refine facets applied client-side to the loaded results (the public directory API does not
// support resource/type query params), so they narrow what's already fetched.
const RESOURCE_FACETS = ['stream', 'catalog', 'meta', 'subtitles', 'addon_catalog'] as const
const TYPE_FACETS = ['movie', 'series', 'anime', 'tv'] as const

interface DiscoverToolbarProps {
  search: string
  onSearchChange: (value: string) => void
  sortBy: DiscoverSortBy
  onSortByChange: (value: DiscoverSortBy) => void
  categories: DiscoverCategory[]
  selectedCategories: string[]
  onToggleCategory: (slug: string) => void
  selectedResources: string[]
  onToggleResource: (resource: string) => void
  selectedTypes: string[]
  onToggleType: (type: string) => void
  showAdult: boolean
  onToggleAdult: () => void
  showSort?: boolean
  compact?: boolean
  onToggleCompact?: () => void
  refreshing?: boolean
  refreshStatus?: string | null
  refreshFailed?: boolean
  onRefresh?: () => void
}

function FacetChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      data-theme-part="button"
      data-state={active ? 'active' : 'inactive'}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
        active
          ? 'border-primary bg-primary/15 text-primary'
          : 'border-border/40 bg-muted/30 text-muted-foreground hover:text-foreground hover:bg-muted/50'
      )}
    >
      {children}
    </button>
  )
}

export function DiscoverToolbar({
  search,
  onSearchChange,
  sortBy,
  onSortByChange,
  categories,
  selectedCategories,
  onToggleCategory,
  selectedResources,
  onToggleResource,
  selectedTypes,
  onToggleType,
  showAdult,
  onToggleAdult,
  showSort = true,
  compact,
  onToggleCompact,
  refreshing = false,
  refreshStatus,
  refreshFailed = false,
  onRefresh,
}: DiscoverToolbarProps) {
  const activeFilterCount = selectedResources.length + selectedTypes.length
  const searchRef = useRef<HTMLInputElement>(null)
  const clearSearch = () => {
    onSearchChange('')
    searchRef.current?.focus()
  }

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement
      const isInput = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
      if (e.key === '/' && !isInput && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && !document.querySelector('[role="dialog"][data-state="open"]')) {
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [])

  return (
    <div className="flex flex-col gap-2">
      <ToolbarShell contentClassName="w-full flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:gap-3">
        <div className="relative w-full sm:flex-1 sm:min-w-0 sm:max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            ref={searchRef}
            placeholder="Search community addons..."
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && search) {
                e.preventDefault()
                e.stopPropagation()
                clearSearch()
              }
            }}
            className="phone-target pl-9 pr-9 h-8 text-xs bg-muted/30 border border-border/40 focus:bg-muted/40 transition-colors"
          />
          {search && (
            <Button
              variant="ghost"
              size="icon"
              ripple={false}
              onClick={clearSearch}
              className="absolute right-2 top-1/2 h-7 w-7 flex items-center justify-center -translate-y-1/2 p-0 hover:bg-accent rounded-full transition-colors"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5 text-muted-foreground" />
            </Button>
          )}
        </div>

        <div className="flex w-full items-center gap-2 flex-wrap sm:ml-auto sm:w-auto sm:flex-nowrap sm:shrink-0">
          {showSort && (
            <div data-theme-part="tabs-list" className="surface-well flex items-center rounded-full p-0.5 gap-0.5">
              <Button
                variant="ghost"
                size="sm"
                data-theme-part="tab"
                data-state={sortBy === 'stars' ? 'active' : 'inactive'}
                className={cn('h-7 gap-1.5 rounded-lg px-2.5 text-xs', sortBy === 'stars' ? 'surface-raised text-foreground' : 'text-muted-foreground hover:text-foreground')}
                onClick={() => onSortByChange('stars')}
              >
                <Star className="h-3.5 w-3.5" />
                Top
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-theme-part="tab"
                data-state={sortBy === 'createdAt' ? 'active' : 'inactive'}
                className={cn('h-7 gap-1.5 rounded-lg px-2.5 text-xs', sortBy === 'createdAt' ? 'surface-raised text-foreground' : 'text-muted-foreground hover:text-foreground')}
                onClick={() => onSortByChange('createdAt')}
              >
                <Sparkles className="h-3.5 w-3.5" />
                New
              </Button>
            </div>
          )}

          {showSort && onToggleCompact && (
            <div data-theme-part="tabs-list" className="surface-well flex items-center rounded-full p-0.5 gap-0.5">
              <Tooltip content="Grid view" side="bottom">
              <Button
                variant="ghost"
                size="sm"
                ripple={false}
                data-theme-part="tab"
                data-state={!compact ? 'active' : 'inactive'}
                aria-label="Grid view"
                className={cn('h-8 rounded-full px-2.5 max-md:min-h-11', !compact ? 'surface-raised text-foreground' : 'text-muted-foreground hover:text-foreground')}
                onClick={() => { if (compact) onToggleCompact() }}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </Button>
              </Tooltip>
              <Tooltip content="Compact view" side="bottom">
              <Button
                variant="ghost"
                size="sm"
                ripple={false}
                data-theme-part="tab"
                data-state={compact ? 'active' : 'inactive'}
                aria-label="Compact view"
                className={cn('h-8 rounded-full px-2.5 max-md:min-h-11', compact ? 'surface-raised text-foreground' : 'text-muted-foreground hover:text-foreground')}
                onClick={() => { if (!compact) onToggleCompact() }}
              >
                <Rows3 className="h-3.5 w-3.5" />
              </Button>
              </Tooltip>
            </div>
          )}

          {onRefresh && (
            <div className="flex items-center gap-1.5">
              {(refreshing || refreshStatus || refreshFailed) && (
                <span
                  role="status"
                  aria-live="polite"
                  className={cn(
                    'whitespace-nowrap text-[11px] text-muted-foreground',
                    refreshFailed && 'text-destructive'
                  )}
                >
                  {refreshing ? 'Refreshing…' : refreshFailed ? 'Refresh failed' : refreshStatus}
                </span>
              )}
              <Tooltip content={refreshing ? 'Refreshing addon directory' : 'Refresh addon directory'} side="bottom">
                <Button
                  variant="outline"
                  size="icon"
                  ripple={false}
                  className="phone-target phone-target-square h-8 w-8 shrink-0"
                  onClick={onRefresh}
                  disabled={refreshing}
                  aria-label={refreshing ? 'Refreshing addon directory' : 'Refresh addon directory'}
                >
                  <AnimatedRefreshIcon isRefreshing={refreshing} className="h-3.5 w-3.5" />
                </Button>
              </Tooltip>
            </div>
          )}

          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant={activeFilterCount > 0 ? 'secondary' : 'outline'}
                size="sm"
                className="phone-target h-8 gap-1.5 text-xs"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 space-y-4">
              <div className="space-y-2">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">Resource</p>
                <div className="flex flex-wrap gap-1.5">
                  {RESOURCE_FACETS.map((r) => (
                    <FacetChip key={r} active={selectedResources.includes(r)} onClick={() => onToggleResource(r)}>
                      {RESOURCE_LABELS[r] ?? r}
                    </FacetChip>
                  ))}
                </div>
              </div>
              <div className="space-y-2">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">Type</p>
                <div className="flex flex-wrap gap-1.5">
                  {TYPE_FACETS.map((t) => (
                    <FacetChip key={t} active={selectedTypes.includes(t)} onClick={() => onToggleType(t)}>
                      <span className="capitalize">{t}</span>
                    </FacetChip>
                  ))}
                </div>
              </div>
              {activeFilterCount > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full h-7 text-xs text-muted-foreground"
                  onClick={() => {
                    selectedResources.forEach(r => onToggleResource(r))
                    selectedTypes.forEach(t => onToggleType(t))
                  }}
                >
                  Clear all filters
                </Button>
              )}
            </PopoverContent>
          </Popover>

          <Button
            variant={showAdult ? 'secondary' : 'outline'}
            size="sm"
            className="phone-target h-8 text-xs font-medium px-2.5"
            onClick={onToggleAdult}
          >
            {showAdult ? 'Adult: on' : 'Adult: off'}
          </Button>
        </div>
      </ToolbarShell>

      {categories.length > 0 && (
        <div className="flex overflow-x-auto gap-1.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {categories.map((c) => {
            const active = selectedCategories.includes(c.slug)
            return (
              <button
                key={c.slug}
                type="button"
                data-theme-part="button"
                data-state={active ? 'active' : 'inactive'}
                aria-pressed={active}
                onClick={() => onToggleCategory(c.slug)}
                className={cn(
                  'inline-flex max-md:min-h-11 shrink-0 items-center rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                  active
                    ? 'border-primary bg-primary/15 text-primary'
                    : 'border-border/40 bg-muted/30 text-muted-foreground hover:text-foreground hover:bg-muted/50'
                )}
              >
                {c.name}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
