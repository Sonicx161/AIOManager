import * as React from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { useSheetDrag } from '@/hooks/use-sheet-drag'
import { useDialogEscapeLayer } from '@/components/ui/dialog'

export interface MobileSheetProps {
  open: boolean
  onClose: () => void
  onExited?: () => void
  /** Sheet (and, unless overridden, backdrop) stacking class. */
  zIndexClass?: string
  overlayZIndexClass?: string
  /**
   * When set, the sheet is clipped above this bottom offset (e.g. the tab-bar
   * height) inside a fixed `inset-x-0 top-0 overflow-hidden` box.
   */
  bottomOffset?: string
  sheetClassName?: string
  sheetStyle?: React.CSSProperties
  sheetRef?: React.Ref<HTMLDivElement>
  role?: string
  ariaModal?: boolean
  ariaLabel?: string
  ariaLabelledBy?: string
  id?: string
  tabIndex?: number
  dataThemePart?: string
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
  /** Register with the dialog escape layer stack so a parent Dialog knows this sheet is topmost. */
  registerEscapeLayer?: boolean
  /** Unified grabber pill; set false for sheets that render their own drag handle. */
  showGrabber?: boolean
  children: React.ReactNode
}

/**
 * The one pure-CSS GPU bottom-sheet engine (zero Framer Motion) shared by the
 * dropdown menu sheet, the Universal Play sheet and the Header "More" sheet —
 * identical lifecycle, iOS curve, grabber and zero-flash swipe-dismiss to
 * Dialog's mobile presentation.
 *
 * The outer component owns mount/visible lifecycle only; the inner content
 * component is rendered ONLY while mounted and calls `useSheetDrag` with
 * `enabled: true` for its whole lifetime. `enabled` therefore never flips
 * true->false on the close commit (the flash root cause in the ad-hoc
 * sheets), and a drag-dismiss unmounts at 0ms with the sheet still parked
 * offscreen by the drag hook's dismissed guard.
 */
