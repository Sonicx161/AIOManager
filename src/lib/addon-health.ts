
import { SavedAddon } from '@/types/saved-addon'
import { useSyncStore } from '@/store/syncStore'
import { getSyncPasswordHeader } from '@/lib/sync-auth'
import { normalizeAddonUrl } from '@/lib/utils'
import { trace } from '@/lib/trace'

export type HealthFailureKind = 'network' | 'http'

export interface HealthStatus {
  isOnline: boolean
  error?: string
  latencyMs?: number
  failureKind?: HealthFailureKind
  // Explicit endpoint HTTP 429 (rate limited). Not a verdict on the addon:
  // bulk sweeps preserve prior/unknown health for throttled results.
  throttled?: boolean
  retryAfterMs?: number
}

export interface BulkHealthOptions {
  // Numeric dispatch-order cursor into the caller's addon array (normalized
  // modulo its length, so a changed library cannot break it). Owned by the
  // caller (the addon store), never module state here.
  startIndex?: number
  // Endpoint throttle deadline (epoch ms) from a previous sweep's 429.
  throttledUntil?: number
  // Called once at sweep end: first not-examined index in the caller's
  // array (-1 when the sweep examined everything) and the throttle deadline
  // in force after the sweep (0 when the endpoint did not throttle).
  onStopped?: (resumeIndex: number, throttledUntil: number) => void
}

const failureKindOf = (value: unknown): HealthFailureKind | undefined =>
  value === 'network' || value === 'http' ? value : undefined

export function isLocalOrPrivateUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url)
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      /^10\./.test(hostname) ||
      /^192\.168\./.test(hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
    )
  } catch (err) {
    if (import.meta.env?.DEV) console.warn('[addon-health] Invalid URL:', err instanceof Error ? err.message : String(err))
    return false
  }
}

// Identical concurrent health checks share one request (the same URL cannot answer
// two different ways at once). Settled results are never cached, so freshness is unchanged.
const inflightHealthChecks = new Map<string, Promise<HealthStatus>>()

const DEFAULT_THROTTLE_MS = 60000
const MAX_THROTTLE_MS = 120000

function retryAfterMs(response: Response): number {
  try {
    // Positive whole-second values can round down to just before the server
    // window actually resets, so add a 1s buffer instead of re-spending a
    // request on the boundary; an explicit 0 means retry now.
    // x-ratelimit-reset carries the same remaining time.
    const raw = response.headers?.get?.('retry-after') ?? response.headers?.get?.('x-ratelimit-reset')
    if (raw != null && String(raw).trim() !== '') {
      const seconds = Number(raw)
      if (Number.isFinite(seconds)) return seconds <= 0 ? 0 : Math.min(seconds * 1000 + 1000, MAX_THROTTLE_MS)
      const when = Date.parse(String(raw))
      if (Number.isFinite(when)) return Math.min(Math.max(when - Date.now() + 1000, 0), MAX_THROTTLE_MS)
    }
  } catch {
    // Fall through to the default window.
  }
  return DEFAULT_THROTTLE_MS
}

export function checkAddonHealth(addonUrl: string): Promise<HealthStatus> {
  const inflight = inflightHealthChecks.get(addonUrl)
  if (inflight) return inflight
  const promise = checkAddonHealthOnce(addonUrl).finally(() => {
    if (inflightHealthChecks.get(addonUrl) === promise) inflightHealthChecks.delete(addonUrl)
  })
  inflightHealthChecks.set(addonUrl, promise)
  return promise
}

