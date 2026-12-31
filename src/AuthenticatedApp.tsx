import { getServerAddonReview } from '@/lib/canonical-review'
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client'
import { queryClient, queryPersister, QUERY_PERSIST_BUSTER } from '@/lib/query-client'
import { isAdminQueryKey } from '@/lib/admin-session'
import { useAccountStore, getStremioAuthKey } from '@/store/accountStore'
import { useAddonStore } from '@/store/addonStore'
import { useAuthStore } from '@/store/authStore'
import { useProfileStore } from '@/store/profileStore'
import { useFailoverStore } from '@/store/failoverStore'
import { useSyncStore, markAccountsHydrated } from '@/store/syncStore'
import { onAccountsHydrationReset } from '@/store/sync-store-helpers'
import { getSessionGeneration } from '@/lib/session-sync-token'
import { createAccountsHydration } from '@/lib/accounts-hydration'
import { canWarmOnConnection } from '@/lib/preload-connection'
import { useNotesStore } from '@/store/notesStore'
import { preloadRouteChunk } from '@/routes'
import { scheduleIdleRoutePreload, shouldSkipIdlePreload } from '@/lib/idle-route-preload'
import { useNavigate, Routes, Route } from 'react-router-dom'
import { useEffect, useRef, useState, useMemo, useCallback, Suspense } from 'react'
import { LazyMotion, domAnimation } from 'framer-motion'

import { LoadingScreen } from '@/components/common/LoadingScreen'
import { lazyChunk } from '@/lib/lazy-chunk'
import { isAutoUpdateDue, isRemovalPending, planAutoUpdateRun } from '@/lib/auto-update'
import { pendingUndoTargets } from '@/lib/undo-action'
import { readAutoUpdateSettings } from '@/lib/synced-settings'
import { normalizeAddonUrl } from '@/lib/utils'
import { ensureWorkspaceStorageRouting } from '@/lib/workspace-persistence'

const ReplaySharePage = lazyChunk(() => import('@/pages/ReplaySharePage').then(m => ({ default: m.ReplaySharePage })))

const LoginPage = lazyChunk(() => import('@/pages/LoginPage').then(m => ({ default: m.LoginPage })))

// The authenticated shell (header, palette, toasts, modals) and the public
// docs shell are split out of the boot closure: their chunks preload during
// boot init once a session (or docs route) exists, so the login path never
// carries them while authenticated boots overlap hydration with the fetch.
const AuthenticatedShell = lazyChunk(() => import('@/components/app/AuthenticatedShell').then(m => ({ default: m.default })))
const KronoriumShell = lazyChunk(() => import('@/components/app/KronoriumShell').then(m => ({ default: m.default })))

// Timestamp of the last full sync (boot/unlock or gated refocus), shared between the unlock
// effect and the visibility gate so a refocus right after boot does not repeat the boot sync.
let lastFullSyncAt = 0

// Overlap the post-unlock chunks with password entry only on a fast link:
// on a constrained one the parse competes with the KDF and delays unlock.
function canWarmPostUnlockChunks(): boolean {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string; downlink?: number } }).connection
  return canWarmOnConnection(connection, window.matchMedia?.('(pointer: fine)')?.matches ?? false)
}

