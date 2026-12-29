import { computeWatchHours, msToHours, type RuntimeIndex, type WatchHoursRow } from '@/lib/watch-hours'
import { decodeMetricsItems } from '@/lib/metrics-worker-wire'
import { IMPORT_BURST_GAP_MS, IMPORT_BURST_MIN_ITEMS, MIN_PLAUSIBLE_WATCH_MS } from '@/lib/watch-time'

// Mirrors MetricsWorkerItem in lib/metrics-worker-wire.ts.
interface ActivityItem {
    id: string
    name: string
    type: string
    timestamp: Date
    watched: number
    overallTimeWatched?: number
    accountId: string
    accountName: string
    progress: number
    duration?: number
    mediaServer?: boolean
    mediaPlayed?: boolean
    mediaPositionMs?: number
    itemId: string
    poster: string
    season?: number
    episode?: number
    /** Scope of the cumulative overallTimeWatched counter (account, platform, login, title). */
    counterKey?: string
    /** No real watch date (bitfield recovery / undated external import); excluded from time-based stats. */
    backfill?: boolean
    /** Imported saved watch state; same exclusion as backfill. */
    importedSavedState?: boolean
    timeApproximate?: boolean
    marked?: boolean
    tmdbId?: number
}
const subDays = (d: Date, n: number) => new Date(d.getTime() - n * 864e5)
const isSeriesType = (t: string) => t === 'series' || t === 'anime' || t === 'episode'
const SESSION_GAP_MS = 90 * 60_000
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

// A streak day string is trusted only when it is a real YYYY-MM-DD
// calendar date (round-trip check). Garbage keys ('unknown', '2025-13-40',
// '2024-02-30') are ignored instead of feeding NaN/rolled-over day-math
// that reset the current streak.
function isValidDayKey(day: unknown): day is string {
    if (typeof day !== 'string' || !DAY_KEY_RE.test(day)) return false
    const y = Number(day.slice(0, 4)), m = Number(day.slice(5, 7)), d = Number(day.slice(8, 10))
    const date = new Date(y, m - 1, d)
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d
}

function watchSessions(items: ActivityItem[]) {
    const byAccount = new Map<string, ActivityItem[]>()
    for (const item of items) {
        if (item.backfill || item.importedSavedState || item.timeApproximate || item.timestamp.getTime() < MIN_PLAUSIBLE_WATCH_MS) continue
        const rows = byAccount.get(item.accountId)
        if (rows) rows.push(item)
        else byAccount.set(item.accountId, [item])
    }

    const longest = new Map<string, ActivityItem[]>()
    const lengths: number[] = []
    for (const [accountId, rows] of byAccount) {
        // Sort indices over cached times instead of allocating a tuple per row.
        const times = new Float64Array(rows.length)
        for (let i = 0; i < rows.length; i++) times[i] = rows[i].timestamp.getTime()
        const order = new Uint32Array(rows.length)
        for (let i = 0; i < order.length; i++) order[i] = i
        order.sort((a, b) => times[a] - times[b] || a - b)
        const sorted = new Array<ActivityItem>(order.length)
        const rowTimes = new Array<number>(order.length)
        for (let i = 0; i < order.length; i++) {
            sorted[i] = rows[order[i]]
            rowTimes[i] = times[order[i]]
        }
        let session: ActivityItem[] = []
        let best: ActivityItem[] = []
        const finish = () => {
            if (!session.length) return
            lengths.push(session.length)
            if (session.length > best.length) best = session
            session = []
        }

        for (let start = 0; start < sorted.length;) {
            let end = start + 1
            while (end < sorted.length && rowTimes[end] - rowTimes[end - 1] < IMPORT_BURST_GAP_MS) end++
            if (end - start < IMPORT_BURST_MIN_ITEMS) {
                const last = session[session.length - 1]
                if (last && rowTimes[start] - last.timestamp.getTime() >= SESSION_GAP_MS) finish()
                for (let i = start; i < end; i++) session.push(sorted[i])
            }
            start = end
        }
        finish()
        if (best.length) longest.set(accountId, best.reverse())
    }
    return { longest, lengths }
}

// Keyword lists are constant, so they are lowercased once here instead of once per
// keyword per row on every message.
const franchises = [
    { name: 'Marvel', keywords: ['Marvel', 'Avengers', 'Iron Man', 'Spider-Man', 'Thor', 'Guardians', 'MCU'] },
    { name: 'Star Trek', keywords: ['Star Trek', 'Discovery', 'Picard', 'Strange New Worlds', 'Enterprise'] },
    { name: 'Star Wars', keywords: ['Star Wars', 'Mandalorian', 'Andor', 'Ahsoka', 'Skywalker', 'Boba Fett'] },
    { name: 'DC Universe', keywords: ['Batman', 'Superman', 'Justice League', 'The Flash', 'Wonder Woman', 'Joker'] },
    { name: 'Game of Thrones', keywords: ['Thrones', 'House of the Dragon', 'Westeros'] }
]
const franchiseKeywordsLower = franchises.map(f => ({ name: f.name, keywords: f.keywords.map(k => k.toLowerCase()) }))

