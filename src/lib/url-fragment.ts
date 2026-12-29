// Shared find-and-replace for addon transport URLs.
export function escapeReplaceRegExp(s: string) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function replaceUrlFragment(url: string, find: string, replace: string) {
    // Function replacer: the replacement text is literal, never subject to
    // $&/$$/$'/$`/$n substitution patterns.
    return url.replace(new RegExp(escapeReplaceRegExp(find), 'gi'), () => replace)
}
