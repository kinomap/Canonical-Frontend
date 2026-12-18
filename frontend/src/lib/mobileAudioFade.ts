/**
 * Phones only (TZ «unified mobile player», Блок Б п.2): ONE AudioContext + GainNode manager for the stage.
 *
 * iPhone / iPad WebKit has a read-only `HTMLMediaElement.volume` (always 1): ramping `volume` does nothing
 * there, so the intro and the ad used to cut off at 100 % and the next layer came in at 100 %. The only way
 * to fade a media element on iOS is Web Audio: element → MediaElementAudioSourceNode → GainNode → output.
 *
 * Rules (cinema.py: equal-power audio cross-fade):
 * - the context is created / resumed SYNCHRONOUSLY inside the ▶ tap (`unlockStageAudio`), never in a timer
 *   or after an await — a context created later starts suspended on iOS and a routed element would be mute;
 * - only elements loaded in CORS mode (`crossorigin="anonymous"`: the intro and ad creatives of the Media
 *   Nodes, which answer with one Access-Control-Allow-Origin) are routed — a cross-origin element without
 *   CORS plays as silence through Web Audio;
 * - an element is routed at most once (the source node is permanent) and only while the context runs;
 * - the FILM is never routed here when it is iOS native HLS (`.m3u8` in <video>): WebKit's AVPlayer pipeline
 *   may then play silence. The outgoing layer reaches gain 0 before `film.muted = false` instead;
 * - without Web Audio (or not routable) a writable `volume` is ramped; otherwise the fade is a timed no-op,
 *   so the caller's order (fade, THEN pause / switch) stays the same everywhere.
 * Desktop browsers and the Smart TV portal never call this module.
 */
import { corsClean, fadeInCurve, fadeOutCurve, rampVolume } from '@/lib/cinemaIntro'
import { stageLog } from '@/lib/mobileStageLog'

/** Intro audio fade-out before it is paused / unmounted (600–900 ms, the visual fade runs with it). */
export const INTRO_FADE_OUT_MS = 750
/** Ad audio fade-in once its picture really moves (400–600 ms). */
export const AD_FADE_IN_MS = 500
/** Ad audio fade-out BEFORE `media.pause()` (350–500 ms). */
export const AD_FADE_OUT_MS = 420
/** Film audio fade-in when it resumes after an ad break (same as the intro → film joint of VideoPlayer). */
export const FILM_FADE_IN_MS = 600

type GainParam = {
  value: number
  setValueAtTime(v: number, t: number): unknown
  setValueCurveAtTime?(c: Float32Array, t: number, d: number): unknown
  linearRampToValueAtTime(v: number, t: number): unknown
  cancelScheduledValues(t: number): unknown
}
type GainNodeLike = { gain: GainParam; connect(node: unknown): unknown }
type ContextLike = {
  state: string
  currentTime: number
  destination: unknown
  resume?(): Promise<void>
  createGain(): GainNodeLike
  createMediaElementSource(media: HTMLMediaElement): { connect(node: unknown): unknown }
  createBuffer?(channels: number, length: number, rate: number): unknown
  createBufferSource?(): { buffer: unknown; connect(node: unknown): unknown; start(when?: number): unknown }
}

export interface GainRoute {
  readonly webAudio: true
  /** The gain the route is heading for (its last target). */
  readonly level: number
  set(value: number): void
  /** Equal-power ramp to `target` over `ms`; resolves when it is done. */
  fadeTo(target: number, ms: number): Promise<void>
}

let ctx: ContextLike | null = null
const routes = new WeakMap<HTMLMediaElement, GainRoute>()

