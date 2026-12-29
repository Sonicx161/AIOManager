import { hslToHex, type ThemePalette } from '@/data/theme-core'

// Defense in depth: a corrupt/palette-less stored theme must degrade to
// a safe dark palette per-key instead of crashing theme application. Valid
// entries are kept verbatim.
const FALLBACK_PALETTE: ThemePalette = {
    background: '222 47% 11%',
    card: '217 33% 17%',
    cardForeground: '210 40% 98%',
    primary: '217 91% 60%',
    mutedForeground: '215 20% 65%',
    muted: '217 33% 17%',
    destructive: '0 63% 31%',
    border: '217 33% 17%',
    input: '217 33% 17%',
    ring: '217 91% 60%',
}

function safePalette(palette: ThemePalette): ThemePalette {
    const source = (palette && typeof palette === 'object' ? palette : {}) as Partial<ThemePalette>
    const pick = (key: keyof ThemePalette): string =>
        (typeof source[key] === 'string' && source[key] ? (source[key] as string) : FALLBACK_PALETTE[key] as string)
    return {
        background: pick('background'),
        card: pick('card'),
        cardForeground: pick('cardForeground'),
        primary: pick('primary'),
        primaryForeground: typeof source.primaryForeground === 'string' && source.primaryForeground ? source.primaryForeground : undefined,
        mutedForeground: pick('mutedForeground'),
        muted: pick('muted'),
        destructive: pick('destructive'),
        destructiveForeground: typeof source.destructiveForeground === 'string' && source.destructiveForeground ? source.destructiveForeground : undefined,
        border: pick('border'),
        input: pick('input'),
        ring: pick('ring'),
    }
}

function luminanceFor(background: string): number {
    const hex = hslToHex(background)
    const channels = [1, 3, 5].map(offset => {
        const value = parseInt(hex.slice(offset, offset + 2), 16) / 255
        return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)
    })
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

export function isLightPalette(palette: ThemePalette): boolean {
    return luminanceFor(safePalette(palette).background) > 0.18
}

function foregroundFor(background: string): string {
    return luminanceFor(background) < 0.18 ? '0 0% 100%' : '0 0% 0%'
}

// Shared by the app and the isolated editor preview so both use identical tokens.
export function themeVariables(rawPalette: ThemePalette): Record<string, string> {
    const palette = safePalette(rawPalette)
    const lightSurface = luminanceFor(palette.card) > 0.18
    return {
        '--background': palette.background,
        '--foreground': palette.cardForeground,
        '--card': palette.card,
        '--card-foreground': palette.cardForeground,
        '--popover': palette.card,
        '--popover-foreground': palette.cardForeground,
        '--primary': palette.primary,
        '--primary-foreground': palette.primaryForeground ?? foregroundFor(palette.primary),
        '--secondary': palette.muted,
        '--secondary-foreground': palette.cardForeground,
        '--muted': palette.muted,
        '--muted-foreground': palette.mutedForeground,
        '--accent': palette.muted,
        '--accent-foreground': palette.cardForeground,
        '--destructive': palette.destructive,
        '--destructive-foreground': palette.destructiveForeground ?? foregroundFor(palette.destructive),
        '--border': palette.border,
        '--input': palette.input,
        '--ring': palette.ring,
        // Status and tag labels must remain readable on both light and dark cards.
        '--success': lightSurface ? '142 71% 24%' : '142 71% 45%',
        '--success-foreground': '0 0% 98%',
        '--warning': lightSurface ? '38 92% 28%' : '38 92% 50%',
        '--warning-foreground': lightSurface ? '0 0% 98%' : '0 0% 0%',
        '--info': lightSurface ? '199 89% 29%' : '199 89% 48%',
        '--info-foreground': '0 0% 98%',
        '--tag-color-strength': lightSurface ? '25%' : '100%',
    }
}
