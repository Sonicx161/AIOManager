import type { ComponentType } from 'react'
import { useSyncExternalStore } from 'react'

export const DEFAULT_TOAST_DURATION = 5000

/** Active-list bound: identical spam and distinct floods alike stay capped. */
export const MAX_ACTIVE_TOASTS = 5

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface Toast {
  id: string
  title: string
  description?: React.ReactNode
  variant?: 'default' | 'destructive' | 'warning' | 'attention'
  icon?: ComponentType<{ className?: string }>
  className?: string
  action?: ToastAction
  actionBelow?: boolean
  /** 'signin' marks this toast as a sign-in fix so the notification inbox can offer that action after the toast is gone. */
  actionHint?: 'signin'
  /** The connection a sign-in fix notice points at. */
  actionTarget?: { connectionId: string; platform: string }
  duration?: number
  href?: string
  accountId?: string
  history?: boolean
  createdAt: number
}

type ToastInput = Omit<Toast, 'id' | 'createdAt'> & { id?: string }

const toastListeners = new Set<() => void>()
let toastSinks: ((toast: Toast) => void)[] = []
let toasts: Toast[] = []

const notifyListeners = () => {
  toastListeners.forEach((listener) => listener())
}

function subscribeToToastList(listener: () => void) {
  toastListeners.add(listener)
  return () => {
    toastListeners.delete(listener)
  }
}

const getToasts = () => toasts

const toastTimers = new Map<string, ReturnType<typeof setTimeout>>()

// Toasts addressed by an explicit caller id (progress/running toasts) are
// evicted last when the cap bites; everything else goes oldest-first.
const explicitToastIds = new Set<string>()

export function subscribeToToasts(sink: (toast: Toast) => void) {
  toastSinks.push(sink)
  return () => {
    toastSinks = toastSinks.filter((s) => s !== sink)
  }
}

function removeToast(id: string) {
  const timer = toastTimers.get(id)
  if (timer) clearTimeout(timer)
  toastTimers.delete(id)
  explicitToastIds.delete(id)
  toasts = toasts.filter((t) => t.id !== id)
  notifyListeners()
}

// Standalone toast function that can be used outside of React components
export function toast({ id: givenId, title, description, variant = 'default', icon, className, action, actionBelow, actionHint, actionTarget, duration, href, accountId, history }: ToastInput) {
  // Identical toasts dedupe by stable key: an identical active toast
  // replaces itself (timer resets) instead of stacking a second copy.
  // Errors keep their historical key; default-variant toasts dedupe when
  // the description is text-comparable (string/undefined). A ReactNode
  // description cannot be key-compared, so those stay unique (the cap
  // below still bounds them).
  const descText = typeof description === 'string' ? description : ''
  const isErrorVariant = variant === 'destructive' || variant === 'warning' || variant === 'attention'
  // Actionable toasts (e.g. Undo for hiding a Vault key) are excluded from
  // automatic text deduplication: two identical-looking toasts may carry
  // different Undo callbacks, and deduping would silently replace the first.
  // An explicit caller id still upserts by id (below); non-action toasts keep
  // exact text deduplication.
  const dedupeKey = action
    ? null
    : isErrorVariant
      ? `toast-error:${title}:${descText}:${accountId ?? ''}`
      : description === undefined || typeof description === 'string'
        ? `toast-default:${title}:${descText}:${accountId ?? ''}`
        : null
  const id = givenId ?? dedupeKey ?? crypto.randomUUID()
  if (givenId) explicitToastIds.add(id)
  const newToast: Toast = { id, title, description, variant, icon, className, action, actionBelow, actionHint, actionTarget, duration, href, accountId, history, createdAt: Date.now() }

  const existingTimer = toastTimers.get(id)
  if (existingTimer) clearTimeout(existingTimer)
  toastTimers.delete(id)
  toasts = [...toasts.filter((t) => t.id !== id), newToast]
  // Bound the stack: evict oldest-first (explicit-id toasts last, the
  // just-added toast never), clearing each evicted toast's timer so no
  // orphan timers outlive the active list. Interactive toasts (an `action`
  // button such as Undo for a destructive change) are NEVER evicted while
  // pending: evicting one would silently drop its cancellation affordance
  // while its destructive timer still runs. If every candidate carries an
  // action, keep them all and let the stack exceed the cap.
  while (toasts.length > MAX_ACTIVE_TOASTS) {
    const candidates = toasts.filter((t) => t.id !== id)
    const evict = candidates.find((t) => !t.action && !explicitToastIds.has(t.id))
      ?? candidates.find((t) => !t.action)
    if (!evict) break
    const evictTimer = toastTimers.get(evict.id)
    if (evictTimer) clearTimeout(evictTimer)
    toastTimers.delete(evict.id)
    explicitToastIds.delete(evict.id)
    toasts = toasts.filter((t) => t.id !== evict.id)
  }
  notifyListeners()
  toastSinks.forEach((sink) => {
    try {
      sink(newToast)
    } catch {
      // a recorder failure must never block the toast
    }
  })

  const ms = duration ?? DEFAULT_TOAST_DURATION
  if (Number.isFinite(ms) && ms > 0) {
    toastTimers.set(id, setTimeout(() => removeToast(id), ms))
  }

  return id
}

export function dismissToast(toastId: string) {
  removeToast(toastId)
}

const toastApi = { toast, dismiss: dismissToast }

export function useToast() {
  return toastApi
}

export function useToastList() {
  return useSyncExternalStore(subscribeToToastList, getToasts, getToasts)
}
