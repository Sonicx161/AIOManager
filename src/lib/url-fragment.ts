// Shared find-and-replace for addon transport URLs.
export function escapeReplaceRegExp(s: string) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function replaceUrlFragment(url: string, find: string, replace: string) {
    return url.replace(new RegExp(escapeReplaceRegExp(find), 'gi'), replace)
}
