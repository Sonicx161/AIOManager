export interface PaintLink {
    source: { id: string; x: number; y: number }
    target: { id: string; x: number; y: number }
}

export interface LinkPalette {
    linkFull: string
    linkDim: string
}

type PaintContext = Pick<CanvasRenderingContext2D, 'beginPath' | 'moveTo' | 'lineTo' | 'stroke' | 'strokeStyle' | 'lineWidth'>

// One stroke when nothing is dimmed, else two: dimmed links first so highlighted ones stay on top.
export function strokeGraphLinks(
    ctx: PaintContext,
    links: readonly PaintLink[],
    palette: LinkPalette,
    isDimmed?: (link: PaintLink) => boolean,
): void {
    if (links.length === 0) return
    ctx.lineWidth = 1.5
    if (!isDimmed) {
        ctx.strokeStyle = palette.linkFull
        ctx.beginPath()
        for (const link of links) {
            ctx.moveTo(link.source.x, link.source.y)
            ctx.lineTo(link.target.x, link.target.y)
        }
        ctx.stroke()
        return
    }
    ctx.strokeStyle = palette.linkDim
    ctx.beginPath()
    let dimmed = 0
    for (const link of links) {
        if (!isDimmed(link)) continue
        ctx.moveTo(link.source.x, link.source.y)
        ctx.lineTo(link.target.x, link.target.y)
        dimmed++
    }
    if (dimmed > 0) ctx.stroke()
    ctx.strokeStyle = palette.linkFull
    ctx.beginPath()
    let full = 0
    for (const link of links) {
        if (isDimmed(link)) continue
        ctx.moveTo(link.source.x, link.source.y)
        ctx.lineTo(link.target.x, link.target.y)
        full++
    }
    if (full > 0) ctx.stroke()
}

// Canvas parses a font string on assignment, so only write it when the value changes.
export function createFontSetter(ctx: Pick<CanvasRenderingContext2D, 'font'>): (font: string) => void {
    let last = ''
    return (font: string) => {
        if (font === last) return
        ctx.font = font
        last = font
    }
}
