import { DOMAIN_THROTTLE_MS, MAX_QUEUE_PER_KEY, MAX_QUEUE_SIZE, ORIGIN_RATE_LIMIT_BACKOFF_MS, ORIGIN_RATE_LIMIT_MAX_BACKOFF_MS, PROXY_CONCURRENCY_LIMIT } from './config.js'
import { domainLastRequestTime, proxyQueue, proxyQueueKeyCounts, serverState } from './state.js'

const MAX_SCAN = 200

// Adaptive per-origin pacing: healthy origins are unspaced, while a 429/503 or Retry-After
// parks that origin until the backoff expires so the queue cannot hammer it.
const originPacing = new Map()

const retryAfterMs = (value) => {
    if (value === null || value === undefined || value === '') return null
    const seconds = Number(value)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
    const at = Date.parse(String(value))
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null
}

const noteOriginOutcome = (origin, result, error = null) => {
    if (!origin) return
    const source = error ?? result
    const status = typeof source?.status === 'number' ? source.status
        : typeof source?.statusCode === 'number' ? source.statusCode : 0
    let retryAfter = source?.retryAfter ?? source?.headers?.get?.('retry-after') ?? null
    if (retryAfter === null && typeof source?.headers === 'object' && source.headers) retryAfter = source.headers['retry-after'] ?? null
    if (status !== 429 && status !== 503 && !retryAfter) {
        // A clean answer retires the origin's strikes so one bad minute does not escalate forever.
        if (!error && status >= 200 && status < 400) originPacing.delete(origin)
        return
    }
    const prev = originPacing.get(origin)
    const strikes = (prev?.strikes ?? 0) + 1
    const requested = retryAfterMs(retryAfter)
    const backoff = requested ?? Math.min(ORIGIN_RATE_LIMIT_BACKOFF_MS * (2 ** (strikes - 1)), ORIGIN_RATE_LIMIT_MAX_BACKOFF_MS)
    originPacing.set(origin, {
        strikes,
        penaltyUntil: Date.now() + Math.min(Math.max(backoff, ORIGIN_RATE_LIMIT_BACKOFF_MS), ORIGIN_RATE_LIMIT_MAX_BACKOFF_MS),
    })
}

const originWaitMs = (origin, explicitThrottle, lastRequest) => {
    const now = Date.now()
    const spacing = explicitThrottle ?? DOMAIN_THROTTLE_MS
    const penaltyUntil = originPacing.get(origin)?.penaltyUntil ?? 0
    return Math.max(0, spacing - (now - lastRequest), penaltyUntil - now)
}

const releaseKey = (request) => {
    if (!request.queueKey) return
    const count = proxyQueueKeyCounts.get(request.queueKey) || 1
    const newCount = count - 1
    if (newCount <= 0) { proxyQueueKeyCounts.delete(request.queueKey) } else { proxyQueueKeyCounts.set(request.queueKey, newCount) }
}

const runQueuedTask = async (request) => {
    try {
        const result = await request.task()
        noteOriginOutcome(request.origin, result)
        request.resolve(result)
    } catch (err) {
        noteOriginOutcome(request.origin, null, err)
        request.reject(err)
    } finally {
        releaseKey(request)
        serverState.activeProxyRequests--
        processQueue()
        for (const lane of lanes.values()) pumpLane(lane)
    }
}

export const processQueue = async () => {
    if (proxyQueue.length === 0 || serverState.activeProxyRequests >= PROXY_CONCURRENCY_LIMIT) return

    const now = Date.now()
    if (domainLastRequestTime.size > 1000 && now - serverState.domainLastPruneTime > 30000) {
        serverState.domainLastPruneTime = now
        const pruneThreshold = now - (5 * 60 * 1000)
        for (const [domain, lastTime] of domainLastRequestTime.entries()) {
            if (lastTime < pruneThreshold) domainLastRequestTime.delete(domain)
        }
        if (domainLastRequestTime.size > 1000) {
            const keys = Array.from(domainLastRequestTime.keys()).slice(0, 200)
            keys.forEach(k => domainLastRequestTime.delete(k))
        }
        for (const [origin, pacing] of originPacing) {
            if (pacing.penaltyUntil < pruneThreshold) originPacing.delete(origin)
        }
    }

    let minThrottleWait = Infinity
    for (let i = 0; i < proxyQueue.length && i < MAX_SCAN;) {
        if (serverState.activeProxyRequests >= PROXY_CONCURRENCY_LIMIT) return

        const request = proxyQueue[i]
        const origin = request.origin

        const lastRequest = domainLastRequestTime.get(origin) || 0
        const waitTime = originWaitMs(origin, request.throttleMs, lastRequest)
        if (waitTime > 0) {
            if (waitTime < minThrottleWait) minThrottleWait = waitTime
            i++
            continue
        }

        proxyQueue.splice(i, 1)
        if (request.expiryTimer) clearTimeout(request.expiryTimer)
        domainLastRequestTime.set(origin, Date.now())
        serverState.activeProxyRequests++
        runQueuedTask(request)
    }

    if (minThrottleWait !== Infinity) scheduleWake(Math.max(Math.min(minThrottleWait, 60000), 10))
}

// One wake-up timer for throttled entries: every enqueue and completion used to add its own, so a busy queue
// of same-origin follow-ups (host probe, then manifest) ran processQueue thousands of times per second.
let wakeTimer = null
let wakeAt = Infinity
const scheduleWake = (waitMs) => {
    const at = Date.now() + waitMs
    if (wakeTimer && wakeAt <= at) return
    if (wakeTimer) clearTimeout(wakeTimer)
    wakeAt = at
    wakeTimer = setTimeout(() => {
        wakeTimer = null
        wakeAt = Infinity
        processQueue()
    }, waitMs)
}