export function MobileSheet({
  open,
  onClose,
  onExited,
  zIndexClass = 'z-[70]',
  overlayZIndexClass,
  bottomOffset,
  sheetClassName,
  sheetStyle,
  sheetRef,
  role = 'dialog',
  ariaModal,
  ariaLabel,
  ariaLabelledBy,
  id,
  tabIndex,
  dataThemePart,
  onKeyDown,
  registerEscapeLayer = false,
  showGrabber = true,
  children,
}: MobileSheetProps) {
  const [mounted, setMounted] = React.useState(false)
  const [visible, setVisible] = React.useState(false)
  const dragDismissedRef = React.useRef(false)
  const innerSheetRef = React.useRef<HTMLDivElement>(null)
  const overlayRef = React.useRef<HTMLDivElement>(null)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const onExitedRef = React.useRef(onExited)
  onExitedRef.current = onExited

  React.useEffect(() => {
    if (open) {
      dragDismissedRef.current = false
      setMounted(true)
      let innerFrame = 0
      const outerFrame = requestAnimationFrame(() => {
        innerFrame = requestAnimationFrame(() => setVisible(true))
      })
      return () => {
        cancelAnimationFrame(outerFrame)
        if (innerFrame) cancelAnimationFrame(innerFrame)
      }
    }
    setVisible(false)
    if (dragDismissedRef.current) {
      // Swipe-dismiss already parked the sheet offscreen: unmount now (0ms,
      // zero flash, zero double-slide) instead of waiting out a transition.
      dragDismissedRef.current = false
      setMounted(false)
      onExitedRef.current?.()
      return
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const timer = setTimeout(() => {
      setMounted(false)
      onExitedRef.current?.()
    }, reduced ? 0 : 280)
    return () => clearTimeout(timer)
  }, [open])

  if (!mounted) return null

  return (
    <MobileSheetContent
      open={open}
      visible={visible}
      innerSheetRef={innerSheetRef}
      overlayRef={overlayRef}
      dragDismissedRef={dragDismissedRef}
      onClose={onClose}
      onCloseRef={onCloseRef}
      zIndexClass={zIndexClass}
      overlayZIndexClass={overlayZIndexClass}
      bottomOffset={bottomOffset}
      sheetClassName={sheetClassName}
      sheetStyle={sheetStyle}
      sheetRef={sheetRef}
      role={role}
      ariaModal={ariaModal}
      ariaLabel={ariaLabel}
      ariaLabelledBy={ariaLabelledBy}
      id={id}
      tabIndex={tabIndex}
      dataThemePart={dataThemePart}
      onKeyDown={onKeyDown}
      registerEscapeLayer={registerEscapeLayer}
      showGrabber={showGrabber}
    >
      {children}
    </MobileSheetContent>
  )
}

interface MobileSheetContentProps extends Omit<MobileSheetProps, 'onExited'> {
  visible: boolean
  innerSheetRef: React.RefObject<HTMLDivElement | null>
  overlayRef: React.RefObject<HTMLDivElement | null>
  dragDismissedRef: React.MutableRefObject<boolean>
  onCloseRef: React.RefObject<() => void>
}

function MobileSheetContent({
  open,
  visible,
  innerSheetRef,
  overlayRef,
  dragDismissedRef,
  onClose,
  onCloseRef,
  zIndexClass = 'z-[70]',
  overlayZIndexClass,
  bottomOffset,
  sheetClassName,
  sheetStyle,
  sheetRef,
  role = 'dialog',
  ariaModal,
  ariaLabel,
  ariaLabelledBy,
  id,
  tabIndex,
  dataThemePart,
  onKeyDown,
  registerEscapeLayer = false,
  showGrabber = true,
  children,
}: MobileSheetContentProps) {
  // Enabled for the content's whole mounted lifetime (open and exit alike),
  // so the drag hook's cleanup can never clear the parked offscreen styles on
  // the open=false commit. viewportQuery: null — callers only render this
  // sheet at mobile widths, so drag works wherever the sheet is shown.
  const { onClickCapture: sheetOnClickCapture } = useSheetDrag(innerSheetRef, {
    enabled: true,
    // Compact non-form, non-DnD sheets: full-sheet drag stays collision-free
    // because every touch-none / inline touchAction:none widget is excluded.
    dragZone: 'all',
    viewportQuery: null,
    overlayRef,
    onDismiss: () => {
      dragDismissedRef.current = true
      onCloseRef.current?.()
    },
  })

  useDialogEscapeLayer(registerEscapeLayer && open, onClose, innerSheetRef)

  // Tab containment for modal sheets (mirrors Dialog's handleTabCapture):
  // capture phase so a control stopping propagation cannot let Tab escape
  // into the obscured background. Targets outside this sheet (a nested
  // portaled dialog) are ignored — that layer traps its own Tab. Callers
  // with their own onKeyDown Tab handling (Header More) re-derive the same
  // wrap from the already-moved focus, so the two never fight.
  const handleTabCapture = React.useCallback((e: React.KeyboardEvent) => {
    if (!ariaModal || !open || e.key !== 'Tab') return
    const container = innerSheetRef.current
    if (!container || !container.contains(e.target as Node)) return
    const focusable = Array.from(container.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter(el => el.offsetParent !== null || el === document.activeElement)
    if (focusable.length === 0) {
      e.preventDefault()
      container.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (!focusable.includes(document.activeElement as HTMLElement)) {
      e.preventDefault()
      ;(e.shiftKey ? last : first).focus()
      return
    }
    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault()
        last.focus()
      }
    } else if (document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }, [ariaModal, open, innerSheetRef])

  const setSheetNode = React.useCallback((node: HTMLDivElement | null) => {
    innerSheetRef.current = node
    if (typeof sheetRef === 'function') sheetRef(node)
    else if (sheetRef && typeof sheetRef === 'object') {
      const objectRef = sheetRef as React.MutableRefObject<HTMLDivElement | null>
      objectRef.current = node
    }
  }, [innerSheetRef, sheetRef])

  const sheetCard = (
    <div
      ref={setSheetNode}
      id={id}
      role={role}
      aria-modal={ariaModal}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      tabIndex={tabIndex}
      inert={!open}
      data-theme-part={dataThemePart}
      data-theme-overlay=""
      data-state={visible ? 'open' : 'closed'}
      onKeyDown={onKeyDown}
      onKeyDownCapture={handleTabCapture}
      onClickCapture={sheetOnClickCapture}
      style={sheetStyle}
      className={cn(
        'surface-dialog pointer-events-auto absolute inset-x-0 bottom-0 rounded-t-3xl rounded-b-none will-change-transform transition-transform motion-reduce:transition-none',
        visible
          ? 'duration-[300ms] ease-[cubic-bezier(0.32,0.72,0,1)] translate-y-0'
          : 'duration-[260ms] ease-[cubic-bezier(0.32,0.72,0,1)] translate-y-full pointer-events-none',
        sheetClassName,
      )}
    >
      {showGrabber && (
        <div data-sheet-grabber="" aria-hidden="true" className="flex h-7 shrink-0 touch-none items-center justify-center">
          <span className="h-1 w-10 rounded-full bg-muted-foreground/35" />
        </div>
      )}
      {children}
    </div>
  )

  return createPortal(
    // The z-index must live on this outer fixed box: position:fixed always
    // creates a stacking context, so a bare `fixed inset-0` (z-auto) traps
    // the inner z-[70] overlay/sheet at stacking level 0 — under any parent
    // Dialog (z-50), which made sheets opened from inside a dialog invisible.
    <div
      className={cn('fixed inset-0', zIndexClass)}
      onClick={e => e.stopPropagation()}
      onMouseDown={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()}
      onTouchStart={e => e.stopPropagation()}
      onTouchMove={e => e.stopPropagation()}
      onTouchEnd={e => e.stopPropagation()}
    >
      <div
        ref={overlayRef}
        data-sheet-overlay=""
        data-theme-part="dialog-overlay"
        data-theme-overlay=""
        className={cn(
          'fixed inset-0 touch-none bg-black/50 transition-opacity duration-[220ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
          overlayZIndexClass ?? zIndexClass,
          visible ? 'opacity-100' : 'opacity-0 pointer-events-none',
        )}
        onClick={onClose}
      />
      {bottomOffset ? (
        <div
          className={cn('pointer-events-none fixed inset-x-0 top-0 overflow-hidden', zIndexClass)}
          style={{ bottom: bottomOffset }}
        >
          {sheetCard}
        </div>
      ) : (
        <div className={cn('pointer-events-none absolute inset-x-0 bottom-0', zIndexClass)}>
          {sheetCard}
        </div>
      )}
    </div>,
    document.body,
  )
}