function toLocalDayKey(ts: number): string {
    const d = new Date(ts)
    if (isNaN(d.getTime())) return 'unknown'
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
}

// Same key from a Date already in hand: no extra Date allocation per row.
function toLocalDayKeyOfDate(d: Date): string {
    if (isNaN(d.getTime())) return 'unknown'
    const y = d.getFullYear()
    const m = d.getMonth() + 1
    const day = d.getDate()
    return `${y}-${m < 10 ? '0' + m : m}-${day < 10 ? '0' + day : day}`
}

// Local calendar day as an integer, so day-difference math never parses strings.
function localDayNumber(d: Date): number {
    const t = d.getTime()
    if (t !== t) return NaN
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000)
}

function stableHashIndex(str: string, count: number): number {
    let hash = 0
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0
    }
    return Math.abs(hash) % count
}

interface UserStatsEntry {
    id: string
    name: string
    currentStreak: number
    bestStreak: number
    count: number
    duration: number
    recentHistory: ActivityItem[]
    bingeDuration: number
    bingeItems: ActivityItem[]
    avatarChar: string
    rank?: number
}

interface AwardEntry {
    id: string
    name: string
    count: number
}

interface CompletionEntry {
    id: string
    name: string
    rate: number
    finishes: number
}

interface SharedUniverseEntry {
    item: ActivityItem
    count: number
    accounts: { id: string; name: string; count: number; firstWatched: Date }[]
    firstSeen: Date
    lastSeen: Date
}

interface VelocityEntry {
    item: ActivityItem
    days: number
    episodes: number
    velocity: number
}

interface PersonaBadge {
    type: string
    icon: string
    color: string
}

interface PersonaEntry {
    id: string
    name: string
    badges: PersonaBadge[]
}

interface TraitMeta {
    label: string
    icon: string
    color: string
}

interface TraitEntry {
    id: string
    name: string
    chronotype: TraitMeta
    formatLoyalty: TraitMeta
}

interface FranchiseEntry {
    name: string
    count: number
}

interface TopAllTimeEntry {
    count: number
    item: ActivityItem
    shared: boolean
}

interface RollupMonthEntry {
    count: number
    minutes: number
}

interface EventRollupsPayload {
    byMonth: Record<string, RollupMonthEntry>
    daysByAccount: Record<string, string[]>
}

interface MetricsResult {
    totalItems: number
    totalHours: number
    estimatedHours: number
    leaderboard: UserStatsEntry[]
    bingeMasters: UserStatsEntry[]
    streakMasters: UserStatsEntry[]
    topTrending: ActivityItem[]
    topAllTime: TopAllTimeEntry[]
    funnel: { started: number, engaged: number, finished: number }
    abandonedSeries: ActivityItem[]
    abandonedMovies: ActivityItem[]
    awards: { midnightSnackers: AwardEntry[], weekendWarriors: AwardEntry[], completionChampions: CompletionEntry[] }
    itemsByHour: number[]
    sharedUniverse: SharedUniverseEntry[]
    contentVelocity: VelocityEntry[]
    typeCounts: { movie: number, series: number, other: number }
    seriesLoyalty: number
    userPersonas: PersonaEntry[]
    userTraits: TraitEntry[]
    franchiseFocus: FranchiseEntry[]
    rareFinds: ActivityItem[]
    streakMap: number[]
    topPilot: UserStatsEntry | null
    theLoop: TopAllTimeEntry | null
    maxActivityHour: number
    weekOverWeek: number
    thisWeekCount: number
    lastWeekCount: number
    firstWatch: { item: ActivityItem; date: Date } | null
    dailyActivity: Record<string, number>
    sessionDepths: { label: string; count: number }[]
    weeklyRhythm: number[]
    comebackTitles: { name: string; gap: number; poster: string; itemId?: string; type?: string; year?: number; tmdbId?: number }[]
    dropOffAvg: number
    _error?: boolean
    _message?: string
}

