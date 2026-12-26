import type { ComponentType } from 'react'
import { useSyncExternalStore } from 'react'

export const DEFAULT_TOAST_DURATION = 5000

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
  toasts = toasts.filter((t) => t.id !== id)
  notifyListeners()
}

// Standalone toast function that can be used outside of React components
export function toast({ id: givenId, title, description, variant = 'default', icon, className, action, actionBelow, actionHint, actionTarget, duration, href, accountId, history }: ToastInput) {
  // Errors dedupe by stable key: an identical active error replaces itself
  // (timer resets) instead of stacking a second copy.
  const descText = typeof description === 'string' ? description : ''
  const errorKey = variant === 'destructive' || variant === 'warning' || variant === 'attention'
    ? `toast-error:${title}:${descText}:${accountId ?? ''}`
    : null
  const id = givenId ?? errorKey ?? crypto.randomUUID()
  const newToast: Toast = { id, title, description, variant, icon, className, action, actionBelow, actionHint, actionTarget, duration, href, accountId, history, createdAt: Date.now() }

  const existingTimer = toastTimers.get(id)
  if (existingTimer) clearTimeout(existingTimer)
  toastTimers.delete(id)
  toasts = [...toasts.filter((t) => t.id !== id), newToast]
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
