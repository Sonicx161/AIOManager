/**
 * Store Coordinator
 *
 * Handles coordination between multiple stores without creating circular dependencies.
 * This module can import all stores, but stores should NOT import this module.
 */

export async function resetAllStores(options: { includeSync?: boolean } = {}): Promise<void> {
  const { includeSync = true } = options

  const resets: Promise<unknown>[] = [
    import('@/store/accountStore').then(({ useAccountStore }) => useAccountStore.getState().reset()),
    import('@/store/addonStore').then(({ useAddonStore }) => useAddonStore.getState().reset()),
    import('@/store/failoverStore').then(({ useFailoverStore }) => useFailoverStore.getState().reset()),
    import('@/store/profileStore').then(({ useProfileStore }) => useProfileStore.getState().reset()),
    import('@/store/vaultStore').then(({ useVaultStore }) => useVaultStore.getState().resetRuntime()),
    import('@/store/libraryCache').then(({ useLibraryCache }) => useLibraryCache.getState().clear()),
    // Display-only read caches (Nuvio tabs, grid membership, avatar catalog,
    // Stremio GetUser): a second user on a shared browser must never see them.
    import('@/lib/display-read-cache').then(({ clearDisplayReadCache }) => clearDisplayReadCache()),
    import('@/lib/activity-hours').then(({ resetActivityHoursCaches }) => resetActivityHoursCaches()),
    // Activity row pipeline caches: their module roots retain the previous
    // workspace's feed rows and sorted orders until the next Activity visit.
    import('@/components/activity/feed-rows').then(({ resetActivityRowCaches }) => resetActivityRowCaches()),
    import('@/lib/jellyfin/activity').then(({ resetNowStatusCaches }) => resetNowStatusCaches()),
    import('@/hooks/useWatchHistory').then(({ resetWatchHistoryCaches }) => resetWatchHistoryCaches()),
    import('@/lib/activity-history-rows').then(({ resetActivityHistoryRows }) => resetActivityHistoryRows()),
    import('@/lib/poster-cache').then(({ clearSanitizedPosterCache }) => clearSanitizedPosterCache()),
    import('@/lib/replay-data-cache').then(({ resetReplayDataCache }) => resetReplayDataCache()),
    import('@/lib/shared-history-rows').then(({ resetSharedHistoryRows }) => resetSharedHistoryRows()),
  ]

  if (includeSync) {
    resets.push(import('@/store/syncStore').then(({ useSyncStore }) => useSyncStore.getState().reset()))
  }

  await Promise.allSettled(resets)
}

export function updateLatestVersions(versions: Record<string, string>): void {
  // Best effort by contract: a chunk or network failure must not surface as an unhandled rejection.
  void import('@/store/addonStore')
    .then(({ useAddonStore }) => useAddonStore.getState().updateLatestVersions(versions))
    .catch(() => {})
}
