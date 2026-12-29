import * as React from 'react'
import {
    canHandoffFromAncestors,
    flickVelocity,
    handoffOffset,
    resolveTargetElement,
    shouldDismissSheet,
    shouldLockHorizontalDrag,
    shouldLockVerticalDrag,
    sheetOverlayOpacity,
    type VelocitySample,
} from '@/lib/touch-gestures'

const EXCLUDED_SELECTOR = 'input, textarea, select, [data-no-sheet-drag], [data-no-swipe], [data-horizontal-scroll]'

interface SheetGesture {
    identifier: number
    startX: number
    startY: number
    anchorY: number | null
    startedAtTop: boolean
    axis: 'pending' | 'vertical' | 'horizontal'
    offset: number
    sheetHeight: number
    samples: VelocitySample[]
    scrollers: HTMLElement[]
}

interface UseSheetDragOptions {
    /** Mobile bottom-sheet presentation only; false disables drag entirely. */
    enabled: boolean
    onDismiss: () => void
    isTopmost?: () => boolean
    overlayRef?: React.RefObject<HTMLElement | null>
    /**
     * Viewport gate for starting a drag. Defaults to the phone breakpoint used
     * by Dialog (which becomes a centered modal at `sm:`). Pass `null` when the
     * caller already only renders the mobile sheet at mobile widths (Header's
     * `md:hidden` tab bar, DropdownMenu's phone sheet), so drag works at every
     * width where that sheet is actually shown.
     */
    viewportQuery?: string | null
    /**
     * Where a drag may start. `'all'` (default) lets any non-excluded touch
     * start a swipe-dismiss — right for compact action/nav sheets with no
     * interactive body widgets. `'header'` restricts starts to the sheet
     * grabber, any `[data-sheet-drag-zone]` header, or the top 72px strip of
     * the sheet, so a dialog body full of sliders/pickers/editors can never
     * collide with sheet-drag. Excluded targets (inputs, `.touch-none`
     * widgets, `[data-no-sheet-drag]`, …) are rejected before this check.
     */
    dragZone?: 'all' | 'header'
}

/**
 * Header-mode gate: true only for the grabber, an opted-in
 * `[data-sheet-drag-zone]` ancestor (inside this sheet), or a touch within
 * the top 72px of the sheet — the last clause covers custom-header dialogs
 * that never render `<DialogHeader>` (CommandPalette, VaultKeyDialog, …).
 */
function isInHeaderDragZone(el: Element, sheet: HTMLElement, touchClientY: number): boolean {
    const zone = el.closest('[data-sheet-grabber], [data-sheet-drag-zone]')
    if (zone && sheet.contains(zone)) return true
    return touchClientY - sheet.getBoundingClientRect().top <= 72
}

/**
 * Native-feel swipe-to-dismiss for the shared mobile sheet.
 *
 * Native (non-passive) touch listeners on the sheet element — React 19
 * registers synthetic touch handlers as passive at the root, so only these
 * can stop iOS Safari rubber-banding the inner scroller once a drag locks.
 * Pre-lock moves are never prevented, so taps and native scrolling (with a
 * scroll-to-drag handoff at scrollTop 0) behave normally. While locked the
 * sheet and backdrop are moved with synchronous direct DOM style writes
 * (sheet height cached once at lock): zero React state updates per frame, no
 * layout thrash, and no rAF lag behind the finger.
 */
