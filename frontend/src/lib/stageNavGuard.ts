/**
 * 0.5.7.13 phones (TZ «mobile zero-delay startup» факт 4, audit 2026-12-20): on the owner's iPhone every TG seek ended the
 * viewing — POST /playback/stop and GET /movies/home followed within 0.3 s of the landed seek (tg-node-1 range log,
 * watch_history, VPS2 access log): a back navigation fired by the scrub gesture over the edge-to-edge 16:9 stage (most
 * likely Safari's interactive edge swipe), never a player error.
 *
 * The guard: a navigation away from the page that starts within STAGE_NAV_GESTURE_MS of a touch / pointer / `seeking`
 * on the stage while a start or a film is on it is cancelled once (Vue Router restores the URL, nothing unmounts). A
 * second «back» within STAGE_NAV_REPEAT_MS always passes. The listeners are passive and capturing: they never call
 * preventDefault(), so the native <video> scrubber and buttons of iOS Safari keep every touch. Desktop browsers and the
 * Smart TV portal never install it (mobileStageEnabled()).
 */
import { mobileStageEnabled, stageLog } from '@/lib/mobileStageLog'

export const STAGE_NAV_GESTURE_MS = 1200
export const STAGE_NAV_REPEAT_MS = 4000
const EVENTS = ['touchstart', 'pointerdown', 'seeking'] as const

export interface StageNavGuard {
  /** A gesture / seek on the stage happened now. */
  note(): void
  /** Listen on this stage element (passive, capture: `seeking` of the inner <video> does not bubble). */
  attach(target: EventTarget | null | undefined): void
  detach(): void
  /** Called from onBeforeRouteLeave: true = cancel this navigation (logged as `nav:blocked`). */
  shouldBlock(): boolean
}

export function createStageNavGuard(active: () => boolean, now: () => number = () => Date.now(), enabled: boolean = mobileStageEnabled()): StageNavGuard {
  let gestureAt = Number.NEGATIVE_INFINITY
  let blockedAt = Number.NEGATIVE_INFINITY
  let target: EventTarget | null = null
  const note = () => { gestureAt = now() }
  const options: AddEventListenerOptions = { capture: true, passive: true }
  function detach() {
    if (!target) return
    for (const name of EVENTS) target.removeEventListener(name, note, options)
    target = null
  }
  function attach(next: EventTarget | null | undefined) {
    if (!enabled || next === target) return
    detach()
    if (!next || typeof (next as EventTarget).addEventListener !== 'function') return
    target = next
    for (const name of EVENTS) next.addEventListener(name, note, options)
  }
  function shouldBlock(): boolean {
    if (!enabled) return false
    let on = false
    try { on = active() } catch { on = false }
    if (!on) return false
    const t = now()
    if (t - gestureAt > STAGE_NAV_GESTURE_MS) return false
    if (t - blockedAt < STAGE_NAV_REPEAT_MS) return false
    blockedAt = t
    stageLog('nav:blocked', { sinceGestureMs: Math.round(t - gestureAt) })
    return true
  }
  return { note, attach, detach, shouldBlock }
}
