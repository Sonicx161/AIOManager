// Reserve each scan's budget before dispatch; release unused reservations on completion.
// An incomplete scan stops new dispatches while in-flight scans finish.

export async function runBudgetedScan({
    items,
    concurrency = 1,
    deadline = 0,
    maxEvents = Infinity,
    maxSnapshots = Infinity,
    now = () => Date.now(),
    scanItem,
}) {
    const norm = (v) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : Infinity)
    maxEvents = norm(maxEvents)
    maxSnapshots = norm(maxSnapshots)

    const summary = {
        scanned: 0,
        eventsWritten: 0,
        snapshotWrites: 0,
        snapshotDeletes: 0,
        budgetExhausted: false,
    }

    let nextIndex = 0
    let halted = false
    let eventsReserved = 0
    let snapshotsReserved = 0
    let inFlight = 0
    const budgetWaiters = new Set()
    const wakeBudgetWaiters = () => {
        for (const wake of budgetWaiters) wake()
        budgetWaiters.clear()
    }
    const remaining = (kind) => {
        const cap = kind === 'events' ? maxEvents : maxSnapshots
        if (cap === Infinity) return Infinity
        const used = kind === 'events' ? summary.eventsWritten : summary.snapshotWrites
        const reserved = kind === 'events' ? eventsReserved : snapshotsReserved
        return cap - used - reserved
    }

    // Budget is claimed on demand, one item at a time, instead of being split into a
    // fixed per-worker share. A fixed share shrinks as concurrency grows and makes a
    // large account "incomplete" at high concurrency even though budget is free.
    const claimMore = (kind, n) => {
        const cap = kind === 'events' ? maxEvents : maxSnapshots
        if (cap === Infinity) return n
        const used = kind === 'events' ? summary.eventsWritten : summary.snapshotWrites
        const reserved = kind === 'events' ? eventsReserved : snapshotsReserved
        const available = cap - used - reserved
        if (available <= 0) return 0
        const got = Math.min(n, available)
        if (kind === 'events') eventsReserved += got
        else snapshotsReserved += got
        return got
    }
    const release = (kind, n) => {
        if (!Number.isFinite(n) || n <= 0) return
        if (kind === 'events') eventsReserved -= n
        else snapshotsReserved -= n
    }

    concurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
        while (true) {
            if (halted) return
            if (nextIndex >= items.length) return
            if (deadline && now() >= deadline) {
                summary.budgetExhausted = true
                return
            }
            if (remaining('events') <= 0 || remaining('snapshots') <= 0) {
                // A reservation may still be released by an in-flight scan; only a
                // completed write can actually exhaust the cycle cap.
                if (inFlight > 0) {
                    await new Promise(resolve => budgetWaiters.add(resolve))
                    continue
                }
                summary.budgetExhausted = true
                return
            }

            const item = items[nextIndex++]
            let claimedEvents = 0
            let claimedSnapshots = 0
            const claimEvents = (n = 1) => {
                const got = claimMore('events', n)
                claimedEvents += got
                return got
            }
            const claimSnapshots = (n = 1) => {
                const got = claimMore('snapshots', n)
                claimedSnapshots += got
                return got
            }
            inFlight++

            let result
            try {
                result = await scanItem(item, {
                    deadline,
                    maxEvents: Infinity,
                    maxSnapshots: Infinity,
                    claimEvents,
                    claimSnapshots,
                })
            } catch {
                result = null
            }

            // Every reservation leaves the pool: the used part becomes the summary,
            // the unused part is immediately available to the next account.
            const usedEvents = Math.min(Number.isFinite(result?.eventsWritten) ? result.eventsWritten : 0, claimedEvents)
            const usedSnapshots = Math.min(Number.isFinite(result?.snapshotWrites) ? result.snapshotWrites : 0, claimedSnapshots)
            release('events', claimedEvents)
            release('snapshots', claimedSnapshots)
            inFlight--
            wakeBudgetWaiters()

            if (!result) continue

            summary.scanned++
            summary.eventsWritten += usedEvents
            summary.snapshotWrites += usedSnapshots
            summary.snapshotDeletes += Number.isFinite(result.snapshotDeletes) ? result.snapshotDeletes : 0

            if (result.complete === false) {
                // An incomplete scan halts new dispatches for this cycle.
                summary.budgetExhausted = true
                halted = true
            }
        }
    })

    await Promise.all(workers)
    if (nextIndex < items.length && !summary.budgetExhausted) {

        summary.budgetExhausted = true
    }
    return summary
}
