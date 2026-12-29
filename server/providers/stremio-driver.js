import { addonManifestUrl } from '../utils/addon-endpoint-url.js'
import { STREMIO_API } from '../config.js'
import { enqueueProxyRequest } from '../proxy-queue.js'
import { trace } from '../utils/trace.js'
import { guardedWebFetch } from '../utils/safe-fetch.js'

export const STREMIO_DRIVER_TIMEOUT_MS = 20_000
export const STREMIO_GET_MAX_BYTES = 10 * 1024 * 1024
export const STREMIO_SET_MAX_BYTES = 2 * 1024 * 1024

const isTimeout = (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError'

// Stremio answers a logged-out or unknown key with HTTP 200 and error code 1; stremio-core logs out on exactly this code.
const isStremioSessionGone = (body) => typeof body?.error === 'object' && body.error !== null && body.error.code === 1

const sessionGoneError = () => {
    const err = new Error('Invalid or expired auth key')
    err._authExpired = true
    err.isAuthError = true
    err.code = 'auth_expired'
    return err
}

// A body without a collection is an error, never an empty account.
const collectionOf = (body) => {
    if (isStremioSessionGone(body)) throw sessionGoneError()
    const result = body?.result
    if (body?.error || !result || typeof result !== 'object') {
        const detail = body?.error ? (typeof body.error === 'string' ? body.error : body.error.message || body.error.code || 'error') : 'missing result'
        throw new Error(`Stremio addonCollectionGet failed: ${detail}`)
    }
    if (!('addons' in result)) throw new Error('Stremio addonCollectionGet failed: addon collection field missing')
    if (result.addons !== null && !Array.isArray(result.addons)) throw new Error('Stremio addonCollectionGet failed: addon collection is not a list')
    return result.addons
}

// An empty key reads Stremio's default collection as a success; never send one.
const assertAuthKey = (authKey) => {
    if (typeof authKey === 'string' && authKey.trim()) return
    const err = new Error('Stremio credentials not loaded')
    err.isAuthError = true
    throw err
}

export function createStremioDriver({ timeoutMs = STREMIO_DRIVER_TIMEOUT_MS, baseUrl = STREMIO_API, fetchImpl = guardedWebFetch } = {}) {
    return {
        capabilities: ['addons'],

        async readAddons(authKey, { repairNull = true } = {}) {
            assertAuthKey(authKey)
            const getCollection = async () => {
                try {
                    // redirect:'manual' is load-bearing: the authKey rides the POST body, and a
                    // followed 307/308 would replay it cross-origin. A 3xx lands in !res.ok below.
                    const res = await enqueueProxyRequest(baseUrl, () => fetchImpl(`${baseUrl}/addonCollectionGet`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ type: 'AddonCollectionGet', authKey }),
                        signal: AbortSignal.timeout(timeoutMs),
                        redirect: 'manual',
                        maxBytes: STREMIO_GET_MAX_BYTES
                    }))
                    if (!res.ok) {
                        const err = new Error(`Stremio API ${res.status}`)
                        err.status = res.status
                        err._authExpired = (res.status === 401 || res.status === 403)
                        throw err
                    }
                    try { return await res.json() } catch { throw new Error('Stremio addonCollectionGet returned an undecodable response') }
                } catch (err) {
                    if (isTimeout(err)) {
                        const timeoutErr = new Error('Stremio addonCollectionGet timed out')
                        timeoutErr.timedOut = true
                        throw timeoutErr
                    }
                    throw err
                }
            }
            let addons = collectionOf(await getCollection())
            if (addons === null) {
                // A read-only caller (the canonical authority) must never rewrite the
                // platform collection as a side effect of reading it.
                if (!repairNull) throw new Error('Stremio addonCollectionGet returned a null collection; refusing a read that would rewrite it')
                // a null collection is corrupted server-side and stays null until a Set re-initializes it
                trace('stremio-driver', 'addons-null-repair', {})
                await this.writeAddons(authKey, [])
                addons = collectionOf(await getCollection())
                if (!Array.isArray(addons)) throw new Error('Stremio addonCollectionGet failed: collection still null after repair')
            }
            return addons
        },

        async writeAddons(authKey, addons, { canWrite } = {}) {
            assertAuthKey(authKey)
            try {
                const res = await enqueueProxyRequest(baseUrl, async () => {
                    // The proxy queue may have held this request since the rule was checked.
                    if (canWrite && !await canWrite()) throw Object.assign(new Error('Autopilot paused or rule removed'), { code: 'rule_changed' })
                    return fetchImpl(`${baseUrl}/addonCollectionSet`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ type: 'AddonCollectionSet', authKey, addons: addons.map(addon => ({ ...addon, transportUrl: addonManifestUrl(addon.transportUrl) })) }),
                        signal: AbortSignal.timeout(timeoutMs),
                        redirect: 'manual',
                        maxBytes: STREMIO_SET_MAX_BYTES
                    })
                })
                if (!res.ok) {
                    const err = new Error(`addonCollectionSet returned ${res.status}`)
                    err.status = res.status
                    err._authExpired = (res.status === 401 || res.status === 403)
                    throw err
                }
                let body
                try { body = await res.json() } catch { throw new Error('addonCollectionSet returned an undecodable response') }
                if (isStremioSessionGone(body)) throw sessionGoneError()
                return body
            } catch (err) {
                // The write may have landed: callers re-read next cycle instead of re-writing now.
                if (isTimeout(err)) {
                    const timeoutErr = new Error('addonCollectionSet timed out; outcome unknown')
                    timeoutErr.timedOut = true
                    timeoutErr.outcomeUnknown = true
                    throw timeoutErr
                }
                throw err
            }
        }
    }
}
