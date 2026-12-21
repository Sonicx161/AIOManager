import { mapConcurrent } from '@/lib/concurrency'

// Bounded concurrency for warming manifest reads before a serial mutation loop.
export const MANIFEST_PREFETCH_CONCURRENCY = 6

export type PrefetchOutcome<T> = { value: T } | { error: unknown }

// Fetch each unique, uncached URL once with bounded concurrency and return the
// settled outcome by lower-cased URL; errors are captured for the caller's loop.
export async function prefetchManifestUrls<T>(
  urls: string[],
  fetchManifest: (url: string) => Promise<T>,
  { concurrency = MANIFEST_PREFETCH_CONCURRENCY, isCached = () => false }: { concurrency?: number; isCached?: (url: string) => boolean } = {}
): Promise<Map<string, PrefetchOutcome<T>>> {
  const outcomes = new Map<string, PrefetchOutcome<T>>()
  const targets: string[] = []
  const seen = new Set<string>()
  for (const url of urls) {
    if (!url) continue
    const key = url.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (isCached(url)) continue
    targets.push(url)
  }
  await mapConcurrent(targets, concurrency, async (url) => {
    try {
      outcomes.set(url.toLowerCase(), { value: await fetchManifest(url) })
    } catch (error) {
      outcomes.set(url.toLowerCase(), { error })
    }
  })
  return outcomes
}
