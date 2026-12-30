import * as React from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { X } from 'lucide-react'
import { getLastActivated, pickReturnFocus, trackActivations } from './dialog-focus'
import { acquireScrollLock, releaseScrollLock } from './dialog-scroll-lock'
import { drillBack, drillForward, drillPush, initDrillHistory } from '@/lib/drill-history'
import { dispatchAltNav, hostOwnsKeyEvent, type DialogNavEntry } from '@/lib/dialog-nav'
import { topmostOwner } from './dialog-layers'
import { useSheetDrag } from '@/hooks/use-sheet-drag'

if (typeof document !== 'undefined') trackActivations(document)

// Open layers in open order; only the last (topmost) may dismiss itself.
const openNavHosts: Array<{ rootRef: React.RefObject<HTMLElement | null>; onEscape?: () => void }> = []

// Lets sheet content (an embedded wizard) count as a layer above its parent dialog.
function useDialogEscapeLayer(active: boolean, onEscape?: () => void, rootRef?: React.RefObject<HTMLElement | null>) {
  const latest = React.useRef(onEscape)
  latest.current = onEscape
  const hostRef = React.useRef<{ rootRef: React.RefObject<HTMLElement | null>; onEscape?: () => void } | null>(null)
  React.useEffect(() => {
    if (!active) return
    const host: { rootRef: React.RefObject<HTMLElement | null>; onEscape?: () => void } = { rootRef: rootRef ?? { current: null }, onEscape: () => latest.current?.() }
    hostRef.current = host
    openNavHosts.push(host)
    return () => {
      hostRef.current = null
      const at = openNavHosts.indexOf(host)
      if (at >= 0) openNavHosts.splice(at, 1)
    }
  }, [active, rootRef])
  return React.useCallback(() => !!hostRef.current && topmostOwner(openNavHosts) === hostRef.current, [])
}

const topmostDialogHost = () => topmostOwner(openNavHosts)

const isBehindDialogs = (target: EventTarget | null) => {
  if (target === document.body) return true
  if (!(target instanceof Element)) return false
  return !!document.getElementById('root')?.contains(target) && !target.closest('[aria-live]')
}

function belongsToDialogLayer(container: HTMLElement, target: Node) {
  if (!(target instanceof Element) || container.contains(target)) return false
  if (target.closest('[data-sonner-toaster], [data-radix-toast-viewport], [data-radix-popper-content-wrapper], [data-radix-portal]')) return true
  const layerIds = new Set<string>()
  let node: Element | null = target
  while (node && node !== document.body) {
    if (node.id) layerIds.add(node.id)
    node = node.parentElement
  }
  if (layerIds.size === 0) return false
  return Array.from(container.querySelectorAll<HTMLElement>('[aria-controls], [aria-owns], [aria-describedby]'))
    .some(owner => ['aria-controls', 'aria-owns', 'aria-describedby'].some(attribute =>
      owner.getAttribute(attribute)?.split(/\s+/).some(id => layerIds.has(id)),
    ))
}

// Only a real dismissible popup owns Escape. A combobox (role=listbox) has no
// Escape handler of its own, so treating it as a layer would trap the key forever.
const DISMISSIBLE_LAYER = '[role="menu"], [role="dialog"], [role="alertdialog"], [role="tooltip"], [data-radix-popper-content-wrapper], [data-radix-menu-content]'

function isDismissibleNestedLayer(target: EventTarget | null, container: HTMLElement) {
  if (!(target instanceof Element)) return false
  const layer = target.matches(DISMISSIBLE_LAYER) ? target : target.closest(DISMISSIBLE_LAYER)
  if (!layer || layer === container || layer.contains(container)) return false
  return !layer.matches('[role="tabpanel"]')
}

function hasOpenDialogLayer(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>('[aria-controls][aria-expanded="true"]'))
    .some(owner => owner.getAttribute('aria-controls')?.split(/\s+/).some(id => {
      const controlled = document.getElementById(id)
      return !!controlled?.isConnected && isDismissibleNestedLayer(controlled, container)
    }))
}

const DialogContext = React.createContext<{ onOpenChange?: (open: boolean) => void; titleId?: string; backStack?: React.MutableRefObject<Array<() => void>>; navStack?: React.MutableRefObject<DialogNavEntry[]>; isTopmost?: () => boolean; markDragDismissed?: () => void }>({})

/**
 * While active (a sheet showing a sub-page), Escape calls onBack instead of closing the dialog.
 * Registrations stack, so the page opened last goes back first.
 */