async function checkAddonHealthOnce(addonUrl: string): Promise<HealthStatus> {
  const startTime = Date.now()
  trace('health', 'check-start', { url: addonUrl })

  if (isLocalOrPrivateUrl(addonUrl)) {
    trace('health', 'check-result', { url: addonUrl, isOnline: false, latencyMs: Date.now() - startTime })
    return { isOnline: false, error: 'Local addon unreachable from server', latencyMs: Date.now() - startTime }
  }

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 5000)

  try {
    const { auth } = useSyncStore.getState()
    const headers: Record<string, string> = {}
    if (auth.isAuthenticated && auth.id) {
      headers['x-sync-user'] = auth.id
      headers['x-sync-password'] = await getSyncPasswordHeader(auth)
    }

    const response = await fetch(`/api/addon-health?url=${encodeURIComponent(addonUrl)}`, {
      signal: controller.signal,
      headers,
    })

    if (response.status === 429) {
      const data = typeof response.json === 'function' ? await response.json().catch(() => null) : null
      trace('health', 'check-result', { url: addonUrl, isOnline: false, latencyMs: Date.now() - startTime })
      return {
        isOnline: false,
        error: data?.error || data?.message || 'Rate limited',
        throttled: true,
        retryAfterMs: retryAfterMs(response),
        latencyMs: Date.now() - startTime,
      }
    }

    if (!response.ok) {
      const data = typeof response.json === 'function' ? await response.json().catch(() => null) : null
      trace('health', 'check-result', { url: addonUrl, isOnline: false, latencyMs: Date.now() - startTime })
      return {
        isOnline: false,
        error: data?.error || `Health endpoint returned ${response.status}`,
        failureKind: failureKindOf(data?.failureKind ?? data?.errorKind),
        latencyMs: Date.now() - startTime,
      }
    }

    const data = await response.json()
    trace('health', 'check-result', { url: addonUrl, isOnline: Boolean(data?.isOnline), latencyMs: Date.now() - startTime })
    return {
      isOnline: Boolean(data?.isOnline),
      error: data?.error,
      failureKind: failureKindOf(data?.failureKind ?? data?.errorKind),
      latencyMs: Date.now() - startTime,
    }
  } catch (err) {
    if (import.meta.env?.DEV) console.warn('[addon-health] Connection failed:', err instanceof Error ? err.message : String(err))
    trace('health', 'check-result', { url: addonUrl, isOnline: false, latencyMs: Date.now() - startTime })
    return { isOnline: false, error: 'Connection Failed', failureKind: 'network', latencyMs: Date.now() - startTime }
  } finally {
    clearTimeout(timeoutId)
  }
}

