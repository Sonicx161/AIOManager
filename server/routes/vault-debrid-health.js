import { requireProxyAuth } from '../auth.js'
import { guardedWebFetch } from '../utils/safe-fetch.js'

// Hardened, allowlisted debrid health check. The upstream URL is built here from a
// fixed 5-entry map keyed by the schema enum - no client-supplied URL/host/header
// ever reaches the fetch. The apiKey lives only in the request body in memory:
// never logged, cached, persisted, or echoed (Premiumize's key-in-query URL is
// built server-side and used solely as the fetch target).

export const DEBRID_HEALTH_PROVIDERS = ['real-debrid', 'torbox', 'premiumize', 'alldebrid', 'debrid-link']

const TORBOX_PLAN_LABELS = { 1: 'Essential', 2: 'Pro', 3: 'Standard' }
const DAY_MS = 86400000

const ErrorResponse = {
    type: 'object',
    required: ['error'],
    properties: { error: { type: 'string' } }
}

// Documented error responses: 400 invalid body, 401 unauthenticated,
// 413 body over limit, 429 rate limited. All use the shared error shape.

const MAX_DATE_MS = 8640000000000000
const isValidDateMs = (ms) => typeof ms === 'number' && Number.isFinite(ms) && ms >= -MAX_DATE_MS && ms <= MAX_DATE_MS

const parseDateMs = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
        if (value <= 0) return null
        const ms = value * 1000
        return isValidDateMs(ms) ? ms : null
    }
    if (typeof value === 'string') {
        const ms = Date.parse(value)
        return Number.isNaN(ms) || !isValidDateMs(ms) ? null : ms
    }
    return null
}

const daysUntil = (expiresAtMs, nowMs) => Math.max(0, Math.ceil((expiresAtMs - nowMs) / DAY_MS))

