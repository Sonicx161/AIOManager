import { useQuery } from '@tanstack/react-query'
import { Library, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { SectionCard, SectionRow, SectionRows, WorkspaceError, WorkspaceLoading, WorkspaceNotice } from '../workspace'
import { toast } from '@/hooks/use-toast'
import { libraryRefreshAllowed, workspaceProductLabel } from '@/lib/jellyfin/workspace-control'
import type { JellyfinWorkspace } from './use-workspace'

export function LibrariesCard({ workspace }: { workspace: JellyfinWorkspace }) {
    const { connection, client, secret, product, isAdmin } = workspace
    const views = useQuery({
        queryKey: ['jellyfin-workspace-views', connection.id, secret?.userId ?? ''],
        enabled: !!client && !!secret,
        staleTime: 120_000,
        queryFn: ({ signal }) => client!.readUserViews(secret!.accessToken, secret!.userId, signal),
    })
    const canRefresh = libraryRefreshAllowed(product, isAdmin)
    const refresh = async () => {
        if (!client || !secret) return
        try {
            await client.refreshLibrary(secret.accessToken)
            toast({ title: 'Library refresh started' })
        } catch (err) {
            toast({ title: 'Could not refresh the library', description: err instanceof Error ? err.message : undefined, variant: 'destructive' })
        }
    }
    const note = product === 'jellyfin'
        ? isAdmin ? 'Refreshing rescans the server’s libraries. Visibility is a per-user policy set in Jellyfin.' : 'Library refresh needs a Jellyfin administrator. Visibility is your own Jellyfin policy.'
        : product === 'aiostreams'
            ? 'AIOStreams derives these from its catalogs. Manage catalog visibility in AIOStreams; refresh there is a no-op, so it is not offered here.'
            : product === 'aiometadata'
                ? 'AIOMetadata derives these from its catalogs and tags. Manage visibility in AIOMetadata; library refresh is not offered by this facade.'
                : 'This endpoint reports what it supports; visibility and refresh depend on the server.'
    return <SectionCard
        title="Libraries"
        description="What this profile can see on this server."
        action={<Library className="h-4 w-4 text-muted-foreground" />}
    >
        {!secret || !client
            ? <WorkspaceNotice tone="muted" title="Sign-in required">Connect to this server to list libraries.</WorkspaceNotice>
            : views.isPending
                ? <WorkspaceLoading compact label="Reading libraries…" />
                : views.isError
                    ? <WorkspaceError message={views.error instanceof Error ? views.error.message : 'Could not read libraries.'} onRetry={() => void views.refetch()} />
                    : (views.data?.length ?? 0) === 0
                        ? <p className="text-xs text-muted-foreground">No libraries are visible to this profile.</p>
                        : <ul className="divide-y divide-border/30">
                            {views.data!.map(view => <li key={view.Id} className="flex min-w-0 items-center gap-3 py-2 first:pt-0 last:pb-0">
                                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-muted"><Library className="h-3.5 w-3.5" /></span>
                                <div className="min-w-0 flex-1"><p className="truncate text-xs font-semibold">{String(view.Name ?? 'Library')}</p><p className="truncate text-xs text-muted-foreground">{String(view.CollectionType ?? view.Type ?? 'Catalog')}</p></div>
                            </li>)}
                        </ul>}
        <SectionRows>
            <SectionRow label="Product" value={workspaceProductLabel(product)} />
            <SectionRow label="Refresh" value={canRefresh ? 'Available (administrator)' : product === 'jellyfin' ? 'Needs an administrator' : 'Not offered by this product'} tone={canRefresh ? undefined : 'muted'} />
        </SectionRows>
        {canRefresh && <Button variant="outline" className="h-9 w-fit text-xs" onClick={() => void refresh()}><RefreshCw className="h-3.5 w-3.5" />Refresh library</Button>}
        <p className="text-xs text-muted-foreground">{note}</p>
    </SectionCard>
}
