import { deflateSync, Inflate, strFromU8, strToU8 } from 'fflate'
import type { ReplayData, RankedTitle, Milestone } from '@/types/ReplayTypes'
import { bytesToBase64 } from './base64.ts'

export const SHARE_CODEC_VERSION = 7
export const SHARE_FRAGMENT_SEGMENT = 'v7'

const MILESTONE_TEMPLATES: ReadonlyArray<Omit<Milestone, 'value' | 'unlocked'>> = [
    { id: 'titles-50', icon: '🎬', title: 'Cineplex Pass', description: 'Watched 50 unique titles', threshold: 50 },
    { id: 'titles-100', icon: '🏅', title: 'Century Club', description: 'Watched 100 unique titles', threshold: 100 },
    { id: 'titles-250', icon: '🏆', title: 'Quarter Thousand', description: 'Watched 250 unique titles', threshold: 250 },
    { id: 'titles-500', icon: '👑', title: 'Half Millennium', description: 'Watched 500 unique titles', threshold: 500 },
    { id: 'hours-100', icon: '⏱️', title: 'Centurion', description: 'Streamed 100+ hours', threshold: 100 },
    { id: 'hours-500', icon: '🔥', title: 'Dedicated Viewer', description: 'Streamed 500+ hours', threshold: 500 },
    { id: 'hours-1000', icon: '💎', title: 'Legendary Status', description: 'Streamed 1,000+ hours', threshold: 1000 },
    { id: 'streak-7', icon: '📅', title: 'Week Warrior', description: 'Binge streak of 7+ days', threshold: 7 },
    { id: 'streak-14', icon: '🎯', title: 'Fortnight Force', description: 'Binge streak of 14+ days', threshold: 14 },
    { id: 'streak-30', icon: '⚡', title: 'Monthly Marathon', description: 'Binge streak of 30+ days', threshold: 30 },
    { id: 'genres-5', icon: '🔍', title: 'Genre Explorer', description: 'Watched across 5+ categories', threshold: 5 },
    { id: 'discoveries-25', icon: '🔍', title: 'Trailblazer', description: 'Discovered 25+ new titles', threshold: 25 },
]

// v6 was positional over this list minus genres-5; v6 encoders always emitted all 12.
const V5_TEMPLATES = MILESTONE_TEMPLATES.filter(t => t.id !== 'genres-5')

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const HEX_COLOR = /^#[0-9a-f]{3,8}$/i

const ttDigits = (id: string | undefined): string | null => id?.match(/^tt(\d+)$/)?.[1] ?? null
const metahubPoster = (digits: string) => `https://live.metahub.space/poster/small/tt${digits}/img`

