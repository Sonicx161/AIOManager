export const NO_SELECTION = '__none__'

interface AddonParams {
    tag: string | null
    variant: string | null
}

interface VariantInfo {
    id: string
    name?: string
    enabled?: boolean
}

const AIOMETADATA_URL_PATTERNS = ['aiometadata', 'aio-metadata', 'aiometedata']
const AIOSTREAMS_URL_PATTERNS = ['aiostreams', 'aio-streams']

function urlLooksLikeAio(url: string): boolean {
    const lower = url.toLowerCase()
    return AIOMETADATA_URL_PATTERNS.some(p => lower.includes(p)) || AIOSTREAMS_URL_PATTERNS.some(p => lower.includes(p))
}

// Malformed percent-encoding (e.g. "%") throws URIError; keep the raw text then.
function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value)
    } catch {
        return value
    }
}

export function extractAddonParams(url: string): { base: string; params: AddonParams } {
    let tag: string | null = null
    let variant: string | null = null
    let base = url
    const isAioUrl = urlLooksLikeAio(url)

    try {
        const parsed = new URL(url)

        if (parsed.searchParams.has('tag')) {
            tag = parsed.searchParams.get('tag')
            parsed.searchParams.delete('tag')
        }

        const pathParts = parsed.pathname.split('/').filter(Boolean)
        const vIndex = pathParts.findIndex((p, i) => p === 'v' && i < pathParts.length - 1)
        if (vIndex >= 0 && isAioUrl) {
            variant = pathParts[vIndex + 1]
            pathParts.splice(vIndex, 2)
            parsed.pathname = '/' + pathParts.join('/')
        }

        if (!variant && isAioUrl) {
            const vParam = parsed.searchParams.get('v')
            if (vParam) {
                variant = vParam
                parsed.searchParams.delete('v')
            }
        }

        base = parsed.toString().replace(parsed.origin, '')
        if (!base.startsWith('http')) {
            base = parsed.origin + base
        }
    } catch {
        const tagMatch = url.match(/[?&]tag=([^&]+)/)
        if (tagMatch) tag = safeDecode(tagMatch[1])

        const vPathMatch = url.match(/\/v\/([^/?]+)/)
        if (vPathMatch && isAioUrl) variant = vPathMatch[1]

        if (!variant && isAioUrl) {
            const vQueryMatch = url.match(/[?&]v=([^&]+)/)
            if (vQueryMatch) variant = safeDecode(vQueryMatch[1])
        }

        if (tag || variant) {
            base = url
                .replace(/[?&]tag=[^&]*/, '')
            if (variant) {
                base = base
                    .replace(/[?&]v=[^&]*/, '')
                    .replace(/\/v\/[^/?]+/, '')
            }
            base = base
                .replace(/&&/g, '&')
                .replace(/\?$/, '')
        }
    }

    return { base, params: { tag, variant } }
}

function safelyEncode(value: string): string {
    const text = typeof value === 'string' ? value : String(value ?? '')
    try {
        return encodeURIComponent(text)
    } catch {
        // encodeURIComponent throws on lone surrogates; replace only those.
        return encodeURIComponent(text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD'))
    }
}

function applyVariantToBase(base: string, variantId: string, location: 'path' | 'query'): string {
    if (location === 'path') {
        const insertPath = (pathname: string): string => {
            const manifestIdx = pathname.indexOf('/manifest.json')
            if (manifestIdx >= 0) {
                return `${pathname.substring(0, manifestIdx)}/v/${safelyEncode(variantId)}${pathname.substring(manifestIdx)}`
            }
            return `${pathname.replace(/\/+$/, '')}/v/${safelyEncode(variantId)}/manifest.json`
        }
        try {
            const u = new URL(base)
            u.pathname = insertPath(u.pathname)
            return u.toString()
        } catch {
            const suffixAt = base.search(/[?#]/)
            const head = suffixAt >= 0 ? base.slice(0, suffixAt) : base
            const suffix = suffixAt >= 0 ? base.slice(suffixAt) : ''
            return `${insertPath(head)}${suffix}`
        }
    }
    const sep = base.includes('?') ? '&' : '?'
    return `${base}${sep}v=${safelyEncode(variantId)}`
}

function applyTagToBase(base: string, tag: string): string {
    const sep = base.includes('?') ? '&' : '?'
    return `${base}${sep}tag=${safelyEncode(tag)}`
}

export function buildTaggedUrl(baseUrl: string, tag: string | null): string {
    const { base, params } = extractAddonParams(baseUrl)
    let result = base
    if (params.variant) {
        result = applyVariantToBase(result, params.variant, 'query')
    }
    const tagText = typeof tag === 'string' ? tag.trim() : ''
    if (tagText) {
        result = applyTagToBase(result, tagText)
    }
    return result
}

export function buildVariantUrl(
    baseUrl: string,
    variantId: string | null,
    location: 'path' | 'query' = 'query'
): string {
    const { base, params } = extractAddonParams(baseUrl)
    let result = base
    if (params.tag) {
        result = applyTagToBase(result, params.tag)
    }
    const variantText = typeof variantId === 'string' ? variantId.trim() : ''
    if (variantText) {
        result = applyVariantToBase(result, variantText, location)
    }
    return result
}

export function extractVariantsFromConfig(config: Record<string, unknown>): VariantInfo[] {
    const variants = config?.variants
    if (!Array.isArray(variants)) return []
    return variants
        .filter((v): v is Record<string, unknown> => v && typeof v === 'object' && typeof v.id === 'string')
        .filter(v => v.enabled !== false)
        .map(v => ({
            id: String(v.id),
            name: typeof v.name === 'string' ? v.name : String(v.id),
            enabled: v.enabled !== false,
        }))
}

export function getVariantSelectorLocation(config: Record<string, unknown>): 'path' | 'query' {
    const loc = config?.variantSelectorLocation
    return loc === 'path' ? 'path' : 'query'
}
