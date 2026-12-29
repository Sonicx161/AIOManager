import { useSyncExternalStore } from 'react'
import { PHONE_QUERY } from '@/lib/menu-presentation'

function phoneMedia(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
  return window.matchMedia(PHONE_QUERY)
}

const subscribe = (notify: () => void) => {
  const query = phoneMedia()
  if (!query) return () => {}
  // Legacy MediaQueryList (Safari < 14 / old WKWebView) only exposes
  // addListener/removeListener; subscribing must never throw there.
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', notify)
    return () => query.removeEventListener?.('change', notify)
  }
  if (typeof query.addListener === 'function') {
    query.addListener(notify)
    return () => query.removeListener?.(notify)
  }
  return () => {}
}
const getSnapshot = () => phoneMedia()?.matches ?? false
const getServerSnapshot = () => false

export function usePhoneViewport(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
