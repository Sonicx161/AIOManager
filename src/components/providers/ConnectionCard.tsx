import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { ChevronRight, Link as LinkIcon } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import type { Connection, ConnectionStatus } from '@/types/connection'
import { connectionStatusParts, displayStatus, friendlyConnectionError, tokenExpiry } from '@/lib/connection-format'
import { connectionGroupKey, connectionStatusLabel, connectionStatusTone, type ConnectionStatusTone } from '@/lib/connection-grouping'
import { connectionPresentation } from './connection-state'
import { PlatformLogo, connectionLabel, connectionLogoProduct } from './ConnectionPrimitives'

const TONE_DOT: Record<ConnectionStatusTone, string> = {
    success: 'bg-success',
    warning: 'bg-warning',
    destructive: 'bg-destructive',
    muted: 'bg-muted-foreground/50',
}

interface ConnectionCardProps {
    connection: Connection
    status: ConnectionStatus
    lastSync?: number
    lastError?: string | null
    /** A connection with no stored credential yet reads as needing a sign-in. */
    needsSignIn?: boolean
    syncing?: boolean
    onEdit: () => void
    onToggle: () => void
    onRemove: () => void
    email?: string
    contextLabel?: string
    badge?: React.ReactNode
    addonCount?: number
    sharedNote?: string
    /** Which truth the count represents: the account's recorded collection or the count recorded at the connection's last sync. */
}

export const ConnectionCard = memo(function ConnectionCard({
    connection,
    status,
    lastSync,
    lastError,
    needsSignIn,
    syncing,
    onEdit,
    onToggle,
    onRemove,
    email,
    badge,
    addonCount,
    sharedNote,
}: ConnectionCardProps) {
    const name = connectionLabel(connection)
    const expiry = tokenExpiry(connection)
    const display = displayStatus(status, expiry)

    const [enabled, setEnabled] = useState(connection.enabled !== false)
    useEffect(() => { setEnabled(connection.enabled !== false) }, [connection.enabled])

    if (connection.platform === 'realstream') {
        return (
            <div data-theme-part="card" className="flex flex-wrap items-center gap-3 rounded-xl border border-border/40 bg-card p-4">
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold">RealStream</p>
                    <p className="text-sm text-muted-foreground">RealStream was retired for RealFin, a Jellyfin app that works with regular Jellyfin servers and AIOStreams or AIOMetadata Jellyfin servers. This connection no longer syncs.</p>
                </div>
                <Button variant="outline" onClick={onRemove} className="min-h-11 sm:min-h-9">Remove</Button>
            </div>
        )
    }

    const { showLive } = connectionPresentation(enabled, display)

    const tint =
        !showLive ? undefined :
        display === 'expired' || display === 'error' ? 'border-destructive/30' :
        display === 'expiring' || display === 'degraded' ? 'border-warning/30' :
        undefined

    const statusParts = connectionStatusParts({
        name,
        identity: email,
        addonCount,
        enabled,
        platform: connection.platform,
        lastSync,
        mediaServerLastCheckedAt: connection.mediaServer?.lastCheckedAt,
    })

    const stateInput = {
        enabled,
        status: display === 'expiring' ? 'active' as const : display,
        needsSignIn,
        lastError,
    }
    const expiring = enabled && display === 'expiring'
    const statusLabel = expiring ? 'Expiring' : connectionStatusLabel(stateInput)
    const statusTone: ConnectionStatusTone = expiring ? 'warning' : connectionStatusTone(stateInput)
    const statusDetail = [
        statusParts.activity,
        expiry.label ?? undefined,
        showLive ? friendlyConnectionError(lastError) : 'Sync is paused',
    ].filter(Boolean).join(' \u00b7 ')
    const attentionText = !showLive ? undefined
        : lastError ? friendlyConnectionError(lastError)
        : needsSignIn ? 'Sign in required'
        : undefined

    const stop = (e: React.SyntheticEvent) => e.stopPropagation()
    const stopActivate = (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation() }

    return (
        <div
            role="button"
            tabIndex={0}
            data-theme-part="card"
            data-connection-group={connectionGroupKey(stateInput)}
            onClick={onEdit}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onEdit() } }}
            className={cn(
                'group grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-xl border border-border/40 bg-card px-3 py-2 text-left text-card-foreground shadow-sm sm:gap-4 sm:rounded-2xl sm:px-4 sm:py-3',
                'transition-[background-color,border-color] duration-200 hover:border-border/70 hover:bg-card/95',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                !enabled && 'bg-card/60',
                tint
            )}
        >
            <PlatformLogo platform={connection.platform} product={connectionLogoProduct(connection)} className="h-10 w-10 shrink-0 sm:h-11 sm:w-11" isHydra={connection.connectionType === 'hydra-outbound'} />
            <div className="grid min-w-0 gap-x-3 gap-y-0.5">
                <div className="flex min-w-0 flex-wrap max-sm:flex-nowrap items-center gap-x-2 gap-y-0.5">
                    <span className="min-w-0 truncate text-sm font-semibold leading-tight sm:text-[15px]">{name}</span>
                    {badge}
                </div>
                <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 text-xs leading-tight text-muted-foreground sm:text-[13px]">
                    <span className="min-w-0 truncate">
                        {statusParts.identity ?? (addonCount !== undefined ? `${addonCount} addons` : '')}
                    </span>
                    <Tooltip content={statusDetail} side="top" align="end" className="max-w-[min(20rem,calc(100vw-2rem))] whitespace-normal leading-relaxed">
                        <span
                            tabIndex={0}
                            role="img"
                            aria-label={`Status: ${statusLabel}`}
                            onClick={e => e.stopPropagation()}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-1 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                            <span className={cn('h-1.5 w-1.5 rounded-full', TONE_DOT[statusTone])} aria-hidden="true" />
                            <span className="text-[11px] font-medium">{statusLabel}</span>
                        </span>
                    </Tooltip>
                </div>
                {attentionText && (
                    <p className={cn('min-w-0 line-clamp-1 break-words text-[11px] leading-tight sm:hidden', lastError ? 'text-destructive' : 'text-warning')}>
                        {attentionText}
                    </p>
                )}
                {sharedNote && (
                    <p className="flex min-w-0 items-start gap-1 text-xs leading-tight text-warning sm:items-center sm:text-[13px] sm:leading-snug">
                        <LinkIcon className="mt-px h-3 w-3 shrink-0 sm:mt-0" aria-hidden="true" />
                        <span className="min-w-0 line-clamp-2 break-words sm:line-clamp-1">{sharedNote}</span>
                    </p>
                )}
            </div>
            <div className="flex shrink-0 items-center gap-2" onClick={stop} onKeyDown={stopActivate}>
                <Switch
                    checked={enabled}
                    onCheckedChange={() => { setEnabled(v => !v); onToggle() }}
                    aria-label={`${enabled ? 'Disable' : 'Enable'} ${name}`}
                    disabled={syncing}
                    className="relative after:absolute after:-inset-2.5 after:content-[''] sm:after:hidden"
                />
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/40" />
            </div>
        </div>
    )
})
