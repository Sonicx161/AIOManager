import type { WatchStateSnapshot, WatchStateSource } from './types.ts'

export function createFileWatchSource(snapshot: WatchStateSnapshot): WatchStateSource {
    const precomputed = structuredClone(snapshot)
    return {
        async read(signal: AbortSignal) {
            signal.throwIfAborted()
            return structuredClone(precomputed)
        },
    }
}