function useDialogBack(active: boolean, onBack: () => void) {
  const { backStack } = React.useContext(DialogContext)
  const latest = React.useRef(onBack)
  latest.current = onBack
  React.useEffect(() => {
    if (!backStack || !active) return
    const entry = () => latest.current()
    backStack.current.push(entry)
    return () => { backStack.current = backStack.current.filter(e => e !== entry) }
  }, [backStack, active])
}

/** For components that render the Dialog themselves and so cannot call useDialogBack above it. */
function DialogBack({ active, onBack }: { active: boolean; onBack: () => void }) {
  useDialogBack(active, onBack)
  return null
}

/**
 * Back/forward history for drill-down sheets with simple page state (vault key
 * pages, connection panels): the same bounded model the Activity detail sheet
 * uses. Going back keeps the popped page on a forward stack; a new push clears
 * it. Both stacks cap at 12 entries, and every transition pulls focus back to
 * the sheet container so Escape and the tab trap keep working after a page
 * unmounts the focused control.
 */
function useDrillHistory<Page>(initial: Page | Page[], options?: { containerRef?: React.RefObject<HTMLElement | null> }) {
  const [state, setState] = React.useState(() => initDrillHistory(initial))
  const page = state.stack[state.stack.length - 1]
  const containerRef = options?.containerRef
  const focusContainer = React.useCallback(() => {
    if (containerRef) requestAnimationFrame(() => containerRef.current?.focus({ preventScroll: true }))
  }, [containerRef])
  const go = React.useCallback((next: Page) => {
    setState(s => drillPush(s, next))
    focusContainer()
  }, [focusContainer])
  const back = React.useCallback(() => {
    setState(s => drillBack(s))
    focusContainer()
  }, [focusContainer])
  const goForward = React.useCallback(() => {
    setState(s => drillForward(s))
    focusContainer()
  }, [focusContainer])
  const reset = React.useCallback((next: Page | Page[]) => {
    setState(initDrillHistory(next))
  }, [])
  return { page, canBack: state.stack.length > 1, canForward: state.forward.length > 0, go, back, goForward, reset }
}

/**
 * Alt+Left/Right history inside an open sheet: the keyboard half of the shared
 * drill model. Owners register into the dialog's single navStack (the mirror of
 * useDialogBack's backStack) and stay registered while either Back or Forward
 * is available, so a list holding just a Forward entry still gets Alt+Right.
 */
function useAltArrowHistory(active: boolean, canBack: boolean, canForward: boolean, onBack: () => void, onForward: () => void) {
  const { navStack } = React.useContext(DialogContext)
  const latest = React.useRef({ canBack, canForward, onBack, onForward })
  latest.current = { canBack, canForward, onBack, onForward }
  React.useEffect(() => {
    if (!navStack || !active) return
    const entry: DialogNavEntry = {
      canBack: () => latest.current.canBack,
      canForward: () => latest.current.canForward,
      back: () => latest.current.onBack(),
      forward: () => latest.current.onForward(),
    }
    navStack.current.push(entry)
    // Snapshot the array pushed to so cleanup unregisters from that same array
    // even if the context ref is swapped to a new one before unmount.
    const stack = navStack.current
    return () => {
      const at = stack.indexOf(entry)
      if (at >= 0) stack.splice(at, 1)
    }
  }, [navStack, active])
}

/** For components that render the Dialog themselves and so cannot call useAltArrowHistory above it. */
function DialogAltHistory({ active, canBack, canForward, onBack, onForward }: { active: boolean; canBack: boolean; canForward: boolean; onBack: () => void; onForward: () => void }) {
  useAltArrowHistory(active, canBack, canForward, onBack, onForward)
  return null
}

interface DialogProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  children: React.ReactNode
  describedBy?: string
}

