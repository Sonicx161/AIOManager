import { isLightPalette } from './theme-styles'
import { LIGHT_THEME_IDS, bootThemeMeta } from '@/data/theme-boot'
import { readBootTheme } from './boot-theme'
import type { ThemeOption, ThemePalette } from '@/data/theme-core'

interface CustomThemeLike {
    id: string
    palette: ThemePalette
    logoUrl?: string
}

// Resolves the two values the shell reads from the active theme. The full
// catalog wins over the boot record; the light-id set covers the pre-catalog frame.
export function resolveThemeDisplay(
    theme: string,
    customThemes: readonly CustomThemeLike[],
    fullThemeOptions: readonly ThemeOption[] | null
): { isLight: boolean; logoUrl?: string } {
    // Defense-in-depth: a corrupt stored list (non-array, null entries)
    // must degrade to the boot record, never throw during render.
    const custom = Array.isArray(customThemes)
        ? customThemes.find((ct) => ct && typeof ct === 'object' && ct.id === theme)
        : undefined
    if (custom) return { isLight: isLightPalette(custom.palette), logoUrl: custom.logoUrl }
    const full = fullThemeOptions?.find((option) => option && typeof option === 'object' && option.id === theme)
    if (full) return { isLight: isLightPalette(full.palette), logoUrl: full.logoUrl }
    const record = readBootTheme(theme)
    if (record) return { isLight: isLightPalette(record.palette), logoUrl: record.logoUrl }
    const meta = bootThemeMeta(theme)
    if (meta.id === theme) return { isLight: isLightPalette(meta.palette), logoUrl: meta.logoUrl }
    return { isLight: LIGHT_THEME_IDS.has(theme) }
}