export function useSheetDrag(
    sheetRef: React.RefObject<HTMLElement | null>,
    { enabled, onDismiss, isTopmost, overlayRef: explicitOverlayRef, viewportQuery = '(max-width: 639px)', dragZone = 'all' }: UseSheetDragOptions,
) {
    const dismissRef = React.useRef(onDismiss)
    dismissRef.current = onDismiss
    const topmostRef = React.useRef(isTopmost)
    topmostRef.current = isTopmost
    const suppressClickRef = React.useRef(false)
    const gestureRef = React.useRef<SheetGesture | null>(null)
    const settleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const overlayRef = React.useRef<HTMLElement | null>(null)

    const clearSettleTimer = React.useCallback(() => {
        if (settleTimerRef.current !== null) {
            clearTimeout(settleTimerRef.current)
            settleTimerRef.current = null
        }
    }, [])

    const clearInlineStyles = React.useCallback((sheet: HTMLElement | null) => {
        if (sheet) {
            sheet.style.transform = ''
            sheet.style.transition = ''
            sheet.style.willChange = ''
            sheet.style.pointerEvents = ''
        }
        const overlay = overlayRef.current
        if (overlay) {
            overlay.style.opacity = ''
            overlay.style.transition = ''
            overlay.style.pointerEvents = ''
        }
        overlayRef.current = null
    }, [])

    React.useEffect(() => {
        const sheet = sheetRef.current
        if (!enabled || !sheet) return
        // Set when a swipe-dismiss has parked this sheet offscreen and fired
        // onDismiss. Callers commonly flip `enabled` true->false on the very
        // render that closes (enabled: open && …), running this cleanup while
        // the sheet is still mounted (e.g. an exit animation). Clearing inline
        // styles then would snap the parked sheet back on screen — the flash.
        // When dismissed, leave the sheet parked through teardown instead.
        let dismissed = false
        // A second finger anywhere cancels the armed drag and blocks new
        // ones until every finger lifts — releasing finger 1 must never
        // dismiss the sheet while finger 2 is still touching.
        let multiTouchBlocked = false
        // If finger #2 lands off-sheet and lifts there, the sheet's own
        // touchend never sees touches hit zero and multiTouchBlocked would
        // stay stuck, swallowing the next valid drag. A capture-phase
        // document listener clears it as soon as every finger lifts.
        let docTouchAttached = false
        const onDocTouchEnd = (e: TouchEvent) => {
            if (e.touches.length === 0) {
                multiTouchBlocked = false
                detachDocTouchEnd()
            }
        }
        const detachDocTouchEnd = () => {
            if (!docTouchAttached) return
            docTouchAttached = false
            document.removeEventListener('touchend', onDocTouchEnd, true)
            document.removeEventListener('touchcancel', onDocTouchEnd, true)
        }
        const attachDocTouchEnd = () => {
            if (docTouchAttached) return
            docTouchAttached = true
            document.addEventListener('touchend', onDocTouchEnd, true)
            document.addEventListener('touchcancel', onDocTouchEnd, true)
        }

        const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

        const findOverlay = (): HTMLElement | null =>
            explicitOverlayRef?.current ?? sheet.parentElement?.querySelector<HTMLElement>('[data-sheet-overlay]') ?? null

        const writeDragFrame = (gesture: SheetGesture) => {
            sheet.style.transform = `translate3d(0, ${gesture.offset}px, 0)`
            const overlay = overlayRef.current
            if (overlay) {
                overlay.style.opacity = String(sheetOverlayOpacity(gesture.offset, gesture.sheetHeight))
            }
        }

        const settle = (dismiss: boolean) => {
            const gesture = gestureRef.current
            gestureRef.current = null
            const reduced = reducedMotion()
            if (dismiss) {
                const sheetHeight = gesture?.sheetHeight || sheet.getBoundingClientRect().height || sheet.offsetHeight || window.innerHeight || 1
                sheet.style.pointerEvents = 'none'
                sheet.style.transition = reduced ? 'transform 100ms linear' : 'transform 240ms cubic-bezier(0.32,0.72,0,1)'
                sheet.style.transform = `translate3d(0, ${sheetHeight}px, 0)`
                const overlay = overlayRef.current
                if (overlay) {
                    overlay.style.pointerEvents = 'none'
                    overlay.style.transition = reduced ? 'opacity 100ms linear' : 'opacity 240ms cubic-bezier(0.32,0.72,0,1)'
                    overlay.style.opacity = '0'
                }
                clearSettleTimer()
                settleTimerRef.current = setTimeout(() => {
                    settleTimerRef.current = null
                    // Parked offscreen — do NOT clear inline styles before dismiss:
                    // clearing would snap the sheet back on screen for 1-2 frames
                    // (the full-screen flash) before React commits the close.
                    dismissed = true
                    dismissRef.current()
                    // Fallback guard: if the parent refused to close (sheet still
                    // mounted), restore cleanly. Unmount cleanup cancels this.
                    settleTimerRef.current = setTimeout(() => {
                        settleTimerRef.current = null
                        dismissed = false
                        if (sheet.isConnected) clearInlineStyles(sheet)
                    }, 150)
                }, reduced ? 100 : 240)
                return
            }
            sheet.style.transition = reduced ? 'transform 120ms linear' : 'transform 260ms cubic-bezier(0.32,0.72,0,1)'
            sheet.style.transform = 'translate3d(0, 0, 0)'
            const overlay = overlayRef.current
            if (overlay) {
                overlay.style.transition = reduced ? 'opacity 120ms linear' : 'opacity 260ms cubic-bezier(0.32,0.72,0,1)'
                overlay.style.opacity = ''
            }
            if (gesture) {
                clearSettleTimer()
                settleTimerRef.current = setTimeout(() => {
                    settleTimerRef.current = null
                    clearInlineStyles(sheet)
                }, reduced ? 120 : 280)
            }
        }

        const isExcluded = (target: EventTarget | null): boolean => {
            const el = resolveTargetElement(target)
            if (!el) return true
            if (el.closest(EXCLUDED_SELECTOR)) return true
            if ((el as HTMLElement).isContentEditable) return true
            // The sheet grabber carries touch-none so iOS never rubber-bands
            // the viewport on it; it must still START a drag, so it bypasses
            // the generic .touch-none exclusion walk below.
            if (el.closest('[data-sheet-grabber]')) return false
            let node: Element | null = el
            while (node && node !== sheet) {
                // Inline `touch-action: none` (style prop) excludes exactly
                // like the .touch-none class — widgets that set it inline
                // (grip handles etc.) must stay collision-proof in 'all' mode.
                if (node instanceof HTMLElement && (node.classList.contains('touch-none') || node.style.touchAction === 'none')) return true
                node = node.parentElement
            }
            return false
        }

        // Only scrollers on the touch target's own ancestor path (up to and
        // including the sheet root) gate the handoff. A touch on sheet chrome
        // or the pinned Play bar is not inside the detail scroller below it,
        // so that sibling scroller's scrollTop must never block the drag:
        // chrome touches lock immediately, while touches inside a scrolled
        // body still wait for their ancestor scrollers to reach the top.
        const collectScrollers = (target: EventTarget | null): HTMLElement[] => {
            const chain: HTMLElement[] = []
            const scrollable = (el: HTMLElement) => {
                if (el.scrollHeight <= el.clientHeight + 1) return false
                const overflowY = window.getComputedStyle(el).overflowY
                return overflowY === 'auto' || overflowY === 'scroll'
            }
            let node: Element | null = resolveTargetElement(target)
            while (node) {
                if (node instanceof HTMLElement && scrollable(node)) chain.push(node)
                if (node === sheet) break
                node = node.parentElement
            }
            return chain
        }

        const onTouchStart = (e: TouchEvent) => {
            // Cancel any in-flight settle cleanup so a quick re-grab mid
            // snap-back never gets its drag styles wiped by a stale timer.
            clearSettleTimer()
            // A fresh touch re-arms click handling; a stale suppression from a
            // gesture that produced no click must never eat the next tap.
            suppressClickRef.current = false
            if (e.touches.length > 1) {
                multiTouchBlocked = true
                attachDocTouchEnd()
                if (gestureRef.current?.axis === 'vertical') settle(false)
                else gestureRef.current = null
                return
            }
            if (multiTouchBlocked || gestureRef.current) return
            if (viewportQuery && !window.matchMedia(viewportQuery).matches) return
            const touch = e.touches[0]
            if (isExcluded(e.target)) return
            if (dragZone === 'header') {
                const el = resolveTargetElement(e.target)
                if (!el || !isInHeaderDragZone(el, sheet, touch.clientY)) return
            }
            const scrollers = collectScrollers(e.target)
            gestureRef.current = {
                identifier: touch.identifier,
                startX: touch.clientX,
                startY: touch.clientY,
                anchorY: null,
                startedAtTop: canHandoffFromAncestors(scrollers.map(el => ({ scrollTop: el.scrollTop, onTouchPath: true }))),
                axis: 'pending',
                offset: 0,
                sheetHeight: 0,
                samples: [{ y: touch.clientY, t: performance.now() }],
                scrollers,
            }
        }

        const onTouchMove = (e: TouchEvent) => {
            const gesture = gestureRef.current
            if (!gesture) return
            if (e.touches.length > 1) {
                multiTouchBlocked = true
                attachDocTouchEnd()
                if (gesture.axis === 'vertical') settle(false)
                else gestureRef.current = null
                return
            }
            const touch = Array.from(e.touches).find(t => t.identifier === gesture.identifier)
            if (!touch) return
            gesture.samples.push({ y: touch.clientY, t: performance.now() })
            if (gesture.samples.length > 12) gesture.samples.splice(0, gesture.samples.length - 12)

            if (gesture.axis === 'pending') {
                const dx = touch.clientX - gesture.startX
                const dy = touch.clientY - gesture.startY
                if (shouldLockHorizontalDrag(dx, dy)) {
                    gesture.axis = 'horizontal'
                    return
                }
                if (!shouldLockVerticalDrag(dx, dy)) return
                const atTop = canHandoffFromAncestors(gesture.scrollers.map(el => ({ scrollTop: el.scrollTop, onTouchPath: true })))
                if (!atTop) return
                gesture.anchorY = gesture.startedAtTop ? gesture.startY : touch.clientY
                gesture.axis = 'vertical'
                gesture.offset = handoffOffset(touch.clientY, gesture.anchorY)
                suppressClickRef.current = true
                // Cache height ONCE at lock — never measure per move frame.
                gesture.sheetHeight = sheet.getBoundingClientRect().height || sheet.offsetHeight || window.innerHeight || 1
                overlayRef.current = findOverlay()
                sheet.style.willChange = 'transform'
                sheet.style.transition = 'none'
                if (overlayRef.current) overlayRef.current.style.transition = 'none'
                e.preventDefault()
                writeDragFrame(gesture)
                return
            }
            if (gesture.axis !== 'vertical' || gesture.anchorY === null) return
            gesture.offset = handoffOffset(touch.clientY, gesture.anchorY)
            e.preventDefault()
            writeDragFrame(gesture)
        }

        const onTouchEnd = (e: TouchEvent) => {
            if (e.touches.length === 0) multiTouchBlocked = false
            const gesture = gestureRef.current
            if (!gesture) return
            const ended = Array.from(e.changedTouches).some(t => t.identifier === gesture.identifier)
            if (!ended) return
            if (gesture.axis !== 'vertical') {
                gestureRef.current = null
                return
            }
            const velocity = flickVelocity(gesture.samples, performance.now())
            const topmost = topmostRef.current ? topmostRef.current() : true
            settle(topmost && shouldDismissSheet(gesture.offset, velocity))
        }

        const onTouchCancel = (e: TouchEvent) => {
            if (e.touches.length === 0) multiTouchBlocked = false
            const gesture = gestureRef.current
            if (!gesture) return
            const cancelled = Array.from(e.changedTouches).some(t => t.identifier === gesture.identifier)
            if (!cancelled) return
            if (gesture.axis === 'vertical') settle(false)
            else gestureRef.current = null
        }

        sheet.addEventListener('touchstart', onTouchStart, { passive: true })
        sheet.addEventListener('touchmove', onTouchMove, { passive: false })
        sheet.addEventListener('touchend', onTouchEnd, { passive: true })
        sheet.addEventListener('touchcancel', onTouchCancel, { passive: true })
        return () => {
            detachDocTouchEnd()
            sheet.removeEventListener('touchstart', onTouchStart)
            sheet.removeEventListener('touchmove', onTouchMove)
            sheet.removeEventListener('touchend', onTouchEnd)
            sheet.removeEventListener('touchcancel', onTouchCancel)
            gestureRef.current = null
            clearSettleTimer()
            // A swipe-dismissed sheet stays parked offscreen through teardown:
            // clearing here (enabled flipped false before unmount) flashes it
            // back on screen. Only the fallback guard above may restore styles
            // when a guarded parent refused to close.
            if (!dismissed) clearInlineStyles(sheet)
        }
    }, [enabled, sheetRef, clearInlineStyles, clearSettleTimer, explicitOverlayRef, viewportQuery, dragZone])

    /** Capture-phase click guard: a locked drag never fires the tapped control. */
    const onClickCapture = React.useCallback((e: React.MouseEvent) => {
        if (!suppressClickRef.current) return
        suppressClickRef.current = false
        e.preventDefault()
        e.stopPropagation()
    }, [])

    return { onClickCapture, suppressClickRef }
}