const Dialog = ({ open, onOpenChange, children, describedBy }: DialogProps) => {
  const [mounted, setMounted] = React.useState(false)
  const [visible, setVisible] = React.useState(false)
  const titleId = React.useId()
  const dialogRef = React.useRef<HTMLDivElement>(null)
  const returnFocusRef = React.useRef<HTMLElement | null>(null)
  const backStack = React.useRef<Array<() => void>>([])
  const navStack = React.useRef<DialogNavEntry[]>([])
  const navHostRef = React.useRef<{ rootRef: React.RefObject<HTMLDivElement | null>; onEscape?: () => void } | null>(null)
  const dragDismissedRef = React.useRef(false)
  const markDragDismissed = React.useCallback(() => { dragDismissedRef.current = true }, [])

  // Alt+Left/Right goes to the deepest history owner of the topmost dialog holding the target.
  React.useEffect(() => {
    if (!open) return
    navStack.current.length = 0
    const host = { rootRef: dialogRef }
    navHostRef.current = host
    openNavHosts.push(host)
    let lastInside: HTMLElement | null = null
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target
      if (target instanceof HTMLElement && dialogRef.current?.contains(target)) {
        lastInside = target
        return
      }
      if (topmostDialogHost() !== host || !isBehindDialogs(target)) return
      if (target instanceof Node && dialogRef.current && belongsToDialogLayer(dialogRef.current, target)) return
      const back = lastInside?.isConnected ? lastInside : dialogRef.current
      back?.focus({ preventScroll: true })
    }
    const onEscapeBehind = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || topmostDialogHost() !== host || !isBehindDialogs(e.target)) return
      const container = dialogRef.current
      if (container && isDismissibleNestedLayer(e.target, container) && hasOpenDialogLayer(container)) return
      e.preventDefault()
      e.stopPropagation()
      escapeRef.current()
    }
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('keydown', onEscapeBehind)
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      if (e.defaultPrevented) return
      const target = e.target
      const pageLevel = target === document.body || target === document.documentElement || target === document
      if (!hostOwnsKeyEvent(host, openNavHosts, target instanceof Node ? target : null, pageLevel)) return
      e.preventDefault()
      e.stopPropagation()
      dispatchAltNav(navStack.current, e.key)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('keydown', onEscapeBehind)
      navHostRef.current = null
      const at = openNavHosts.indexOf(host)
      if (at >= 0) openNavHosts.splice(at, 1)
    }
  }, [open])

  const isTopmost = React.useCallback(() => {
    const host = navHostRef.current
    return openNavHosts.length > 0 && openNavHosts[openNavHosts.length - 1] === host
  }, [])

  React.useEffect(() => {
    if (open) {
      dragDismissedRef.current = false
      // Capture before the content mounts: an autoFocus child would otherwise be taken as the trigger.
      returnFocusRef.current = pickReturnFocus(
        [document.activeElement as HTMLElement | null, getLastActivated()],
        el => el !== document.body && !dialogRef.current?.contains(el),
      )
      setMounted(true)
      let innerFrame = 0
      const outerFrame = requestAnimationFrame(() => {
        innerFrame = requestAnimationFrame(() => setVisible(true))
      })
      acquireScrollLock({ innerWidth: window.innerWidth, documentElement: document.documentElement, body: document.body })
      return () => {
        cancelAnimationFrame(outerFrame)
        if (innerFrame) cancelAnimationFrame(innerFrame)
        releaseScrollLock({ innerWidth: window.innerWidth, documentElement: document.documentElement })
      }
    } else {
      setVisible(false)
      if (dragDismissedRef.current) {
        // Swipe-dismiss already parked the sheet offscreen: unmount now (0ms,
        // zero flash, zero dead-touch window) instead of waiting out a transition.
        dragDismissedRef.current = false
        setMounted(false)
        return
      }
      const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300
      const timer = setTimeout(() => setMounted(false), delay)
      return () => clearTimeout(timer)
    }
  }, [open])

  React.useEffect(() => {
    if (!open || !mounted) return
    const container = dialogRef.current
    if (!container) return
    const frame = requestAnimationFrame(() => {
      const preferredFocus = container.querySelector<HTMLElement>('[data-autofocus="true"], [autofocus]')
      if (preferredFocus) {
        preferredFocus.focus({ preventScroll: true })
        return
      }
      const active = document.activeElement
      if (active && active !== container && container.contains(active)) return
      container.focus({ preventScroll: true })
    })
    return () => {
      // Cancel before restoring focus: a rapid close must not let the pending
      // autofocus frame steal focus back into the exiting dialog.
      cancelAnimationFrame(frame)
      const target = returnFocusRef.current
      if (target?.isConnected) target.focus()
    }
  }, [open, mounted])

  const escapeRef = React.useRef<() => void>(() => {})
  escapeRef.current = () => {
    // A layer above owns the dismissal; an embedded layer with onEscape receives it.
    if (!isTopmost()) {
      const top = openNavHosts[openNavHosts.length - 1]
      if (top && top !== navHostRef.current) {
        top.onEscape?.()
        requestAnimationFrame(() => navHostRef.current?.rootRef.current?.focus())
      }
      return
    }
    const back = backStack.current[backStack.current.length - 1]
    if (back) {
      back()
      return
    }
    onOpenChange?.(false)
  }

  const handleKeyDown = React.useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // An inner layer (tooltip, menu) that consumed Escape must not also dismiss this dialog.
      if (e.defaultPrevented) return
      const container = dialogRef.current
      if (container && isDismissibleNestedLayer(e.target, container) && hasOpenDialogLayer(container)) return
      e.stopPropagation()
      escapeRef.current()
      return
    }
    e.stopPropagation()
  }, [])

  // Capture phase, so a control that stops key propagation cannot let Tab leave the modal.
  const handleTabCapture = React.useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Tab') {
      const container = dialogRef.current
      // React routes a nested (portaled) dialog's keys through this handler too; that dialog traps its own.
      if (!container || !container.contains(e.target as Node)) return
      const focusable = Array.from(container.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter(el => el.offsetParent !== null || el === document.activeElement)
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      // Focus parked on a non-tabbable element (a sheet after a page change) would otherwise Tab out of the modal.
      if (!focusable.includes(document.activeElement as HTMLElement)) {
        e.preventDefault()
        const focusTarget = e.shiftKey ? last : first
        focusTarget.focus()
        return
      }
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault()
          last.focus()
        }
      } else {
        if (document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
  }, [])

  if (!mounted) return null

  return createPortal(
    <DialogContext.Provider value={{ onOpenChange, titleId, backStack, navStack, isTopmost, markDragDismissed }}>
      <div 
        ref={dialogRef}
        data-dialog-root=""
        className="fixed inset-0 z-50 overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        onKeyDownCapture={handleTabCapture}
      >
        <div
          data-sheet-overlay=""
          data-theme-part="dialog-overlay"
          data-theme-overlay=""
          className={cn(
            'fixed inset-0 touch-none bg-black/50 motion-reduce:transition-none',
            '[transition:opacity_240ms_cubic-bezier(0.22,1,0.36,1)]',
            visible ? 'opacity-100' : 'opacity-0',
            !visible && 'pointer-events-none'
          )}
          onClick={(e) => {
            e.stopPropagation()
            // A layer opened above this dialog owns the dismissal.
            if (!isTopmost()) return
            onOpenChange?.(false)
          }}
        />
        {React.Children.map(children, child => {
          if (React.isValidElement(child)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return React.cloneElement(child as React.ReactElement<any>, { 'data-state': visible ? 'open' : 'closed' })
          }
          return child
        })}
      </div>
    </DialogContext.Provider>,
    document.body
  )
}

const DialogContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement> & { 'data-state'?: string; hideClose?: boolean; dragDismiss?: boolean; dragZone?: 'header' | 'all' }>(
  ({ className, children, hideClose = false, dragDismiss = true, dragZone = 'header', onClickCapture: callerOnClickCapture, ...props }, ref) => {
    const { onOpenChange, titleId, isTopmost, markDragDismissed } = React.useContext(DialogContext)
    const state = props['data-state'] || 'open'
    const sheetRef = React.useRef<HTMLDivElement>(null)
    // Native-feel swipe-to-dismiss (mobile bottom sheet only): native non-passive
    // touch listeners, synchronous direct-DOM writes, zero re-renders per drag frame.
    const { onClickCapture: sheetOnClickCapture } = useSheetDrag(sheetRef, {
        enabled: dragDismiss,
        dragZone,
        onDismiss: () => { markDragDismissed?.(); onOpenChange?.(false) },
        isTopmost: isTopmost ?? undefined,
    })
    const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
        sheetOnClickCapture(e)
        if (!e.defaultPrevented) callerOnClickCapture?.(e)
    }

    return (
      <div
        {...props}
        data-theme-part="dialog"
        data-theme-overlay=""
        ref={node => {
            sheetRef.current = node
            if (typeof ref === 'function') ref(node)
            else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node
        }}
        aria-labelledby={titleId}
        onClickCapture={handleClickCapture}
        className={cn(
          'fixed z-50 grid w-full gap-4 overflow-y-auto overflow-x-hidden overscroll-contain [&>*]:min-w-0',
          // Mobile: bottom sheet anchored to the bottom of the viewport. Opens/closes
          // on the crisp native iOS curve (no overshoot gap at the bottom edge); the
          // state flip drives the transform. dvh (with a vh
          // fallback) sizes correctly against the mobile browser chrome, and the
          // safe-area inset keeps content clear of the home indicator.
          'left-0 right-0 bottom-0 top-auto max-h-[92vh] supports-[height:1dvh]:max-h-[92dvh] p-4 max-sm:pb-[calc(1rem+env(safe-area-inset-bottom))]',
          'surface-dialog rounded-t-3xl rounded-b-none',
          'max-sm:shadow-[0_-8px_32px_hsl(0_0%_0%/0.24)]!',
          'max-sm:transition-transform max-sm:duration-[300ms] max-sm:ease-[cubic-bezier(0.32,0.72,0,1)] max-sm:will-change-transform',
          // Reduced motion removes every transition at both breakpoints; the
          // important marker wins over the responsive transition utilities below.
          'motion-reduce:animate-none motion-reduce:!transition-none',
          // sm and up: centered modal, Cider's entrance curve with a small scale
          'sm:left-[50%] sm:right-auto sm:top-[50%] sm:bottom-auto sm:translate-x-[-50%] sm:translate-y-[-50%]',
          'sm:max-w-lg sm:max-h-[95vh] supports-[height:1dvh]:sm:max-h-[95dvh] sm:rounded-2xl',
          'sm:p-6',
          'sm:transition-[transform,opacity] sm:duration-[320ms] sm:ease-[cubic-bezier(0.22,1,0.36,1)]',
          state === 'open'
            ? 'max-sm:translate-y-0 sm:opacity-100 sm:scale-100'
            : 'max-sm:translate-y-full sm:opacity-0 sm:scale-[.96]',
          className
        )}
      >
        {/* Grabber hit area (h-5 touch-none) with negative margins cancelling
            its extra height, so the sheet keeps the old mb-1/h-1 footprint —
            ActivityDetailModal's !gap-0 !p-0 hero banner is not pushed down. */}
        {dragDismiss && (
          <div data-sheet-grabber="" aria-hidden="true" className="mx-auto -mb-1 -mt-2 flex h-5 w-24 shrink-0 touch-none items-center justify-center sm:hidden">
            <span className="h-1 w-10 rounded-full bg-muted-foreground/35" />
          </div>
        )}
        {children}
        {!hideClose && (
          <button
            data-theme-part="button"
            data-variant="ghost"
            type="button"
            onClick={() => {
              // A layer opened above this dialog owns the dismissal.
              if (isTopmost && !isTopmost()) return
              onOpenChange?.(false)
            }}
            aria-label="Close dialog"
            className="surface-raised absolute right-2 top-2 flex h-11 w-11 items-center justify-center rounded-full text-foreground/70 transition-[filter,background-color,color] hover:brightness-110 hover:text-foreground sm:right-3 sm:top-3 sm:h-8 sm:w-8"
          >
            <X className="h-3.5 w-3.5" />
            <span className="sr-only">Close</span>
          </button>
        )}
      </div>
    )
  }
)
DialogContent.displayName = 'DialogContent'

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div data-sheet-drag-zone="" className={cn('flex flex-col space-y-2 text-center sm:text-left min-w-0 pr-10', className)} {...props} />
)
DialogHeader.displayName = 'DialogHeader'

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    // Wrap an overfull footer; otherwise the primary button is the only one that shrinks and its label gets clipped.
    className={cn('flex flex-col-reverse flex-wrap gap-3 pt-2 sm:flex-row sm:items-center sm:justify-end min-w-0 [&_button]:h-11 [&_button]:w-full [&_button]:rounded-full [&_button]:px-5 sm:[&_button]:w-auto', className)}
    {...props}
  />
)
DialogFooter.displayName = 'DialogFooter'

const DialogTitle = React.forwardRef<HTMLHeadingElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => {
    const { titleId } = React.useContext(DialogContext)
    return (<h2
      ref={ref}
      id={titleId}
      className={cn('text-lg font-bold leading-tight tracking-tight min-w-0', className)}
      {...props}
    />)
  }
)
DialogTitle.displayName = 'DialogTitle'

const DialogDescription = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (<div ref={ref} className={cn('text-sm text-muted-foreground', className)} {...props} />)
)
DialogDescription.displayName = 'DialogDescription'

export { Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription, DialogBack, DialogAltHistory, useDialogBack, useDialogEscapeLayer, useDrillHistory, useAltArrowHistory }
