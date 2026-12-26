import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { CHART_PALETTE } from '@/lib/chart-colors'

interface ContentDonutProps {
    typeCounts: { movie: number; series: number; other: number }
    loading?: boolean
}

const SEGMENTS = [
    { key: 'movie', label: 'Movies', color: CHART_PALETTE.orange.text },
    { key: 'series', label: 'Series', color: CHART_PALETTE.blue.text },
    { key: 'other', label: 'Other', color: CHART_PALETTE.purple.text },
]

// Geometry mirrors the previous recharts Pie: 180x180 box, inner 50, outer 75,
// 3 degrees of padding between slices (none for a single slice).
const SIZE = 180
const CX = SIZE / 2
const CY = SIZE / 2
const INNER = 50
const OUTER = 75
const PAD = 3
const MID = (INNER + OUTER) / 2

function polar(radius: number, angle: number) {
    const rad = (angle * Math.PI) / 180
    return { x: CX + radius * Math.cos(rad), y: CY - radius * Math.sin(rad) }
}

function arcPath(start: number, end: number) {
    const large = end - start > 180 ? 1 : 0
    const o0 = polar(OUTER, start)
    const o1 = polar(OUTER, end)
    const i1 = polar(INNER, end)
    const i0 = polar(INNER, start)
    return `M ${o0.x} ${o0.y} A ${OUTER} ${OUTER} 0 ${large} 0 ${o1.x} ${o1.y} L ${i1.x} ${i1.y} A ${INNER} ${INNER} 0 ${large} 1 ${i0.x} ${i0.y} Z`
}

