import { enqueueProxyRequest } from '../../proxy-queue.js'
import { guardedWebFetch } from '../../utils/safe-fetch.js'
import { deriveAddonName } from '../../utils/log-helpers.js'
import { normalizeAddonUrl } from '../../utils/addon-url.js'
import { fetchWithHops } from '../health-checks.js'
import { urlRef, scrubUrls } from './url-ref.js'

const MANIFEST_TIMEOUT_MS = 10000
const MANIFEST_MAX_BYTES = 5 * 1024 * 1024

// Connect-time guarded transport with a decompressed size cap; redirects stay caller-driven (fetchWithHops).
const guardedManifestFetch = (url, { method, headers, signal, redirect = 'manual', timeoutMs = MANIFEST_TIMEOUT_MS } = {}) =>
    guardedWebFetch(url, { method, headers, signal, redirect, maxBytes: MANIFEST_MAX_BYTES, connectTimeoutMs: timeoutMs, totalTimeoutMs: timeoutMs + 1000 })

export function createManifests({ fastify, nowMs, fetchImpl = guardedManifestFetch, cycleCache = null }) {
    const sanitizeManifest = (manifest, transportUrl = '') => {
        const isUnknown = !manifest?.name || manifest?.name === 'Unknown Addon' || manifest?.name === 'Restoring Addon...'
        const name = isUnknown && transportUrl ? deriveAddonName(transportUrl) : (manifest?.name || 'Unknown Addon')

        return {
            ...manifest,
            name,
            id: manifest?.id || `synth-${nowMs()}`,
            version: manifest?.version || '0.0.0',
            types: manifest?.types || [],
            resources: manifest?.resources || []
        }
    }

    /**
     * Helper to check if a manifest is substantial (has real metadata)
     */
    function isSubstantial(manifest) {
        if (!manifest) return false;
        if (manifest.name === 'Restoring Addon...' || manifest.name === 'Unknown Addon') return false;
        const hasMeta = manifest.logo || manifest.description || (manifest.catalogs && manifest.catalogs.length > 0) || (manifest.resources && manifest.resources.length > 0);
        return !!hasMeta;
    }

    /**
     * Internal manifest fetcher that respects proxy limits
     */
    // A manifest URL already identifies a personal config (the token rides the URL),
    // so one fetch serves every account unless the host is denylisted or the flag is off.
    const disabledValue = (value) => ['0', 'false', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase())
    const sharedManifestCacheEnabled = () => !disabledValue(globalThis.process?.env?.AUTOPILOT_SHARED_MANIFEST_CACHE ?? 'true')
    // Operators write hosts in every shape (bare host, host:port, scheme and path, bracketed
    // IPv6). Reduce each to a bare lowercase hostname so it matches URL.hostname.
    const normalizeDenylistEntry = (entry) => {
        let value = String(entry ?? '').trim().toLowerCase()
        if (!value) return ''
        if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) {
            try { value = new URL(value).hostname.toLowerCase() } catch { return '' }
        } else {
            value = value.replace(/[/?#].*$/, '')
            const bracket = value.match(/^\[([^\]]+)\]/)
            if (bracket) value = bracket[1]
            // Only a single colon can be host:port; more than one is a bare IPv6 address.
            else if ((value.match(/:/g) || []).length === 1) value = value.replace(/:\d+$/, '')
        }
        return value.replace(/^\[|\]$/g, '')
    }
    let denylistRaw
    let denylistSet = new Set()
    const manifestDenylist = () => {
        const raw = String(globalThis.process?.env?.AUTOPILOT_SHARED_MANIFEST_DENYLIST || '')
        if (raw !== denylistRaw) {
            denylistRaw = raw
            denylistSet = new Set(raw.split(',').map(normalizeDenylistEntry).filter(Boolean))
        }
        return denylistSet
    }
    const hostnameOf = (url) => {
        try { return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '') } catch { return '' }
    }
    const isSharedManifestUrl = (url) => {
        if (!sharedManifestCacheEnabled()) return false
        const host = hostnameOf(url)
        return !host || !manifestDenylist().has(host)
    }
    // Shared fetches carry no x-stremio-account header, so the URL alone is the key.
    // Account-scoped fetches keep the account in the key exactly as before.
    const manifestMemoKey = (url, accountId, shared) => `${shared ? '' : (accountId || '')}\0${normalizeAddonUrl(url).toLowerCase()}`

    async function fetchManifestRaw(url, accountId, { force = false } = {}) {
        const shared = isSharedManifestUrl(url)
        const memoKey = manifestMemoKey(url, accountId, shared)
        const memo = cycleCache?.manifest
        if (!force) {
            const cached = memo?.get(memoKey)
            if (cached) return cached
        }
        const pending = fetchManifestUncached(url, shared ? null : accountId)
        if (memo) {
            memo.set(memoKey, pending)
            const manifest = await pending
            if (!manifest && memo.get(memoKey) === pending) memo.delete(memoKey)
            return manifest
        }
        return pending
    }

    async function fetchManifestUncached(url, accountId) {
        try {
            const response = await enqueueProxyRequest(url, async () => {
                const controller = new AbortController()
                const timeout = setTimeout(() => controller.abort(), MANIFEST_TIMEOUT_MS)
                try {
                    const res = await fetchWithHops(fetchImpl, url, {
                        method: 'GET',
                        signal: controller.signal,
                        headers: accountId ? { 'x-stremio-account': accountId } : {},
                        timeoutMs: MANIFEST_TIMEOUT_MS,
                    })
                    if (!res) throw new Error(`Manifest redirect to unsafe URL`)
                    if (!res.ok) throw new Error(`Manifest fetch ${res.status}`)
                    return await res.json()
                } finally {
                    clearTimeout(timeout)
                }
            });
            const manifest = response?.manifest || response;
            if (manifest && manifest.id && manifest.name) {
                return manifest;
            }
        } catch (err) {
            fastify.log.warn({ category: 'Autopilot' }, `Manifest fetch failed for ${urlRef(url)}: ${scrubUrls(err?.message)}`)
        }
        return null;
    }

    /**
     * Helper to compare two collections to avoid redundant writes.
     */
    function areCollectionsDifferent(collA, collB) {
        if (collA.length !== collB.length) return true;
        for (let i = 0; i < collA.length; i++) {
            const a = collA[i];
            const b = collB[i];
            if (normalizeAddonUrl(a.transportUrl).toLowerCase() !== normalizeAddonUrl(b.transportUrl).toLowerCase()) return true;
            if ((a.flags?.enabled !== false) !== (b.flags?.enabled !== false)) return true;

            if (a.manifest?.version !== b.manifest?.version) return true;
            if (a.manifest?.name !== b.manifest?.name) return true;
            if ((a.manifest?.logo || null) !== (b.manifest?.logo || null)) return true;
            if ((a.manifest?.description || null) !== (b.manifest?.description || null)) return true;
        }
        return false;
    }

    const prepareAddonsForStremio = (addons) => {
        return (addons || [])
            .filter(addon => addon.flags?.enabled !== false)
            .map(addon => {
                const baseManifest = sanitizeManifest(addon.manifest, addon.transportUrl)
                const meta = addon.metadata || {}

                let manifest = baseManifest
                if (meta.customName || meta.customDescription || meta.customLogo) {
                    manifest = {
                        ...baseManifest,
                        name: meta.customName || baseManifest.name || '',
                        logo: meta.customLogo || baseManifest.logo || undefined,
                        description: meta.customDescription || baseManifest.description || '',
                    }
                }
                if (meta.hideConfigure) {
                    manifest = { ...manifest, behaviorHints: { ...manifest.behaviorHints, configurable: false } }
                }
                const prepared = {
                    transportUrl: addon.transportUrl,
                    manifest
                }
                if (addon.flags) {
                    prepared.flags = addon.flags
                }
                return prepared
            })
    }

    /**
     * Helper to fetch a fresh manifest for the active addon.
     * This is used to force Stremio to refresh its catalog cache.
     */
    const fetchAndRefreshManifest = async (url, accountId) => {
        const memoKey = manifestMemoKey(url, accountId, isSharedManifestUrl(url))
        // First explicit refresh of this key this cycle bypasses the memo; later ones reuse
        // the value fetched this cycle, which is fresh rather than stale.
        const force = !cycleCache?.manifest.isRefreshed(memoKey)
        try {
            const manifest = await fetchManifestRaw(url, accountId, { force })
            if (manifest) cycleCache?.manifest.markRefreshed(memoKey)
            return isSubstantial(manifest) ? manifest : null
        } catch (e) {
            return null
        }
    }

    return {
        sanitizeManifest,
        isSubstantial,
        fetchManifestRaw,
        areCollectionsDifferent,
        prepareAddonsForStremio,
        fetchAndRefreshManifest,
    }
}
