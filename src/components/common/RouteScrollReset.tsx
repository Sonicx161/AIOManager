import { useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router-dom'
import { resetRouteScroll, shouldResetRouteScroll } from '@/lib/route-scroll'

// Resets before paint so a new route never shows the previous page's offset.
export function RouteScrollReset() {
  const location = useLocation()
  const navigationType = useNavigationType()
  const previousPathname = useRef(location.pathname)

  useLayoutEffect(() => {
    const previous = previousPathname.current
    previousPathname.current = location.pathname
    if (!shouldResetRouteScroll(previous, location.pathname, location.hash, navigationType)) return
    resetRouteScroll()
  }, [location.pathname, location.hash, navigationType])

  return null
}
