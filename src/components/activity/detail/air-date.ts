// Parsing a bare day as UTC shifts its local date west of Greenwich.
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

export function parseAirDate(value?: string | null): Date | null {
    if (typeof value !== 'string') return null
    const raw = value.trim()
    if (!raw) return null

    const dateOnly = DATE_ONLY.exec(raw)
    if (dateOnly) {
        const year = Number(dateOnly[1])
        const month = Number(dateOnly[2])
        const day = Number(dateOnly[3])
        const date = new Date(year, month - 1, day)
        // Reject rolled-over values such as 2008-02-31 or month 13.
        if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
        return date
    }

    const date = new Date(raw)
    return Number.isNaN(date.getTime()) ? null : date
}

/** Calendar year of an air date, or null when it is missing or invalid. */
export function airDateYear(value?: string | null): number | null {
    const date = parseAirDate(value)
    return date ? date.getFullYear() : null
}

/** Locale-rendered air date, or null when it is missing or invalid. */
export function formatAirDate(
    value: string | undefined | null,
    options: Intl.DateTimeFormatOptions,
    locale = 'en-US',
): string | null {
    const date = parseAirDate(value)
    return date ? date.toLocaleDateString(locale, options) : null
}
