import { Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Bell, X } from 'lucide-react'
import { useInboxStore } from '@/store/notificationInbox'
import { unreadCount } from '@/lib/notification-history'
import { getActiveWorkspaceId, subscribeWorkspaceChanges } from '@/lib/workspace-persistence'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { lazyChunk } from '@/lib/lazy-chunk'

// The list body (rows, avatars, sign-in actions) is only needed once the
// inbox is opened; the bell and its unread badge stay in the shell chunk.
const InboxPanel = lazyChunk(() => import('./NotificationInboxPanel').then(m => ({ default: m.InboxPanel })))

function BottomSheet({ open, onClose, label, children }: { open: boolean; onClose: () => void; label: string; children: React.ReactNode }) {
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose() }}>
      <DialogContent
        aria-label={label}
        hideClose
        className="flex flex-col gap-0 overflow-hidden p-0 pb-[env(safe-area-inset-bottom,0px)] max-h-[85vh]"
      >
        <div className="flex shrink-0 items-center justify-end px-2 pt-1">
          <Button variant="ghost" onClick={onClose} className="h-11 w-11 p-1 text-muted-foreground/60 hover:text-foreground" aria-label="Close notifications">
            <X className="h-4 w-4" />
          </Button>
        </div>
        {children}
      </DialogContent>
    </Dialog>
  )
}

const DESKTOP_QUERY = '(min-width: 768px)'
const subscribeDesktop = (notify: () => void) => {
  const query = window.matchMedia(DESKTOP_QUERY)
  query.addEventListener('change', notify)
  return () => query.removeEventListener('change', notify)
}
const isDesktopNow = () => window.matchMedia(DESKTOP_QUERY).matches

export function InboxBell({ placement }: { placement: 'desktop' | 'mobile' }) {
  const entries = useInboxStore(s => s.entries)
  const [open, setOpen] = useState(false)
  // Latch: load the panel on first open and keep it mounted for close animations.
  const [panelSeen, setPanelSeen] = useState(false)
  useEffect(() => { if (open) setPanelSeen(true) }, [open])
  const desktop = useSyncExternalStore(subscribeDesktop, isDesktopNow, () => true)

  useEffect(() => {
    const load = () => useInboxStore.getState().load(getActiveWorkspaceId() || 'local')
    load()
    return subscribeWorkspaceChanges(load)
  }, [])

  const setOpenAndSee = useCallback((next: boolean) => {
    setOpen(next)
    if (!next) useInboxStore.getState().markSeen()
  }, [])
  const close = useCallback(() => setOpenAndSee(false), [setOpenAndSee])

  const unread = useMemo(() => unreadCount(entries), [entries])
  const badge = unread > 0 && (
    <span
      aria-hidden="true"
      className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold leading-none tabular-nums text-primary-foreground"
    >
      {unread > 9 ? '9+' : unread}
    </span>
  )

  if ((placement === 'desktop') !== desktop) return null

  if (placement === 'mobile') {
    return (
      <>
        <button type="button" aria-label="Notifications" onClick={() => setOpenAndSee(true)} className="relative flex min-h-10 shrink-0 items-center px-2.5">
          <span className="relative">
            <Bell className="h-3.5 w-3.5" />
            {badge}
          </span>
          {unread > 0 && <span className="sr-only">{unread} unread</span>}
        </button>
        <BottomSheet open={open} onClose={close} label="Notification inbox">
          {panelSeen && <Suspense fallback={null}><InboxPanel onClose={close} listClassName="min-h-0 flex-1" /></Suspense>}
        </BottomSheet>
      </>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpenAndSee}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-theme-part="button"
          data-theme-segment="inbox"
          data-variant="ghost"
          aria-label="Notifications"
          className="relative flex h-full items-center rounded-r-lg border-l border-border/30 px-2.5 transition-colors hover:bg-muted/20"
        >
          <span className="relative">
            <Bell className="h-3 w-3 text-muted-foreground" />
            {badge}
          </span>
          {unread > 0 && <span className="sr-only">{unread} unread</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="flex w-[min(400px,92vw)] flex-col overflow-hidden rounded-2xl border-border/40 p-0 shadow-2xl">
        {panelSeen && <Suspense fallback={null}><InboxPanel onClose={close} listClassName="max-h-[420px]" /></Suspense>}
      </PopoverContent>
    </Popover>
  )
}
