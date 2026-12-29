import { enqueueProxyRequest } from '../../proxy-queue.js'
import { guardedWebFetch } from '../../utils/safe-fetch.js'
import { deriveAddonName } from '../../utils/log-helpers.js'
import { normalizeAddonUrl } from '../../utils/addon-url.js'
import { fetchWithHops } from '../health-checks.js'
import { urlRef, scrubUrls } from './url-ref.js'
import { stableStringify } from '../../lib/stable-stringify.js'

const MANIFEST_TIMEOUT_MS = 10000
const MANIFEST_MAX_BYTES = 5 * 1024 * 1024

// Connect-time guarded transport with a decompressed size cap; redirects stay caller-driven (fetchWithHops).
const guardedManifestFetch = (url, { method, headers, signal, redirect = 'manual', timeoutMs = MANIFEST_TIMEOUT_MS } = {}) =>
    guardedWebFetch(url, { method, headers, signal, redirect, maxBytes: MANIFEST_MAX_BYTES, connectTimeoutMs: timeoutMs, totalTimeoutMs: timeoutMs + 1000 })

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

export function createManifests({ fastify, nowMs, fetchImpl = guardedManifestFetch, cycleCache = null }) {
    const sanitizeManifest = (manifest, transportUrl = '') => {
        // Non-object garbage (a string spreads into char-index keys) synthesises
        // to the same Unknown shape as a missing manifest instead of flowing on.
        const safe = isPlainObject(manifest) ? manifest : {}
        const rawName = typeof safe.name === 'string' ? safe.name : ''
        const isUnknown = !rawName || rawName === 'Unknown Addon' || rawName === 'Restoring Addon...'
        const name = isUnknown && transportUrl ? deriveAddonName(transportUrl) : (rawName || 'Unknown Addon')

        const sanitized = {
            ...safe,
            name,
            id: typeof safe.id === 'string' && safe.id ? safe.id : `synth-${nowMs()}`,
            version: safe.version || '0.0.0',
            types: Array.isArray(safe.types) ? safe.types : [],
            resources: Array.isArray(safe.resources) ? safe.resources : []
        }
        if (!isPlainObject(safe.behaviorHints)) delete sanitized.behaviorHints
        return sanitized
    }

    /**
     * Helper to check if a manifest is substantial (has real metadata)
     */
    function isSubstantial(manifest) {
        if (!isPlainObject(manifest)) return false;
        if (typeof manifest.name !== 'string' || !manifest.name) return false;
        if (manifest.name === 'Restoring Addon...' || manifest.name === 'Unknown Addon') return false;
        const hasMeta = manifest.logo || manifest.description || (Array.isArray(manifest.catalogs) && manifest.catalogs.length > 0) || (Array.isArray(manifest.resources) && manifest.resources.length > 0);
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
    // Build the key from the actual request URL: the URL parser lowercases the
    // host but preserves pathname case, and query pairs are sorted yet encoded
    // per key/value, so differently grouped params (?a=1&b=2 vs ?a=1%26b%3D2,
    // or ?a=1&a=2) can never collapse onto each other while pure reordering
    // still shares one fetch. normalizeAddonUrl lowercases the path and drops
    // non-selector params, so it must not feed this key.
    const exactManifestUrlKey = (url) => {
        const value = String(url ?? '').trim()
        if (!value) return ''
        try {
            const parsed = new URL(value)
            const pairs = [...new URLSearchParams(parsed.search).entries()]
            pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)))
            const query = pairs.map(([key, val]) => `${encodeURIComponent(key)}=${encodeURIComponent(val)}`).join('&')
            const auth = parsed.username
                ? `${encodeURIComponent(parsed.username)}${parsed.password ? `:${encodeURIComponent(parsed.password)}` : ''}@`
                : ''
            return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}\0${query}`
        } catch {
            return value
        }
    }
    const manifestMemoKey = (url, accountId, shared) => `${shared ? '' : (accountId || '')}\0${exactManifestUrlKey(url)}`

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
            if (isPlainObject(manifest) && typeof manifest.id === 'string' && manifest.id && typeof manifest.name === 'string' && manifest.name) {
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
        const listA = Array.isArray(collA) ? collA : [];
        const listB = Array.isArray(collB) ? collB : [];
        if (listA.length !== listB.length) return true;
        for (let i = 0; i < listA.length; i++) {
            const a = isPlainObject(listA[i]) ? listA[i] : {};
            const b = isPlainObject(listB[i]) ? listB[i] : {};
            const aManifest = isPlainObject(a.manifest) ? a.manifest : {};
            const bManifest = isPlainObject(b.manifest) ? b.manifest : {};
            if (normalizeAddonUrl(a.transportUrl).toLowerCase() !== normalizeAddonUrl(b.transportUrl).toLowerCase()) return true;
            if ((a.flags?.enabled !== false) !== (b.flags?.enabled !== false)) return true;

            if (aManifest.version !== bManifest.version) return true;
            if (aManifest.name !== bManifest.name) return true;
            if ((aManifest.logo || null) !== (bManifest.logo || null)) return true;
            if ((aManifest.description || null) !== (bManifest.description || null)) return true;
            // Real ids only: synth ids are minted per sanitize call, so comparing
            // them would differ every cycle and storm writes.
            const aId = typeof aManifest.id === 'string' ? aManifest.id : ''
            const bId = typeof bManifest.id === 'string' ? bManifest.id : ''
            if (aId && bId && !aId.startsWith('synth-') && !bId.startsWith('synth-') && aId !== bId) return true;
            if (stableStringify(Array.isArray(aManifest.types) ? aManifest.types : []) !== stableStringify(Array.isArray(bManifest.types) ? bManifest.types : [])) return true;
            if (stableStringify(Array.isArray(aManifest.resources) ? aManifest.resources : []) !== stableStringify(Array.isArray(bManifest.resources) ? bManifest.resources : [])) return true;
            // Only fight over catalogs when both sides actually carry some:
            // a platform that dropped them cannot be won back by writing.
            if (Array.isArray(aManifest.catalogs) && aManifest.catalogs.length > 0
                && Array.isArray(bManifest.catalogs) && bManifest.catalogs.length > 0
                && stableStringify(aManifest.catalogs) !== stableStringify(bManifest.catalogs)) return true;
            const aHints = isPlainObject(aManifest.behaviorHints) ? aManifest.behaviorHints : null
            const bHints = isPlainObject(bManifest.behaviorHints) ? bManifest.behaviorHints : null
            if (aHints && bHints) {
                if (stableStringify(aHints) !== stableStringify(bHints)) return true;
            } else if (aHints || bHints) {
                const hints = aHints || bHints
                if (Object.keys(hints).length > 0) return true;
            }
        }
        return false;
    }

    const prepareAddonsForStremio = (addons) => {
        return (Array.isArray(addons) ? addons : [])
            .filter(addon => isPlainObject(addon) && addon.flags?.enabled !== false)
            .map(addon => {
                const baseManifest = sanitizeManifest(addon.manifest, addon.transportUrl)
                const meta = isPlainObject(addon.metadata) ? addon.metadata : {}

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
                    const hints = isPlainObject(manifest.behaviorHints) ? manifest.behaviorHints : {}
                    manifest = { ...manifest, behaviorHints: { ...hints, configurable: false } }
                }
                const prepared = {
                    transportUrl: addon.transportUrl,
                    manifest
                }
                if (isPlainObject(addon.flags)) {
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
