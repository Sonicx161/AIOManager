import { ActivityItem } from '@/types/activity'
import { ReplayData, RankedTitle, GenreStat, MonthStat, Milestone, HourlyDistribution, DailyDistribution, YearOverYearDelta } from '@/types/ReplayTypes'
import { getCinemetaPosterUrl } from '@/lib/cinemeta-utils'
import { cumulativeWatchKey } from '@/lib/activity-utils'
import { isDatedWatchTimestamp, isPlausibleWatchMs } from './watch-time.ts'
import { buildRuntimeIndex, computeWatchHours, hoursRowFromItem, msToHours } from '@/lib/watch-hours'
import { format } from 'date-fns'
import { localMonthKey } from './local-date-keys.ts'

const GENRE_COLORS: Record<string, string> = {
    'Action': '#ef4444', // Red
    'Adventure': '#f97316', // Orange
    'Animation': '#eab308', // Yellow
    'Comedy': '#22c55e', // Green
    'Crime': '#06b6d4', // Cyan
    'Documentary': '#3b82f6', // Blue
    'Drama': '#8b5cf6', // Violet
    'Family': '#a855f7', // Purple
    'Fantasy': '#d946ef', // Pink
    'History': '#8b5cf6', // Violet
    'Horror': '#ef4444', // Red
    'Music': '#ec4899', // Pink
    'Mystery': '#8b5cf6', // Violet
    'Romance': '#f43f5e', // Rose
    'Science Fiction': '#06b6d4', // Cyan
    'TV Movie': '#94a3b8', // Slate
    'Thriller': '#ef4444', // Red
    'War': '#451a03', // Brown
    'Western': '#d97706' // Amber
}

function longestRun(dayNumbers: number[]): number {
    let longest = 0
    let current = 0
    let last: number | null = null
    for (const day of dayNumbers) {
        current = last !== null && day - last === 1 ? current + 1 : 1
        longest = Math.max(longest, current)
        last = day
    }
    return longest
}

export type ReplayDataWithEstimate = ReplayData & { estimatedHours: number }

