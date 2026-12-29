import { cn } from '@/lib/utils'
import { DEFAULT_TOAST_DURATION, dismissToast as dismiss, useToastList, type Toast } from '@/hooks/use-toast'
import { AlertCircle, AlertTriangle, CheckCircle, X } from 'lucide-react'
import { AnimatePresence, m } from 'framer-motion'
import { useEffect, useState } from 'react'

// Aim each tick at the countdown's next second boundary so drift never freezes the label.
function scheduleCountdownTicks(end: number, onTick: () => void): () => void {
  const msToNextBoundary = () => {
    const remaining = ((end - Date.now()) % 1000 + 1000) % 1000
    return (remaining || 1000) + 5
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = () => {
    onTick()
    timer = setTimeout(tick, msToNextBoundary())
  }
  timer = setTimeout(tick, msToNextBoundary())
  return () => { if (timer !== undefined) clearTimeout(timer) }
}

function ToastAction({ toast, onDone, below }: { toast: Toast; onDone: () => void; below?: boolean }) {
  const action = toast.action
  const duration = toast.duration ?? DEFAULT_TOAST_DURATION
  const finite = Number.isFinite(duration) && duration > 0
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!finite) return
    const update = () => { if (!document.hidden) setNow(Date.now()) }
    const cancelTicks = scheduleCountdownTicks(toast.createdAt + duration, update)
    const onVisible = () => { if (!document.hidden) update() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelTicks()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [finite, toast.createdAt, duration])

  if (!action) return null
  const seconds = finite ? Math.max(0, Math.ceil((toast.createdAt + duration - now) / 1000)) : null

  return (
    <button
      type="button"
      onClick={() => { action.onClick(); onDone() }}
      className={cn(
        'shrink-0 surface-pill rounded-lg px-2.5 py-1.5 text-xs font-bold tabular-nums text-foreground transition-colors hover:brightness-105',
        below && 'mt-2 w-fit'
      )}
    >
      {action.label}
      {seconds !== null && <span className="ml-1 font-medium text-muted-foreground">({seconds}s)</span>}
    </button>
  )
}

export function Toaster() {
  const toasts = useToastList()

  return (
    <div aria-live="polite" aria-atomic="true" className="pointer-events-none fixed inset-x-0 top-0 z-[100] flex flex-col items-center px-3 pt-[calc(env(safe-area-inset-top,0px)+12px)] sm:left-auto sm:right-4 sm:w-full sm:max-w-sm sm:items-stretch">
      {/* Bounded scroll column: at short landscape heights 6+ actionable toasts
          would otherwise overflow off-screen with Undo unreachable. The column
          takes pointer events only while toasts exist, and only inside its
          narrow max-w-sm width — clicks elsewhere still pass through. */}
      <div className={cn('flex w-full max-w-sm flex-col gap-2 sm:max-w-none', toasts.length > 0 && 'pointer-events-auto max-h-[calc(100dvh-1rem)] overflow-y-auto overscroll-contain')}>
      <AnimatePresence initial={false} mode="sync">
        {toasts.map((toast) => {
          const isDestructive = toast.variant === 'destructive'
          const isWarning = toast.variant === 'warning'
          const isAttention = toast.variant === 'attention'
          const Icon = toast.icon ?? (isDestructive ? AlertCircle : isWarning || isAttention ? AlertTriangle : CheckCircle)

          return (
            <m.div
              key={toast.id}
              data-theme-part="toast"
              data-variant={toast.variant ?? 'default'}
              layout
              initial={{ opacity: 0, y: -16, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -10, scale: 0.96 }}
              transition={{ duration: 0.24, ease: 'easeOut' }}
              className={cn(
                "surface-dialog pointer-events-auto relative w-full max-w-sm shrink-0 overflow-hidden rounded-[1.35rem] text-card-foreground",
                toast.className
              )}
            >
              <div className="flex items-center gap-3 px-4 py-3.5">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <Icon className={cn(
                    "h-5 w-5 shrink-0",
                    isDestructive ? "text-destructive" : isWarning || isAttention ? "text-warning" : "text-foreground/80"
                  )} />
                  <div className="flex-1 min-w-0">
                    {isWarning && (
                      <p className="mb-0.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-muted-foreground/75">
                        Time Sensitive
                      </p>
                    )}
                    <p className={cn(
                      "line-clamp-2 text-sm font-semibold leading-snug [overflow-wrap:anywhere]",
                      isDestructive && "text-destructive",
                      isAttention && "text-warning"
                    )}>
                      {toast.title}
                    </p>
                    {toast.description && (
                      <p className="mt-0.5 line-clamp-3 text-sm leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                        {toast.description}
                      </p>
                    )}
                    {toast.action && toast.actionBelow && <ToastAction toast={toast} below onDone={() => dismiss(toast.id)} />}
                  </div>
                </div>
                {toast.action && !toast.actionBelow && <ToastAction toast={toast} onDone={() => dismiss(toast.id)} />}
                <button
                  data-theme-part="button"
                  data-variant="ghost"
                  onClick={() => dismiss(toast.id)}
                  className="shrink-0 rounded-full p-1 text-muted-foreground/60 transition-colors hover:bg-muted/70 hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                  <span className="sr-only">Close</span>
                </button>
              </div>
              {toast.action && Number.isFinite(toast.duration ?? DEFAULT_TOAST_DURATION) && (
                <div aria-hidden="true" className="-mt-1.5 pb-3.5 pl-12 pr-4">
                  <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.07]">
                    <m.div
                      key={toast.createdAt}
                      className="h-full origin-left rounded-full bg-foreground/30"
                      initial={{ scaleX: 1 }}
                      animate={{ scaleX: 0 }}
                      transition={{ duration: (toast.duration ?? DEFAULT_TOAST_DURATION) / 1000, ease: 'linear' }}
                    />
                  </div>
                </div>
              )}
            </m.div>
          )
        })}
      </AnimatePresence>
      </div>
    </div>
  )
}