export function ContentDonut({ typeCounts, loading }: ContentDonutProps) {
    const data = useMemo(() =>
        SEGMENTS.map(s => ({
            name: s.label,
            value: typeCounts?.[s.key as keyof typeof typeCounts] || 0,
            color: s.color,
        })).filter(d => d.value > 0),
        [typeCounts]
    )

    const total = data.reduce((sum, d) => sum + d.value, 0)
    const [active, setActive] = useState<{ index: number; x: number; y: number } | null>(null)
    const [tooltipPos, setTooltipPos] = useState<{ left: number; top: number } | null>(null)
    const containerRef = useRef<HTMLDivElement>(null)
    const tooltipRef = useRef<HTMLDivElement>(null)

    // Largest-remainder rounding so the displayed percentages always total 100.
    const percents = useMemo(() => {
        if (total === 0) return []
        const raw = data.map(entry => entry.value / total * 100)
        const result = raw.map(Math.floor)
        const remainder = 100 - result.reduce((sum, n) => sum + n, 0)
        const order = raw
            .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
            .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
        for (let i = 0; i < remainder; i++) result[order[i].index] += 1
        return result
    }, [data, total])

    const slices = useMemo(() => {
        if (total === 0) return []
        if (data.length === 1) return [{ ...data[0], percent: 100, start: 0, end: 360 }]
        const span = 360 - data.length * PAD
        let angle = 0
        return data.map((entry, index) => {
            const start = angle
            const end = start + (entry.value / total) * span
            angle = end + PAD
            return { ...entry, percent: percents[index], start, end }
        })
    }, [data, percents, total])

    const activeSlice = active ? slices[active.index] : undefined

    // Keep the tooltip inside the donut container on hover and keyboard focus.
    useLayoutEffect(() => {
        const container = containerRef.current
        const tooltip = tooltipRef.current
        if (!active || !activeSlice || !container || !tooltip) {
            setTooltipPos(null)
            return
        }
        const width = container.clientWidth
        const height = container.clientHeight
        const tipWidth = tooltip.offsetWidth
        const tipHeight = tooltip.offsetHeight
        const gap = 8
        const pad = 4
        const left = Math.min(Math.max(active.x - tipWidth / 2, pad), Math.max(pad, width - tipWidth - pad))
        let top = active.y - tipHeight - gap
        if (top < pad) top = active.y + gap
        top = Math.min(Math.max(top, pad), Math.max(pad, height - tipHeight - pad))
        setTooltipPos(prev => (prev && prev.left === left && prev.top === top ? prev : { left, top }))
    }, [active, activeSlice])

    if (loading) {
        return <div data-theme-part="skeleton" className="h-[180px] animate-pulse rounded-xl bg-muted/30" />
    }

    if (data.length === 0) {
        return <div className="flex h-[180px] items-center justify-center text-sm text-muted-foreground">No data</div>
    }

    const showAtPointer = (index: number) => (event: ReactPointerEvent) => {
        const rect = containerRef.current?.getBoundingClientRect()
        if (!rect) return
        setActive({ index, x: event.clientX - rect.left, y: event.clientY - rect.top })
    }

    const showAtCentroid = (index: number) => () => {
        const rect = containerRef.current?.getBoundingClientRect()
        const slice = slices[index]
        const point = polar(MID, (slice.start + slice.end) / 2)
        const scale = rect && rect.height > 0 ? rect.height / SIZE : 1
        const offsetX = rect ? (rect.width - SIZE * scale) / 2 : 0
        setActive({ index, x: offsetX + point.x * scale, y: point.y * scale })
    }

    const hide = () => setActive(null)

    return (
        <div className="grid gap-3 sm:grid-cols-[180px_1fr] sm:items-center">
            <div ref={containerRef} className="relative">
                <svg
                    viewBox={`0 0 ${SIZE} ${SIZE}`}
                    width="100%"
                    height={SIZE}
                    preserveAspectRatio="xMidYMid meet"
                    role="img"
                    aria-label="Content breakdown by type"
                >
                    {slices.map((slice, index) => {
                        const label = `${slice.name}: ${slice.value} (${slice.percent}%)`
                        const common = {
                            tabIndex: 0,
                            role: 'img',
                            'aria-label': label,
                            fillOpacity: 0.82,
                            onPointerEnter: showAtPointer(index),
                            onPointerMove: showAtPointer(index),
                            onPointerLeave: hide,
                            onFocus: showAtCentroid(index),
                            onBlur: hide,
                            className: 'cursor-pointer outline-none focus-visible:stroke-foreground focus-visible:stroke-2',
                        }
                        return slices.length === 1 ? (
                            <circle
                                key={slice.name}
                                cx={CX}
                                cy={CY}
                                r={MID}
                                fill="none"
                                stroke={slice.color}
                                strokeWidth={OUTER - INNER}
                                strokeOpacity={0.82}
                                {...common}
                            />
                        ) : (
                            <path key={slice.name} d={arcPath(slice.start, slice.end)} fill={slice.color} {...common} />
                        )
                    })}
                </svg>
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="text-center">
                        <div className="text-xl font-bold">{total}</div>
                        <div className="text-xs uppercase tracking-wide text-muted-foreground">plays</div>
                    </div>
                </div>
                {activeSlice && active && (
                    <div
                        ref={tooltipRef}
                        data-theme-part="tooltip"
                        className="pointer-events-none absolute z-[100] whitespace-nowrap rounded-xl border border-border bg-card p-2.5 text-xs text-card-foreground shadow-lg"
                        style={{ left: tooltipPos?.left ?? active.x, top: tooltipPos?.top ?? active.y }}
                    >
                        <div className="flex items-center gap-2">
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: activeSlice.color }} />
                            <span className="font-medium">{activeSlice.name}</span>
                            <span className="tabular-nums text-muted-foreground">{activeSlice.value} ({activeSlice.percent}%)</span>
                        </div>
                    </div>
                )}
            </div>
            <div className="space-y-2">
                {data.map((entry, index) => (
                    <div key={entry.name} data-theme-part="panel" className="flex min-w-0 items-center justify-between rounded-2xl border border-border/35 bg-muted/15 px-3 py-2">
                        <span className="flex min-w-0 items-center gap-2 text-sm font-medium">
                            <span className="h-2.5 w-2.5 rounded-full" style={{ background: entry.color }} />
                            {entry.name}
                        </span>
                        <span className="shrink-0 text-sm font-bold tabular-nums">{percents[index]}%</span>
                    </div>
                ))}
            </div>
        </div>
    )
}
