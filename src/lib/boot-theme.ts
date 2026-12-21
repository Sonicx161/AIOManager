import type { ThemePalette } from '../data/theme-core.ts'

// Compact record of the last applied theme so boot can restore its palette
// synchronously without loading the full theme catalog.
const BOOT_THEME_KEY = 'aio-boot-theme'
// Bump when the record or palette shape changes so stale records invalidate.
export const BOOT_THEME_VERSION = 1

export interface BootThemeRecord {
    version: number
    id: string
    palette: ThemePalette
    logoUrl?: string
}

const REQUIRED_PALETTE_KEYS = [
    'background', 'card', 'cardForeground', 'primary', 'mutedForeground',
    'muted', 'destructive', 'border', 'input', 'ring',
] as const

function isPalette(value: unknown): value is ThemePalette {
    if (!value || typeof value !== 'object') return false
    const palette = value as Record<string, unknown>
    return REQUIRED_PALETTE_KEYS.every((key) => {
        const entry = palette[key]
        return typeof entry === 'string' && entry.length > 0
    })
}

export function persistBootTheme(record: Omit<BootThemeRecord, 'version'>): void {
    try {
        localStorage.setItem(BOOT_THEME_KEY, JSON.stringify({ version: BOOT_THEME_VERSION, ...record }))
    } catch {
        // Storage can throw (private mode, blocked cookies): boot falls back.
    }
}

export function readBootTheme(id: string): BootThemeRecord | null {
    try {
        const raw = localStorage.getItem(BOOT_THEME_KEY)
        if (!raw) return null
        const rec = JSON.parse(raw) as Partial<BootThemeRecord> | null
        if (!rec || rec.version !== BOOT_THEME_VERSION || rec.id !== id) return null
        if (!isPalette(rec.palette)) return null
        return rec as BootThemeRecord
    } catch {
        return null
    }
}