export async function checkAllAddonsHealth(
  addons: SavedAddon[],
  onProgress?: (completed: number, total: number) => void,
  options?: BulkHealthOptions
): Promise<SavedAddon[]> {
  const CONCURRENT_LIMIT = 5
  const BUDGET_MS = 30000
  const budgetStart = Date.now()
  const budgetExceeded = () => Date.now() - budgetStart > BUDGET_MS
  const results: SavedAddon[] = [...addons]

  const startIndex = addons.length > 0
    ? (((options?.startIndex ?? 0) % addons.length) + addons.length) % addons.length
    : 0
  let throttleUntil = options?.throttledUntil ?? 0

  // A sweep started inside a known throttle window dispatches nothing and
  // leaves every prior/unknown health untouched; the cursor is unchanged.
  if (Date.now() < throttleUntil) {
    options?.onStopped?.(startIndex, throttleUntil)
    return results
  }

  let sweepThrottled = false

  const originHealthCache = new Map<string, boolean>()
  const originFailureCache = new Map<string, HealthStatus>()
  const inflightByOrigin = new Map<string, Promise<HealthStatus>>()
  const inflightByUrl = new Map<string, Promise<HealthStatus>>()
  const settledByUrl = new Map<string, HealthStatus>()

  const fetchOwn = (addon: SavedAddon, origin: string, urlKey: string): Promise<HealthStatus> => {
    const promise = checkAddonHealth(addon.installUrl)
      .then(status => {
        if (status.throttled) {
          // Throttling is an endpoint verdict, not this origin's: poison no
          // origin cache, and stop the sweep dispatching further checks.
          sweepThrottled = true
          throttleUntil = Math.max(throttleUntil, Date.now() + (status.retryAfterMs ?? DEFAULT_THROTTLE_MS))
        } else if (status.isOnline) originHealthCache.set(origin, true)
        else if (status.failureKind === 'network') originFailureCache.set(origin, status)
        settledByUrl.set(urlKey, status)
        if (inflightByUrl.get(urlKey) === promise) inflightByUrl.delete(urlKey)
        if (inflightByOrigin.get(origin) === promise) inflightByOrigin.delete(origin)
        return status
      })
      .catch((): HealthStatus => {
        const failed: HealthStatus = { isOnline: false, error: 'Connection Failed', failureKind: 'network' }
        originFailureCache.set(origin, failed)
        settledByUrl.set(urlKey, failed)
        if (inflightByUrl.get(urlKey) === promise) inflightByUrl.delete(urlKey)
        if (inflightByOrigin.get(origin) === promise) inflightByOrigin.delete(origin)
        return failed
      })

    inflightByOrigin.set(origin, promise)
    inflightByUrl.set(urlKey, promise)
    return promise
  }

  const checkOnce = (addon: SavedAddon): Promise<HealthStatus> => {
    const urlKey = normalizeAddonUrl(addon.installUrl)

    const settled = settledByUrl.get(urlKey)
    if (settled) return Promise.resolve(settled)

    const inflight = inflightByUrl.get(urlKey)
    if (inflight) return inflight

    let origin = ''
    try {
      origin = new URL(addon.installUrl).origin
    } catch (err) {
      if (import.meta.env?.DEV) console.warn('[addon-health] Invalid URL for origin:', err instanceof Error ? err.message : String(err))
      origin = addon.installUrl
    }

    if (originHealthCache.get(origin) === true) {
      const fast: HealthStatus = { isOnline: true }
      settledByUrl.set(urlKey, fast)
      return Promise.resolve(fast)
    }

    // Only network failures poison an origin; http and legacy failures stay per path.
    const originFailure = originFailureCache.get(origin)
    if (originFailure) {
      settledByUrl.set(urlKey, originFailure)
      return Promise.resolve(originFailure)
    }

    const originInflight = inflightByOrigin.get(origin)
    if (originInflight) {
      return originInflight.then(status => {
        // Genuine in-flight verdicts (online / network) are kept even if a
        // sibling request has since been throttled; anything else would need
        // a new dispatch, which a throttled sweep must not start.
        if (status.isOnline || status.failureKind === 'network') {
          settledByUrl.set(urlKey, status)
          return status
        }
        if (status.throttled || sweepThrottled) {
          if (status.throttled) sweepThrottled = true
          const skipped: HealthStatus = status.throttled ? status : { isOnline: false, throttled: true }
          settledByUrl.set(urlKey, skipped)
          return skipped
        }
        return fetchOwn(addon, origin, urlKey)
      })
    }

    if (sweepThrottled) {
      const skipped: HealthStatus = { isOnline: false, throttled: true }
      settledByUrl.set(urlKey, skipped)
      return Promise.resolve(skipped)
    }

    return fetchOwn(addon, origin, urlKey)
  }

  let nextPos = 0
  let completed = 0

  // Bounded pool rotating from the caller's cursor: a worker takes the next
  // addon as soon as it frees, so one slow check never parks the other slots
  // for the addons queued behind it. Checks past the budget never start;
  // in-flight ones still finish and write their result. Once the endpoint
  // reports 429, no worker dispatches another check; throttled/skipped
  // entries keep their exact prior object (health included) in `results`.
  const worker = async (): Promise<void> => {
    while (nextPos < addons.length && !budgetExceeded() && !sweepThrottled) {
      const globalIndex = (startIndex + nextPos++) % addons.length
      const addon = addons[globalIndex]
      const status = await checkOnce(addon)

      if (status.throttled) {
        sweepThrottled = true
        continue
      }

      results[globalIndex] = {
        ...addon,
        health: {
          isOnline: status.isOnline,
          error: status.error,
          lastChecked: Date.now(),
          latencyMs: status.latencyMs,
        },
      }

      completed++
      if (onProgress) onProgress(completed, addons.length)
    }
  }

  const workerCount = Math.min(CONCURRENT_LIMIT, addons.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  // Report where this sweep stopped so the caller can resume fairly next
  // time: the first entry in dispatch order whose result is still the exact
  // input object (never examined), or -1 when the sweep examined everything.
  let resumeAt = -1
  for (let k = 0; k < addons.length; k++) {
    const i = (startIndex + k) % addons.length
    if (results[i] === addons[i]) { resumeAt = i; break }
  }
  options?.onStopped?.(resumeAt, sweepThrottled ? throttleUntil : 0)

  return results
}

export function getHealthSummary(addons: SavedAddon[]): {
  online: number
  offline: number
  unchecked: number
} {
  let online = 0
  let offline = 0
  let unchecked = 0

  for (const addon of addons) {
    if (!addon.health) {
      unchecked++
    } else if (addon.health.isOnline) {
      online++
    } else {
      offline++
    }
  }

  return { online, offline, unchecked }
}