function contextClass(): (new (options?: { latencyHint?: string }) => ContextLike) | null {
  const scope = globalThis as unknown as { AudioContext?: new (options?: { latencyHint?: string }) => ContextLike; webkitAudioContext?: new (options?: { latencyHint?: string }) => ContextLike }
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

/**
 * Inside the ▶ tap, before any await: creates (once) and resumes the stage AudioContext and plays one silent
 * sample (the iOS unlock). True when a context exists.
 */
export function unlockStageAudio(): boolean {
  const Context = contextClass()
  if (!Context) return false
  try {
    // 'playback': the larger render buffer of a media page (owner: the intro sound crackled / tore at the start on the
    // phone; the default 'interactive' latency underruns while the page is busy starting the stream and the ad).
    if (!ctx) { try { ctx = new Context({ latencyHint: 'playback' }) } catch { ctx = new Context() } }
    if (ctx.state !== 'running') void ctx.resume?.()?.catch?.(() => {})
    const buffer = ctx.createBuffer?.(1, 1, 22050)
    const source = ctx.createBufferSource?.()
    if (buffer && source) { source.buffer = buffer; source.connect(ctx.destination); source.start(0) }
    stageLog('audio:unlock', { state: ctx.state })
    return true
  } catch {
    return !!ctx
  }
}

export function stageAudioState(): string {
  return ctx?.state ?? 'none'
}

/** Tests: forget the context and the routes. */
export function resetStageAudioForTests(): void {
  ctx = null
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * Routes a CORS-clean element through a GainNode of the stage context (once per element). null when it may
 * not be routed: no unlocked running context, no CORS mode, or the engine refused.
 */
export function routeThroughGain(media: HTMLMediaElement | null | undefined, label = 'media'): GainRoute | null {
  if (!media) return null
  const existing = routes.get(media)
  if (existing) return existing
  if (!ctx || ctx.state !== 'running' || !corsClean(media)) return null
  const context = ctx
  try {
    const source = context.createMediaElementSource(media)
    const node = context.createGain()
    source.connect(node)
    node.connect(context.destination)
    let level = node.gain.value
    // The value set() just scheduled: AudioParam.value lags behind setValueAtTime until the render thread runs, so a
    // fadeTo() right after set(0) read 1 and the ad came in at full volume (live log: «from 1 to 1»).
    let pending: number | null = null
    const route: GainRoute = {
      webAudio: true,
      get level() { return level },
      set(value: number) {
        level = value
        pending = value
        try { node.gain.cancelScheduledValues(context.currentTime); node.gain.setValueAtTime(value, context.currentTime) } catch { node.gain.value = value }
      },
      fadeTo(target: number, ms: number) {
        const from = pending ?? node.gain.value
        pending = null
        level = target
        if (context.state !== 'running') void context.resume?.()?.catch?.(() => {})
        stageLog('audio:fade', { media: label, from: Math.round(from * 100) / 100, to: target, ms, path: 'gain' })
        const t = context.currentTime
        try {
          node.gain.cancelScheduledValues(t)
          if (ms <= 0) { node.gain.setValueAtTime(target, t); return Promise.resolve() }
          const steps = 32
          const curve = new Float32Array(steps)
          const rising = target > from
          for (let i = 0; i < steps; i++) {
            const p = i / (steps - 1)
            curve[i] = rising ? from + (target - from) * fadeInCurve(p) : target + (from - target) * fadeOutCurve(p)
          }
          if (typeof node.gain.setValueCurveAtTime === 'function') node.gain.setValueCurveAtTime(curve, t, ms / 1000)
          else node.gain.linearRampToValueAtTime(target, t + ms / 1000)
        } catch { node.gain.value = target }
        return sleep(ms)
      },
    }
    routes.set(media, route)
    stageLog('audio:route', { media: label })
    return route
  } catch {
    return null
  }
}

/** The element's `volume` really changes (false on iOS / iPadOS WebKit, where it is read-only). */
export function volumeWritable(media: HTMLMediaElement): boolean {
  try {
    const before = media.volume
    const probe = before > 0.5 ? before - 0.25 : before + 0.25
    media.volume = probe
    const writable = Math.abs(media.volume - probe) < 0.01
    media.volume = before
    return writable
  } catch { return false }
}

/**
 * Fades `media` to `target` over `ms`: through its gain route when it has one, else by its writable
 * `volume`, else it just waits `ms` (iOS without Web Audio) — the caller pauses / switches afterwards.
 */
export function fadeMedia(media: HTMLMediaElement | null | undefined, target: number, ms: number, label = 'media'): Promise<void> {
  if (!media) return Promise.resolve()
  const route = routes.get(media)
  if (route) return route.fadeTo(target, ms)
  if (volumeWritable(media)) {
    stageLog('audio:fade', { media: label, from: Math.round(media.volume * 100) / 100, to: target, ms, path: 'volume' })
    const from = media.volume
    return rampVolume(media, ms, target > from ? fadeInCurve : fadeOutCurve, target > from ? target : from).done
  }
  stageLog('audio:fade', { media: label, to: target, ms, path: 'none' })
  return sleep(ms)
}

const fadingIn = new WeakSet<HTMLMediaElement>()

/** True while resumeFilmFaded() ramps this film in: the host must not force `volume = 1` meanwhile. */
export function isFadingIn(media: HTMLMediaElement | null | undefined): boolean {
  return !!media && fadingIn.has(media)
}

/**
 * Phones: resumes the film after an ad break with its sound fading in 0 → 1 (equal-power / smoothstep) while the
 * veil lifts, instead of starting at 100 % right after the ad faded out. Through the film's existing gain route (a
 * CORS progressive file), else a writable `volume` (Android); iOS native HLS / read-only volume: the ad already
 * reached 0, the film simply plays (never routed into Web Audio here). Returns the play() promise.
 */
export function resumeFilmFaded(media: HTMLMediaElement | null | undefined, ms = FILM_FADE_IN_MS): Promise<void> | undefined {
  if (!media) return undefined
  const nativeHls = /\.m3u8(?:[?#]|$)/i.test(media.currentSrc || media.getAttribute('src') || '')
  const route = nativeHls ? null : routes.get(media) ?? null
  let path: 'gain' | 'volume' | 'none' = 'none'
  if (route) { route.set(0); path = 'gain' }
  else if (!nativeHls && volumeWritable(media)) { try { media.volume = 0 } catch { /* read-only */ } path = 'volume' }
  stageLog('film:fade-in', { path, ms, after: 'ad' })
  let played: Promise<void> | undefined
  try { played = media.play() as Promise<void> | undefined } catch { played = undefined }
  if (path !== 'none') {
    fadingIn.add(media)
    void fadeMedia(media, 1, ms, 'film').finally(() => {
      fadingIn.delete(media)
      if (path === 'volume') { try { media.volume = 1 } catch { /* read-only */ } }
    })
  }
  return played
}