function AuthenticatedAppContent() {
  const navigate = useNavigate()
  const [showShortcuts, setShowShortcuts] = useState(false)
  const initializeAccounts = useAccountStore((state) => state.initialize)
  const initializeAddons = useAddonStore((state) => state.initialize)
  const initializeProfiles = useProfileStore((state) => state.initialize)
  const initializeFailover = useFailoverStore((state) => state.initialize)
  const startFailoverAutomation = useFailoverStore((state) => state.startAutomation)
  const initializeNotes = useNotesStore((state) => state.initialize)
  const isLocked = useAuthStore((state) => state.isLocked)
  const encryptionKey = useAuthStore((state) => state.encryptionKey)
  const [baseReady, setBaseReady] = useState(false)
  const [accountsHydrated, setAccountsHydrated] = useState(false)
  const [extraReady, setExtraReady] = useState(false)
  const [initError, setInitError] = useState<string | null>(null)

  // Accounts are the one heavy post-login store the login gate does not need:
  // hydrate on first engagement with the form (focus) or on unlock, never before.
  const accountsHydration = useMemo(() => createAccountsHydration({
    initialize: initializeAccounts,
    isHydrated: () => useAccountStore.getState().hydrated,
    onHydrated: () => {
      markAccountsHydrated()
      setAccountsHydrated(true)
    },
  }), [initializeAccounts])
  const startAccountsHydration = accountsHydration.start
  // Deferred store hydration, started by engageAccountsHydration so addons,
  // profiles and notes read in parallel with accounts instead of after them.
  // Failover chains behind the accounts promise: its initialize prunes rules
  // against the hydrated account list, and that prune must keep seeing real
  // accounts. Logout resets both refs (see onAccountsHydrationReset below),
  // so a same-tab re-login re-runs the whole set under fresh generations.
  const extraStarted = useRef(false)
  const extraGenerationRef = useRef(0)
  const startExtraHydration = useCallback((accountsPromise: Promise<void>) => {
    if (extraStarted.current) return
    extraStarted.current = true
    const deferredGeneration = extraGenerationRef.current
    const deferredFailoverGeneration = useFailoverStore.getState().sessionGeneration
    const deferredStillCurrent = () => extraGenerationRef.current === deferredGeneration
      && useFailoverStore.getState().sessionGeneration === deferredFailoverGeneration
    const init = async () => {
      try {
        const results = await Promise.allSettled([
          initializeAddons(),
          initializeProfiles(),
          // Failover prunes against the hydrated account list: it runs only
          // on accounts fulfillment, still-current, and actually hydrated.
          accountsPromise.then(() => {
            if (!deferredStillCurrent() || !useAccountStore.getState().hydrated) return
            return initializeFailover()
          }),
          initializeNotes(),
        ])
        const failures = results.filter(r => r.status === 'rejected')
        if (failures.length > 0) {
          failures.forEach((f, i) => {
            const names = ['Addons', 'Profiles', 'Failover', 'Notes']
            if (import.meta.env.DEV) console.error(`[Init] ${names[i]} failed:`, (f as PromiseRejectedResult).reason)
          })
        }
        if (!deferredStillCurrent()) {
          // A newer session owns the stores now: never publish this run, and
          // never touch extraStarted (the reset hook owns clearing it, so a
          // departing run cannot stomp the new session's flag).
          return
        }

        startFailoverAutomation()
        if (!deferredStillCurrent()) return
        setExtraReady(true)
        // The deployment and watch-event chunks are first pulled by the
        // post-unlock sync (keep-in-sync, server event merge). Fetching them at
        // idle keeps their bytes and eval out of the first paint window while
        // still landing well before that sync needs them. On the login screen
        // they would compete with the login form's own chunks, so the deferred
        // slot below picks them up there instead.
        const preloadSplitChunks = () => {
            if (!deferredStillCurrent()) return
            const syncAuth = useSyncStore.getState().auth
            const locked = useAuthStore.getState().isLocked
            if (!syncAuth.isAuthenticated || locked) return
            import('@/store/addon/addonDeployment').catch(() => {})
            import('@/store/watchEventStore').catch(() => {})
        }
        if ('requestIdleCallback' in window) requestIdleCallback(preloadSplitChunks, { timeout: 1500 })
        else setTimeout(preloadSplitChunks, 200)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown initialization error'
        if (import.meta.env.DEV) console.error('[Init] Fatal error:', error)
        setInitError(message)
      }
    }
    void init()
  }, [initializeAddons, initializeProfiles, initializeFailover, initializeNotes, startFailoverAutomation])

  // The stores hydrate accounts from localforage directly: finish routing the
  // shared instance to this workspace's IndexedDB before the first read.
  const engageAccountsHydration = useMemo(() => async () => {
    await ensureWorkspaceStorageRouting()
    const accountsPromise = startAccountsHydration()
    startExtraHydration(accountsPromise)
    return accountsPromise
  }, [startAccountsHydration, startExtraHydration])

  const auth = useSyncStore(s => s.auth)

  // Base init (UI/auth/accounts) is what the login screen needs; the
  // remaining stores hydrate right behind it, off the login critical path.
  // Authenticated sessions still gate rendering on the full set, exactly
  // like the previous single-stage init. The IndexedDB probe already ran in
  // App.tsx before this chunk mounted, so it is not repeated here.
  useEffect(() => {
    const init = async () => {
      try {
        // Download the matched route's chunk (or the login screen) in parallel
        // with the remaining store hydration instead of after it. Mirrors the
        // render guard below so nobody downloads a page they cannot see.
        const syncAuth = useSyncStore.getState().auth
        const locked = useAuthStore.getState().isLocked
        const hasKey = !!useAuthStore.getState().encryptionKey
        const isShareLink = /^\/replay\/share\//.test(window.location.pathname)
        const isKronoriumRoute = window.location.pathname.startsWith('/kronorium')
        if (!syncAuth.isAuthenticated || locked || !hasKey) {
          if (isShareLink || isKronoriumRoute) {
            preloadRouteChunk(window.location.pathname)
            void KronoriumShell.preload()
          } else {
            LoginPage.preload()
          }
        } else {
          preloadRouteChunk(window.location.pathname)
          void AuthenticatedShell.preload()
        }
        if (locked) {
          // The login gate needs auth and UI only; account hydration starts
          // on engagement (or unlock) and flips the session gate when it lands.
        } else {
          await engageAccountsHydration()
        }

        setBaseReady(true)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown initialization error'
        if (import.meta.env.DEV) console.error('[Init] Fatal error:', error)
        setInitError(message)
      }
    }

    init()
  }, [initializeAccounts, initializeAddons, initializeProfiles, initializeFailover, startFailoverAutomation, initializeNotes, engageAccountsHydration])

  // Kick the deferred account hydration on first engagement with the login
  // gate, or as soon as the vault unlocks (device restore, submit).
  // Sign-out keeps this component mounted (the vault stays unlocked while the
  // sync session clears), so re-login must re-trigger hydration through the
  // auth flip; without it the reset gate would strand the shell on the loader.
  useEffect(() => {
    if (!baseReady) return
    const start = () => {
      void engageAccountsHydration().catch((error) => {
        const message = error instanceof Error ? error.message : 'Unknown initialization error'
        if (import.meta.env.DEV) console.error('[Init] Account hydration failed:', error)
        setInitError(message)
      })
    }
    if (!isLocked) {
      if (auth.isAuthenticated) start()
      return
    }
    window.addEventListener('focusin', start, { once: true })
    return () => window.removeEventListener('focusin', start)
  }, [baseReady, isLocked, auth.isAuthenticated, engageAccountsHydration])

  // Logout wipes the stores and resets the accounts-hydration flag, but this
  // component's one-shot promise/state survive: clear them so re-login re-runs.
  useEffect(() => onAccountsHydrationReset(() => {
    accountsHydration.reset()
    extraGenerationRef.current++
    extraStarted.current = false
    setAccountsHydrated(false)
    setExtraReady(false)
  }), [accountsHydration])

  // Authenticated is only true when the full store set is hydrated; the login
  // screen itself unlocks at baseReady so the vault unlock and sign-in flows
  // never wait on addon/profile/notes/failover reads.
  const hasSession = auth.isAuthenticated && !isLocked && !!encryptionKey
  const sessionReady = hasSession && accountsHydrated
  const isInitialized = baseReady && extraReady
  // The accounts screen needs only the accounts store: it renders as soon as
  // accounts hydrate (addon versions and failover rules subscribe and fill
  // in place), while every other route still waits for the full extra set.
  const isAccountsRoute = window.location.pathname === '/' || window.location.pathname === '/accounts'
  const renderReady = baseReady && (!hasSession || (accountsHydrated && (extraReady || isAccountsRoute)))

  // On the login screen the shell chunk would only be pulled after
  // authentication; idle-preload it (same gates as route preloading) once the
  // login form's own chunks have landed, so the prefetch never competes with
  // the login UI for bandwidth and the post-login transition stays as
  // immediate as it was pre-split.
  useEffect(() => {
    if (!renderReady || sessionReady) return
    if (shouldSkipIdlePreload((navigator as (Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }) | undefined)?.connection)) return
    let cancelled = false
    const returning = auth.isAuthenticated
    const warmEarly = returning && canWarmPostUnlockChunks()
    LoginPage.preload()
      .then(() => warmEarly ? undefined : new Promise<void>(resolve => setTimeout(resolve, 2500)))
      .then(() => {
        if (cancelled) return
        void AuthenticatedShell.preload()
        if (warmEarly) preloadRouteChunk(window.location.pathname)
        // The auth-path prefetch chunks skipped their idle slot while the
        // login form was loading; fetch them here too.
        import('@/store/addon/addonDeployment').catch(() => {})
        import('@/store/watchEventStore').catch(() => {})
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [renderReady, sessionReady, auth.isAuthenticated])

  // Focusing the login form is the strongest "about to unlock" signal: warm
  // the shell and route while the user types instead of after the KDF.
  useEffect(() => {
    if (!renderReady || sessionReady || !auth.isAuthenticated || !canWarmPostUnlockChunks()) return
    const warm = () => {
      void AuthenticatedShell.preload()
      preloadRouteChunk(window.location.pathname)
    }
    window.addEventListener('focusin', warm, { once: true })
    return () => window.removeEventListener('focusin', warm)
  }, [renderReady, sessionReady, auth.isAuthenticated])

  useEffect(() => {
    if (!renderReady || sessionReady) return
    return useSyncStore.subscribe((state, prev) => {
      if (!state.isSyncing || prev.isSyncing) return
      void AuthenticatedShell.preload()
      preloadRouteChunk(window.location.pathname)
    })
  }, [renderReady, sessionReady])

  // Nav pages: once the first authenticated screen has settled (network quiet)
  // plus idle, prefetch the most likely next routes' lazy chunks (Cider's
  // preloadSidebarPages); the other routes rely on hover/intent prefetch and
  // load on demand. Skipped on Save-Data and slow connections. Locking or
  // signing out cancels what has not run.
  useEffect(() => {
    if (!isInitialized || isLocked || !auth.isAuthenticated) return
    return scheduleIdleRoutePreload({ preload: preloadRouteChunk })
  }, [isInitialized, isLocked, auth.isAuthenticated])

  // Trigger sync when app unlocks to ensure parity (debounced to avoid racing visibility handler)
  useEffect(() => {
    if (!isLocked && auth.isAuthenticated && isInitialized) {
      if (import.meta.env.DEV) console.log('[App] Vault unlocked. Triggering fresh cloud pull.')
      const t = setTimeout(() => {
        useSyncStore.getState().refreshFromCloud().then(async () => {
          // Only a sync that really ran seeds the refocus gate.
          if (await useAccountStore.getState().syncAllAccounts()) lastFullSyncAt = Date.now()
        }).catch(e => { if (import.meta.env.DEV) console.error(e); import('@/hooks/use-toast').then(({ toast }) => { toast({ id: 'sync-failed-bootstrap', title: 'Sync failed', description: 'Data may be stale. Try refreshing.', variant: 'destructive' }) }) })
         useFailoverStore.getState().syncServerState().catch(e => { if (import.meta.env.DEV) console.error(e); import('@/hooks/use-toast').then(({ toast }) => { toast({ id: 'sync-failed-bootstrap', title: 'Sync failed', description: 'Data may be stale. Try refreshing.', variant: 'destructive' }) }) })
      }, 1500)
      return () => clearTimeout(t)
    }
  }, [isLocked, auth.isAuthenticated, isInitialized])

  useEffect(() => {
    // In-memory gates - no DB/localStorage writes
    const SYNC_INTERVAL = 5 * 60 * 1000
    const AUTO_UPDATE_TICK_MS = 30 * 60 * 1000
    const JITTER_MS = 5000  // Spread tab-focus storms across 0-5s to soften thundering-herd on shared instances
    let lastAutoUpdateCheck = 0
    let syncJitterTimer: ReturnType<typeof setTimeout> | null = null
    let autoUpdateJitterTimer: ReturnType<typeof setTimeout> | null = null

    const runAutoUpdate = () => {
        const settings = readAutoUpdateSettings()
        if (!isAutoUpdateDue(settings, lastAutoUpdateCheck, Date.now())) return
        lastAutoUpdateCheck = Date.now()
        if (autoUpdateJitterTimer) clearTimeout(autoUpdateJitterTimer)
        autoUpdateJitterTimer = setTimeout(async () => {
            autoUpdateJitterTimer = null
            const ready = await import('@/store/account/accountCanonical').then(m => m.prepareAddonDiscovery()).catch(() => false)
            if (!ready) return
            const allAddons = useAccountStore.getState().accounts.flatMap(a => getServerAddonReview(a.id) ? [] : a.addons)
            if (allAddons.length === 0) return
            let aborted = false
            const timeout = setTimeout(() => { aborted = true }, 60000)
            import('@/api/addons').then(({ checkAddonUpdates }) => {
                if (aborted) return
                checkAddonUpdates(allAddons, 'Auto-Update').then(async updates => {
                    clearTimeout(timeout)
                    if (aborted) return
                    const withUpdates = updates.filter(u => u.hasUpdate)
                    if (withUpdates.length === 0) return

                    useAddonStore.getState().updateLatestVersions(
                        Object.fromEntries(withUpdates.map(u => [u.addonId, u.latestVersion]))
                    )

                    // Settings are re-read here: when auto-update is off the plan is check-only and updates stay indicator-only
                    const latestByUrl = new Map(withUpdates.map(u => [normalizeAddonUrl(u.transportUrl), u.latestVersion]))
                    const { checkOnly, targets } = planAutoUpdateRun(
                        readAutoUpdateSettings(),
                        useAccountStore.getState().accounts.filter(a => !getServerAddonReview(a.id)).map(a => ({
                            id: a.id,
                            hasStremioAuth: !!getStremioAuthKey(a),
                            connections: a.connections,
                            addons: a.addons,
                        })),
                        latestByUrl,
                        pendingUndoTargets('addon-remove'),
                    )
                    if (checkOnly || targets.length === 0) return

                    const accountsById = new Map(useAccountStore.getState().accounts.map(a => [a.id, a]))
                    const total = { success: 0, failed: 0, errors: [] as string[] }
                    for (const target of targets) {
                        const account = accountsById.get(target.accountId)
                        if (!account || getServerAddonReview(account.id)) continue
                        const pendingRemovals = pendingUndoTargets('addon-remove')
                        const urls = target.urls.filter(u => !isRemovalPending(pendingRemovals, account.id, u))
                        if (urls.length === 0) continue
                        const result = await useAddonStore.getState().bulkReinstallAddons(
                            urls,
                            [{ id: account.id, authKey: target.includeStremio ? getStremioAuthKey(account) : '' }],
                            true,
                            undefined,
                            { skipConnectionPlatforms: target.skipPlatforms },
                        )
                        total.success += result.success
                        total.failed += result.failed
                        total.errors.push(...result.errors.map(e => e.error))
                    }
                    const href = targets.length === 1 ? `/account/${encodeURIComponent(targets[0].accountId)}` : '/'
                    if (total.success > 0) {
                        import('@/hooks/use-toast').then(({ toast }) => {
                            toast({ title: 'Addons Updated', description: `${total.success} account${total.success !== 1 ? 's' : ''} updated to the latest version.`, href })
                        })
                    }
                    if (total.failed > 0) {
                        import('@/hooks/use-toast').then(({ toast }) => {
                            toast({
                                title: 'Auto-Update Failed',
                                description: `Could not update: ${total.errors.slice(0, 5).join(', ')}${total.errors.length > 5 ? ` and ${total.errors.length - 5} more` : ''}`,
                                variant: 'destructive',
                                href,
                            })
                        })
                    }
                }).catch(err => { clearTimeout(timeout); if (import.meta.env.DEV) console.error(err) })
            })
        }, Math.random() * JITTER_MS)
    }

    const handleVisibility = () => {
        if (document.visibilityState === 'visible' && isInitialized && !isLocked) {
            const now = Date.now()
            if (now - lastFullSyncAt > SYNC_INTERVAL) {
                lastFullSyncAt = now
                if (syncJitterTimer) clearTimeout(syncJitterTimer)
                syncJitterTimer = setTimeout(() => {
                    syncJitterTimer = null
                    useFailoverStore.getState().pullServerState()
                    useAccountStore.getState().syncAllAccounts(true)
                }, Math.random() * JITTER_MS)
            }

            runAutoUpdate()
        }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    const autoUpdateTick = setInterval(() => {
        if (document.visibilityState === 'visible' && isInitialized && !isLocked) runAutoUpdate()
    }, AUTO_UPDATE_TICK_MS)
    return () => {
        document.removeEventListener('visibilitychange', handleVisibility)
        clearInterval(autoUpdateTick)
        if (syncJitterTimer) clearTimeout(syncJitterTimer)
        if (autoUpdateJitterTimer) clearTimeout(autoUpdateJitterTimer)
    }
  }, [isInitialized, isLocked])

  // Sync UUID to URL for easy bookmarking/sharing
  useEffect(() => {
    if (auth.isAuthenticated && auth.id && isInitialized) {
      // Share links are stateless and meant for copying; the personal id must never land on them.
      if (/^\/replay\/share\//.test(window.location.pathname)) return
      const url = new URL(window.location.href)
      if (url.searchParams.get('id') !== auth.id) {
        url.searchParams.set('id', auth.id)
        window.history.replaceState({}, '', url.toString())
      }
    }
  }, [auth.isAuthenticated, auth.id, isInitialized])

  // Keyboard Shortcuts
  useEffect(() => {
    let lastKey = ''
    let lastKeyTime = 0

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return
      const target = e.target
      if (target instanceof HTMLElement && (
        target.isContentEditable
        || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
        || target.closest('[role="textbox"], [role="combobox"], [role="dialog"], [role="menu"]')
      )) {
        return
      }

      const now = Date.now()
      const key = e.key.toLowerCase()

      if (key === '?') {
        setShowShortcuts(true)
        return
      }

      // g + key navigation
      if (lastKey === 'g' && now - lastKeyTime < 500) {
        switch (key) {
          case 'a': navigate('/'); break;
          case 's': navigate('/saved-addons'); break;
          case 'h': navigate('/activity'); break;
          case 'm': navigate('/metrics'); break;
          case 'n': navigate('/notes'); break;
          case 'p': navigate('/settings'); break;
          case 'v': navigate('/vault'); break;
          case 'f': navigate('/kronorium'); break;
          case 'r': navigate('/replay'); break;
        }
      }

      lastKey = key
      lastKeyTime = now
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [navigate])

  // Auth bypass for Share Links - Must run before isInitialized check
  if (/^\/replay\/share\/[^/]+$/.test(window.location.pathname)) {
    return (
      <Routes>
        <Route path="/replay/share/:token" element={
          <Suspense fallback={<LoadingScreen />}>
            <ReplaySharePage />
          </Suspense>
        } />
      </Routes>
    )
  }

  if (initError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-6">
        <div className="max-w-md text-center space-y-4">
          <p className="text-lg font-semibold text-destructive">Initialization Failed</p>
          <p className="text-sm text-muted-foreground">{initError}</p>
          <button
            className="px-4 py-2 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors"
            onClick={() => {
              const retryGeneration = getSessionGeneration()
              setInitError(null)
              accountsHydration.reset()
              void engageAccountsHydration().then(() => {
                // Only the session that started this retry may flip the base
                // gate; a newer session owns the stores by now otherwise.
                if (getSessionGeneration() !== retryGeneration) return
                setBaseReady(true)
                setInitError(null)
              }).catch((error) => {
                if (getSessionGeneration() !== retryGeneration) return
                setInitError(error instanceof Error ? error.message : 'Unknown initialization error')
              })
            }}
          >
            Retry
          </button>
        </div>
      </div>
    )
  }

  if (!renderReady) {
    return (
      <LoadingScreen />
    )
  }

  // Auth Guard: Force login if not authenticated, if the session is locked, or if we are
  // authenticated but have no encryption key (a keyless state must never render the app).
  // Bypass if visiting a Replay share link (stateless)
  const isShareLink = /^\/replay\/share\//.test(window.location.pathname)
  const isKronoriumRoute = window.location.pathname.startsWith('/kronorium')
  const isAdminRoute = window.location.pathname === '/dashboard' || window.location.pathname.startsWith('/dashboard/')

  if (!sessionReady && !isShareLink && !isKronoriumRoute && !isAdminRoute) {
    return (
      <Suspense fallback={<LoadingScreen />}>
        <LoginPage />
      </Suspense>
    )
  }

  if (isKronoriumRoute) {
    return (
      <Suspense fallback={<LoadingScreen />}>
        <KronoriumShell />
      </Suspense>
    )
  }

  return (
    <Suspense fallback={<LoadingScreen />}>
      <AuthenticatedShell
        shortcutsOpen={showShortcuts}
        onShortcutsClose={() => setShowShortcuts(false)}
      />
    </Suspense>
  )
}

// One LazyMotion for every authenticated/public branch this entry renders;
// `strict` makes any stray full `motion` import fail in development.
// The persisted React Query provider lives here, not on the boot gate: the
// login screen never needs it and its chunk is 32% of the old app-entry.
function AuthenticatedApp() {
  return (
    <LazyMotion features={domAnimation} strict>
      <PersistQueryClientProvider
        client={queryClient}
        persistOptions={{
          persister: queryPersister,
          buster: QUERY_PERSIST_BUSTER,
          dehydrateOptions: {
            // Successful queries only, minus dashboard queries: those are
            // session-scoped and never reach IndexedDB.
            shouldDehydrateQuery: (query) =>
              query.state.status === 'success' && !isAdminQueryKey(query.queryKey),
          },
        }}
      >
        <AuthenticatedAppContent />
      </PersistQueryClientProvider>
    </LazyMotion>
  )
}

export default AuthenticatedApp
