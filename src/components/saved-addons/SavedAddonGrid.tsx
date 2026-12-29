import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { defaultRangeExtractor, useVirtualizer, useWindowVirtualizer, type Range } from '@tanstack/react-virtual'
import { StaggerContainer, StaggerItem } from '@/components/ui/stagger'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { Tooltip } from '@/components/ui/tooltip'
import { cn, getLatestAddonVersion } from '@/lib/utils'
import type { SavedAddon, SavedAddonManifestChangeSummary } from '@/types/saved-addon'
import type { Profile } from '@/types/profile'
import { ChevronDown, GripVertical, Package, User } from 'lucide-react'
import { SavedAddonCard } from './SavedAddonCard'
import { SavedAddonListRow } from './SavedAddonListRow'
import type { SavedAddonDeploymentSummary } from './hooks/useSavedAddonLibraryData'
import { appendFocusedRow, gridColumnCount, rowCount, rowKey, rowSlice, showUnassignedGroup } from './grid-window'
import { readPageScrollTop, scrollPageTo } from '@/lib/route-scroll'

interface SavedAddonGridProps {
  addons: SavedAddon[]
  windowLargeGrid: boolean
  hasSearch: boolean
  profiles: Profile[]
  selectedProfileId: string | null
  collapsedProfiles: Set<string>
  onToggleProfile: (id: string) => void
  viewMode: 'grid' | 'list'
  latestVersions: Record<string, string>
  manifestChangeHints: Record<string, SavedAddonManifestChangeSummary>
  deploymentSummaryByAddonId: Record<string, SavedAddonDeploymentSummary>
  onUpdate: (savedAddonId: string, addonName: string) => Promise<void>
  onDeploy: (savedAddonId: string) => void
  isSelectionMode: boolean
  selectedIds: Set<string>
  onToggleSelect: (id: string) => void
  onEnterSelectionMode: () => void
  onReorderSection?: (sectionId: string) => void
  highlight?: string
}

const GRID_GAP = 12
const ESTIMATED_ROW_HEIGHT = 200

const WindowedAddonRows = memo(function WindowedAddonRows({
  addons,
  renderAddon,
  columns = 3,
  layoutKey,
}: {
  addons: SavedAddon[]
  renderAddon: (addon: SavedAddon) => ReactNode
  columns?: number
  /** Changes whenever surrounding layout shifts (e.g. a group collapses). */
  layoutKey?: string
}) {
  const gridRef = useRef<HTMLDivElement>(null)
  const [scrollMargin, setScrollMargin] = useState(0)
  const [focusedRow, setFocusedRow] = useState<number | null>(null)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const totalRows = rowCount(addons.length, columns)
  const rangeExtractor = useCallback((range: Range) => {
    return appendFocusedRow(defaultRangeExtractor(range), focusedRow, totalRows)
  }, [focusedRow, totalRows])
  const estimateSize = useCallback(() => columns >= 2 ? ESTIMATED_ROW_HEIGHT : 120, [columns])
  const getItemKey = useCallback((index: number) => rowKey(addons, index, columns), [addons, columns])
  const elementVirtualizer = useVirtualizer({
    count: totalRows,
    estimateSize,
    gap: GRID_GAP,
    overscan: 2,
    scrollMargin,
    getItemKey,
    rangeExtractor,
    getScrollElement: () => scroller,
    enabled: scroller != null,
  })
  const windowVirtualizer = useWindowVirtualizer({
    count: totalRows,
    estimateSize,
    gap: GRID_GAP,
    overscan: 2,
    scrollMargin,
    getItemKey,
    rangeExtractor,
    enabled: scroller == null,
  })
  const virtualizer = scroller != null ? elementVirtualizer : windowVirtualizer

  // The compact shell scrolls #main-content instead of the window; observe
  // whichever element actually scrolls and measure the margin accordingly.
  useLayoutEffect(() => {
    const resolve = () => {
      const main = document.getElementById('main-content')
      if (!main) return null
      const overflowY = getComputedStyle(main).overflowY
      return (overflowY === 'auto' || overflowY === 'scroll') && main.scrollHeight > main.clientHeight + 1 ? main : null
    }
    const update = () => setScroller(resolve())
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  useLayoutEffect(() => {
    let raf = 0
    const measure = () => {
      raf = 0
      const el = gridRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const next = scroller
        ? rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop
        : rect.top + window.scrollY
      setScrollMargin(current => Math.abs(current - next) < 1 ? current : next)
    }
    const queueMeasure = () => { if (!raf) raf = requestAnimationFrame(measure) }
    measure()
    raf = requestAnimationFrame(measure)
    window.addEventListener('resize', queueMeasure)
    // Collapsing an earlier group (or any height change above this grid)
    // moves this grid without resizing its immediate parent, so observe
    // every ancestor up to the root content and re-measure on any shift.
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(queueMeasure) : null
    let ancestor = gridRef.current?.parentElement ?? null
    while (ancestor) {
      observer?.observe(ancestor)
      ancestor = ancestor.parentElement
    }
    if (scroller) observer?.observe(scroller)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', queueMeasure)
      observer?.disconnect()
    }
  }, [scroller, columns, addons.length, layoutKey])

  return (
    <div ref={gridRef} className="relative" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map(row => (
        <div
          key={row.key}
          ref={virtualizer.measureElement}
          data-index={row.index}
          className="absolute inset-x-0 top-0 grid gap-3"
          style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            transform: `translateY(${row.start - scrollMargin}px)`,
          }}
          onFocus={() => setFocusedRow(row.index)}
          onBlur={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
            setFocusedRow(current => current === row.index ? null : current)
          }}
        >
          {rowSlice(addons, row.index, columns).map(renderAddon)}
        </div>
      ))}
    </div>
  )
})