function toBase64Url(bytes: Uint8Array): string {
    return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

function fromBase64Url(token: string): Uint8Array {
    const bin = atob(token.replace(/-/g, '+').replace(/_/g, '/'))
    return Uint8Array.from(bin, c => c.charCodeAt(0))
}

/** v7 carries no account name, connection id, base URL or non-IMDb item id. */
function encodeReplayShare(data: ReplayData): string {
    const titlePool: Array<[string | null, string, number]> = []
    const titleIdx = new Map<string, number>()
    const idxOf = (t: RankedTitle | undefined | null) => {
        if (!t || !t.itemId) return -1
        const known = titleIdx.get(t.itemId)
        if (known !== undefined) return known
        const idx = titlePool.length
        titlePool.push([ttDigits(t.itemId), t.name, t.type === 'series' ? 1 : 0])
        titleIdx.set(t.itemId, idx)
        return idx
    }
    const yoy = data.yearOverYear
    const payload = [
        SHARE_CODEC_VERSION,
        data.year,
        data.totalTitles,
        Math.round(data.totalHours),
        data.totalGenres,
        data.longestStreak,
        Math.round(data.avgTitlesPerMonth),
        Math.round(data.discoveryPercentage),
        data.totalUniqueDiscoveries,
        data.persona,
        data.personaDescription,
        titlePool,
        data.topTitles.slice(0, 10).map(t => [idxOf(t), Math.round(t.totalHours), t.watchCount]),
        (data.discoveries || []).slice(0, 10).map(idxOf),
        (data.marathonTitles || []).slice(0, 10).map(idxOf),
        (data.hiddenGems || []).slice(0, 10).map(idxOf),
        data.topGenres.slice(0, 10).map(g => [g.genre, g.count, Math.round(g.percentage), g.color]),
        (data.heroPosterArt || []).slice(0, 24).map(url => url?.match(/tt(\d+)/)?.[1]).filter(Boolean),
        data.monthlyBreakdown.map(m => [
            m.totalTitles,
            Math.round(m.totalHours),
            (m.top3Titles || []).map(idxOf).filter(idx => idx !== -1),
            m.isHighActivity ? 1 : 0,
        ]),
        data.milestones.map(m => [m.id, m.unlocked ? 1 : 0, Math.round(m.value)]),
        data.hourlyDistribution.map(h => [Math.round(h.percentage), h.count]),
        data.dailyDistribution.map(d => [Math.round(d.percentage), Math.round(d.count), Math.round(d.hours)]),
        yoy ? [
            yoy.prevYear, yoy.currentYear, yoy.titlesDelta, Math.round(yoy.hoursDelta), Math.round(yoy.loyaltyDelta),
            yoy.streakDelta, yoy.prevTitles, Math.round(yoy.prevHours), yoy.currentTitles, Math.round(yoy.currentHours),
        ] : null,
        data.peakHour,
        data.peakDay,
    ]
    return toBase64Url(deflateSync(strToU8(JSON.stringify(payload)), { level: 9 }))
}

export function buildReplayShareUrl(origin: string, data: ReplayData): string {
    return `${origin}/replay/share/${SHARE_FRAGMENT_SEGMENT}#${encodeReplayShare(data)}`
}

/** Fragment links (v7) keep the token out of server logs and referrers; old path tokens still decode. */
export function shareTokenFromLocation(pathToken: string | undefined, hash: string): string | null {
    if (pathToken === SHARE_FRAGMENT_SEGMENT) return hash.replace(/^#/, '') || null
    return pathToken || null
}

/** Removes the bookmark ?id= from a share page URL; null when there is nothing to strip. */
export function stripShareIdParam(href: string): string | null {
    const url = new URL(href)
    if (!url.searchParams.has('id')) return null
    url.searchParams.delete('id')
    return url.toString()
}

export interface DecodedReplayShare {
    data: ReplayData
    userName?: string
}

type Row = unknown[]

// A crafted share link must not force unbounded allocation. Real v7
// shares are a few KB; cap the token, stream-inflate with a cumulative
// output cap that aborts the instant it is exceeded (a fixed-size out buffer
// would only bound memory - fflate would still decode every symbol), and
// cap every decoded array length.
const MAX_TOKEN_LENGTH = 262144
const MAX_INFLATED_BYTES = 1024 * 1024
const MAX_DECODED_ITEMS = 10000
const INFLATE_CHUNK_BYTES = 1024

function inflateBounded(data: Uint8Array): Uint8Array {
    const parts: Uint8Array[] = []
    let total = 0
    const stream = new Inflate(chunk => {
        total += chunk.length
        if (total > MAX_INFLATED_BYTES) throw new Error('inflated size exceeds cap')
        parts.push(chunk)
    })
    for (let offset = 0; offset < data.length; offset += INFLATE_CHUNK_BYTES) {
        const end = Math.min(offset + INFLATE_CHUNK_BYTES, data.length)
        stream.push(data.subarray(offset, end), end === data.length)
    }
    const inflated = new Uint8Array(total)
    let at = 0
    for (const part of parts) {
        inflated.set(part, at)
        at += part.length
    }
    return inflated
}

export function decodeReplayShare(token: string): DecodedReplayShare | null {
    try {
        if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null
        const inflated = inflateBounded(fromBase64Url(token))
        if (inflated.length > MAX_INFLATED_BYTES) return null
        const json = strFromU8(inflated)
        if (!json) return null
        const payload = JSON.parse(json)
        if (!Array.isArray(payload)) return null
        const version = payload[0]
        if (version === 7) return decodeV7(payload)
        if (version === 5 || version === 6) return decodeLegacy(payload, version === 6)
        return null
    } catch {
        return null
    }
}

const cappedArray = (value: unknown, max: number = MAX_DECODED_ITEMS): unknown[] =>
    (Array.isArray(value) ? value.slice(0, max) : [])
const asRow = (value: unknown): Row => (Array.isArray(value) ? value : [])
// Finite numbers only; wrong-typed entries become 0 instead of poisoning
// rendering with strings/NaN/Infinity. Count-like fields also reject negatives.
const finiteNum = (value: unknown): number =>
    (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const nonNegativeNum = (value: unknown): number => {
    const n = finiteNum(value)
    return n >= 0 ? n : 0
}
const asString = (value: unknown): string => (typeof value === 'string' ? value : '')

// Legacy pools stored any id with a stripped tt prefix; only real IMDb digits ever reach metahub.
function buildPool(tp: unknown): RankedTitle[] {
    // Malformed entries become index-stable placeholders: skipping them
    // would shift every later index and forge wrong titles, while throwing
    // would nuke an otherwise valid share over one bad row.
    return cappedArray(tp).map((entry, idx) => {
        const arr = asRow(entry)
        const raw = arr[0]
        const digits = typeof raw === 'string' && /^\d+$/.test(raw) ? raw : null
        const id = digits ? `tt${digits}` : `share:${idx}`
        return {
            itemId: id,
            name: asString(arr[1]),
            type: arr[2] === 1 ? 'series' : 'movie',
            poster: digits ? metahubPoster(digits) : '',
            id,
            uniqueItemId: id,
            watchCount: 0,
            totalHours: 0,
            rank: 0,
        }
    })
}

function common(pool: RankedTitle[], o: {
    y: unknown; tt: unknown; th: unknown; tg: unknown; ls: unknown; apm: unknown; dp: unknown; tud: unknown; pers: unknown; pd: unknown
    t: unknown; ds: unknown; mt: unknown; hg: unknown; g: unknown; hpa: unknown; mb: unknown; hd: unknown; dd: unknown; yoy: unknown; ph: unknown; pdb: unknown
    full: boolean
}): Omit<ReplayData, 'milestones'> {
    // year is number | string ('all-time', '2026-01') in ReplayData; anything
    // else falls back to the current year rather than leaking an object.
    const y: ReplayData['year'] = typeof o.y === 'number' && Number.isFinite(o.y)
        ? o.y
        : typeof o.y === 'string'
            ? o.y
            : new Date().getFullYear()
    // Integer bounds check: "__proto__"/"constructor"/"length"/99 must
    // never resolve through the array's prototype chain or past its end.
    const pick = (idx: unknown): RankedTitle | undefined =>
        (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < pool.length ? pool[idx] : undefined)
    const yoyRaw = asRow(o.yoy)
    const yoy = Array.isArray(o.yoy) ? yoyRaw : null
    return {
        year: y,
        totalTitles: nonNegativeNum(o.tt),
        totalHours: nonNegativeNum(o.th),
        totalGenres: nonNegativeNum(o.tg),
        longestStreak: nonNegativeNum(o.ls),
        avgTitlesPerMonth: nonNegativeNum(o.apm),
        topTitles: cappedArray(o.t).map((entry, i) => {
            const arr = asRow(entry)
            const base = pick(arr[0])
            return base ? { ...base, totalHours: nonNegativeNum(arr[1]), watchCount: o.full ? nonNegativeNum(arr[2]) : 0, rank: i + 1 } : null
        }).filter((t): t is RankedTitle => !!t),
        topGenres: cappedArray(o.g).map(entry => {
            const arr = asRow(entry)
            return {
                genre: asString(arr[0]),
                count: nonNegativeNum(arr[1]),
                percentage: nonNegativeNum(arr[2]),
                color: typeof arr[3] === 'string' && HEX_COLOR.test(arr[3]) ? arr[3] : '#6366f1',
            }
        }),
        monthlyBreakdown: cappedArray(o.mb).map((entry, i) => {
            const arr = asRow(entry)
            const year = typeof y === 'number' ? y : Number(String(y).split('-')[0]) || new Date().getFullYear()
            const mTitles = cappedArray(arr[2]).map((idx, r) => {
                const base = pick(idx)
                return base ? { ...base, rank: r + 1 } : null
            }).filter((t): t is RankedTitle => !!t)
            return {
                month: MONTH_NAMES[i] || 'Unknown',
                monthKey: `${year}-${String(i + 1).padStart(2, '0')}`,
                totalTitles: nonNegativeNum(arr[0]),
                totalHours: nonNegativeNum(arr[1]),
                topTitle: mTitles[0],
                top3Titles: mTitles,
                isHighActivity: arr[3] === 1,
            }
        }),
        discoveries: cappedArray(o.ds).map(pick).filter(Boolean) as RankedTitle[],
        marathonTitles: cappedArray(o.mt).map(pick).filter(Boolean) as RankedTitle[],
        hiddenGems: cappedArray(o.hg).map(pick).filter(Boolean) as RankedTitle[],
        availableYears: [],
        availableMonths: [],
        heroPosterArt: cappedArray(o.hpa)
            .filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id))
            .map(metahubPoster),
        persona: asString(o.pers),
        personaDescription: asString(o.pd),
        hourlyDistribution: cappedArray(o.hd).map((item, h) => ({
            hour: h,
            percentage: o.full ? nonNegativeNum(asRow(item)[0]) : nonNegativeNum(item),
            count: o.full ? nonNegativeNum(asRow(item)[1]) : 0,
        })),
        dailyDistribution: cappedArray(o.dd).map((item, d) => ({
            day: d,
            dayName: DAY_NAMES[d],
            percentage: o.full ? nonNegativeNum(asRow(item)[0]) : nonNegativeNum(item),
            count: o.full ? nonNegativeNum(asRow(item)[1]) : 0,
            hours: o.full ? nonNegativeNum(asRow(item)[2]) : 0,
        })),
        yearOverYear: yoy ? {
            prevYear: finiteNum(yoy[0]),
            currentYear: finiteNum(yoy[1]),
            titlesDelta: finiteNum(yoy[2]),
            hoursDelta: finiteNum(yoy[3]),
            loyaltyDelta: finiteNum(yoy[4]),
            streakDelta: finiteNum(yoy[5]),
            prevTitles: o.full ? nonNegativeNum(yoy[6]) : 0,
            prevHours: o.full ? finiteNum(yoy[7]) : 0,
            currentTitles: o.full ? nonNegativeNum(yoy[8]) : 0,
            currentHours: o.full ? finiteNum(yoy[9]) : 0,
        } : null,
        peakHour: nonNegativeNum(o.ph),
        peakDay: asString(o.pdb),
        discoveryPercentage: nonNegativeNum(o.dp),
        totalUniqueDiscoveries: nonNegativeNum(o.tud),
    }
}

function decodeV7(p: Row): DecodedReplayShare {
    const [, y, tt, th, tg, ls, apm, dp, tud, pers, pd, tp, t, ds, mt, hg, g, hpa, mb, m, hd, dd, yoy, ph, pdb] = p
    const pool = buildPool(tp)
    const byId = new Map(cappedArray(m).filter(Array.isArray).map(row => [String((row as Row)[0]), row as Row]))
    const milestones = MILESTONE_TEMPLATES.map(tmpl => {
        const row = byId.get(tmpl.id)
        return { ...tmpl, unlocked: row?.[1] === 1, value: finiteNum(row?.[2]) }
    })
    const rest = common(pool, { y, tt, th, tg, ls, apm, dp, tud, pers, pd, t, ds, mt, hg, g, hpa, mb, hd, dd, yoy, ph, pdb, full: true })
    return { data: { ...rest, milestones } }
}

function decodeLegacy(p: Row, isV6: boolean): DecodedReplayShare {
    const [, y, u, tt, th, tg, ls, apm, dp, tud, pers, pd, tp, t, ds, mt, hg, g, hpa, mb, m, hd, dd, yoy, ph, pdb] = p
    const pool = buildPool(tp)
    const milestones = isV6
        ? MILESTONE_TEMPLATES.map((tmpl, i) => {
            const row = asRow(cappedArray(m)[i])
            return { ...tmpl, unlocked: row[0] === 1, value: finiteNum(row[1]) }
        })
        : V5_TEMPLATES.map(tmpl => ({ ...tmpl, unlocked: cappedArray(m).includes(tmpl.id), value: 0 }))
    const rest = common(pool, { y, tt, th, tg, ls, apm, dp, tud, pers, pd, t, ds, mt, hg, g, hpa, mb, hd, dd, yoy, ph, pdb, full: isV6 })
    return { data: { ...rest, milestones }, userName: typeof u === 'string' ? u : undefined }
}
