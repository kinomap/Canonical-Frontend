import { ref, type Ref } from 'vue'
import { fadeInCurve, fadeOutCurve, prefersReducedMotion, rampVolume } from '@/lib/cinemaIntro'

/**
 * Phones (TZ «mobile player redesign» Block Г): the black transition veil between the video streams
 * of one viewing — Prestart → Intro → Pre-roll → Film → Mid-roll → Film → Post-roll — modelled on
 * `.tv-veil` of the Smart TV player. The outgoing stream fades into black (opacity, VEIL_MS, and its
 * sound where the volume is writable), the stage switches UNDER the black veil, and the veil lifts
 * only once the next stream shows its first frame (`playing` / `loadeddata`) or a safety timer ran out,
 * so the viewer never sees a frame jump, an aspect jump or controls flashing.
 * `prefers-reduced-motion: reduce`: the veil switches instantly (no animation), the order stays.
 * Used on phones only (isMobileBrowser): desktop and /tv never create one.
 */
export const VEIL_MS = 500
/** The next stream did not report a frame this long after the switch: the veil lifts anyway (never stuck black). */
export const VEIL_SAFETY_MS = 2500
/**
 * Once fully opaque the veil stays black at least this long before it may lift: the stage switch under it
 * (removing the prestart, swapping intro / ad / film) is always painted under a fully black frame, never
 * under a veil that is already fading out again (the Android «prestart → intro» joint of the emulation).
 */
export const VEIL_HOLD_MS = 160
/** The veil must reach at least this computed opacity before cover() resolves. */
export const VEIL_OPAQUE = 0.99

