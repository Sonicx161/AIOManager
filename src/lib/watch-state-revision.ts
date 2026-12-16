// Authoritative monotonic revision of the watch sync inputs: module state only,
// never persisted or exported, so the sync payload stays byte-for-byte identical.
let revision = 0

export function bumpWatchRevision(): void {
    revision++
}

export function getWatchRevision(): number {
    return revision
}
