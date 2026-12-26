// Pure helpers for WhatsNewModal: parse remote release markdown into sections.
// Inline formatting escapes markup first, so release text can never inject HTML.

export interface WhatsNewLine {
    kind: 'bullet' | 'quote' | 'text'
    text: string
}

export interface WhatsNewSection {
    title: string
    lines: WhatsNewLine[]
}

export function parseReleaseBody(body: string): WhatsNewSection[] {
    const sections: WhatsNewSection[] = []
    let current: WhatsNewSection = { title: '', lines: [] }
    sections.push(current)

    for (const line of String(body ?? '').split('\n')) {
        const heading = line.match(/^#{2,3}\s+(.+?)\s*#*\s*$/)
        if (heading) {
            current = { title: heading[1].trim(), lines: [] }
            sections.push(current)
            continue
        }
        if (!line.trim()) continue
        if (/^\s*[-*]\s+/.test(line)) {
            current.lines.push({ kind: 'bullet', text: line.replace(/^\s*[-*]\s+/, '') })
        } else if (line.startsWith('> ')) {
            current.lines.push({ kind: 'quote', text: line.replace(/^> /, '').replace('[!NOTE]', '**NOTE**') })
        } else {
            current.lines.push({ kind: 'text', text: line })
        }
    }

    return sections.filter(section => section.lines.length > 0)
}

export function applyInlineFormatting(text: string): string {
    const escaped = String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
    const safeUrl = (url: string): string => (/^https?:\/\//i.test(url) ? url : '#')
    return escaped
        .replace(/\*\*(.*?)\*\*/g, '<strong class="text-foreground font-semibold">$1</strong>')
        .replace(/`(.*?)`/g, '<code class="text-[11px] bg-muted/70 border border-border/40 px-1.5 py-0.5 rounded-md break-all">$1</code>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (_match, label, url) => `<a href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer" class="text-primary hover:underline">${label}</a>`)
        .replace(/(^|[\s])(https?:\/\/[^\s<]+)/g, (_match, lead, url) => `${lead}<a href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer" class="text-primary hover:underline break-all">${url}</a>`)
}

export function safeHttpsUrl(url: string): string {
    const value = String(url ?? '').trim()
    return /^https:\/\//i.test(value) ? value : ''
}

export function dedupeReleaseTitle(tagName: string, name: string): string {
    const tag = String(tagName ?? '').trim()
    const title = String(name ?? '').trim()
    if (!title || !tag) return title === tag ? '' : title
    if (title === tag) return ''
    const bareTag = tag.startsWith('v') ? tag.slice(1) : tag
    if (title === bareTag) return ''
    for (const prefix of [tag, bareTag]) {
        if (prefix && title.startsWith(prefix)) {
            const rest = title.slice(prefix.length).replace(/^[\s\-:.]+/, '').trim()
            return rest
        }
    }
    return title
}

export function formatReleaseDate(value: string): string {
    const raw = String(value ?? '').trim()
    if (!raw) return ''
    const date = new Date(raw)
    if (Number.isNaN(date.getTime())) return ''
    return date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
}

function bareVersion(value: string): string {
    return String(value ?? '').trim().replace(/^v/i, '')
}

export function unseenSummary(releaseTags: string[], lastSeenVersion: string | null | undefined): string {
    const seen = String(lastSeenVersion ?? '').trim()
    if (!seen) return ''
    const seenBare = bareVersion(seen)
    const tags = releaseTags.map(bareVersion)
    if (tags.length > 0 && tags[0] === seenBare) return ''
    const seenIndex = tags.indexOf(seenBare)
    const seenLabel = seen.startsWith('v') || /^v/i.test(seen) ? seen : `v${seenBare}`
    if (seenIndex > 0) {
        return `${seenIndex} release${seenIndex === 1 ? '' : 's'} since ${seenLabel}`
    }
    if (seenIndex === -1 && tags.length > 0) {
        return `Updated from ${seenLabel}`
    }
    return ''
}