export function computeMetrics(
    allItems: ActivityItem[],
    periodStart: number | null | undefined,
    rollups: EventRollupsPayload | undefined,
    runtimes: RuntimeIndex | undefined,
    now = new Date(),
): MetricsResult | null {
    if (!allItems || allItems.length === 0) return null
    // Rows before periodStart are credit context only; every stat below counts in-period rows.
    const hasPeriod = typeof periodStart === 'number' && Number.isFinite(periodStart)
    const inPeriod = (value: Date | string | number) => {
        const time = value instanceof Date ? value.getTime() : new Date(value).getTime()
        return Number.isFinite(time) && time >= (periodStart as number)
    }
    if (hasPeriod && !allItems.some(item => inPeriod(item.timestamp))) return null

    const itemsByHour = new Array(24).fill(0)
    const typeCounts = { movie: 0, series: 0, other: 0 }

    // Null-prototype accumulators: account and item ids arrive over postMessage and may be
    // '__proto__' or 'constructor', which a plain object would resolve on the prototype chain.
    const userStats: Record<string, {
        name: string
        count: number
        duration: number
        lastActive: Date
        recentHistory: ActivityItem[]
        allDays: Set<string>
        hourlyActivity: number[]
        formatCounts: { movie: number; series: number }
    }> = Object.create(null)
    const trendingItems: Record<string, { count: number, item: ActivityItem }> = Object.create(null)
    const contentStats: Record<string, {
        count: number
        uniqueEpisodes: Set<string>
        item: ActivityItem
        firstSeen: Date
        lastSeen: Date
        accounts: Map<string, { name: string; count: number; firstWatched: Date }>
    }> = Object.create(null)
    const abandonedSeries: ActivityItem[] = []
    const abandonedMovies: ActivityItem[] = []

    const sevenDaysAgo = subDays(now, 7)
    const fourteenDaysAgo = subDays(now, 14)
    const thirtyDaysAgo = subDays(now, 30)

    const userAwardMap: Record<string, { midnightPlays: number, weekendPlays: number, totalStarts: number, datedStarts: number, totalFinishes: number }> = Object.create(null)
    const franchiseCounts: Record<string, number> = {}
    franchises.forEach(f => franchiseCounts[f.name] = 0)
    const franchiseNameCache = new Map<string, string[]>()
    const sevenDaysMs = sevenDaysAgo.getTime()
    const fourteenDaysMs = fourteenDaysAgo.getTime()
    const thirtyDaysMs = thirtyDaysAgo.getTime()
    // Accumulated in the main row pass instead of re-scanning the array per stat.
    const dailyActivity: Record<string, number> = {}
    const weeklyRhythm = new Array(7).fill(0)
    const streakMap = new Array(30).fill(0)
    const todayDayNum = localDayNumber(now)
    const playsByItemId = new Map<string, ActivityItem[]>()
    let thisWeekCount = 0
    let lastWeekCount = 0
    let seriesItemCount = 0
    let engagedCount = 0

    // One pass per row: the normalized row (rows arrive cloned over postMessage, so the
    // spread is skipped when the timestamp is already a Date) and its watch-hours credit
    // are built together instead of two full copies of the history per message.
    const contextItems: ActivityItem[] = []
    const hoursRows: WatchHoursRow[] = []
    for (const h of allItems) {
        const isDate = h.timestamp instanceof Date
        const timestamp = isDate ? h.timestamp : new Date(h.timestamp)
        // Undated rows stay in the hours context so cumulative counter baselines hold.
        const undated = !(timestamp.getTime() >= MIN_PLAUSIBLE_WATCH_MS)
        contextItems.push(undated ? { ...h, timestamp: new Date(0) } : isDate ? h : { ...h, timestamp })
        hoursRows.push({
            itemId: h.itemId,
            type: h.type,
            timestamp: undated ? 0 : timestamp.getTime(),
            watched: h.watched,
            duration: h.duration,
            progress: h.progress,
            overallTimeWatched: h.overallTimeWatched,
            counterKey: h.counterKey,
            mediaServer: h.mediaServer,
            mediaPlayed: h.mediaPlayed,
            mediaPositionMs: h.mediaPositionMs,
            mediaKey: h.mediaServer ? h.id : undefined,
            excluded: !!h.backfill || !!h.importedSavedState,
        })
    }
    const periodStartMs = hasPeriod ? (periodStart as number) : -Infinity
    const normalizedItems: ActivityItem[] = []

    // One shared definition of watch hours (also used by Activity and Replay), credited over
    // every row so a time window never re-seeds a cumulative counter.
    const hours = computeWatchHours(hoursRows, runtimes ?? { typical: new Map(), longest: new Map() })
    const periodMs: number[] = []
    let periodTotalMs = 0
    let periodEstimatedMs = 0
    contextItems.forEach((h, index) => {
        if (hasPeriod && h.timestamp.getTime() < periodStartMs) return
        periodTotalMs += hours.rowMs[index]
        periodEstimatedMs += hours.rowEstimatedMs[index]
        if (h.marked) return
        normalizedItems.push(h)
        periodMs.push(hours.rowMs[index])
    })

    normalizedItems.forEach((h: ActivityItem, index: number) => {
        const timestamp = h.timestamp

        const hTime = timestamp.getTime()
        const undated = !(hTime >= MIN_PLAUSIBLE_WATCH_MS)
        const hour = undated ? -1 : timestamp.getHours()
        const day = undated ? -1 : timestamp.getDay()

        // 1. Totals
        const minutes = periodMs[index] / 60000
        if (!undated) itemsByHour[hour]++

        // 2. Types
        if (h.type === 'movie') typeCounts.movie++
        else if (isSeriesType(h.type)) {
            typeCounts.series++
            seriesItemCount++
        } else typeCounts.other++
        if (h.progress >= 50) engagedCount++

        // 3. Franchises
        const nameLower = h.name.toLowerCase()
        let matchedFranchises = franchiseNameCache.get(nameLower)
        if (matchedFranchises === undefined) {
            matchedFranchises = []
            for (const f of franchiseKeywordsLower) {
                if (f.keywords.some(k => nameLower.includes(k))) matchedFranchises.push(f.name)
            }
            franchiseNameCache.set(nameLower, matchedFranchises)
        }
        for (let fi = 0; fi < matchedFranchises.length; fi++) franchiseCounts[matchedFranchises[fi]]++

        // 4. User Stats & Awards
        if (!userStats[h.accountId]) {
            userStats[h.accountId] = {
                name: h.accountName || 'Unknown',
                count: 0,
                duration: 0,
                lastActive: undated ? new Date(0) : h.timestamp,
                recentHistory: [],
                allDays: new Set(),
                hourlyActivity: new Array(24).fill(0),
                formatCounts: { movie: 0, series: 0 }
            }
            userAwardMap[h.accountId] = { midnightPlays: 0, weekendPlays: 0, totalStarts: 0, datedStarts: 0, totalFinishes: 0 }
        }

        const u = userStats[h.accountId]
        const m = userAwardMap[h.accountId]

        u.count++
        u.duration += minutes
        if (!undated) {
            const dayKey = toLocalDayKeyOfDate(h.timestamp)
            u.allDays.add(dayKey)
            if (h.timestamp > u.lastActive) u.lastActive = h.timestamp
            u.hourlyActivity[hour]++
            dailyActivity[dayKey] = (dailyActivity[dayKey] || 0) + 1
            weeklyRhythm[day]++
            const diff = todayDayNum - localDayNumber(h.timestamp)
            if (diff >= 0 && diff < 30) streakMap[29 - diff]++
        }
        if (hTime > sevenDaysMs) thisWeekCount++
        else if (hTime > fourteenDaysMs) lastWeekCount++

        if (h.type === 'movie') u.formatCounts.movie++
        else if (isSeriesType(h.type)) u.formatCounts.series++

        if (u.recentHistory.length < 8) {
            u.recentHistory.push(h)
        }

        if (!undated) {
            if (hour >= 0 && hour <= 5) m.midnightPlays++
            if (day === 0 || day === 6) m.weekendPlays++
            if (h.progress > 0) m.datedStarts++
        }
        if (h.progress > 0) m.totalStarts++
        if (h.progress >= 90) m.totalFinishes++

        if (undated) return

        const plays = playsByItemId.get(h.itemId)
        if (plays) plays.push(h)
        else playsByItemId.set(h.itemId, [h])

        // 5. Trending (Last 14d). A wider window keeps the rail useful on quiet days.
        if (hTime > fourteenDaysMs) {
            if (!trendingItems[h.itemId]) trendingItems[h.itemId] = { count: 0, item: h }
            const trending = trendingItems[h.itemId]
            trending.count++
            // First event may carry no poster; a later one can fill it in without mutating stored history.
            if (!trending.item.poster?.trim() && h.poster?.trim()) trending.item = { ...trending.item, poster: h.poster }
            if (trending.item.tmdbId === undefined && typeof h.tmdbId === 'number' && h.tmdbId > 0) trending.item = { ...trending.item, tmdbId: h.tmdbId }
        }

        // 6. Content Stats & Abandoned
        if (!contentStats[h.itemId]) {
            contentStats[h.itemId] = {
                count: 0,
                uniqueEpisodes: new Set<string>(),
                item: h,
                firstSeen: h.timestamp,
                lastSeen: h.timestamp,
                accounts: new Map<string, { name: string; count: number; firstWatched: Date }>()
            }
        }
        const cs = contentStats[h.itemId]
        // Same first-event trap as Trending: keep the first non-empty poster seen.
        if (!cs.item.poster?.trim() && h.poster?.trim()) cs.item = { ...cs.item, poster: h.poster }
        if (cs.item.tmdbId === undefined && typeof h.tmdbId === 'number' && h.tmdbId > 0) cs.item = { ...cs.item, tmdbId: h.tmdbId }
        cs.count++
        const epIdentity = h.season !== undefined && h.episode !== undefined
            ? `s${h.season}:e${h.episode}`
            : (h as unknown as Record<string, unknown>).video_id as string || h.id
        cs.uniqueEpisodes.add(epIdentity)
        if (!cs.accounts.has(h.accountId)) {
            cs.accounts.set(h.accountId, { name: h.accountName || 'Unknown', count: 1, firstWatched: h.timestamp })
        } else {
            const acct = cs.accounts.get(h.accountId)
            if (acct) {
                acct.count++
                if (h.timestamp < acct.firstWatched) acct.firstWatched = h.timestamp
            }
        }
        if (h.timestamp < cs.firstSeen) cs.firstSeen = h.timestamp
        if (h.timestamp > cs.lastSeen) cs.lastSeen = h.timestamp

        if (h.progress > 0 && h.progress < 15 && hTime < thirtyDaysMs) {
            // Fall back to the item poster already learned for this title instead of dropping it.
            const poster = h.poster?.trim() ? h.poster : cs.item.poster
            if (poster) {
                const entry = poster === h.poster ? h : { ...h, poster }
                if (h.type === 'movie') abandonedMovies.push(entry)
                else abandonedSeries.push(entry)
            }
        }
    })

    // Evicted events exist only in rollups, so adding them to event-derived stats never double counts.
    const rollupCountByItem = new Map<string, number>()
    let rollupMinutesTotal = 0
    let rollupMsTotal = 0
    let rollupEarliestMs = Infinity
    if (rollups?.byMonth && typeof rollups.byMonth === 'object') {
        for (const [key, entry] of Object.entries(rollups.byMonth)) {
            if (!entry || typeof entry !== 'object') continue
            // The rollup payload crosses postMessage untrusted (persisted
            // loads set it unsanitized). Mirror saneAmount per field: NaN,
            // ±Infinity and negatives contribute 0, so totalHours stays
            // finite and >= 0 for finite inputs.
            const count = typeof entry.count === 'number' && Number.isFinite(entry.count) && entry.count >= 0 ? entry.count : 0
            const minutes = typeof entry.minutes === 'number' && Number.isFinite(entry.minutes) && entry.minutes >= 0 ? entry.minutes : 0
            const lastColon = key.lastIndexOf(':')
            const month = key.slice(lastColon + 1)
            const firstColon = key.indexOf(':')
            if (lastColon <= 0 || firstColon === lastColon || !MONTH_KEY_RE.test(month)) continue
            const itemId = key.slice(firstColon + 1, lastColon)
            // Validate each accumulated step BEFORE committing it: an
            // overflowing contribution (e.g. 1e308 + 1e308) is rejected on
            // its own, preserving valid prior counts/minutes instead of
            // letting the totals become Infinity (or discarding prior
            // minutes via the totalMs fallback below).
            let contributed = false
            const nextCount = (rollupCountByItem.get(itemId) || 0) + count
            if (count > 0 && Number.isFinite(nextCount)) {
                rollupCountByItem.set(itemId, nextCount)
                contributed = true
            }
            const nextMinutes = rollupMinutesTotal + minutes
            const nextMs = rollupMsTotal + minutes * 60000
            if (minutes > 0 && Number.isFinite(nextMinutes) && Number.isFinite(nextMs)) {
                rollupMinutesTotal = nextMinutes
                rollupMsTotal = nextMs
                contributed = true
            }
            // Only a rollup that actually contributed watches or duration
            // may fabricate (move earlier) the first-watch date. A fully
            // overflow-rejected entry contributed nothing.
            const entryStartMs = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1).getTime()
            if (contributed && entryStartMs < rollupEarliestMs) {
                rollupEarliestMs = entryStartMs
            }
        }
    }
    const totalMsRaw = periodTotalMs + rollupMsTotal
    const totalMs = Number.isFinite(totalMsRaw) && totalMsRaw >= 0
        ? totalMsRaw
        : (Number.isFinite(periodTotalMs) && periodTotalMs > 0 ? periodTotalMs : 0)

    const sessions = watchSessions(normalizedItems)

    // Personas & Traits
    const userPersonas = Object.entries(userAwardMap).map(([id, data]) => {
        const completionRate = data.totalStarts > 0 ? (data.totalFinishes / data.totalStarts) * 100 : 0
        const bingeLen = sessions.longest.get(id)?.length || 0
        const u = userStats[id]
        const badges = []
        if (completionRate > 80 && data.totalFinishes > 10) badges.push({ type: 'The Completer', icon: 'CheckCircle', color: 'emerald' })
        if (completionRate < 30 && data.totalStarts > 20) badges.push({ type: 'The Sampler', icon: 'Ghost', color: 'pink' })
        if (data.midnightPlays > data.datedStarts * 0.3) badges.push({ type: 'The Night Owl', icon: 'Moon', color: 'violet' })
        if (bingeLen > 8) badges.push({ type: 'Binge King', icon: 'Flame', color: 'orange' })
        if (data.weekendPlays > data.datedStarts * 0.6) badges.push({ type: 'Weekend Warrior', icon: 'Zap', color: 'yellow' })
        return { id, name: u.name, badges }
    })

    const userTraits = Object.entries(userStats).map(([id, u]) => {
        const morning = u.hourlyActivity.slice(5, 12).reduce((a: number, b: number) => a + b, 0)
        const afternoon = u.hourlyActivity.slice(12, 17).reduce((a: number, b: number) => a + b, 0)
        const evening = u.hourlyActivity.slice(17, 23).reduce((a: number, b: number) => a + b, 0)
        const night = u.hourlyActivity.slice(23, 24).reduce((a: number, b: number) => a + b, 0) + u.hourlyActivity.slice(0, 5).reduce((a: number, b: number) => a + b, 0)

        let chronotype = { label: 'Balanced Viewer', icon: 'Clock', color: 'gray' }
        const max = Math.max(morning, afternoon, evening, night)
        if (max > 0) {
            if (max === morning) chronotype = { label: 'Early Bird', icon: 'Sun', color: 'orange' }
            else if (max === afternoon) chronotype = { label: 'Day Dreamer', icon: 'Coffee', color: 'blue' }
            else if (max === evening) chronotype = { label: 'Prime Time Player', icon: 'Tv', color: 'violet' }
            else chronotype = { label: 'Night Owl', icon: 'Moon', color: 'purple' }
        }

        const total = u.formatCounts.movie + u.formatCounts.series
        let formatLoyalty = { label: 'The Hybrid', icon: 'LayoutGrid', color: 'emerald' }
        if (total > 0) {
            if (u.formatCounts.movie / total > 0.7) formatLoyalty = { label: 'The Cinephile', icon: 'Film', color: 'rose' }
            else if (u.formatCounts.series / total > 0.7) formatLoyalty = { label: 'Serial Binger', icon: 'Tv', color: 'cyan' }
        }
        return { id, name: u.name, chronotype, formatLoyalty }
    })

    // Streaks
    const todayLocal = toLocalDayKey(now.getTime())
    // Calendar yesterday, not now - 24h: on a DST day the subtraction lands on the
    // wrong local date and a user active yesterday loses the current streak.
    const yesterdayDate = new Date(now)
    yesterdayDate.setDate(yesterdayDate.getDate() - 1)
    const yesterdayLocal = toLocalDayKey(yesterdayDate.getTime())
    const streakStats = Object.keys(userStats).map(uid => {
        const u = userStats[uid]
        // Own-property read: an id like '__proto__' must never resolve Object.prototype as its day list.
        const rollupDays = rollups?.daysByAccount && Object.hasOwn(rollups.daysByAccount, uid) ? rollups.daysByAccount[uid] : null
        const localDays = [...new Set<string>([
            ...u.allDays,
            ...(Array.isArray(rollupDays) ? rollupDays : []),
        ])].filter(isValidDayKey)
        localDays.sort()
        let currentStreak = 0, bestStreak = 0, tempStreak = 0
        if (localDays.length > 0) {
            // Construct each day once, after dedupe+sort above, keeping
            // split('-').map(Number) + new Date(y, m-1, d) + Math.round(diff/864e5)
            // verbatim - identical timestamps, so DST/leap/skipped-date/'unknown'
            // behavior is bit-identical. No integer-day substitution.
            const dayTimes = localDays.map(day => {
                const p = day.split('-').map(Number)
                return new Date(p[0], p[1] - 1, p[2]).getTime()
            })
            for (let i = 0; i < localDays.length; i++) {
                if (i === 0) { tempStreak = 1; continue }
                const diffDays = Math.round((dayTimes[i] - dayTimes[i - 1]) / 864e5)
                if (diffDays === 1) tempStreak++
                else { bestStreak = Math.max(bestStreak, tempStreak); tempStreak = 1 }
            }
            bestStreak = Math.max(bestStreak, tempStreak)
            const lastActiveLocal = u.lastActive instanceof Date ? toLocalDayKeyOfDate(u.lastActive) : toLocalDayKey(new Date(u.lastActive).getTime())
            if (lastActiveLocal === todayLocal || lastActiveLocal === yesterdayLocal) currentStreak = tempStreak
        }
        const bingeItems = sessions.longest.get(uid) ?? []
        const avatarChar = (u.name && u.name.length > 0) ? u.name[0].toUpperCase() : '?'
        return {
            id: uid, name: u.name, currentStreak, bestStreak,
            count: u.count, duration: u.duration, recentHistory: u.recentHistory,
            bingeDuration: bingeItems.length, bingeItems,
            avatarChar
        }
    })

    // Final sorting & collections
    const leaderboard = [...streakStats].sort((a, b) => b.count - a.count).map((u, i) => ({ ...u, rank: i + 1 }))
    const bingeMasters = [...streakStats].sort((a, b) => b.bingeDuration - a.bingeDuration)
    const streakMasters = [...streakStats].sort((a, b) => b.bestStreak - a.bestStreak)
    const topTrending = Object.values(trendingItems).sort((a, b) => b.count - a.count).slice(0, 10).map(t => t.item)
    const topAllTime = Object.values(contentStats).map(c => ({
        count: c.count + (rollupCountByItem.get(c.item.itemId) || 0),
        item: c.item,
        shared: c.accounts.size > 1
    })).sort((a, b) => b.count - a.count).slice(0, 20)

    const sharedUniverse = Object.values(contentStats)
        .filter((cs) => cs.accounts.size > 1)
        .sort((a, b) => b.count - a.count)
        .slice(0, 10)
        .map((cs) => ({
            item: cs.item,
            count: cs.count,
            accounts: Array.from(cs.accounts.entries()).map(([id, data]) => ({
                id, name: data.name, count: data.count, firstWatched: data.firstWatched
            })),
            firstSeen: cs.firstSeen,
            lastSeen: cs.lastSeen,
        }))

    const contentVelocity = Object.values(contentStats)
        .filter((cs) => cs.uniqueEpisodes.size > 3 && isSeriesType(cs.item.type))
        .map((cs) => {
            const days = Math.max(1, Math.ceil((cs.lastSeen.getTime() - cs.firstSeen.getTime()) / (1000 * 60 * 60 * 24)))
            return { item: cs.item, days, episodes: cs.uniqueEpisodes.size, velocity: cs.uniqueEpisodes.size / days }
        })
        .sort((a, b) => b.velocity - a.velocity)
        .slice(0, 10)

    const topPilot = leaderboard[0] || null
    const theLoop = topAllTime[0] || null

    const topSeriesContentCount = Object.values(contentStats)
        .filter((cs) => isSeriesType(cs.item.type))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5)
        .reduce((sum, cs) => sum + cs.count, 0)
    const seriesLoyalty = seriesItemCount > 0 ? (topSeriesContentCount / seriesItemCount) * 100 : 0

    const weekOverWeek = lastWeekCount > 0 ? Math.round(((thisWeekCount - lastWeekCount) / lastWeekCount) * 100) : (thisWeekCount > 0 ? 100 : 0)

    const allContentFirsts = Object.values(contentStats)
        .filter((cs) => cs.item.poster && (cs.item.type === 'movie' || isSeriesType(cs.item.type)))
        .sort((a, b) => a.firstSeen.getTime() - b.firstSeen.getTime())
    const firstWatch = allContentFirsts.length > 0 ? {
        item: allContentFirsts[0].item,
        date: rollupEarliestMs < allContentFirsts[0].firstSeen.getTime()
            ? new Date(rollupEarliestMs)
            : allContentFirsts[0].firstSeen
    } : null

    const sessionBuckets = [
        { label: '1 episode', min: 1, max: 1, count: 0 },
        { label: '2-3 eps', min: 2, max: 3, count: 0 },
        { label: '4-6 eps', min: 4, max: 6, count: 0 },
        { label: '7+ eps', min: 7, max: Infinity, count: 0 },
    ]
    sessions.lengths.forEach(len => {
        const bucket = sessionBuckets.find(b => len >= b.min && len <= b.max)
        if (bucket) bucket.count++
    })

    const comebackTitles: { name: string; gap: number; poster: string; itemId?: string; type?: string; year?: number; tmdbId?: number }[] = []
    // Only the top 5 by gap are returned, so keep them incrementally: a title
    // whose span cannot reach the current 5th is never sorted.
    const keepComeback = (entry: { name: string; gap: number; poster: string; itemId?: string; type?: string; year?: number; tmdbId?: number }) => {
        let at = comebackTitles.length
        while (at > 0 && comebackTitles[at - 1].gap < entry.gap) at--
        if (at >= 5) return
        comebackTitles.splice(at, 0, entry)
        if (comebackTitles.length > 5) comebackTitles.pop()
    }
    Object.values(contentStats).forEach(cs => {
        if (cs.count < 2) return
        const plays = playsByItemId.get(cs.item.itemId) || []
        if (plays.length < 2) return
        let earliest = Infinity
        let latest = -Infinity
        for (const play of plays) {
            const time = play.timestamp.getTime()
            if (time < earliest) earliest = time
            if (time > latest) latest = time
        }
        if (comebackTitles.length === 5 && Math.round((latest - earliest) / 864e5) <= comebackTitles[4].gap) return
        const times = plays.map(play => play.timestamp.getTime()).sort((a, b) => a - b)
        for (let i = 1; i < times.length; i++) {
            const gapDays = (times[i] - times[i - 1]) / 864e5
            if (gapDays >= 14) {
                keepComeback({
                    name: cs.item.name,
                    gap: Math.round(gapDays),
                    poster: cs.item.poster,
                    itemId: cs.item.itemId,
                    type: cs.item.type,
                    tmdbId: typeof cs.item.tmdbId === 'number' && cs.item.tmdbId > 0 ? cs.item.tmdbId : undefined,
                })
                break
            }
        }
    })

    const abandonedSeriesStats = Object.values(contentStats)
        .filter(cs => isSeriesType(cs.item.type) && cs.uniqueEpisodes.size > 0 && cs.uniqueEpisodes.size < 5)
    const dropOffAvg = abandonedSeriesStats.length > 0
        ? Math.round(abandonedSeriesStats.reduce((sum, cs) => sum + cs.uniqueEpisodes.size, 0) / abandonedSeriesStats.length * 10) / 10
        : 0

    const multiUser = Object.keys(userStats).length > 1
    const result: MetricsResult = {
        totalItems: normalizedItems.length,
        totalHours: msToHours(totalMs),
        estimatedHours: msToHours(periodEstimatedMs),
        leaderboard,
        bingeMasters,
        streakMasters,
        topTrending,
        topAllTime,
        funnel: {
            started: Object.values(userAwardMap).reduce((a, b) => a + b.totalStarts, 0),
            engaged: engagedCount,
            finished: Object.values(userAwardMap).reduce((a, b) => a + b.totalFinishes, 0),
        },
        abandonedSeries,
        abandonedMovies,
        awards: {
            midnightSnackers: Object.entries(userAwardMap).map(([id, d]) => ({ id, name: userStats[id].name, count: d.midnightPlays })).filter(u => u.count > 0).sort((a, b) => b.count - a.count).slice(0, 5),
            weekendWarriors: Object.entries(userAwardMap).map(([id, d]) => ({ id, name: userStats[id].name, count: d.weekendPlays })).filter(u => u.count > 0).sort((a, b) => b.count - a.count).slice(0, 5),
            completionChampions: Object.entries(userAwardMap).map(([id, d]) => ({
                id, name: userStats[id].name,
                rate: d.totalStarts > 0 ? (d.totalFinishes / d.totalStarts) * 100 : 0,
                finishes: d.totalFinishes
            })).filter(u => u.finishes > 5).sort((a, b) => b.rate - a.rate).slice(0, 5)
        },
        itemsByHour,
        sharedUniverse,
        contentVelocity,
        typeCounts,
        seriesLoyalty,
        userPersonas,
        userTraits,
        franchiseFocus: Object.entries(franchiseCounts).map(([name, count]) => ({ name, count })).filter(f => f.count > 0).sort((a, b) => b.count - a.count),
        rareFinds: Object.values(contentStats)
            .filter((cs) => {
                if (cs.item.type !== 'movie' && !isSeriesType(cs.item.type)) return false
                if (multiUser) {
                    return cs.accounts.size === 1 && cs.count === 1
                }
                return cs.count === 1
            })
            .sort((a, b) => stableHashIndex(a.item.id || a.item.name, 1000) - stableHashIndex(b.item.id || b.item.name, 1000))
            .slice(0, 10)
            .map((cs) => {
                const firstAccount = Array.from(cs.accounts.keys() as IterableIterator<string>)[0] as string
                return { ...cs.item, accountName: userStats[firstAccount]?.name }
            }),
        streakMap,
        topPilot,
        theLoop,
        maxActivityHour: itemsByHour.indexOf(Math.max(...itemsByHour)),
        weekOverWeek,
        thisWeekCount,
        lastWeekCount,
        firstWatch,
        dailyActivity,
        sessionDepths: sessionBuckets.map(b => ({ label: b.label, count: b.count })),
        weeklyRhythm,
        comebackTitles: comebackTitles.slice(0, 5),
        dropOffAvg,
    }

    return result
}

if (typeof self !== 'undefined') {
    self.onmessage = (e: MessageEvent<{ reqId?: number; items?: ActivityItem[]; rowCount?: number; strings?: string[]; buffer?: ArrayBuffer; periodStart?: number | null; rollups?: EventRollupsPayload; runtimes?: RuntimeIndex }>) => {
        // Every reply echoes the request id so the main thread can drop replies that
        // no longer match a pending request (parked-worker stragglers, supersessions).
        const reqId = typeof e.data?.reqId === 'number' ? e.data.reqId : -1
        const reply = (result: MetricsResult | { _error: true; _message: string } | null) => self.postMessage({ reqId, result })
        try {
            // The columnar buffer is the current shape; plain items stay accepted so a
            // parked worker from an older bundle keeps answering.
            const items = e.data?.buffer
                ? decodeMetricsItems(e.data.rowCount ?? 0, e.data.strings ?? [], e.data.buffer)
                : (e.data?.items ?? [])
            reply(computeMetrics(items, e.data.periodStart, e.data.rollups, e.data.runtimes))
        } catch (err) {
            reply({ _error: true, _message: err instanceof Error ? err.message : String(err) })
        }
    }
}
