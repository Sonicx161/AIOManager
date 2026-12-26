const TAG_HUES = ['#6366f1', '#0891b2', '#059669', '#d97706', '#dc2626', '#7c3aed', '#db2777']

function calmTag(hue: string) {
    const fill = `color-mix(in srgb, ${hue} 12%, hsl(var(--card)))`
    return {
        fill,
        bg: fill,
        text: `color-mix(in srgb, ${hue} 62%, hsl(var(--foreground)))`,
        border: `color-mix(in srgb, ${hue} 28%, transparent)`,
    }
}

const TAG_PALETTE = [
    ...TAG_HUES.map(calmTag),
    { fill: 'hsl(var(--muted))', bg: 'hsl(var(--muted))', text: 'hsl(var(--muted-foreground))', border: 'transparent' },
]

export function getTagColor(tag: string) {
    let hash = 0
    for (let i = 0; i < tag.length; i++) hash = tag.charCodeAt(i) + ((hash << 5) - hash)
    return TAG_PALETTE[Math.abs(hash) % TAG_PALETTE.length]
}