// Lanes are small dedicated schedulers for callers whose traffic pattern fits the shared queue's
// global concurrency and default domain throttle badly. Discover opens with one parallel burst of
// shelf requests to a single origin; behind the shared queue every call waited its turn at the
// default spacing and behind unrelated background work.
const lanes = new Map()

const runLaneTask = async (lane, request) => {
    try {
        const result = await request.task()
        noteOriginOutcome(request.origin, result)
        request.resolve(result)
    } catch (err) {
        noteOriginOutcome(request.origin, null, err)
        request.reject(err)
    } finally {
        releaseKey(request)
        serverState.activeProxyRequests--
        lane.active--
        pumpLane(lane)
        if (proxyQueue.length > 0) processQueue()
    }
}

const pumpLane = (lane) => {
    let minThrottleWait = Infinity
    for (let i = 0; i < lane.entries.length && lane.active < lane.concurrency && serverState.activeProxyRequests < PROXY_CONCURRENCY_LIMIT;) {
        const request = lane.entries[i]
        const lastRequest = domainLastRequestTime.get(request.origin) || 0
        const waitTime = originWaitMs(request.origin, request.throttleMs, lastRequest)
        if (waitTime > 0) {
            if (waitTime < minThrottleWait) minThrottleWait = waitTime
            i++
            continue
        }
        lane.entries.splice(i, 1)
        if (request.expiryTimer) clearTimeout(request.expiryTimer)
        domainLastRequestTime.set(request.origin, Date.now())
        lane.active++
        serverState.activeProxyRequests++
        runLaneTask(lane, request)
    }
    if (minThrottleWait !== Infinity && lane.entries.length > 0 && lane.active < lane.concurrency && serverState.activeProxyRequests < PROXY_CONCURRENCY_LIMIT) {
        const waitMs = Math.max(Math.min(minThrottleWait, 60000), 10)
        const at = Date.now() + waitMs
        if (lane.timer && lane.wakeAt <= at) return
        if (lane.timer) clearTimeout(lane.timer)
        lane.wakeAt = at
        lane.timer = setTimeout(() => {
            lane.timer = null
            lane.wakeAt = Infinity
            pumpLane(lane)
        }, waitMs)
    }
}

const enqueueLaneRequest = (laneName, laneOptions, url, task, resolve, reject) => {
    const { concurrency, throttleMs, queueKey = null, maxPerKey = MAX_QUEUE_PER_KEY, deadline = null } = laneOptions
    let lane = lanes.get(laneName)
    if (!lane) {
        lane = { name: laneName, entries: [], active: 0, concurrency, timer: null, wakeAt: Infinity }
        lanes.set(laneName, lane)
    }
    if (lane.entries.length >= MAX_QUEUE_SIZE) {
        reject(new Error('Proxy queue saturated. Please try again in a moment.'))
        return
    }
    let origin = ''
    try {
        origin = new URL(url).origin
    } catch (e) { origin = url }
    const entry = { url, origin, task, resolve, reject, queueKey, throttleMs, expiryTimer: null }
    if (deadline) {
        entry.expiryTimer = setTimeout(() => {
            const index = lane.entries.indexOf(entry)
            if (index < 0) return
            lane.entries.splice(index, 1)
            releaseKey(entry)
            reject(Object.assign(new Error('Proxy queue wait exceeded'), { code: 'queue-timeout' }))
        }, Math.max(0, deadline - Date.now()))
    }
    lane.entries.push(entry)
    pumpLane(lane)
}

export const enqueueProxyRequest = (url, task, options = null) => {
    return new Promise((resolve, reject) => {
        if (proxyQueue.length >= MAX_QUEUE_SIZE) {
            reject(new Error('Proxy queue saturated. Please try again in a moment.'))
            return
        }
        const queueOptions = typeof options === 'string'
            ? { queueKey: options }
            : (options || {})
        const { lane = null, concurrency = 0, queueKey = null, throttleMs = DOMAIN_THROTTLE_MS, maxPerKey = MAX_QUEUE_PER_KEY, deadline = null } = queueOptions
        if (lane && (!Number.isInteger(concurrency) || concurrency < 1)) {
            reject(new Error(`Lane "${lane}" needs a positive integer concurrency`))
            return
        }
        if (queueKey) {
            const current = proxyQueueKeyCounts.get(queueKey) || 0
            if (current >= maxPerKey) {
                reject(new Error('Too many pending requests. Please try again in a moment.'))
                return
            }
            proxyQueueKeyCounts.set(queueKey, current + 1)
        }
        if (lane) {
            enqueueLaneRequest(lane, { concurrency, throttleMs, queueKey, maxPerKey, deadline }, url, task, resolve, reject)
            return
        }
        let origin = ''
        try {
            origin = new URL(url).origin
        } catch (e) { origin = url }
        const entry = { url, origin, task, resolve, reject, queueKey, throttleMs, expiryTimer: null }
        // An entry still waiting at its deadline leaves the queue without taking a slot or stamping its origin.
        if (deadline) {
            entry.expiryTimer = setTimeout(() => {
                const index = proxyQueue.indexOf(entry)
                if (index < 0) return
                proxyQueue.splice(index, 1)
                releaseKey(entry)
                reject(Object.assign(new Error('Proxy queue wait exceeded'), { code: 'queue-timeout' }))
            }, Math.max(0, deadline - Date.now()))
        }
        proxyQueue.push(entry)
        processQueue()
    })
}