/** Two animation frames (the opaque frame is really painted), bounded for throttled / background tabs. */
function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => { if (!done) { done = true; clearTimeout(cap); resolve() } }
    const cap = setTimeout(finish, 100)
    if (typeof requestAnimationFrame !== 'function') return
    try { requestAnimationFrame(() => requestAnimationFrame(finish)) } catch { /* no frames: the cap resolves */ }
  })
}
function opacityOf(el: HTMLElement | null): number {
  if (!el || typeof getComputedStyle !== 'function') return 1
  try {
    const value = parseFloat(getComputedStyle(el).opacity)
    return Number.isFinite(value) ? value : 1
  } catch { return 1 }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface StageVeil {
  /** The veil is up (opacity 1) or going up. */
  readonly shown: Ref<boolean>
  /** The CSS transition length to apply (0 under reduced motion). */
  readonly ms: number
  /**
   * Fades into black; resolves once the veil fully covers the stage (its computed opacity reached VEIL_OPAQUE
   * and that frame was painted). `media`: its sound fades out too.
   */
  cover(media?: HTMLMediaElement | null): Promise<void>
  /**
   * Lifts the veil: at once while it is still rising (an aborted joint), otherwise only after it has been
   * fully black for VEIL_HOLD_MS (the switch under it is never seen). A cover() meanwhile cancels the lift.
   */
  lift(): void
  /** The veil element (template function ref): cover() then resolves on its real `transitionend`. */
  bind(el: Element | null | unknown): void
  /**
   * Lifts the veil on the first frame of `media` (playing / loadeddata) or after `safetyMs`. `ramp`: the
   * media's sound fades in with it (off when the host fades the sound itself, e.g. `fadeInFilm`).
   */
  liftOn(media: HTMLMediaElement | null | undefined, safetyMs?: number, ramp?: boolean): void
  dispose(): void
}

export function createStageVeil(options: { ms?: number } = {}): StageVeil {
  const reduced = prefersReducedMotion()
  const ms = reduced ? 0 : (options.ms ?? VEIL_MS)
  const shown = ref(false)
  let covered: Promise<void> = Promise.resolve()
  let coverTimer: ReturnType<typeof setTimeout> | undefined
  let safety: ReturnType<typeof setTimeout> | undefined
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  /** When the veil became fully opaque (0: not opaque yet / lifted). */
  let coveredAt = 0
  let detach: (() => void) | null = null
  let disposed = false
  let bound: HTMLElement | null = null
  function bind(el: Element | null | unknown) { bound = el instanceof HTMLElement ? el : null }

  function clearLift() {
    clearTimeout(safety); safety = undefined
    clearTimeout(holdTimer); holdTimer = undefined
    detach?.(); detach = null
  }
  /** The veil really is opaque (a skipped / late CSS transition is waited for) and that frame was painted. */
  async function settleOpaque(el: HTMLElement | null) {
    const deadline = Date.now() + ms + 400
    while (el && shown.value && !disposed && opacityOf(el) < VEIL_OPAQUE && Date.now() < deadline) await sleep(40)
    await afterPaint()
  }
  function cover(media?: HTMLMediaElement | null): Promise<void> {
    if (disposed) return Promise.resolve()
    clearLift()
    if (shown.value) return covered
    shown.value = true
    coveredAt = 0
    if (media && !media.paused && !media.muted && ms > 0) {
      try { rampVolume(media, ms, fadeOutCurve, media.volume || 1) } catch { /* read-only volume (iOS) */ }
    }
    const run: Promise<void> = new Promise<void>((resolve) => {
      clearTimeout(coverTimer)
      if (ms <= 0) { coveredAt = Date.now(); return resolve() }
      // The stage may switch only once the veil is REALLY opaque: a busy phone starts the CSS transition a few
      // frames after the state change, so a bare ms timer would switch under a veil still at ~90 %.
      const el = bound
      let done = false
      const finish = () => {
        if (done) return
        done = true
        el?.removeEventListener('transitionend', onEnd)
        clearTimeout(coverTimer)
        void settleOpaque(el).then(() => {
          if (covered === run && shown.value && !disposed) coveredAt = Date.now()
          resolve()
        })
      }
      const onEnd = (e: Event) => { if ((e as TransitionEvent).propertyName === 'opacity' && shown.value) finish() }
      el?.addEventListener('transitionend', onEnd)
      coverTimer = setTimeout(finish, el ? ms + 400 : ms)
    })
    covered = run
    return covered
  }
  function lift() {
    clearLift()
    if (!shown.value) return
    const wait = coveredAt > 0 && ms > 0 ? coveredAt + VEIL_HOLD_MS - Date.now() : 0
    if (wait > 0) {
      holdTimer = setTimeout(() => { holdTimer = undefined; coveredAt = 0; shown.value = false }, wait)
      return
    }
    coveredAt = 0
    shown.value = false
  }
  function liftOn(media: HTMLMediaElement | null | undefined, safetyMs = VEIL_SAFETY_MS, ramp = true) {
    clearLift()
    if (disposed) return
    if (!shown.value) return
    const ready = () => !!media && !media.paused && media.readyState >= 2 && ((media as HTMLVideoElement).videoWidth > 0 || media.tagName !== 'VIDEO')
    const go = () => {
      void covered.then(() => {
        if (disposed) return
        lift()
        if (!media || !ramp) return
        if (!media.muted && ms > 0) {
          try { rampVolume(media, ms, fadeInCurve, 1) } catch { /* read-only volume (iOS) */ }
        } else {
          try { media.volume = 1 } catch { /* read-only volume (iOS) */ }
        }
      })
    }
    if (!media || ready()) return go()
    const on = () => { if (!media.paused || media.readyState >= 2) { clearLift(); go() } }
    media.addEventListener('playing', on)
    media.addEventListener('loadeddata', on)
    detach = () => { media.removeEventListener('playing', on); media.removeEventListener('loadeddata', on) }
    safety = setTimeout(() => { clearLift(); go() }, safetyMs)
  }
  function dispose() {
    disposed = true
    clearLift()
    clearTimeout(coverTimer)
    coveredAt = 0
    shown.value = false
  }
  return { shown, ms, cover, lift, liftOn, bind, dispose }
}

/**
 * Phones: an ad break must never play behind the system fullscreen of the film <video> (iOS
 * `webkitEnterFullscreen`, the native controls' fullscreen on Android), where the page's ad layer is
 * invisible. Leaving it is allowed without a user gesture. A DOM-fullscreen container (the Telegram
 * player's wrapper) holds the ad layer itself and stays as it is.
 */
export function exitFilmFullscreen(media: HTMLVideoElement | null | undefined): boolean {
  if (!media) return false
  const m = media as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean; webkitExitFullscreen?: () => void }
  let left = false
  if (m.webkitDisplayingFullscreen && typeof m.webkitExitFullscreen === 'function') {
    try { m.webkitExitFullscreen(); left = true } catch { /* not in fullscreen any more */ }
  }
  const doc = typeof document !== 'undefined' ? document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void } : null
  if (doc && (doc.fullscreenElement === media || doc.webkitFullscreenElement === media)) {
    try {
      if (typeof doc.exitFullscreen === 'function') void doc.exitFullscreen().catch(() => {})
      else doc.webkitExitFullscreen?.()
      left = true
    } catch { /* not in fullscreen any more */ }
  }
  return left
}
