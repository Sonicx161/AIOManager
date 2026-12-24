// One cached AIOStreams user config shared by every workspace card that reads it.
import { useQuery, type QueryClient } from '@tanstack/react-query'
import { fetchAIOStreamsUser } from '@/lib/aiostreams-utils'
import { AIO_STREAMS_CONFIG_QUERY_ROOT, aioStreamsConfigQueryKey } from '@/lib/jellyfin/workspace-control'
import type { WorkspaceFacade } from './use-workspace'

export { AIO_STREAMS_CONFIG_QUERY_ROOT, aioStreamsConfigQueryKey }

/** Raw stored config: writers edit this view so inherited parent values are never baked in. */
export async function fetchAIOStreamsConfig(facade: WorkspaceFacade): Promise<Record<string, unknown>> {
    return (await fetchAIOStreamsUser(facade.serverBaseUrl, facade.uuid, facade.configPassword ?? '', { raw: true })).userData
}

/**
 * Every AIOStreams config reader shares one query key, so opening the panel and
 * switching tabs costs one proxy request; `select` shapes it per consumer.
 */
export function useAIOStreamsConfig<T = Record<string, unknown>>(
    facade: WorkspaceFacade | null,
    options: { enabled?: boolean; select?: (config: Record<string, unknown>) => T } = {},
) {
    return useQuery({
        queryKey: aioStreamsConfigQueryKey(facade),
        enabled: (options.enabled ?? true) && !!facade?.configPassword && facade.kind === 'aiostreams',
        staleTime: 60_000,
        queryFn: () => fetchAIOStreamsConfig(facade!),
        select: options.select,
    })
}

/** After a config write: every consumer (profiles, addresses, quick connect) refetches once. */
export function invalidateAIOStreamsConfig(queryClient: QueryClient): Promise<void> {
    return queryClient.invalidateQueries({ queryKey: [AIO_STREAMS_CONFIG_QUERY_ROOT] })
}
