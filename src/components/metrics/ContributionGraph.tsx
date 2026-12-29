import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tooltip } from '@/components/ui/tooltip'
import { CHART_PALETTE } from '@/lib/chart-colors'
import { CALENDAR_CELL as CELL, CALENDAR_GAP as GAP, weekColumnIntrinsicSize, visibleWeekWindow, calendarTabStopIndex } from '@/components/metrics/calendar-grid'

interface ContributionGraphProps {
    dailyActivity: Record<string, number>
    loading?: boolean
}

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export const RICH_CELL_MAX_WEEKS = 27
const OVERSCAN_WEEKS = 6

const playsWord = (count: number) => (count === 1 ? 'play' : 'plays')

function getIntensity(count: number, max: number): number {
    if (count === 0) return 0
    const ratio = count / max
    if (ratio < 0.25) return 1
    if (ratio < 0.5) return 2
    if (ratio < 0.75) return 3
    return 4
}

const INTENSITY_COLORS = [
    'hsl(var(--muted))',
    CHART_PALETTE.blue.text + '33',
    CHART_PALETTE.blue.text + '66',
    CHART_PALETTE.blue.text + '99',
    CHART_PALETTE.blue.text,
]

export function ContributionGraph({ dailyActivity, loading }: ContributionGraphProps) {
    const [selectedLabel, setSelectedLabel] = useState<string | null>(null)
    const [focusedDayIndex, setFocusedDayIndex] = useState<number | null>(null)
    const [viewport, setViewport] = useState({ scrollLeft: 0, clientWidth: 0 })
    const { weeks, monthBorders, maxVal, total } = useMemo(() => {
        const entries = Object.entries(dailyActivity)
        if (entries.length === 0) return { weeks: [] as { date: string; count: number }[][], monthBorders: [] as { label: string; weekIndex: number }[], maxVal: 0, total: 0 }

        // Span from well-formed local day keys only: a corrupt year-0 import yields a
        // "0-12-31" key that legacy Date parsing turns into year 0 (WebKit) or 2000 (Blink),
        // which once built ~740k cells and froze WebKit phones. Zero-padded keys sort chronologically.
        let minKey: string | null = null
        for (const [d] of entries) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue
            const year = Number(d.slice(0, 4))
            if (year < 1900 || year > 2200) continue
            if (minKey === null || d < minKey) minKey = d
        }
        if (minKey === null) return { weeks: [] as { date: string; count: number }[][], monthBorders: [] as { label: string; weekIndex: number }[], maxVal: 0, total: 0 }
        const minDate = new Date(Number(minKey.slice(0, 4)), Number(minKey.slice(5, 7)) - 1, Number(minKey.slice(8, 10)))
        const maxDate = new Date()

        const startSunday = new Date(minDate)
        startSunday.setDate(minDate.getDate() - minDate.getDay())

        const days: { date: string; count: number }[] = []
        const cursor = new Date(startSunday)
        while (cursor <= maxDate) {
            const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`
            days.push({ date: key, count: dailyActivity[key] || 0 })
            cursor.setDate(cursor.getDate() + 1)
        }

        const weekChunks: { date: string; count: number }[][] = []
        for (let i = 0; i < days.length; i += 7) {
            weekChunks.push(days.slice(i, i + 7))
        }

        const borders: { label: string; weekIndex: number }[] = []
        let lastMonth = -1
        weekChunks.forEach((week, wi) => {
            const firstDay = week[0]
            if (firstDay) {
                const month = new Date(firstDay.date).getMonth()
                if (month !== lastMonth) {
                    borders.push({ label: MONTH_LABELS[month], weekIndex: wi })
                    lastMonth = month
                }
            }
        })

        return {
            weeks: weekChunks,
            monthBorders: borders,
            maxVal: Math.max(...entries.map(([, c]) => c), 1),
            total: entries.reduce((sum, [, c]) => sum + c, 0),
        }
    }, [dailyActivity])

    const totalDays = useMemo(() => weeks.reduce((sum, w) => sum + w.length, 0), [weeks])
    const activeFocusedIndex = focusedDayIndex == null || totalDays === 0
        ? Math.max(0, totalDays - 1)
        : Math.min(Math.max(0, focusedDayIndex), totalDays - 1)

    // The current date is the right edge of the graph. Open the calendar there
    // instead of at the oldest week, and re-pin when the range changes (period
    // switch, new data), unless the user has scrolled it themselves.
    const scrollRef = useRef<HTMLDivElement>(null)
    const userScrolledRef = useRef(false)
    useEffect(() => {
        const el = scrollRef.current
        if (!el || weeks.length === 0 || userScrolledRef.current) return
        el.scrollLeft = el.scrollWidth
        setViewport({ scrollLeft: el.scrollLeft, clientWidth: el.clientWidth })
    }, [weeks.length])

    // Measure the scroll viewport so only visible weeks (plus overscan) mount.
    // Exact-width spacers keep total scroll width and positions identical.
    useEffect(() => {
        const el = scrollRef.current
        if (!el) return
        let raf = 0
        const measure = () => {
            raf = 0
            setViewport(prev => (prev.scrollLeft === el.scrollLeft && prev.clientWidth === el.clientWidth)
                ? prev
                : { scrollLeft: el.scrollLeft, clientWidth: el.clientWidth })
        }
        const queue = () => { if (!raf) raf = window.requestAnimationFrame(measure) }
        measure()
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(queue) : null
        observer?.observe(el)
        el.addEventListener('scroll', queue, { passive: true })
        window.addEventListener('resize', queue)
        return () => {
            observer?.disconnect()
            el.removeEventListener('scroll', queue)
            window.removeEventListener('resize', queue)
            if (raf) window.cancelAnimationFrame(raf)
        }
    }, [weeks.length])

    const focusDay = useCallback((targetIndex: number) => {
        if (totalDays === 0) return
        const clamped = Math.min(Math.max(0, targetIndex), totalDays - 1)
        setFocusedDayIndex(clamped)
        const weekIndex = Math.floor(clamped / 7)
        const day = weeks[weekIndex]?.[clamped % 7]
        if (day) {
            const label = day.count > 0 ? `${day.date}: ${day.count} ${playsWord(day.count)}` : `${day.date}: no activity`
            setSelectedLabel(label)
        }
        const el = scrollRef.current
        if (el) {
            const weekWidth = CELL + GAP
            const labelColWidth = 28
            const weekLeft = labelColWidth + weekIndex * weekWidth
            const viewLeft = el.scrollLeft + labelColWidth
            const viewRight = el.scrollLeft + el.clientWidth
            if (weekLeft < viewLeft || weekLeft + CELL > viewRight) {
                el.scrollLeft = Math.max(0, weekLeft - el.clientWidth / 2)
                setViewport({ scrollLeft: el.scrollLeft, clientWidth: el.clientWidth })
            }
        }
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
            scrollRef.current?.querySelector<HTMLElement>(`[data-day-index="${clamped}"]`)?.focus()
        }))
    }, [totalDays, weeks])

    const handleDayKeyDown = useCallback((event: React.KeyboardEvent, dayIndex: number) => {
        const delta = event.key === 'ArrowLeft' ? -7
            : event.key === 'ArrowRight' ? 7
            : event.key === 'ArrowUp' ? -1
            : event.key === 'ArrowDown' ? 1
            : null
        if (delta == null) return
        event.preventDefault()
        focusDay(dayIndex + delta)
    }, [focusDay])

    if (loading) {
        return <div className="h-[200px] animate-pulse rounded-xl bg-muted/30" />
    }

    if (weeks.length === 0) {
        return <div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">No activity data</div>
    }

    const labelColWidth = 28
    const weekWidth = CELL + GAP
    // Labels within 24px of the content edge peek as a clipped tail when pinned right.
    const gridScrollLeft = Math.max(0, viewport.scrollLeft - labelColWidth)
    const { start: windowStart, end: windowEnd } = visibleWeekWindow(
        gridScrollLeft, viewport.clientWidth, weekWidth, weeks.length, OVERSCAN_WEEKS,
    )
    // Exactly one mounted day carries tabIndex={0}. If the focused day was
    // scrolled out of the mounted window, fall back to the nearest mounted
    // edge day so Tab can always reach the calendar.
    const tabStopIndex = calendarTabStopIndex(activeFocusedIndex, totalDays, windowStart, windowEnd)
    const visibleWeeks = weeks.slice(windowStart, windowEnd)
    const visibleMonthBorders = monthBorders.filter(mb =>
        mb.weekIndex * weekWidth >= 24 && mb.weekIndex >= windowStart - 1 && mb.weekIndex < windowEnd,
    )
    const gridWidth = weeks.length * weekWidth
    const leftSpacerWidth = windowStart > 0 ? Math.max(0, windowStart * weekWidth - GAP) : 0
    const rightRemaining = weeks.length - windowEnd
    const rightSpacerWidth = rightRemaining > 0 ? Math.max(0, rightRemaining * weekWidth - GAP) : 0
    // Long all-time histories can contain many years of empty days. Rendering a
    // Radix tooltip and a Framer Motion controller for every cell makes several
    // thousand live objects on a phone before the user can even scroll this
    // panel. Keep the same cells and values, but use lightweight native titles
    // and static divs beyond half a year. Short ranges retain the richer hover and
    // entrance animation behavior.
    const useLightweightCells = weeks.length > RICH_CELL_MAX_WEEKS
    const intrinsic = weekColumnIntrinsicSize(CELL, GAP)

    return (
        <div data-theme-part="panel" className="min-w-0 rounded-2xl border border-border/35 bg-muted/15 p-3">
            <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-medium text-muted-foreground" aria-live="polite">{selectedLabel ?? `${total} ${playsWord(total)} in this period`}</span>
            </div>
            <div
                ref={scrollRef}
                className="max-w-full overflow-x-auto"
                onPointerDown={() => { userScrolledRef.current = true }}
                onWheel={() => { userScrolledRef.current = true }}
                onTouchStart={() => { userScrolledRef.current = true }}
            >
                <div style={{ minWidth: `${labelColWidth + gridWidth + 10}px` }}>
                    <div className="relative mb-1" style={{ height: '16px', marginLeft: `${labelColWidth}px` }}>
                        <div className="relative h-4" style={{ width: `${gridWidth}px` }} aria-hidden="true">
                            {visibleMonthBorders.map((mb, i) => (
                                <span
                                    key={i}
                                    className="absolute top-0 text-[10px] font-medium text-muted-foreground/70"
                                    style={{ left: `${mb.weekIndex * weekWidth}px` }}
                                >
                                    {mb.label}
                                </span>
                            ))}
                        </div>
                    </div>
                    <div className="flex gap-1">
                        <div className="flex flex-col shrink-0" style={{ width: `${labelColWidth}px` }}>
                            {DAY_LABELS.map((day, i) => (
                                <div key={day} className="flex items-center" style={{ height: `${CELL}px`, marginBottom: `${GAP}px` }}>
                                    {i % 2 === 1 && <span className="text-[9px] text-muted-foreground/60">{day}</span>}
                                </div>
                            ))}
                        </div>
                        <div className="flex" style={{ gap: `${GAP}px` }}>
                            {leftSpacerWidth > 0 && (
                                <div aria-hidden="true" className="shrink-0" style={{ width: `${leftSpacerWidth}px` }} />
                            )}
                            {visibleWeeks.map((week, offset) => {
                                const wi = windowStart + offset
                                return (
                                // Long all-time ranges render hundreds of week columns that
                                // start scrolled out of view. Only visible weeks plus
                                // overscan mount; spacers hold the exact scroll width.
                                <div
                                    key={wi}
                                    className="flex flex-col"
                                    style={{
                                        gap: `${GAP}px`,
                                        contentVisibility: 'auto',
                                        containIntrinsicSize: `auto ${intrinsic.width}px auto ${intrinsic.height}px`,
                                    }}
                                >
                                    {Array.from({ length: 7 }, (_, di) => {
                                        const day = week[di]
                                        if (!day) return <div key={di} style={{ height: `${CELL}px`, width: `${CELL}px` }} />
                                        const dayIndex = wi * 7 + di
                                        const intensity = getIntensity(day.count, maxVal)
                                        const label = day.count > 0 ? `${day.date}: ${day.count} ${playsWord(day.count)}` : `${day.date}: no activity`
                                        const isSelected = selectedLabel === label
                                        const tabIndex = dayIndex === tabStopIndex ? 0 : -1
                                        const cell = useLightweightCells ? (
                                            <button
                                                key={di}
                                                type="button"
                                                data-day-index={dayIndex}
                                                title={label}
                                                aria-label={label}
                                                aria-pressed={isSelected}
                                                tabIndex={tabIndex}
                                                onClick={() => { setSelectedLabel(label); setFocusedDayIndex(dayIndex) }}
                                                onFocus={() => { setSelectedLabel(label); setFocusedDayIndex(dayIndex) }}
                                                onKeyDown={(e) => handleDayKeyDown(e, dayIndex)}
                                                className="shrink-0 cursor-pointer appearance-none border-0 p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                                style={{
                                                    height: `${CELL}px`,
                                                    width: `${CELL}px`,
                                                    borderRadius: '2px',
                                                    background: INTENSITY_COLORS[intensity],
                                                }}
                                            />
                                        ) : (
                                            <button
                                                key={di}
                                                type="button"
                                                data-day-index={dayIndex}
                                                aria-label={label}
                                                aria-pressed={isSelected}
                                                tabIndex={tabIndex}
                                                onClick={() => { setSelectedLabel(label); setFocusedDayIndex(dayIndex) }}
                                                onFocus={() => { setSelectedLabel(label); setFocusedDayIndex(dayIndex) }}
                                                onMouseEnter={() => setSelectedLabel(label)}
                                                onKeyDown={(e) => handleDayKeyDown(e, dayIndex)}
                                                // Compositor entrance (fade from 0, zoom from half) with the same
                                                // per-cell stagger: hundreds of JS springs rewrite style every frame.
                                                className="animate-in fade-in zoom-in-50 fill-mode-backwards duration-300 motion-reduce:animate-none shrink-0 cursor-pointer appearance-none border-0 p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                                style={{
                                                    height: `${CELL}px`,
                                                    width: `${CELL}px`,
                                                    borderRadius: '2px',
                                                    background: INTENSITY_COLORS[intensity],
                                                    animationDelay: `${Math.min(wi * 7 + di, 400)}ms`,
                                                }}
                                            />
                                        )
                                        return useLightweightCells ? cell : (
                                            <Tooltip key={di} content={label} delayDuration={100}>
                                                {cell}
                                            </Tooltip>
                                        )
                                    })}
                                </div>
                                )
                            })}
                            {rightSpacerWidth > 0 && (
                                <div aria-hidden="true" className="shrink-0" style={{ width: `${rightSpacerWidth}px` }} />
                            )}
                        </div>
                    </div>
                </div>
            </div>
            <div className="mt-3 flex items-center justify-end gap-1.5">
                <span className="text-[10px] text-muted-foreground/60">Less</span>
                {INTENSITY_COLORS.map((c, i) => (
                    <div key={i} className="h-[10px] w-[10px] rounded-sm" style={{ background: c }} />
                ))}
                <span className="text-[10px] text-muted-foreground/60">More</span>
            </div>
        </div>
    )
}
