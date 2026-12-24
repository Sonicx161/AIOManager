import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Stethoscope } from 'lucide-react'
import { cn } from '@/lib/utils'
import { SectionCard, SectionRow, SectionRows, WorkspaceError, WorkspaceLoading } from '../workspace'
import { capabilitiesNestingProblem, checkInDateProblem, clockSkewLabel, clockSkewMs, guidShapeProblem, workspaceProductLabel } from '@/lib/jellyfin/workspace-control'
import { sessionCheckInMs } from '@/lib/jellyfin/now-status'
import { maskIds } from '@/lib/mask-ids'
import type { JellyfinWorkspace } from './use-workspace'

interface EndpointCheck { label: string; ok: boolean; detail: string }

function settle<T>(result: PromiseSettledResult<T>, ok: (value: T) => string): EndpointCheck {
    if (result.status === 'fulfilled') return { label: '', ok: true, detail: ok(result.value) }
    const reason = result.reason instanceof Error ? result.reason.message : 'Request failed'
    return { label: '', ok: false, detail: reason }
}

async function readDiagnostics(client: NonNullable<JellyfinWorkspace['client']>, token: string, userId: string) {
    const [info, users, views, sessions, counts] = await Promise.allSettled([
        client.getSystemInfo(token),
        client.listUsers(token),
        client.readUserViews(token, userId),
        client.readSessions(token, userId),
        client.readSessionCounts ? client.readSessionCounts(token, userId) : Promise.reject(new Error('unavailable')),
    ])
    const sessionCounts = counts.status === 'fulfilled' ? counts.value : null
    const checks: EndpointCheck[] = []
    const label = (check: EndpointCheck, name: string): EndpointCheck => ({ ...check, label: name })
    checks.push(label(settle(info, value => `${value.ProductName ?? 'Server'} ${value.Version ?? ''}`.trim()), 'System/Info'))
    checks.push(label(settle(users, value => `${value.length} profile${value.length === 1 ? '' : 's'}`), 'Users'))
    checks.push(label(settle(views, value => `${value.length} librar${value.length === 1 ? 'y' : 'ies'}`), 'UserViews'))
    checks.push(label(settle(sessions, value => {
        const live = `${value.length} live session${value.length === 1 ? '' : 's'}`
        return sessionCounts && (sessionCounts.scoped !== null || sessionCounts.total !== null)
            ? `${live} · ${sessionCounts.scoped ?? '?'} controllable · ${sessionCounts.total ?? '?'} total`
            : live
    }), 'Sessions'))
    const sessionRows = sessions.status === 'fulfilled' ? sessions.value : []
    const firstCapabilities = sessionRows.find(row => row.Capabilities && typeof row.Capabilities === 'object')
    const checkIns = sessionRows.map(row => sessionCheckInMs(row)).filter((value): value is number => value !== undefined)
    const newestCheckIn = checkIns.length > 0 ? Math.max(...checkIns) : undefined
    const rawInfo = info.status === 'fulfilled' ? info.value : null
    const features = rawInfo && typeof rawInfo.aiostreams === 'object' && rawInfo.aiostreams !== null
        ? (rawInfo.aiostreams as Record<string, unknown>).features
        : undefined
    // HL reports feature flags as ints (0 = off), not booleans.
    const featureEnabled = (value: unknown): boolean =>
        value === true || (typeof value === 'number' && Number.isFinite(value) && value !== 0) || value === 'true'
    const featureList = features && typeof features === 'object' && !Array.isArray(features)
        ? Object.entries(features as Record<string, unknown>).filter(([, enabled]) => featureEnabled(enabled)).map(([name]) => name)
        : Array.isArray(features) ? features.filter((name): name is string => typeof name === 'string') : []
    return {
        checks,
        version: rawInfo && typeof rawInfo.Version === 'string' ? rawInfo.Version : undefined,
        serverName: rawInfo && typeof rawInfo.ServerName === 'string' ? rawInfo.ServerName : undefined,
        features: featureList,
        profiles: users.status === 'fulfilled' ? users.value.length : null,
        libraries: views.status === 'fulfilled' ? views.value.length : null,
        sessions: sessionRows.length,
        sessionTotal: sessionCounts?.total ?? null,
        sessionScoped: sessionCounts?.scoped ?? null,
        userIdProblem: guidShapeProblem(userId),
        capabilitiesProblem: firstCapabilities ? capabilitiesNestingProblem(firstCapabilities as Record<string, unknown>) : 'No session reported Capabilities.',
        clockSkew: newestCheckIn === undefined ? undefined : clockSkewMs(newestCheckIn),
        checkInProblem: sessionRows.length === 0 ? 'No live session to check.' : checkInDateProblem(sessionRows[0].LastPlaybackCheckIn),
    }
}

