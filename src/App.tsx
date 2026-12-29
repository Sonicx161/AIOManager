import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import { useSyncAuth } from '@/store/sync-auth-slice'
import { hasSessionKey } from '@/lib/session-key'
import { Routes, Route } from 'react-router-dom'
import { Suspense, useEffect, useState } from 'react'

import { LoadingScreen } from '@/components/common/LoadingScreen'
import { lazyChunk } from '@/lib/lazy-chunk'

const ReplaySharePage = lazyChunk(() => import('@/pages/ReplaySharePage').then(m => ({ default: m.ReplaySharePage })))

const LoginPage = lazyChunk(() => import('@/pages/LoginPage').then(m => ({ default: m.LoginPage })))

const KronoriumShell = lazyChunk(() => import('@/components/app/KronoriumShell').then(m => ({ default: m.default })))

// Dev-only design catalog: tree-shaken out when the build gate is off.
const designCatalogEnabled = import.meta.env.DEV || import.meta.env.VITE_DESIGN_CATALOG === '1'
const DesignSystemPage = designCatalogEnabled
  ? lazyChunk(() => import('@/pages/DesignSystemPage').then(m => ({ default: m.DesignSystemPage })))
  : null

// The authenticated app (all stores, the sync engine and the shell) is a
// separate chunk: an unauthenticated cold boot never downloads or evaluates it.
const AuthenticatedApp = lazyChunk(() => import('./AuthenticatedApp'))

// Boot chunks for a returning/unlocked session: start the shell and the
// matched route download in parallel with AuthenticatedApp instead of
// waiting for it to mount (its own init effect runs ~470ms later). Direct
// dynamic imports share the Vite chunks AuthenticatedApp lazy-loads, and
// preloadRouteChunk is reached through the shared routes chunk for every
// path except the home route, which imports AccountsPage directly. Public
// (share/kronorium) boots never pull the authenticated shell.
function preloadBootChunks() {
  const path = window.location.pathname
  const isPublicRoute = path.startsWith('/kronorium') || /^\/replay\/share\//.test(path)
  if (!isPublicRoute) void import('@/components/app/AuthenticatedShell').catch(() => {})
  if (path === '/' || path === '/accounts') {
    void import('@/pages/AccountsPage').catch(() => {})
  } else {
    void import('@/routes').then((m) => m.preloadRouteChunk(path)).catch(() => {})
  }
}

// The login gate: only auth/UI initialization and the login screen live here.
function App() {
  const initializeAuth = useAuthStore((state) => state.initialize)
  const initializeUI = useUIStore((state) => state.initialize)
  const isLocked = useAuthStore((state) => state.isLocked)
  const encryptionKey = useAuthStore((state) => state.encryptionKey)
  const [baseReady, setBaseReady] = useState(false)
  const [storageUnavailable, setStorageUnavailable] = useState(false)
  const [initError, setInitError] = useState<string | null>(null)
  const persistedIdentity = useSyncAuth((state) => state.auth.isAuthenticated)

  useEffect(() => {
    const init = async () => {
      const storageProbe = (async () => {
        try {
          await new Promise<void>((resolve, reject) => {
            const req = indexedDB.open('__aio_probe__')
            req.onsuccess = () => { req.result.close(); indexedDB.deleteDatabase('__aio_probe__'); resolve() }
            req.onerror = () => reject(req.error)
            req.onblocked = () => reject(new Error('blocked'))
          })
        } catch {
          setStorageUnavailable(true)
        }
      })()

      try {
        initializeUI()
        // Start the returning-user chunk before the auth init resolves so the
        // download overlaps the salt/session/IndexedDB checks instead of
        // following them. First-time visitors only need the login screen.
        const returning = hasSessionKey()
        if (returning) {
          void AuthenticatedApp.preload()
          preloadBootChunks()
        } else void LoginPage.preload()
        await initializeAuth()
        if (!returning && !useAuthStore.getState().isLocked && useAuthStore.getState().encryptionKey) {
          void AuthenticatedApp.preload()
          preloadBootChunks()
        }
        await storageProbe
        setBaseReady(true)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown initialization error'
        if (import.meta.env.DEV) console.error('[Init] Fatal error:', error)
        setInitError(message)
      }
    }

    init()
  }, [initializeAuth, initializeUI])

  // A returning identity on a locked vault (passkey / remembered sign-in) will
  // load the engine on tap; warm it at idle so the unlock stays as immediate as
  // it was before the split. First-time visitors never pay these bytes.
  useEffect(() => {
    if (!baseReady || !persistedIdentity || (!isLocked && encryptionKey)) return
    let cancelled = false
    const warm = () => {
      if (cancelled) return
      void AuthenticatedApp.preload()
      preloadBootChunks()
    }
    const handle = 'requestIdleCallback' in window
      ? requestIdleCallback(warm, { timeout: 3000 })
      : setTimeout(warm, 1200)
    return () => {
      cancelled = true
      if ('cancelIdleCallback' in window) cancelIdleCallback(handle as number)
      else clearTimeout(handle as ReturnType<typeof setTimeout>)
    }
  }, [baseReady, persistedIdentity, isLocked, encryptionKey])

  // Auth bypass for Share Links - Must run before the boot gate.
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

  if (storageUnavailable) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-6">
        <div className="max-w-md text-center space-y-3">
          <p className="text-lg font-semibold text-foreground">Storage Unavailable</p>
          <p className="text-sm text-muted-foreground">
            AIOManager requires IndexedDB to store your encrypted account data.
            This is blocked in private/incognito mode in some browsers (e.g. Firefox).
            Try opening the app in a regular window, or use Chrome/Edge in private mode instead.
          </p>
        </div>
      </div>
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
            onClick={() => { setInitError(null); window.location.reload() }}
          >
            Retry
          </button>
        </div>
      </div>
    )
  }

  if (!baseReady) return <LoadingScreen />

  const isDesignCatalogRoute = designCatalogEnabled && window.location.pathname === '/design-system'
  if (isDesignCatalogRoute && DesignSystemPage) {
    return (
      <Suspense fallback={<LoadingScreen />}>
        <DesignSystemPage />
      </Suspense>
    )
  }

  const isKronoriumRoute = window.location.pathname.startsWith('/kronorium')
  if (isKronoriumRoute) {
    return (
      <Suspense fallback={<LoadingScreen />}>
        <KronoriumShell />
      </Suspense>
    )
  }

  // Admin routes authenticate themselves and keep their bypass even when the
  // vault is locked; every other locked/keyless boot stays on the login gate.
  const isAdminRoute = window.location.pathname === '/dashboard' || window.location.pathname.startsWith('/dashboard/')
  if ((isLocked || !encryptionKey) && !isAdminRoute) {
    return (
      <Suspense fallback={<LoadingScreen />}>
        <LoginPage />
      </Suspense>
    )
  }

  return (
    <Suspense fallback={<LoadingScreen />}>
      <AuthenticatedApp />
    </Suspense>
  )
}

export default App
