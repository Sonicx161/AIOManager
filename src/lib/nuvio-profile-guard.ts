// Nuvio profile-addon safety guard: refuse writes to a secondary profile that
// shares the primary profile's addons/plugins instead of clobbering that list.

export type NuvioSharedKind = 'addons' | 'plugins'

export class NuvioSharedProfileError extends Error {
    readonly code = 'nuvio_shared_profile'
    readonly status = 409
    readonly profileIndex: number
    readonly kind: NuvioSharedKind

    constructor(profileIndex: number, kind: NuvioSharedKind) {
        super(`Nuvio profile ${profileIndex} uses the primary profile's ${kind}. Switch to the primary profile, or turn off "use primary ${kind}" for it in the Nuvio app, before syncing.`)
        this.name = 'NuvioSharedProfileError'
        this.profileIndex = profileIndex
        this.kind = kind
    }
}

function rowIndex(row: Record<string, unknown>): number {
    const value = Number(row.profile_index ?? row.profileIndex)
    return Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function sharedProfileRow(row: Record<string, unknown> | undefined, kind: NuvioSharedKind): boolean {
    if (!row) return false
    return kind === 'addons' ? row.uses_primary_addons === true : row.uses_primary_plugins === true
}

// Throws only when the roster says the target shares the primary list; an
// unavailable roster is no evidence, and a missing roster is single-profile.
export function assertProfileWritable(profiles: readonly Record<string, unknown>[] | null | undefined, index: number, kind: NuvioSharedKind): void {
    if (!Array.isArray(profiles) || index <= 1) return
    const row = profiles.find(item => rowIndex(item) === index)
    if (sharedProfileRow(row, kind)) throw new NuvioSharedProfileError(index, kind)
}
