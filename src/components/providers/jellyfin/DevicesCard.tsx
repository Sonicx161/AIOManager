import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MonitorSmartphone } from 'lucide-react'
import { AnimatedRefreshIcon } from '@/components/ui/AnimatedIcons'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { DeviceGlyph } from '@/components/activity/device-icons'
import { SectionCard, WorkspaceError, WorkspaceLoading, WorkspaceNotice } from '../workspace'
import { sessionDeviceSignature, sessionHub, shouldReconcilePushedDevices } from '@/lib/jellyfin/session-hub'
import { parseRemoteDevices } from '@/lib/jellyfin/remote-play'
import { workspaceProductLabel } from '@/lib/jellyfin/workspace-control'
import { timeAgo } from '@/lib/connection-format'
import type { JellyfinRemoteDeviceRead } from '@/lib/jellyfin/types'
import type { JellyfinWorkspace } from './use-workspace'

export function DevicesCard({ workspace }: { workspace: JellyfinWorkspace }) {
    const { connection, client, secret, product } = workspace
    const queryClient = useQueryClient()
    const queryKey = useMemo(() => ['jellyfin-workspace-devices', connection.id, secret?.userId ?? ''], [connection.id, secret?.userId])
    const [pushed, setPushed] = useState<JellyfinRemoteDeviceRead | null>(null)
    const lastPushedIds = useRef<string | null>(null)

    // The live socket already pushes the full Sessions payload: render it
    // directly instead of turning every 1 s frame into another HTTP fetch.
    useEffect(() => {
        if (!secret) return
        setPushed(null)
        lastPushedIds.current = null
        return sessionHub.subscribeSessions(connection.id, sessions => {
            const parsed = parseRemoteDevices(sessions, secret.userId, { ownDeviceId: secret.deviceId, scoped: true })
            setPushed(parsed)
            const next = sessionDeviceSignature(parsed.devices)
            if (shouldReconcilePushedDevices(product, lastPushedIds.current, next)) {
                void queryClient.refetchQueries({ queryKey, exact: true })
            }
            lastPushedIds.current = next
        })
    }, [connection.id, product, secret, queryClient, queryKey])

    // One HTTP read on mount (and on manual refresh); the pushed feed owns updates.
    const devices = useQuery({
        queryKey,
        enabled: !!client && !!secret,
        refetchOnWindowFocus: false,
        queryFn: ({ signal }) => client!.readRemoteDevices(secret!.accessToken, secret!.userId, signal),
    })

    const rows = pushed?.devices ?? devices.data?.devices ?? []
    const silentClients = pushed?.silentClients ?? devices.data?.silentClients ?? 0
    return <SectionCard
        title="Connected devices"
        description="Live Jellyfin sessions this account can see. Visibility only: device actions stay in the Play menu or each product's own dashboard."
        action={<div className="flex items-center gap-1">
            <Button variant="ghost" size="sm" className="phone-target h-7 gap-1 px-2 text-xs" disabled={devices.isFetching} onClick={() => void devices.refetch()}>
                <AnimatedRefreshIcon isRefreshing={devices.isFetching} className="h-3.5 w-3.5" />Refresh
            </Button>
            <MonitorSmartphone className="h-4 w-4 text-muted-foreground" />
        </div>}
    >
        {!secret || !client
            ? <WorkspaceNotice tone="muted" title="Sign-in required">Connect to this server to read its sessions.</WorkspaceNotice>
            : !pushed && devices.isPending
                ? <WorkspaceLoading compact label="Reading sessions…" />
                : !pushed && devices.isError
                    ? <WorkspaceError message={devices.error instanceof Error ? devices.error.message : 'Could not read sessions.'} onRetry={() => void devices.refetch()} />
                    : rows.length === 0
                        ? <p className="text-xs text-muted-foreground">No connected devices are reporting right now.</p>
                        : <ul className="divide-y divide-border/30">
                            {rows.map(device => <li key={device.sessionId} className="flex min-w-0 items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                                <DeviceGlyph device={{ client: device.client, deviceName: device.deviceName }} className="mt-0.5" />
                                <div className="min-w-0 flex-1 space-y-1">
                                    <div className="min-w-0 space-y-0.5">
                                        <p className="truncate text-xs font-semibold" title={device.deviceName}>{device.deviceName}</p>
                                        <p className="truncate text-xs text-muted-foreground" title={`${device.client}${device.userName ? ` · ${device.userName}` : ''}`}>{device.client}{device.userName ? ` · ${device.userName}` : ''}</p>
                                    </div>
                                    {device.nowPlayingTitle
                                        ? <div className="space-y-1">
                                            <p className="truncate text-xs">{device.nowPlayingTitle}{device.isPaused ? ' · Paused' : ''}</p>
                                            {device.runtimeTicks && device.positionTicks !== undefined
                                                ? <Progress value={Math.min(100, device.positionTicks / device.runtimeTicks * 100)} className="h-1.5" />
                                                : null}
                                        </div>
                                        : <p className="text-xs text-muted-foreground">Idle{device.online ? ' · online' : ''}</p>}
                                    {device.lastActivityAt
                                        ? <p className="text-[11px] text-muted-foreground">Last activity {timeAgo(device.lastActivityAt)}</p>
                                        : null}
                                </div>
                            </li>)}
                        </ul>}
        {silentClients > 0 && <p className="text-xs text-muted-foreground">{silentClients} connected client{silentClients === 1 ? '' : 's'} did not report a usable name.</p>}
        <p className="text-xs text-muted-foreground">{workspaceProductLabel(product)} device actions: {product === 'jellyfin'
            ? 'remote control and admin device management stay in the Play menu and Jellyfin dashboard.'
            : product === 'aiostreams'
                ? 'AIOStreams offers playback relay only; manage devices in AIOStreams.'
                : product === 'aiometadata'
                    ? 'AIOMetadata can open a title on a device from the Play menu.'
                    : 'depends on the server.'}</p>
    </SectionCard>
}
