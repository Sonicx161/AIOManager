import type { ConnectionStatus } from '../types/connection.ts'

export type ConnectionGroupKey = 'connected' | 'attention' | 'disabled'

export const CONNECTION_GROUP_ORDER: readonly ConnectionGroupKey[] = ['connected', 'attention', 'disabled']

export const CONNECTION_GROUP_LABELS: Record<ConnectionGroupKey, string> = {
    connected: 'Connected',
    attention: 'Needs attention',
    disabled: 'Disabled',
}

export interface ConnectionGroupInput {
    enabled?: boolean
    status?: ConnectionStatus | null
    needsSignIn?: boolean
    lastError?: string | null
}

export interface ConnectionGroup<T> {
    key: ConnectionGroupKey
    label: string
    items: T[]
}

export interface ConnectionGroupSummary {
    total: number
    connected: number
    attention: number
    disabled: number
}

const STATUS_PRIORITY: Record<ConnectionStatus, number> = {
    error: 0,
    expired: 1,
    pending: 2,
    degraded: 3,
    active: 4,
}

export function connectionGroupKey(input: ConnectionGroupInput): ConnectionGroupKey {
    if (input.enabled === false) return 'disabled'
    if (input.needsSignIn) return 'attention'
    if (input.lastError) return 'attention'
    if (input.status === 'active') return 'connected'
    return 'attention'
}

export function connectionStatusPriority(input: ConnectionGroupInput): number {
    if (input.enabled === false) return 10
    if (input.lastError) return 0
    if (input.needsSignIn) return 1
    return input.status ? STATUS_PRIORITY[input.status] : 5
}

export type ConnectionStatusTone = 'success' | 'warning' | 'destructive' | 'muted'

export function connectionStatusLabel(input: ConnectionGroupInput): string {
    if (input.enabled === false) return 'Paused'
    if (input.needsSignIn) return 'Needs sign-in'
    if (input.lastError) return 'Offline'
    switch (input.status) {
        case 'active': return 'Connected'
        case 'expired': return 'Expired'
        case 'error': return 'Offline'
        case 'degraded': return 'Degraded'
        case 'pending': return 'Pending'
        default: return 'Unknown'
    }
}

export function connectionStatusTone(input: ConnectionGroupInput): ConnectionStatusTone {
    if (input.enabled === false) return 'muted'
    if (input.needsSignIn) return 'warning'
    if (input.lastError) return 'destructive'
    switch (input.status) {
        case 'active': return 'success'
        case 'expired':
        case 'error': return 'destructive'
        case 'degraded':
        case 'pending': return 'warning'
        default: return 'muted'
    }
}

// Groups follow CONNECTION_GROUP_ORDER and omit empty states. Rows sort by
// status priority (most urgent first), then label and id for determinism.
export function groupConnections<T>(
    items: readonly T[],
    getInput: (item: T) => ConnectionGroupInput,
    getId: (item: T) => string,
    getLabel: (item: T) => string,
): ConnectionGroup<T>[] {
    const buckets = new Map<ConnectionGroupKey, T[]>()
    for (const item of items) {
        const key = connectionGroupKey(getInput(item))
        const bucket = buckets.get(key)
        if (bucket) bucket.push(item)
        else buckets.set(key, [item])
    }
    return CONNECTION_GROUP_ORDER.flatMap(key => {
        const bucket = buckets.get(key)
        if (!bucket || bucket.length === 0) return []
        const sorted = [...bucket].sort((a, b) => {
            const byPriority = connectionStatusPriority(getInput(a)) - connectionStatusPriority(getInput(b))
            if (byPriority !== 0) return byPriority
            const byLabel = getLabel(a).localeCompare(getLabel(b))
            if (byLabel !== 0) return byLabel
            return getId(a).localeCompare(getId(b))
        })
        return [{ key, label: CONNECTION_GROUP_LABELS[key], items: sorted }]
    })
}

export function summarizeConnectionGroups<T>(groups: readonly ConnectionGroup<T>[]): ConnectionGroupSummary {
    const summary: ConnectionGroupSummary = { total: 0, connected: 0, attention: 0, disabled: 0 }
    for (const group of groups) {
        summary.total += group.items.length
        summary[group.key] += group.items.length
    }
    return summary
}

// One notice for a whole group instead of a warning on every row. A lone
// row speaks for itself, so a single item returns null.
export function connectionGroupNotice(key: ConnectionGroupKey, count: number): string | null {
    if (count < 2) return null
    if (key === 'attention') return `${count} connections need attention. Open one to sign in again or review its error.`
    if (key === 'disabled') return `${count} connections are paused. They keep their sign-in and resume when enabled.`
    return null
}