export function DiagnosticsCard({ workspace }: { workspace: JellyfinWorkspace }) {
    const [open, setOpen] = useState(false)
    const { connection, client, secret, product, facade } = workspace
    const diagnostics = useQuery({
        queryKey: ['jellyfin-workspace-diagnostics', connection.id, secret?.userId ?? '', secret?.accessToken ?? ''],
        enabled: open && !!client && !!secret,
        staleTime: 30_000,
        queryFn: () => readDiagnostics(client!, secret!.accessToken, secret!.userId),
    })
    const data = diagnostics.data
    return <SectionCard
        title="Server health & diagnostics"
        description="Read-only checks of what this endpoint actually answers."
        action={<button type="button" data-theme-part="button" aria-expanded={open} aria-label="Toggle diagnostics" onClick={() => setOpen(value => !value)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/40 px-2 text-xs text-muted-foreground hover:text-foreground">
            {open ? 'Hide' : 'Show'}
            <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')} />
        </button>}
    >
        <div className="flex items-center gap-2 text-xs text-muted-foreground"><Stethoscope className="h-4 w-4" />{workspaceProductLabel(product)}{connection.mediaServer?.version ? ` · API ${connection.mediaServer.version}` : ''}</div>
        {open && (!secret || !client
            ? <p className="text-xs text-muted-foreground">Connect to this server to run diagnostics.</p>
            : diagnostics.isPending
                ? <WorkspaceLoading compact label="Checking endpoints…" />
                : diagnostics.isError
                    ? <WorkspaceError message={diagnostics.error instanceof Error ? diagnostics.error.message : 'Diagnostics failed.'} onRetry={() => void diagnostics.refetch()} />
                    : data && <>
                        <SectionRows>
                            <SectionRow label="Product" value={workspaceProductLabel(product)} />
                            {facade && <SectionRow label="Facade UUID" value={maskIds(facade.uuid)} mono />}
                            {data.serverName && <SectionRow label="Server name" value={data.serverName} />}
                            {data.version && <SectionRow label="Version" value={data.version} mono />}
                            <SectionRow label="Feature flags" value={data.features.length > 0 ? data.features.join(', ') : 'None reported'} tone={data.features.length > 0 ? undefined : 'muted'} />
                            <SectionRow label="Profiles" value={data.profiles ?? 'Unavailable'} />
                            <SectionRow label="Libraries" value={data.libraries ?? 'Unavailable'} />
                            <SectionRow label="Live sessions" value={data.sessionTotal !== null && data.sessionTotal !== data.sessions ? `${data.sessions} live · ${data.sessionScoped ?? '?'} controllable · ${data.sessionTotal} total` : data.sessions} />
                        </SectionRows>
                        <SectionRows>
                            <SectionRow label="User ID shape" value={data.userIdProblem ?? 'Standard GUID'} tone={data.userIdProblem ? (product === 'jellyfin' ? 'warning' : 'muted') : undefined} />
                            <SectionRow label="Capabilities" value={data.capabilitiesProblem ?? 'Not nested'} tone={data.capabilitiesProblem ? 'warning' : undefined} />
                            <SectionRow label="Clock skew" value={clockSkewLabel(data.clockSkew)} tone={data.clockSkew !== undefined && Math.abs(data.clockSkew) > 60_000 ? 'warning' : undefined} />
                            <SectionRow label="Check-in date" value={data.checkInProblem ?? 'Looks sane'} tone={data.checkInProblem ? 'warning' : undefined} />
                        </SectionRows>
                        <ul className="divide-y divide-border/30">
                            {data.checks.map(check => <li key={check.label} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 first:pt-0 last:pb-0">
                                <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', check.ok ? 'bg-success' : 'bg-warning')} />
                                <span className="w-24 shrink-0 text-xs font-medium">{check.label}</span>
                                <span className="min-w-0 flex-1 break-words text-xs text-muted-foreground">{check.detail}</span>
                            </li>)}
                        </ul>
                    </>)}
    </SectionCard>
}