const EMPTY_DEPLOYED_ACCOUNTS: SavedAddonDeploymentSummary['deployedAccounts'] = []

export function SavedAddonGrid({
  addons,
  windowLargeGrid,
  hasSearch,
  profiles,
  selectedProfileId,
  collapsedProfiles,
  onToggleProfile,
  viewMode,
  latestVersions,
  manifestChangeHints,
  deploymentSummaryByAddonId,
  onUpdate,
  onDeploy,
  isSelectionMode,
  selectedIds,
  onToggleSelect,
  onEnterSelectionMode,
  onReorderSection,
  highlight,
}: SavedAddonGridProps) {
  const onLongPress = useCallback((id: string) => {
    onEnterSelectionMode()
    onToggleSelect(id)
  }, [onEnterSelectionMode, onToggleSelect])

  const savedScrollRef = useRef(0)
  const searchActiveRef = useRef(hasSearch)
  useLayoutEffect(() => {
    if (searchActiveRef.current && !hasSearch) {
      const target = savedScrollRef.current
      requestAnimationFrame(() => scrollPageTo(target, 'auto'))
    }
    searchActiveRef.current = hasSearch
  }, [hasSearch])
  useEffect(() => {
    const record = () => {
      if (!searchActiveRef.current) savedScrollRef.current = readPageScrollTop()
    }
    record()
    // Capture phase: #main-content scrolls on the compact shell never reach a
    // bubble-phase window listener, but they pass through capture.
    window.addEventListener('scroll', record, { passive: true, capture: true })
    return () => window.removeEventListener('scroll', record, { capture: true })
  }, [])

  const [gridColumns, setGridColumns] = useState(() => gridColumnCount(window.innerWidth))
  useLayoutEffect(() => {
    const update = () => setGridColumns(gridColumnCount(window.innerWidth))
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  // Windowed rows on every viewport when the library is large: grouped
  // sections and narrow 1/2 column layouts mount only nearby rows. List
  // mode windows as single column rows. The focused row stays pinned via
  // rangeExtractor, so keyboard focus and selection interactions never
  // unmount mid-gesture.
  const useWindowedRows = windowLargeGrid || addons.length >= 40
  const effectiveColumns = viewMode === 'list' ? 1 : gridColumns
  // Any collapse/expand above a windowed grid shifts its offset; passing
  // this key makes every WindowedAddonRows re-measure in the same commit.
  const layoutKey = [...collapsedProfiles].sort().join(',')

  const cardHighlight = selectedProfileId === null ? undefined : highlight
  const renderAddon = useCallback((addon: SavedAddon, profileName?: string, showHighlight = false) => {
    if (viewMode === 'list') {
      return (
        <StaggerItem key={addon.id}>
          <SavedAddonListRow
            savedAddon={addon}
            latestVersion={getLatestAddonVersion(latestVersions, {
              transportUrl: addon.installUrl,
              manifest: addon.manifest,
            })}
            manifestChange={manifestChangeHints[addon.id]}
            onUpdate={onUpdate}
            onDeploy={onDeploy}
            isSelectionMode={isSelectionMode}
            isSelected={selectedIds.has(addon.id)}
            onToggleSelect={onToggleSelect}
            onLongPress={onLongPress}
            profileName={profileName}
            deployedAccounts={deploymentSummaryByAddonId[addon.id]?.deployedAccounts ?? EMPTY_DEPLOYED_ACCOUNTS}
          />
        </StaggerItem>
      )
    }

    const card = (
        <SavedAddonCard
          savedAddon={addon}
          latestVersion={getLatestAddonVersion(latestVersions, {
            transportUrl: addon.installUrl,
            manifest: addon.manifest,
          })}
          manifestChange={manifestChangeHints[addon.id]}
          onUpdate={onUpdate}
          onDeploy={onDeploy}
          isSelectionMode={isSelectionMode}
          isSelected={selectedIds.has(addon.id)}
          onToggleSelect={onToggleSelect}
          onLongPress={onLongPress}
          profileName={profileName}
          deployedAccounts={deploymentSummaryByAddonId[addon.id]?.deployedAccounts ?? EMPTY_DEPLOYED_ACCOUNTS}
          highlight={showHighlight ? cardHighlight : undefined}
        />
    )
    return useWindowedRows
      ? <div key={addon.id} className="h-full">{card}</div>
      : <StaggerItem key={addon.id}>{card}</StaggerItem>
  }, [viewMode, latestVersions, manifestChangeHints, onUpdate, onDeploy, isSelectionMode,
    selectedIds, onToggleSelect, onLongPress, deploymentSummaryByAddonId,
    cardHighlight, useWindowedRows])
  const renderUnassignedAddon = useCallback((addon: SavedAddon) => renderAddon(addon), [renderAddon])

  const reorderButton = (sectionId: string, count: number) =>
    onReorderSection ? (
      <Tooltip content="Reorder this section" side="top">
        <Button
          variant="outline"
          size="icon"
          ripple={false}
          onClick={(e) => { e.stopPropagation(); onReorderSection(sectionId) }}
          disabled={count < 2}
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          aria-label="Reorder this section"
          data-ctrl="group-reorder"
        >
          <GripVertical className="h-3.5 w-3.5" />
        </Button>
      </Tooltip>
    ) : null

  if (selectedProfileId !== null) {
    if (useWindowedRows && addons.length > 12) {
      const profileNameById = new Map(profiles.map(p => [p.id, p.name]))
      return (
        <WindowedAddonRows
          addons={addons}
          columns={effectiveColumns}
          layoutKey={layoutKey}
          renderAddon={(addon) => renderAddon(addon, profileNameById.get(addon.profileId ?? '') ?? profiles.find(p => p.id === addon.profileId)?.name, true)}
        />
      )
    }
    return (
      <StaggerContainer className={cn(
        viewMode === 'grid' ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4' : 'w-full flex flex-col gap-2'
      )}>
        {addons.map((addon) => {
          const profile = profiles.find(p => p.id === addon.profileId)
          return renderAddon(addon, profile?.name, true)
        })}
      </StaggerContainer>
    )
  }

  return (
    <div className="space-y-4 w-full">
      {profiles.map(profile => {
        const profileAddons = addons.filter(a => a.profileId === profile.id)
        if (profileAddons.length === 0) return null
        const isExpanded = !collapsedProfiles.has(profile.id)

        return (
          <div key={profile.id} data-theme-part="panel" data-ctrl="group" className="rounded-2xl border border-border/40 bg-card/50 p-3 space-y-3 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <Button
                variant="ghost"
                ripple={false}
                className="h-auto justify-start flex items-center gap-2.5 px-2 py-1 rounded-full group hover:bg-muted/50 transition-[transform,opacity,box-shadow] [&_svg]:!size-3.5"
                onClick={() => onToggleProfile(profile.id)}
                data-ctrl="group-chevron"
                aria-label={`Collapse ${profile.name}`}
              >
                <ChevronDown className={cn(
                  'h-3.5 w-3.5 text-foreground/60 transition-transform shrink-0',
                  collapsedProfiles.has(profile.id) && '-rotate-90'
                )} />
                <span data-ctrl="group-name" className="text-sm font-semibold text-foreground/70 group-hover:text-foreground transition-colors flex items-center gap-2">
                  <User data-ctrl="group-icon" className="h-3.5 w-3.5 shrink-0" />
                  {profile.name}
                </span>
              </Button>
              <div className="flex items-center gap-1.5">
                {reorderButton(profile.id, profileAddons.length)}
                <StatusChip variant="muted">
                  {profileAddons.length} addon{profileAddons.length !== 1 ? 's' : ''}
                </StatusChip>
              </div>
            </div>

            {isExpanded && useWindowedRows ? (
              <WindowedAddonRows
                addons={profileAddons}
                columns={effectiveColumns}
                layoutKey={layoutKey}
                renderAddon={(addon) => renderAddon(addon, profile.name)}
              />
            ) : isExpanded && (
              <StaggerContainer className={cn(
                viewMode === 'grid' ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3' : 'w-full flex flex-col gap-2'
              )}>
                {profileAddons.map((addon) => renderAddon(addon, profile.name))}
              </StaggerContainer>
            )}
          </div>
        )
      })}

      {(() => {
        const unassigned = addons.filter(a => !a.profileId || !profiles.some(p => p.id === a.profileId))
        if (!showUnassignedGroup(unassigned.length)) return null
        const isExpanded = !collapsedProfiles.has('unassigned')

        return (
          <div data-theme-part="panel" data-ctrl="group" className="rounded-2xl border border-border/40 bg-card/50 p-3 space-y-3 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <Button
                variant="ghost"
                ripple={false}
                className="h-auto justify-start flex items-center gap-2.5 px-2 py-1 rounded-full group hover:bg-muted/50 transition-[transform,opacity,box-shadow] [&_svg]:!size-3.5"
                onClick={() => onToggleProfile('unassigned')}
                data-ctrl="group-chevron"
                aria-label="Collapse Unassigned"
              >
                <ChevronDown className={cn(
                  'h-3.5 w-3.5 text-foreground/60 transition-transform shrink-0',
                  collapsedProfiles.has('unassigned') && '-rotate-90'
                )} />
                <span data-ctrl="group-name" className="text-sm font-semibold text-foreground/60 group-hover:text-foreground/80 transition-colors flex items-center gap-2">
                  <Package data-ctrl="group-icon" className="h-3.5 w-3.5 shrink-0" />
                  Unassigned
                </span>
              </Button>
              <div className="flex items-center gap-1.5">
                {reorderButton('__unassigned__', unassigned.length)}
                <StatusChip variant="muted">
                  {unassigned.length} addon{unassigned.length !== 1 ? 's' : ''}
                </StatusChip>
              </div>
            </div>

            {isExpanded && useWindowedRows && (
              <WindowedAddonRows addons={unassigned} columns={effectiveColumns} layoutKey={layoutKey} renderAddon={renderUnassignedAddon} />
            )}
            {isExpanded && !useWindowedRows && (
              <StaggerContainer className={cn(
                viewMode === 'grid' ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3' : 'flex flex-col gap-2'
              )}>
                {unassigned.map((addon) => renderAddon(addon))}
              </StaggerContainer>
            )}
          </div>
        )
      })()}
    </div>
  )
}
