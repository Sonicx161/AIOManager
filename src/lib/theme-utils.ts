import type { ThemePalette } from '@/data/themes'

export function createCustomThemeId(): `custom-${string}` {
    // Themes also work on plain-HTTP self-hosted installs without randomUUID.
    const unique = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    return `custom-${unique}`
}

export function parseThemePalette(value: unknown): ThemePalette | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const source = value as Record<string, unknown>
    const required = ['background', 'card', 'cardForeground', 'primary', 'mutedForeground', 'muted', 'destructive', 'border'] as const
    const optional = ['input', 'ring', 'primaryForeground', 'destructiveForeground'] as const
    const isHsl = (entry: unknown) => {
        if (typeof entry !== 'string') return false
        const match = entry.trim().match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%$/)
        return !!match && Number(match[1]) <= 360 && Number(match[2]) <= 100 && Number(match[3]) <= 100
    }
    if (required.some(key => !isHsl(source[key]))) return null
    if (optional.some(key => source[key] !== undefined && !isHsl(source[key]))) return null
    // Color consumers split on spaces; normalize valid CSS whitespace first.
    const normalize = (color: string) => color.trim().replace(/\s+/g, ' ')
    return {
        ...Object.fromEntries([...required, ...optional]
            .filter(key => typeof source[key] === 'string')
            .map(key => [key, normalize(source[key] as string)])),
        input: normalize((source.input ?? source.border) as string),
        ring: normalize((source.ring ?? source.primary) as string),
    } as ThemePalette
}

interface CustomTheme {
    id: string
    label: string
    base: string
    hue: number
    saturation: number
    [key: string]: unknown
}

const VALID_BASES = ['dark', 'light', 'oled']

export function mergeCustomThemes(incoming: unknown[], existing: unknown[]): CustomTheme[] {
    const merged: CustomTheme[] = [...existing] as CustomTheme[]
    for (const ct of incoming) {
        if (!ct || typeof ct !== 'object') continue
        const candidate = ct as Record<string, unknown>
        // Same bar as the file-import validator (ThemeSection.validatePayload):
        // this merge is the ingress for synced settings, so NaN/Infinity (which
        // slip past `<`/`>` range checks), empty id/label, out-of-range
        // saturation, and palette-less themes must be rejected here:
        // a palette-less theme otherwise crashes themeVariables at apply time.
        if (typeof candidate.id !== 'string' || candidate.id.trim() === '') continue
        if (typeof candidate.label !== 'string' || candidate.label.trim() === '') continue
        if (!VALID_BASES.includes(candidate.base as string)) continue
        if (typeof candidate.hue !== 'number' || !Number.isFinite(candidate.hue) || candidate.hue < 0 || candidate.hue > 360) continue
        if (typeof candidate.saturation !== 'number' || !Number.isFinite(candidate.saturation) || candidate.saturation < 0 || candidate.saturation > 100) continue
        const palette = parseThemePalette(candidate.palette)
        if (!palette) continue
        // Store the parsed/normalized palette. customCss is a supported
        // user feature (editor + import validator accept any string), so a
        // string value passes through verbatim; a non-string is dropped.
        const clean: CustomTheme = { ...candidate, palette } as unknown as CustomTheme
        if (typeof clean.customCss !== 'string') delete clean.customCss
        const existingIdx = merged.findIndex((t) => t.id === candidate.id)
        if (existingIdx >= 0) {
            merged[existingIdx] = clean
        } else {
            merged.push(clean)
        }
    }
    return merged
}

// Sanitize a stored/synced custom-theme list at load. The boot read of
// `aio-custom-themes` is runtime-untrusted (legacy writes, backup restores,
// extensions): a non-array value or a `[null]` entry used to crash
// ThemeProvider on every boot until the key was manually cleared. Non-object
// entries and entries without a string id are dropped; survivors must carry
// a parseThemePalette-valid palette (same bar as mergeCustomThemes on the
// sync ingress), so corrupt palette strings never reach setProperty verbatim.
export function sanitizeStoredCustomThemes(value: unknown): CustomTheme[] {
    if (!Array.isArray(value)) return []
    const clean: CustomTheme[] = []
    for (const entry of value) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const candidate = entry as Record<string, unknown>
        if (typeof candidate.id !== 'string' || candidate.id === '') continue
        const palette = parseThemePalette(candidate.palette)
        if (!palette) continue
        const theme: CustomTheme = {
            ...candidate,
            id: candidate.id,
            label: typeof candidate.label === 'string' && candidate.label !== '' ? candidate.label : candidate.id,
            base: VALID_BASES.includes(candidate.base as string) ? (candidate.base as string) : 'dark',
            hue: typeof candidate.hue === 'number' && Number.isFinite(candidate.hue) ? candidate.hue : 0,
            saturation: typeof candidate.saturation === 'number' && Number.isFinite(candidate.saturation) ? candidate.saturation : 0,
            palette,
        }
        if (typeof theme.emoji !== 'string') theme.emoji = ''
        if (typeof theme.customCss !== 'string') delete theme.customCss
        if (theme.logoUrl !== undefined && typeof theme.logoUrl !== 'string') delete theme.logoUrl
        if (theme.description !== undefined && typeof theme.description !== 'string') delete theme.description
        clean.push(theme)
    }
    return clean
}

// A third-party theme import bearing customCss must not auto-activate -
// its CSS runs app-wide the moment it applies. CSS-less imports keep the
// auto-activate behavior. (Sync ingress and the editor are unchanged.)
export function shouldActivateThemeImport(theme: { customCss?: unknown } | null | undefined): boolean {
    return !(typeof theme?.customCss === 'string' && theme.customCss.trim() !== '')
}

export function persistCustomThemes(merged: CustomTheme[]) {
    try {
        localStorage.setItem('aio-custom-themes', JSON.stringify(merged))
        window.dispatchEvent(new CustomEvent('aio-custom-themes-change', { detail: { themes: merged } }))
    } catch {}
}
