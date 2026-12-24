// Now-status classification for the Activity feed. Leaf module (type-only
// imports) so the rules stay directly testable under node --test.
import type { ActivityItem } from '../../types/activity.ts'

export const RECENT_ACTIVITY_WINDOW_MS = 5 * 60_000

const LIVE_FRESH_MS = 120_000
// Homelab clocks drift: match remote-play's 5-minute forward tolerance so a
// client clock a few minutes ahead cannot hide a genuinely live session.
const LIVE_FUTURE_SKEW_MS = 5 * 60_000

/** Last real check-in: epoch-zero and .NET-min dates mean "never", so fall back to LastActivityDate. */
export function sessionCheckInMs(session: { LastPlaybackCheckIn?: unknown; LastActivityDate?: unknown }): number | undefined {
    for (const raw of [session.LastPlaybackCheckIn, session.LastActivityDate]) {
        if (typeof raw !== 'string' || raw.trim() === '') continue
        const parsed = Date.parse(raw)
        if (!Number.isFinite(parsed) || parsed <= 0 || new Date(parsed).getUTCFullYear() < 1970) continue
        return parsed
    }
    return undefined
}

/** A paused player may stop sending check-ins while session polls still confirm it. */
export function liveObservationDeadline(checkedAt: number, reportedAt: number | undefined, isPaused: boolean): number {
    return (isPaused ? checkedAt : reportedAt ?? checkedAt) + LIVE_FRESH_MS
}

export function liveObservationFresh(checkedAt: number, reportedAt: number | undefined, isPaused: boolean, now: number): boolean {
    if (reportedAt !== undefined && (!Number.isFinite(reportedAt) || reportedAt > now + LIVE_FUTURE_SKEW_MS)) return false
    const remaining = liveObservationDeadline(checkedAt, reportedAt, isPaused) - now
    return remaining > 0 && remaining <= LIVE_FRESH_MS + LIVE_FUTURE_SKEW_MS
}

/** Live badge state; 'paused' is platform-neutral and still counts as "now". */
export type ActivityNowStatus = 'playing' | 'paused' | 'recent'

/** "Now" is recent activity; only an actual player report establishes live playback. */
export function activityNowStatus(item: ActivityItem, now = Date.now()): ActivityNowStatus | undefined {
    if (item.mediaObservation?.kind === 'live') {
        const observation = item.mediaObservation
        if (!liveObservationFresh(observation.checkedAt, observation.reportedAt, observation.isPaused === true, now)) return undefined
        return observation.isPaused ? 'paused' : 'playing'
    }
    // 95 mirrors the row model's own in-progress cap (transformLibraryItemToActivityItem);
    // a 90-94.9% resume row is unfinished and must keep its Now badge.
    if (item.backfill || !item.isInProgress || item.progress >= 95 || (item.flaggedWatched ?? 0) > 0 || item.mediaObservation?.kind === 'played') return undefined
    const age = now - item.timestamp.getTime()
    return age >= -60_000 && age < RECENT_ACTIVITY_WINDOW_MS ? 'recent' : undefined
}

/** Which live row to keep for one identity: playing beats paused beats stale,
 * and the newest timestamp breaks a tie between rows of equal rank. */
export function preferLiveRow(prior: ActivityItem | undefined, next: ActivityItem, now = Date.now()): ActivityItem {
    if (!prior) return next
    const rank = (row: ActivityItem) => {
        const status = activityNowStatus(row, now)
        return status === 'playing' ? 2 : status === 'paused' ? 1 : 0
    }
    const nextRank = rank(next)
    const priorRank = rank(prior)
    if (nextRank > priorRank) return next
    if (nextRank === priorRank && nextRank > 0 && next.timestamp.getTime() > prior.timestamp.getTime()) return next
    return prior
}

/** Prefer confirmed playback. Otherwise only the latest dated row can be recent. */
export function accountRecentActivity(items: ActivityItem[], now = Date.now()): ActivityItem | undefined {
    let latest: ActivityItem | undefined
    let live: ActivityItem | undefined
    const cutoff = now + 60_000
    for (const item of items) {
        if (item.backfill) continue
        if (item.mediaObservation?.kind === 'live' && activityNowStatus(item, now)) {
            live = preferLiveRow(live, item, now)
        }
        const time = item.timestamp.getTime()
        if (!Number.isFinite(time) || time <= 0 || time > cutoff) continue
        const prior = latest ? latest.timestamp.getTime() : -Infinity
        if (!latest || time > prior || (time === prior && item.id < latest.id)) latest = item
    }
    return live ?? (latest && activityNowStatus(latest, now) ? latest : undefined)
}