// Pure classifier: (provider, httpStatus, parsed body, nowMs) -> verdict fields.
// Never throws on malformed shapes; auth-rejection payloads are `invalid`,
// valid-but-not-premium is `expired`, anything unexpected is `error`.
export function parseDebridHealth(provider, httpStatus, body, nowMs = Date.now()) {
    const base = { provider, expiresAt: null, daysRemaining: null, planLabel: null }
    const verdict = (status, expiresAtMs = null, planLabel = null) => {
        const validMs = expiresAtMs != null && isValidDateMs(expiresAtMs) ? expiresAtMs : null
        return {
            ...base,
            status,
            expiresAt: validMs == null ? null : new Date(validMs).toISOString(),
            daysRemaining: validMs == null ? null : daysUntil(validMs, nowMs),
            planLabel,
        }
    }
    const withDate = (expiresAtMs, planLabel = null) => {
        if (!isValidDateMs(expiresAtMs)) return verdict('error', null, planLabel)
        if (expiresAtMs <= nowMs) return verdict('expired', expiresAtMs, planLabel)
        // Server expiring-soon is the urgent 7-day window. Clients apply a broader
        // 30-day heads-up from daysRemaining (header rows, key sheet, Vault page).
        return verdict(daysUntil(expiresAtMs, nowMs) <= 7 ? 'expiring-soon' : 'active', expiresAtMs, planLabel)
    }

    if (httpStatus === 401 || httpStatus === 403) return verdict('invalid')
    if (httpStatus !== 200) return verdict('error')
    if (!body || typeof body !== 'object') return verdict('error')

    const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
    const firstString = (...values) => {
        for (const value of values) {
            if (typeof value === 'string') return value
            if (typeof value === 'number') return String(value)
        }
        return ''
    }

    switch (provider) {
        case 'real-debrid': {
            if (body.error_code === 8) return verdict('invalid')
            if (body.type === 'premium') return withDate(parseDateMs(body.expiration))
            if (body.type === 'free') return verdict('expired')
            return verdict('error')
        }
        case 'torbox': {
            if (typeof body.success !== 'boolean') return verdict('error')
            if (body.success === false) {
                const errText = firstString(body.error, body.detail, body.message, body.error_code, body.code, isPlainObject(body.error) ? body.error.code : undefined)
                return /AUTH_ERROR|BAD_TOKEN|INVALID_TOKEN/i.test(errText) ? verdict('invalid') : verdict('error')
            }
            const data = body.data
            if (!isPlainObject(data)) return verdict('error')
            if (typeof data.plan !== 'number' || !Number.isInteger(data.plan) || data.plan < 0) return verdict('error')
            const plan = data.plan
            const planLabel = TORBOX_PLAN_LABELS[plan] ?? null
            if (plan === 0) return verdict('expired', null, null)
            return withDate(parseDateMs(data.premium_expires_at ?? data.premium_until_iso), planLabel)
        }
        case 'alldebrid': {
            if (body.status === 'error') {
                const code = firstString(body.error_code, body.code, isPlainObject(body.error) ? body.error.code : undefined)
                const authCodes = ['AUTH_MISSING_APIKEY', 'AUTH_BAD_APIKEY', 'AUTH_BLOCKED', 'AUTH_USER_BANNED']
                return authCodes.includes(code) ? verdict('invalid') : verdict('error')
            }
            if (body.status !== 'success') return verdict('error')
            const user = isPlainObject(body.data) ? body.data.user : undefined
            if (!isPlainObject(user)) return verdict('error')
            if (typeof user.isPremium !== 'boolean') return verdict('error')
            if (!user.isPremium) return verdict('expired')
            return withDate(parseDateMs(user.premiumUntil))
        }
        case 'premiumize': {
            if (body.status === 'error') {
                const message = typeof body.message === 'string' ? body.message : ''
                return /not logged in|invalid\s+(api\s*key|token|credentials?|customer)|bad\s+(api\s*key|token)|wrong\s+(api\s*key|token)|unauthorized/i.test(message) ? verdict('invalid') : verdict('error')
            }
            if (body.status !== 'success') return verdict('error')
            const until = body.premium_until
            if (until === false || until === null || until === 0) return verdict('expired')
            if (typeof until === 'number' && Number.isFinite(until) && until > 0) return withDate(parseDateMs(until))
            return verdict('error')
        }
        case 'debrid-link': {
            if (typeof body.success !== 'boolean') return verdict('error')
            if (body.success === false) {
                const code = firstString(body.error, body.error_code, body.code, body.message, isPlainObject(body.error) ? body.error.code : undefined)
                const authCodes = ['badToken', 'invalid_token', 'unauthorized', 'badAuth']
                return authCodes.includes(code) ? verdict('invalid') : verdict('error')
            }
            const value = body.value
            if (!isPlainObject(value)) return verdict('error')
            if (typeof value.premiumLeft !== 'number' || !Number.isFinite(value.premiumLeft)) return verdict('error')
            const left = value.premiumLeft
            if (left <= 0) return verdict('expired')
            const expiresAtMs = nowMs + left * 1000
            return withDate(isValidDateMs(expiresAtMs) ? expiresAtMs : null)
        }
        default:
            return verdict('error')
    }
}

const buildUpstream = (provider, apiKey) => {
    const headers = { Accept: 'application/json' }
    switch (provider) {
        case 'real-debrid':
            headers.Authorization = `Bearer ${apiKey}`
            return { url: 'https://api.real-debrid.com/rest/1.0/user', headers }
        case 'torbox':
            headers.Authorization = `Bearer ${apiKey}`
            return { url: 'https://api.torbox.app/v1/api/user/me', headers }
        case 'alldebrid':
            headers.Authorization = `Bearer ${apiKey}`
            return { url: 'https://api.alldebrid.com/v4/user?agent=AIOManager', headers }
        case 'premiumize':
            return { url: `https://www.premiumize.me/api/account/info?apikey=${encodeURIComponent(apiKey)}`, headers }
        case 'debrid-link':
            headers.Authorization = `Bearer ${apiKey}`
            return { url: 'https://debrid-link.com/api/v2/account/infos', headers }
        default:
            return null
    }
}

