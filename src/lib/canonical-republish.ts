interface RepublishHost {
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
// Bumped by every canonical outcome so the timer can tell whether the run it
// just awaited already counted its own retry.
let _rejectionSeq = 0

const MAX_ATTEMPTS = 5

function sameHubSet(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((hub, i) => hub === b[i])
}

function sortedHubs(hubs: readonly string[]): string[] {
    return [...new Set(hubs)].sort()
}

function armRepublishTimer(delayMs: number) {
    if (_timer !== null) return
    _timer = host.schedule(async () => {
        _timer = null
        if (!host.isAuthenticated()) { _pending = false; _attempts = 0; return }
        const seq = _rejectionSeq
        try {
            await host.runRepublish()
        } catch {}
        // A run that reported a rejection already counted its retry; count here
        // only otherwise, so a failing retry still backs off exactly once.
        if (_pending && _rejectionSeq === seq) {
            _attempts += 1
            if (_attempts >= MAX_ATTEMPTS) _pending = false
        }
        if (_pending && _attempts < MAX_ATTEMPTS) {
            armRepublishTimer(Math.min(5000 * Math.max(_attempts, 1), 30000))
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
            if (prevPlatforms === null) {
                // Null -> known (even empty) is adopted without forcing a republish.
                host.setPrevPlatforms(nextPlatforms)
            } else if (!samePlatformSummary(prevPlatforms, nextPlatforms)) {
                changed = true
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
    // A confirmed push ends the current rejection episode: a later rejection of
    // the same hubs is a new episode and earns a fresh retry budget.
    _rejectedHubs = []
}

// Arm the force flag so a rejected hub is retried past the skip gate. A new hub
// set resets the budget; a permanently rejected set stops forcing at MAX_ATTEMPTS.
export function noteCanonicalRejected(rejectedHubs: readonly string[] = []) {
    const next = sortedHubs(rejectedHubs)
    const isNew = !sameHubSet(next, _rejectedHubs)
    _rejectedHubs = next
    _rejectionSeq += 1
    if (next.length === 0) {
        _pending = false
        _attempts = 0
        return
    }
    if (isNew) {
        _attempts = 0
        _pending = true
        return
    }
    _attempts += 1
    _pending = _attempts < MAX_ATTEMPTS
    if (!_pending && _timer !== null) {
        // Budget spent: drop any retry armed for this hub set.
        host.cancel(_timer)
        _timer = null
    }
}

// True once the current rejected hub set has spent its retry budget (the same
// condition under which nextPushedHash certifies the hash anyway).
export function republishExhausted(rejectedHubs: readonly string[]): boolean {
    return rejectedHubs.length > 0
        && sameHubSet(sortedHubs(rejectedHubs), _rejectedHubs)
        && _attempts >= MAX_ATTEMPTS
}

// Certify only a state whose canonical part was accepted, so an exhausted hub
// set (a permanent rejection) stops forcing pushes and the skip gate resumes.
// Call after noteCanonicalRejected so the attempt just made is counted.
export function nextPushedHash(previous: string | null, stateHash: string, rejectedHubs: readonly string[]): string | null {
    if (rejectedHubs.length === 0) return stateHash
    const sorted = sortedHubs(rejectedHubs)
    const exhausted = sameHubSet(sorted, _rejectedHubs) && _attempts >= MAX_ATTEMPTS
    return exhausted ? stateHash : previous
}

export function clearRepublishState() {
    if (_timer !== null) host.cancel(_timer)
    _timer = null
    _pending = false
    _attempts = 0
    _rejectedHubs = []
    _rejectionSeq = 0
}
