import { createElement, lazy, useState, type ComponentType, type LazyExoticComponent } from 'react'

const CHUNK_RETRY_KEY = 'aiom:chunk-retry'

interface ChunkRetryStorage {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

// Claim the one-shot reload only if the guard verifiably persists. If storage
// throws, NEVER reload blindly: the flag is the only cross-reload loop brake,
// so an unverifiable claim must surface the original error to the boundary.
export function claimChunkRetry(storage?: ChunkRetryStorage): boolean {
    try {
        const s = storage ?? sessionStorage
        if (s.getItem(CHUNK_RETRY_KEY)) return false
        s.setItem(CHUNK_RETRY_KEY, '1')
        return s.getItem(CHUNK_RETRY_KEY) === '1'
    } catch { return false }
}

export function clearChunkRetry(storage?: ChunkRetryStorage): void {
    try {
        const s = storage ?? sessionStorage
        s.removeItem(CHUNK_RETRY_KEY)
    } catch {}
}

type LazyFactory = Parameters<typeof lazy>[0]
// React's own inference for this factory shape; props stay as loose as before.
type LazyExoticOfFactory = LazyExoticComponent<Awaited<ReturnType<LazyFactory>>['default']>

type LazyChunk<T extends { default: ComponentType<never> }> = LazyExoticOfFactory & {
    // Fetches (and caches) the chunk without mounting. Safe to call on
    // intent (hover/focus/touch) and during boot.
    preload: () => Promise<T | null>
}

// A failed dynamic import (deploy window, transient network error) is otherwise
// fatal for the tab. Reload once; a second failure surfaces to the boundary.
export function lazyChunk<T extends { default: ComponentType<never> }>(load: () => Promise<T>): LazyChunk<T> {
    let inflight: Promise<T> | null = null
    let loaded: T | null = null
    const start = (): Promise<T> => {
        if (!inflight) {
            inflight = load().then((mod) => {
                loaded = mod
                return mod
            }, (error: unknown) => {
                // Allow a fresh attempt after a failure instead of caching it forever.
                inflight = null
                throw error
            })
        }
        return inflight
    }
    const Lazy = lazy((async (): Promise<T> => {
        try {
            const mod = await start()
            clearChunkRetry()
            return mod
        } catch (error) {
            if (claimChunkRetry()) window.location.reload()
            throw error
        }
    }) as unknown as LazyFactory)
    const Chunk = (props: Record<string, unknown>) => {
        const [loadedComponent] = useState(() => {
            if (!loaded) return null
            clearChunkRetry()
            return loaded.default
        })
        return createElement((loadedComponent ?? Lazy) as unknown as ComponentType<Record<string, unknown>>, props)
    }
    const chunk = Chunk as unknown as LazyChunk<T>
    // A failed preload stays silent: the mount-time load retries and owns the
    // one-shot reload guard.
    chunk.preload = () => start().catch(() => null)
    return chunk
}

// Same failure guard as lazyChunk for non-component chunks: a failed dynamic
// import (deploy window, transient network error) would otherwise surface as a
// bare rejected action. Reload once; a second failure surfaces to the caller.
export function guardedImport<T>(load: () => Promise<T>): () => Promise<T> {
    return () => load().catch((error: unknown) => {
        if (claimChunkRetry()) window.location.reload()
        throw error
    })
}