export function registerVaultDebridHealthRoutes(fastify, { fetchImpl = guardedWebFetch, authenticate = null, retryDelayMs = 250, onLog = null } = {}) {
    // Encapsulated so the strict JSON parser below (reject any field beyond
    // provider/apiKey - Fastify's default ajv strips unknowns instead of
    // failing additionalProperties:false) applies only to this route.
    fastify.register(async (fastify) => {
        // Every response from this route - including pre-handler parser,
        // validation, body-limit, auth, and rate-limit rejections - must
        // carry this header, so it is set here rather than only in the handler.
        fastify.addHook('onSend', async (request, reply) => {
            reply.header('Cache-Control', 'private, no-store')
        })
        // Auth runs in onRequest - ahead of the strict content parser and
        // schema validation below - so an unauthenticated request with an
        // empty/invalid body gets 401, not 400. The global
        // device-auth onRequest hook in main.js runs before this one, so
        // request.deviceAuth is already populated when this fires.
        fastify.addHook('onRequest', async (request, reply) => {
            if (request.method !== 'POST' || request.url.split('?')[0] !== '/api/vault/debrid-health') return
            const auth = await (authenticate ? authenticate(request, reply) : requireProxyAuth(request, reply))
            if (!auth) return
            const status = reply.statusCode && reply.statusCode !== 200 ? reply.statusCode : 401
            return reply.status(status).send(auth)
        })
        fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
            let parsed
            try {
                parsed = body ? JSON.parse(body) : {}
            } catch {
                const err = new Error('Invalid request')
                err.statusCode = 400
                done(err)
                return
            }
            const keys = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed) : []
            if (keys.length !== 2 || !keys.includes('provider') || !keys.includes('apiKey')) {
                const err = new Error('Invalid request')
                err.statusCode = 400
                done(err)
                return
            }
            done(null, parsed)
        })
        fastify.post('/api/vault/debrid-health', {
        bodyLimit: 2048,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        // Defense in depth: the onRequest hook above already rejected
        // unauthenticated requests before parsing; this re-check (a cache
        // hit after the first pass) keeps the auth idiom on the route
        // registration itself.
        preValidation: async (request, reply) => {
            const auth = await (authenticate ? authenticate(request, reply) : requireProxyAuth(request, reply))
            if (!auth) return
            const status = reply.statusCode && reply.statusCode !== 200 ? reply.statusCode : 401
            return reply.status(status).send(auth)
        },
        schema: {
            tags: ['Vault'],
            body: {
                type: 'object',
                required: ['provider', 'apiKey'],
                additionalProperties: false,
                properties: {
                    provider: { type: 'string', enum: DEBRID_HEALTH_PROVIDERS },
                    apiKey: { type: 'string', minLength: 1, maxLength: 512 },
                },
            },
            response: {
                200: {
                    type: 'object',
                    required: ['provider', 'status', 'expiresAt', 'daysRemaining', 'planLabel', 'checkedAt'],
                    properties: {
                        provider: { type: 'string' },
                        status: { type: 'string', enum: ['active', 'expiring-soon', 'expired', 'invalid', 'error'] },
                        expiresAt: { type: ['string', 'null'] },
                        daysRemaining: { type: ['integer', 'null'] },
                        planLabel: { type: ['string', 'null'] },
                        checkedAt: { type: 'string' },
                    },
                },
                400: ErrorResponse,
                401: ErrorResponse,
                413: ErrorResponse,
                429: ErrorResponse,
            },
        },
    }, async (request, reply) => {
        reply.header('Cache-Control', 'private, no-store')

        const { provider, apiKey } = request.body
        const nowMs = Date.now()
        const upstream = buildUpstream(provider, apiKey)
        const checkedAt = new Date(nowMs).toISOString()
        const finish = (result) => {
            const out = { ...result, checkedAt }
            const entry = { provider, status: result.status }
            if (onLog) onLog(entry)
            else fastify.log.info(entry, 'vault debrid-health')
            return out
        }
        if (!upstream) return finish({ provider, status: 'error', expiresAt: null, daysRemaining: null, planLabel: null })

        let parsed
        let httpStatus = 0
        // Retry once, only on transport throw (timeout/network). Never retry an
        // HTTP status - a 401 is a real answer about the credential.
        for (let attempt = 0; attempt < 2; attempt++) {
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 6000)
            try {
                const res = await fetchImpl(upstream.url, {
                    method: 'GET',
                    headers: upstream.headers,
                    signal: controller.signal,
                    redirect: 'manual',
                    maxBytes: 65536,
                    totalTimeoutMs: 6000,
                    connectTimeoutMs: 5000,
                })
                httpStatus = res.status
                try {
                    parsed = await res.json()
                } catch {
                    parsed = null
                }
                break
            } catch {
                if (attempt === 0) {
                    await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
                    continue
                }
                return finish({ provider, status: 'error', expiresAt: null, daysRemaining: null, planLabel: null })
            } finally {
                clearTimeout(timer)
            }
        }

        try {
            return finish(parseDebridHealth(provider, httpStatus, parsed, nowMs))
        } catch {
            return finish({ provider, status: 'error', expiresAt: null, daysRemaining: null, planLabel: null })
        }
        })
    })
}