export function computeReplayData(
    rawHistory: ActivityItem[],
    targetYear: number | string,
    options?: { canonicalConnections?: ReadonlyMap<string, string | undefined>; now?: Date }
): ReplayDataWithEstimate {
    const canonical = options?.canonicalConnections
    const isSpecificMonth = typeof targetYear === 'string' && targetYear !== 'all-time' && targetYear.includes('-')
    const numericYear = typeof targetYear === 'number' ? targetYear : (typeof targetYear === 'string' && /^\d+$/.test(targetYear) ? Number(targetYear) : null)
    const datedCeiling = (options?.now ?? new Date()).getTime() + 86_400_000
    const rowCount = rawHistory.length

    // One metadata pass. Every later stage reads these dense arrays by row index
    // instead of re-parsing timestamps and rebuilding date keys per pass.
    const countsAsPlay = new Uint8Array(rowCount)
    const feedsHours = new Uint8Array(rowCount)
    const dated = new Uint8Array(rowCount)
    const timestamps = new Float64Array(rowCount)
    const years = new Int32Array(rowCount)
    const yearValid = new Uint8Array(rowCount)
    const hours = new Int8Array(rowCount)
    const weekdays = new Int8Array(rowCount)
    const dayNumbers = new Int32Array(rowCount)
    const monthKeys: string[] = new Array(rowCount)
    const monthKeyPool = new Map<string, string>()
    const hoursHistory: ActivityItem[] = []
    const hoursRows: ReturnType<typeof hoursRowFromItem>[] = []
    for (let i = 0; i < rowCount; i++) {
        const item = rawHistory[i]
        const playable = !item.marked || !!item.mediaSources?.length
        countsAsPlay[i] = playable ? 1 : 0
        const feeds = playable || item.watched > 0
        feedsHours[i] = feeds ? 1 : 0
        const date = new Date(item.timestamp)
        const time = date.getTime()
        timestamps[i] = time
        dated[i] = isPlausibleWatchMs(time) && time <= datedCeiling ? 1 : 0
        if (feeds) {
            hoursHistory.push(item)
            hoursRows.push(hoursRowFromItem(item, cumulativeWatchKey(item, canonical)))
        }
        if (!Number.isFinite(time)) continue
        const year = date.getFullYear()
        years[i] = year
        yearValid[i] = 1
        hours[i] = date.getHours()
        weekdays[i] = date.getDay()
        dayNumbers[i] = Math.round(Date.UTC(year, date.getMonth(), date.getDate()) / 86400000)
        const monthKey = localMonthKey(date)
        monthKeys[i] = monthKeyPool.get(monthKey) ?? (monthKeyPool.set(monthKey, monthKey), monthKey)
    }

    // Watch-hours credit stays keyed by row, so counter baselines survive.
    const runtimes = buildRuntimeIndex(hoursHistory)
    const watchHours = computeWatchHours(hoursRows, runtimes)
    const timeByIndex = new Float64Array(rowCount)
    const estimatedByIndex = new Float64Array(rowCount)
    for (let i = 0, k = 0; i < rowCount; i++) {
        if (!feedsHours[i]) continue
        timeByIndex[i] = watchHours.rowMs[k]
        estimatedByIndex[i] = watchHours.rowEstimatedMs[k]
        k++
    }

    const inPeriod = (i: number) => targetYear === 'all-time'
        || (dated[i] === 1 && (isSpecificMonth ? monthKeys[i] === targetYear : years[i] === numericYear))

    const monthMap = new Map<string, {
        titles: Set<string>,
        hours: number,
        titleCounts: Map<string, { item: ActivityItem, count: number, hours: number }>
    }>()
    const dayCounts = new Array(7).fill(0)
    const dayHours = new Array(7).fill(0)
    const availableYears = new Set<number>()
    const availableMonths = new Set<string>()
    const prevYearNum = numericYear !== null ? numericYear - 1 : null
    let periodMs = 0
    let periodEstimatedMs = 0
    let prevHoursMs = 0
    let prevHoursRowCount = 0

    // One pass over the hours rows: period totals, month/day breakdown, year and
    // month options, and previous-year hours all accumulate together.
    for (let i = 0; i < rowCount; i++) {
        if (!feedsHours[i]) continue
        const time = timeByIndex[i]
        if (dated[i]) {
            availableYears.add(years[i])
            availableMonths.add(monthKeys[i])
        }
        if (prevYearNum !== null && yearValid[i] && years[i] === prevYearNum) {
            prevHoursMs += time
            prevHoursRowCount++
        }
        if (!inPeriod(i)) continue
        periodMs += time
        periodEstimatedMs += estimatedByIndex[i]
        if (!dated[i] || rawHistory[i].backfill) continue
        const item = rawHistory[i]
        const itemHours = time / 3600000
        const mKey = monthKeys[i]
        const mData = monthMap.get(mKey) || { titles: new Set(), hours: 0, titleCounts: new Map() }
        monthMap.set(mKey, mData)
        mData.hours += itemHours
        const weekday = weekdays[i]
        dayHours[weekday] += itemHours
        if (!countsAsPlay[i]) continue
        mData.titles.add(item.itemId)
        dayCounts[weekday]++
        const mTitleData = mData.titleCounts.get(item.itemId) || { item, count: 0, hours: 0 }
        mTitleData.count++
        mTitleData.hours += itemHours
        mData.titleCounts.set(item.itemId, mTitleData)
    }

    const titleMap = new Map<string, {
        item: ActivityItem,
        count: number,
        totalHours: number,
        years: Set<number>
    }>()
    const genreMap = new Map<string, number>()
    const hourCounts = new Array(24).fill(0)
    const streakDays = new Set<number>()
    let timeHistoryLength = 0
    let nightOwlHours = 0
    let weekendHours = 0
    let totalItems = 0

    // One pass over the period rows: titles, genres and every time-based counter.
    for (let i = 0; i < rowCount; i++) {
        if (!countsAsPlay[i] || !inPeriod(i)) continue
        const item = rawHistory[i]
        totalItems++
        const itemHours = timeByIndex[i] / 3600000
        const uniqueId = item.itemId
        const current = titleMap.get(uniqueId) || { item, count: 0, totalHours: 0, years: new Set<number>() }
        current.count++
        current.totalHours += itemHours
        if (yearValid[i] && isPlausibleWatchMs(years[i])) current.years.add(years[i])
        titleMap.set(uniqueId, current)
        if (item.genres) {
            for (const genre of item.genres) genreMap.set(genre, (genreMap.get(genre) || 0) + 1)
        }
        if (item.backfill || !dated[i]) continue
        timeHistoryLength++
        const hour = hours[i]
        hourCounts[hour]++
        if (hour >= 0 && hour <= 5) nightOwlHours++
        const weekday = weekdays[i]
        if (weekday === 0 || weekday === 6) weekendHours++
        streakDays.add(dayNumbers[i])
    }
    const longestStreak = longestRun([...streakDays].sort((a, b) => a - b))

    const rankedTitles: RankedTitle[] = Array.from(titleMap.entries())
        .map(([_, data]) => ({
            id: data.item.id,
            itemId: data.item.itemId,
            uniqueItemId: data.item.uniqueItemId,
            name: data.item.name,
            type: data.item.type,
            poster: data.item.poster,
            watchCount: data.count,
            totalHours: data.totalHours,
            rank: 0
        }))
        .sort((a, b) => b.totalHours - a.totalHours || b.watchCount - a.watchCount)
        .map((t, i) => ({ ...t, rank: i + 1 }))

    const topGenres: GenreStat[] = Array.from(genreMap.entries())
        .map(([genre, count]) => ({
            genre,
            count,
            percentage: Math.round((count / totalItems) * 100),
            color: GENRE_COLORS[genre] || '#6366f1'
        }))
        .sort((a, b) => b.count - a.count)

    const months: MonthStat[] = []
    if (targetYear !== 'all-time' && !isSpecificMonth && numericYear !== null) {
        const now = options?.now ?? new Date()
        const lastMonth = Number(targetYear) === now.getFullYear() ? now.getMonth() + 1 : 12
        for (let m = 0; m < lastMonth; m++) {
            const mKey = `${targetYear}-${String(m + 1).padStart(2, '0')}`
            const mData = monthMap.get(mKey)
            const d = new Date(targetYear as number, m, 1)

            // Find top titles for THIS month using the precomputed Map instead of O(n^2) loop
            let monthlyTitles: RankedTitle[] = []
            if (mData) {
                monthlyTitles = Array.from(mData.titleCounts.entries())
                    .map(([_, tData]) => ({
                        id: tData.item.id,
                        itemId: tData.item.itemId,
                        uniqueItemId: tData.item.uniqueItemId,
                        name: tData.item.name,
                        type: tData.item.type,
                        poster: tData.item.poster,
                        watchCount: tData.count,
                        totalHours: tData.hours,
                        rank: 0
                    }))
                    .sort((a, b) => b.totalHours - a.totalHours || b.watchCount - a.watchCount)
                    .slice(0, 3)
                    .map((t, i) => ({ ...t, rank: i + 1 }))
            }

            months.push({
                month: format(d, 'MMMM'),
                monthKey: mKey,
                totalTitles: mData?.titles.size || 0,
                totalHours: mData?.hours || 0,
                isHighActivity: false,
                topTitle: monthlyTitles[0],
                top3Titles: monthlyTitles
            })
        }
        const maxHours = Math.max(...months.map(m => m.totalHours))
        months.forEach(m => {
            if (maxHours > 0 && m.totalHours >= maxHours * 0.8) m.isHighActivity = true
        })
    }

    // Discoveries compare this period's titles against everything watched before it.
    const beforeTargetIds = new Set<string>()
    if (targetYear !== 'all-time') {
        if (isSpecificMonth) {
            const [dy, dm] = (targetYear as string).split('-').map(Number)
            const monthStart = new Date(dy, dm - 1, 1).getTime()
            for (let i = 0; i < rowCount; i++) {
                if (countsAsPlay[i] && dated[i] && timestamps[i] < monthStart) beforeTargetIds.add(rawHistory[i].itemId)
            }
        } else {
            for (let i = 0; i < rowCount; i++) {
                if (countsAsPlay[i] && dated[i] && numericYear !== null && years[i] < numericYear) beforeTargetIds.add(rawHistory[i].itemId)
            }
        }
    }

    // Discoveries: New items first seen in this period. Keep the full count separate from the
    // display slice -- persona/milestones/stats below need the true total, not the capped 10.
    const allDiscoveries = rankedTitles.filter(t => !beforeTargetIds.has(t.itemId))
    const discoveryCount = allDiscoveries.length
    const discoveries = allDiscoveries.slice(0, 10)

    const marathonTitles = [...rankedTitles]
        .sort((a, b) => b.totalHours - a.totalHours)
        .slice(0, 10)

    const hiddenGems = rankedTitles
        .filter(t => t.rank > 3)
        .sort((a, b) => b.totalHours - a.totalHours)
        .slice(0, 10)

    const heroPosterArt = rankedTitles.slice(0, 48).map(t => {
        const tt = t.itemId?.match(/tt\d+/i)?.[0]
        return tt ? getCinemetaPosterUrl(tt) : t.poster
    })

    const calculatePersona = () => {
        const totalHours = msToHours(periodMs)
        if (nightOwlHours > timeHistoryLength * 0.3) {
            return {
                name: 'The Night Owl',
                description: 'Your best streaming starts when the rest of the world is asleep.'
            }
        }
        if (longestStreak > 20) {
            return {
                name: 'The Binger',
                description: 'Once you start, there is no stopping. You live for the "Next Episode" button.'
            }
        }
        if (discoveryCount > 50) {
            return {
                name: 'The Explorer',
                description: 'Always on the hunt for something new. Your curiosity knows no bounds.'
            }
        }
        if (weekendHours > timeHistoryLength * 0.4) {
            return {
                name: 'Weekend Warrior',
                description: 'You save your cinematic adventures for the ultimate weekend escape.'
            }
        }
        if (totalHours > 500) {
            return {
                name: 'The Cinephile',
                description: 'Entertainment is your second language. Your dedication is legendary.'
            }
        }
        return {
            name: 'The Casual',
            description: 'You enjoy the best of both worlds, balancing variety with quality time.'
        }
    }

    const persona = calculatePersona()

    const totalHoursComputed = msToHours(periodMs)

    const milestones: Milestone[] = [
        { id: 'titles-50', icon: '🎬', title: 'Cineplex Pass', description: 'Watched 50 unique titles', value: titleMap.size, threshold: 50, unlocked: titleMap.size >= 50 },
        { id: 'titles-100', icon: '🏅', title: 'Century Club', description: 'Watched 100 unique titles', value: titleMap.size, threshold: 100, unlocked: titleMap.size >= 100 },
        { id: 'titles-250', icon: '🏆', title: 'Quarter Thousand', description: 'Watched 250 unique titles', value: titleMap.size, threshold: 250, unlocked: titleMap.size >= 250 },
        { id: 'titles-500', icon: '👑', title: 'Half Millennium', description: 'Watched 500 unique titles', value: titleMap.size, threshold: 500, unlocked: titleMap.size >= 500 },
        { id: 'hours-100', icon: '⏱️', title: 'Centurion', description: 'Streamed 100+ hours', value: totalHoursComputed, threshold: 100, unlocked: totalHoursComputed >= 100 },
        { id: 'hours-500', icon: '🔥', title: 'Dedicated Viewer', description: 'Streamed 500+ hours', value: totalHoursComputed, threshold: 500, unlocked: totalHoursComputed >= 500 },
        { id: 'hours-1000', icon: '💎', title: 'Legendary Status', description: 'Streamed 1,000+ hours', value: totalHoursComputed, threshold: 1000, unlocked: totalHoursComputed >= 1000 },
        { id: 'streak-7', icon: '📅', title: 'Week Warrior', description: 'Binge streak of 7+ days', value: longestStreak, threshold: 7, unlocked: longestStreak >= 7 },
        { id: 'streak-14', icon: '🎯', title: 'Fortnight Force', description: 'Binge streak of 14+ days', value: longestStreak, threshold: 14, unlocked: longestStreak >= 14 },
        { id: 'streak-30', icon: '⚡', title: 'Monthly Marathon', description: 'Binge streak of 30+ days', value: longestStreak, threshold: 30, unlocked: longestStreak >= 30 },
        { id: 'genres-5', icon: '🔍', title: 'Genre Explorer', description: 'Watched across 5+ categories', value: genreMap.size, threshold: 5, unlocked: genreMap.size >= 5 },
        { id: 'discoveries-25', icon: '🔍', title: 'Trailblazer', description: 'Discovered 25+ new titles', value: discoveryCount, threshold: 25, unlocked: discoveryCount >= 25 },
    ]

    const maxHourCount = Math.max(...hourCounts, 1)
    const hourlyDistribution: HourlyDistribution[] = hourCounts.map((count, hour) => ({
        hour,
        count,
        percentage: Math.round((count / maxHourCount) * 100)
    }))
    const peakHour = hourCounts.indexOf(Math.max(...hourCounts))

    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    const maxDayHour = Math.max(...dayHours, 1)
    const dailyDistribution: DailyDistribution[] = dayCounts.map((count, day) => ({
        day,
        dayName: dayNames[day],
        count,
        hours: Math.round(dayHours[day] * 10) / 10,
        percentage: Math.round((dayHours[day] / maxDayHour) * 100)
    }))
    const peakDayIndex = dayHours.indexOf(Math.max(...dayHours))
    const peakDay = dayNames[peakDayIndex]

    let yearOverYear: YearOverYearDelta | null = null
    if (numericYear !== null) {
        const prevYear = numericYear - 1
        const prevTitles = new Set<string>()
        const prevSeries = new Set<string>()
        const prevStreakDays = new Set<number>()
        for (let i = 0; i < rowCount; i++) {
            if (!countsAsPlay[i] || !dated[i] || years[i] !== prevYear) continue
            const item = rawHistory[i]
            prevTitles.add(item.itemId)
            if (item.type === 'series') prevSeries.add(item.itemId)
            if (!item.backfill) prevStreakDays.add(dayNumbers[i])
        }

        if (prevHoursRowCount > 0) {
            const prevTitlesCount = prevTitles.size
            const prevHours = msToHours(prevHoursMs)
            const prevSeriesCount = prevSeries.size
            const prevLoyalty = prevTitlesCount > 0 ? Math.round((prevSeriesCount / prevTitlesCount) * 100) : 0

            const currentSeriesCount = Array.from(titleMap.values()).filter(t => t.item.type === 'series').length
            const currentLoyalty = titleMap.size > 0 ? Math.round((currentSeriesCount / titleMap.size) * 100) : 0

            const prevStreak = longestRun([...prevStreakDays].sort((a, b) => a - b))

            const pctDelta = (current: number, prev: number) => prev === 0 ? (current > 0 ? 100 : 0) : Math.round(((current - prev) / prev) * 100)

            yearOverYear = {
                prevYear: prevYear,
                currentYear: numericYear,
                titlesDelta: pctDelta(titleMap.size, prevTitlesCount),
                hoursDelta: pctDelta(totalHoursComputed, prevHours),
                loyaltyDelta: currentLoyalty - prevLoyalty,
                streakDelta: longestStreak - prevStreak,
                prevTitles: prevTitlesCount,
                prevHours,
                currentTitles: titleMap.size,
                currentHours: totalHoursComputed
            }
        }
    }

    const totalUniqueDiscoveries = discoveryCount
    const discoveryPercentage = titleMap.size > 0 ? Math.round((totalUniqueDiscoveries / titleMap.size) * 100) : 0
    const monthsWithPlays = Array.from(monthMap.values()).filter(month => month.titles.size > 0).length

    return {
        year: targetYear,
        totalTitles: titleMap.size,
        totalHours: totalHoursComputed,
        totalGenres: genreMap.size,
        longestStreak,
        avgTitlesPerMonth: Math.round(titleMap.size / (isSpecificMonth ? 1 : Math.max(1, monthsWithPlays))),
        topTitles: rankedTitles,
        topGenres,
        monthlyBreakdown: months,
        discoveries,
        marathonTitles,
        hiddenGems,
        availableYears: Array.from(availableYears).sort((a, b) => b - a),
        availableMonths: Array.from(availableMonths).sort((a, b) => b.localeCompare(a)),
        heroPosterArt,
        persona: persona.name,
        personaDescription: persona.description,
        milestones,
        hourlyDistribution,
        dailyDistribution,
        yearOverYear,
        peakHour,
        peakDay,
        discoveryPercentage,
        totalUniqueDiscoveries,
        estimatedHours: msToHours(periodEstimatedMs),
    }
}

// Year/month picker options from one scan, so choosing a period never needs
// the full all-time report. Matches the options computeReplayData returns.
export function replayPeriodOptions(rawHistory: ActivityItem[], options?: { now?: Date }): { years: number[]; months: string[] } {
    const years = new Set<number>()
    const months = new Set<string>()
    const datedCeiling = (options?.now ?? new Date()).getTime() + 86_400_000
    for (const item of rawHistory) {
        if (!(!item.marked || !!item.mediaSources?.length || item.watched > 0)) continue
        if (!isDatedWatchTimestamp(item.timestamp)) continue
        if (new Date(item.timestamp).getTime() > datedCeiling) continue
        const date = new Date(item.timestamp)
        years.add(date.getFullYear())
        months.add(localMonthKey(date))
    }
    return {
        years: Array.from(years).sort((a, b) => b - a),
        months: Array.from(months).sort((a, b) => b.localeCompare(a)),
    }
}
