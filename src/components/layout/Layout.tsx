import { ReactNode, useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import { Footer } from './Footer'
import { Header, MobileBottomNav } from './Header'
import { SyncIdReminder } from './SyncIdReminder'
import { ReauthBanner } from './ReauthBanner'
import { useAddonStore } from '@/store/addonStore'
import { LazyCommandPalette } from '@/components/LazyCommandPalette'
import { useMeasuredHeightVar } from '@/lib/use-measured-height'
import { attachMobileViewportReset } from '@/lib/mobile-viewport-reset'

interface LayoutProps {
  children: ReactNode
}

export function Layout({ children }: LayoutProps) {
  const checkAllHealth = useAddonStore(s => s.checkAllHealth)
  const location = useLocation()
  // Phone overlays anchor above the real bottom nav instead of a guessed height.
  useMeasuredHeightVar('[data-theme-part="mobile-nav"]', '--mobile-nav-height')

  const isReplay = location.pathname.includes('/replay')
  const isKronorium = location.pathname.startsWith('/kronorium')

  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkAllHealth()
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [checkAllHealth])

  // Mobile shell viewport lock (scoped): while the standard app shell renders,
  // index.css pins html/body and kills touch drag on the header/nav bars so
  // iOS Safari can never rubber-band the whole viewport. Standalone pages
  // (replay/kronorium, and anything without this shell) keep plain scrolling.
  useEffect(() => {
    if (isReplay || isKronorium) return
    document.documentElement.dataset.mobileShell = 'true'
    // iOS standalone PWA: WebKit recalculates 100dvh ~34px short (without the
    // safe-area inset) after a keyboard open/close; index.css switches the
    // shell to 100lvh/100vh there, where they always equal the full display.
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      Boolean((window.navigator as { standalone?: boolean }).standalone)
    if (standalone) document.documentElement.dataset.standalonePwa = 'true'
    // iOS WebKit leaves window.scrollY > 0 after a keyboard dismiss on this
    // overflow:hidden shell; pull the outer window back to 0 once no text
    // input is focused (#main-content scrolling is never touched).
    const detachViewportReset = attachMobileViewportReset()
    return () => {
      detachViewportReset()
      delete document.documentElement.dataset.mobileShell
      delete document.documentElement.dataset.standalonePwa
    }
  }, [isReplay, isKronorium])

  if (isReplay) {
    // Replay (Apple Music Replay-style year-in-review) is intentionally always dark.
    // Don't swap bg-[#08080f] for bg-background - the override is by design.
    return (
      <div className="min-h-screen bg-[#08080f] flex flex-col overflow-hidden">
        <main id="main-content" className="flex-1 overflow-hidden">{children}</main>
        <LazyCommandPalette />
      </div>
    )
  }

  if (isKronorium) {
    return <>{children}</>
  }

  return (
    <div data-theme-part="app-shell" className="h-[100dvh] bg-background flex flex-col overflow-hidden overscroll-none md:h-auto md:min-h-[100dvh] md:overflow-visible pt-[env(safe-area-inset-top,0px)]">
      <svg width="0" height="0" className="absolute">
        <defs>
          <filter id="squircle">
            <feGaussianBlur in="SourceGraphic" stdDeviation="6" result="blur" />
            <feColorMatrix in="blur" mode="matrix"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 19 -9"
              result="squircle" />
            <feComposite in="SourceGraphic" in2="squircle" operator="atop" />
          </filter>
        </defs>
      </svg>
      <SyncIdReminder />
      <ReauthBanner />
      <Header />
      <main id="main-content" className="relative z-10 max-w-[1800px] mx-auto w-full px-4 py-6 md:py-10 flex-1 overflow-y-auto overscroll-y-contain md:overflow-visible md:min-h-[calc(100dvh-10rem)]">{children}</main>
      <MobileBottomNav />
      <Footer className="hidden md:block" />
      <LazyCommandPalette />
    </div>
  )
}

