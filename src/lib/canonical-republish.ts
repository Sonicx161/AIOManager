export interface RepublishHost {
    isAuthenticated(): boolean
    runRepublish(): Promise<unknown>
    getPrevSet(): string[] | null
    setPrevSet(next: string[]): void
    membershipChanged(prev: string[] | null, next: string[] | null): boolean
    getPrevPlatforms?(): Record<string, string[]> | null
    setPrevPlatforms?(next: Record<string, string[]> | null): void
    schedule(fn: () => void, delayMs: number): unknown
    cancel(handle: unknown): void
}

let host: RepublishHost

export function bindRepublishHost(h: RepublishHost) {
    host = h
}

let _pending = false
let _timer: unknown = null
let _attempts = 0
let _rejectedHubs: string[] = []

const MAX_ATTEMPTS = 5


function armRepublishTimer(delayMs: number) {
    if (_timer !== null) return
    _timer = host.schedule(async () => {
        _timer = null
        if (!host.isAuthenticated()) { _pending = false; _attempts = 0; return }
        try {
            await host.runRepublish()
        } catch {}
        if (_pending && _attempts < MAX_ATTEMPTS) {
            _attempts += 1
            armRepublishTimer(Math.min(5000 * _attempts, 30000))
        }
    }, delayMs)
}

function samePlatformSummary(prev: Record<string, string[]> | null, next: Record<string, string[]>): boolean {
    const keys = new Set([...Object.keys(prev || {}), ...Object.keys(next || {})])
    for (const key of keys) {
        const a = [...new Set(prev?.[key] || [])].sort()
        const b = [...new Set(next?.[key] || [])].sort()
        if (a.length !== b.length || a.some((value, i) => value !== b[i])) return false
    }
    return true
}

// Single adoption point for the legacy Stremio list and the per-platform summary.
// Adoption only fires on a real membership change, not on a fresh response object.
export function learnServerCredentialedAccounts(next: unknown, platforms?: unknown) {
    const nextSet = Array.isArray(next) ? next : null
    const nextPlatforms = platforms && typeof platforms === 'object' && !Array.isArray(platforms)
        ? platforms as Record<string, string[]>
        : undefined
    let changed = false
    if (nextSet) {
        const prev = host.getPrevSet()
        if (prev !== nextSet) {
            // Only a real membership change (or the first learn) updates the stored
            // set: a fresh array with the same ids must not re-render every row.
            if (host.membershipChanged(prev, nextSet)) {
                changed = true
                host.setPrevSet(nextSet)
            } else if (prev === null) {
                host.setPrevSet(nextSet)
            }
        }
    }
    if (host.setPrevPlatforms) {
        if (nextPlatforms) {
            const prevPlatforms = host.getPrevPlatforms?.() ?? null
            if (!samePlatformSummary(prevPlatforms, nextPlatforms)) {
                changed = true
                host.setPrevPlatforms(nextPlatforms)
            } else if (prevPlatforms === null) {
                // Null -> known (even empty) is adopted without forcing a republish.
                host.setPrevPlatforms(nextPlatforms)
            }
        } else if ((host.getPrevPlatforms?.() ?? null) !== null) {
            // Summary omitted (older server or checkpoint-only push): drop a stale
            // one so predicates fall back to the legacy Stremio list instead of pinning it.
            host.setPrevPlatforms(null)
        }
    }
    if (!changed) return
    // A membership change means the canonical lists we just pushed are stale: force
    // one re-push past the hash and contentHint skips, with a fresh retry budget.
    _pending = true
    _attempts = 0
    armRepublishTimer(1500)
}

// Clear BEFORE learning: a second change revealed by this response must survive to
// arm its own follow-up (the regression test fails on learn-then-clear ordering).
export function adoptPushResponseCredentials(force: boolean, serverSet: unknown, serverPlatforms?: unknown) {
    if (force) _pending = false
    learnServerCredentialedAccounts(serverSet, serverPlatforms)
}

export function consumeForceFlag(): boolean {
    return _pending
}

export function resetRepublishAttempts() {
    _attempts = 0
}

// Arm the force flag so a rejected canonical hub is retried past the skip gate.
// The retry budget resets only for a genuinely new hub set.
export function noteCanonicalRejected(rejectedHubs: readonly string[] = []) {
    _pending = true
    const next = [...new Set(rejectedHubs)].sort()
    const isNew = next.length !== _rejectedHubs.length || next.some((hub, i) => hub !== _rejectedHubs[i])
    _rejectedHubs = next
    if (isNew) _attempts = 0
}

// Only certify a pushed state whose canonical part the server accepted. Advancing the
// hash after a rejection would make the skip gate suppress the retry.
export function nextPushedHash(previous: string | null, stateHash: string, rejectedHubs: readonly string[]): string | null {
    return rejectedHubs.length > 0 ? previous : stateHash
}

export function clearRepublishState() {
    if (_timer !== null) host.cancel(_timer)
    _timer = null
    _pending = false
    _attempts = 0
    _rejectedHubs = []
}
