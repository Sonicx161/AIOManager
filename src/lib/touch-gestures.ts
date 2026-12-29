export const GESTURE_SLOP = 10
export const SWIPE_ACTIONS_WIDTH = 176
export const SWIPE_VELOCITY = 0.4
export const SHEET_DISMISS_OFFSET = 90
export const SHEET_DISMISS_VELOCITY = 500

export type GestureAxis = 'pending' | 'horizontal' | 'vertical'

export function classifyAxis(dx: number, dy: number, slop = GESTURE_SLOP): GestureAxis {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (ax <= slop && ay <= slop) return 'pending'
  return ax > ay ? 'horizontal' : 'vertical'
}

export function clampSwipeOffset(startOpen: boolean, dx: number, width = SWIPE_ACTIONS_WIDTH): number {
  const base = startOpen ? -width : 0
  return Math.max(-width, Math.min(0, base + dx))
}

/** Velocity is px per ms, negative toward the left. */
export function settleSwipe(startOpen: boolean, dx: number, velocityX: number, width = SWIPE_ACTIONS_WIDTH): boolean {
  if (velocityX <= -SWIPE_VELOCITY) return true
  if (velocityX >= SWIPE_VELOCITY) return false
  return startOpen ? dx < width / 3 : dx <= -width / 3
}

export function shouldDismissSheet(offsetY: number, velocityY: number): boolean {
  return offsetY > SHEET_DISMISS_OFFSET || velocityY > SHEET_DISMISS_VELOCITY
}

/**
 * Vertical sheet-drag axis lock: a downward pull must clear the slop and
 * dominate horizontal intent by 1.2x, so diagonal pulls aimed at horizontal
 * rails never hijack the sheet. Movement within the slop stays a tap.
 */
export function shouldLockVerticalDrag(dx: number, dy: number): boolean {
  return dy > GESTURE_SLOP && dy > Math.abs(dx) * 1.2
}

/** Horizontal intent abandons sheet-drag for this gesture (rails keep working). */
export function shouldLockHorizontalDrag(dx: number, dy: number): boolean {
  return Math.abs(dx) > GESTURE_SLOP && Math.abs(dx) > dy * 1.2
}

export function isTapGesture(dx: number, dy: number): boolean {
  return classifyAxis(dx, dy) === 'pending'
}

/** Instantaneous velocity (px/s) between two move samples; 0 when dt is unusable. */
export function sampleVelocity(prevY: number, y: number, dtMs: number): number {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return 0
  return ((y - prevY) / dtMs) * 1000
}

/** A pause before release carries no flick: decay velocity to 0 over 120ms idle. */
export function decayVelocity(velocity: number, idleMs: number): number {
  if (!Number.isFinite(idleMs) || idleMs <= 0) return velocity
  return velocity * Math.max(0, 1 - idleMs / 120)
}

export interface VelocitySample {
  y: number
  t: number
}

/**
 * Flick velocity from the most recent pair of samples, decayed by the idle
 * time since the last sample (mirrors the dropdown sheet drag).
 */
export function flickVelocity(samples: readonly VelocitySample[], now: number): number {
  if (samples.length < 2) return 0
  const last = samples[samples.length - 1]
  const prev = samples[samples.length - 2]
  return decayVelocity(sampleVelocity(prev.y, last.y, last.t - prev.t), now - last.t)
}

/** True when every scroller between finger and sheet has reached its top. */
export function canHandoffToSheetDrag(scrollerTops: readonly number[]): boolean {
  return scrollerTops.every(top => !Number.isFinite(top) || top <= 0)
}

export interface HandoffScrollerLike {
  scrollTop: number
  /** True only when this scroller is an ancestor of the touch target (on the path to the sheet root). */
  onTouchPath: boolean
}

/**
 * Tops of only the scrollers on the touch target's ancestor path. A sibling
 * scroller (e.g. the detail body below a pinned bar) is off-path for a touch
 * that starts on sheet chrome, so its scrollTop must never gate the drag.
 */
export function handoffScrollerTops(chain: readonly HandoffScrollerLike[]): number[] {
  return chain.filter(scroller => scroller.onTouchPath).map(scroller => scroller.scrollTop)
}

/** True when every scroller on the touch target's ancestor path is at its top. */
export function canHandoffFromAncestors(chain: readonly HandoffScrollerLike[]): boolean {
  return canHandoffToSheetDrag(handoffScrollerTops(chain))
}

/**
 * Normalize a touch target to an Element. iOS Safari can deliver the #text
 * node inside e.g. `<button>Play</button>` as the touchstart target; Text has
 * no `closest()`/ancestor walk of its own, so resolve to its parentElement
 * (the `<button>`) and walk ancestors from there.
 */
export function resolveTargetElement(target: EventTarget | null): Element | null {
  if (typeof Element !== 'undefined' && target instanceof Element) return target
  return (target as { parentElement?: Element | null } | null)?.parentElement ?? null
}

/** Sheet offset once the handoff anchor is set: 1:1 finger tracking, never negative. */
export function handoffOffset(clientY: number, anchorY: number): number {
  return Math.max(0, clientY - anchorY)
}

/** Overlay element opacity while dragging: full at rest, transparent at full-sheet pull. */
export function sheetOverlayOpacity(offsetY: number, sheetHeight: number): number {
  if (!Number.isFinite(sheetHeight) || sheetHeight <= 0) return 1
  const ratio = Math.min(1, Math.max(0, offsetY / sheetHeight))
  return 1 - ratio
}

/** A locked drag suppresses the trailing click even when it snaps back. */
export function shouldSuppressClick(locked: boolean): boolean {
  return locked
}
