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
 * - an element is routed at most once (the source node is permanent) and only with a context unlocked in a tap;
 * - the FILM is never routed here when it is iOS native HLS (`.m3u8` in <video>): WebKit's AVPlayer pipeline
 *   may then play silence. The outgoing layer reaches gain 0 before `film.muted = false` instead;
 * - without Web Audio (or not routable) a writable `volume` is ramped; otherwise the fade is a timed no-op,
 *   so the caller's order (fade, THEN pause / switch) stays the same everywhere.
 * Desktop browsers and the Smart TV portal never call this module.
 *
 * Release 0.5.7.9 (TZ «iPhone audio crackle / TG seek / intro fade», physical iPhone 8 Plus, iOS 15/16):
 * - crackle at the start of the intro and the ad (the ONLY two routed elements; the non-routed film was clean): the
 *   context was born at whatever rate the idle hardware had and got a 22050 Hz unlock buffer, while every stream of
 *   the platform is AAC 48 kHz (DIAG-STEP1: intro, ad, films). WebKit resamples a MediaElementAudioSource in real time
 *   and glitches whenever the rates differ (bugs.webkit.org 215314 / 154538). The stage context is now created at
 *   STAGE_SAMPLE_RATE (48 kHz) and the unlock buffer uses the context's own rate;
 * - no fade-out on iOS (intro cut at 100 %): a context created in the tap is `suspended` for a few ms and the
 *   synchronous route of the intro was refused for good (`state !== 'running'`). A context whose resume() was asked
 *   for in the tap now routes at once (its sound flows as soon as it runs);
 * - every ramp starts from the level the gain really has NOW (anchor `setValueAtTime`) after a short lookahead, and a
 *   second fade to the same target (the ad's tail fade, then its `ended`) joins the running one instead of restarting;
 * - a profile switch for the owner's A/B on the real phone (`?stageAudio=native|gain|reset`, kept in localStorage):
 *   `native` never builds a MediaElementAudioSource (honest `path: 'none'` fades on iOS), `gain` is the default.
 *
 * Release 0.5.7.11 (owner on the physical iPhone 8 Plus: `?stageAudio=native` clean, the default Web Audio route still
 * crackling after 0.5.7.9 and 0.5.7.10): on iOS / iPadOS WebKit phones (`iosStagePhone()`) a MediaElementAudioSourceNode
 * is NEVER built any more — not for the intro, not for the ad, not for the film, whatever the profile says
 * (`routeThroughGain` refuses, logged `audio:route-refused`). Their stage audio mode (`stageAudioMode()`) is:
 *   - `buffer` (default, also `?stageAudio=reset` / a stored `gain`): the intro's sound is a decoded AudioBuffer
 *     (introBufferAudio.ts: AudioBufferSourceNode → GainNode, the clip `muted`) and fades out; the ad plays its own
 *     sound natively with the fades baked into the file by the Media Node (kinomap-node 2.5.1 `afade`);
 *   - `native` (`?stageAudio=native`): no Web Audio at all, every layer plays its own sound (A/B reference).
 * In `buffer` mode the ▶ tap also starts a silent, looping, unmuted HTML <audio> (generated in the page, no network)
 * until the intro's sound is over: iOS then keeps the page in its media-playback audio session, so the buffered intro
 * is not silenced by the ring / silent switch (Web Audio alone is «ambient» there) and the session does not switch
 * category at the intro → ad joint. Android phones keep the `gain` route of 0.5.7.10 unchanged.
 */
import { corsClean, fadeInCurve, fadeOutCurve, rampVolume } from '@/lib/cinemaIntro'
import { mobileStageEnabled, stageLog } from '@/lib/mobileStageLog'

/** Intro audio fade-out before it is paused / unmounted (600–900 ms, the visual fade runs with it). */
export const INTRO_FADE_OUT_MS = 750
/** Ad audio fade-in once its picture really moves (400–600 ms). */
export const AD_FADE_IN_MS = 500
/** Ad audio fade-out BEFORE `media.pause()` (350–500 ms). */
export const AD_FADE_OUT_MS = 420
/** Film audio fade-in when it resumes after an ad break (same as the intro → film joint of VideoPlayer). */
export const FILM_FADE_IN_MS = 600
/** Every intro / ad / film of the platform is AAC 48 kHz: the stage context runs at the same rate (no resampling). */
export const STAGE_SAMPLE_RATE = 48000
/** Ramps start this far ahead of `currentTime` (never inside the render quantum being played). */
export const FADE_LOOKAHEAD_S = 0.02

export type StageAudioProfile = 'gain' | 'native'
export const STAGE_AUDIO_PROFILE_KEY = 'kinosota.stageAudio'

/**
 * The phone's stage-audio profile. Default `gain` (Web Audio fades). The owner's A/B on a real phone: open any page
 * with `?stageAudio=native` (no MediaElementAudioSource at all) or `?stageAudio=gain`; `?stageAudio=reset` forgets it.
 */
export function stageAudioProfile(): StageAudioProfile {
  try {
    const store = typeof localStorage === 'undefined' ? null : localStorage
    const query = typeof location === 'undefined' ? '' : new URLSearchParams(location.search).get('stageAudio') || ''
    if (query === 'reset') store?.removeItem(STAGE_AUDIO_PROFILE_KEY)
    else if (query === 'native' || query === 'gain') store?.setItem(STAGE_AUDIO_PROFILE_KEY, query)
    return store?.getItem(STAGE_AUDIO_PROFILE_KEY) === 'native' ? 'native' : 'gain'
  } catch {
    return 'gain'
  }
}

/**
 * iPhone / iPod / iPad (also iPadOS posing as a Mac) inside the phone stage (`isMobileBrowser() && !isSmartTvClient()`):
 * every browser there is WebKit, and its MediaElementAudioSourceNode crackles (0.5.7.11).
 */
export function iosStagePhone(): boolean {
  try {
    if (!mobileStageEnabled() || typeof navigator === 'undefined') return false
    const ua = navigator.userAgent || ''
    return /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1)
  } catch {
    return false
  }
}

export type StageAudioMode = 'gain' | 'buffer' | 'native'
/** What the stage really does on this device: iOS phones never `gain` (see the 0.5.7.11 note above). */
export function stageAudioMode(): StageAudioMode {
  const profile = stageAudioProfile()
  if (profile === 'native') return 'native'
  return iosStagePhone() ? 'buffer' : 'gain'
}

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
  sampleRate?: number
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
/** resume() was asked for inside a user gesture: a still `suspended` context runs within a few ms. */
let resumeRequested = false
let routes = new WeakMap<HTMLMediaElement, GainRoute>()
/** The graph nodes of the current context (disconnected when the context is dropped). */
let graph: { disconnect?(): unknown }[] = []
/**
 * 0.5.7.9b (owner, iPhone 8 Plus: a cold URL started clean, the same film opened by an in-site (SPA) link crackled):
 * the context was a module singleton living as long as the tab — created for the first viewing, kept running across
 * route changes with the previous player's intro / ad sources still wired into it, and possibly `interrupted` by
 * iOS meanwhile. Now every mounted phone player holds the context (retain / release): when the last one unmounts the
 * context is closed and its graph disconnected, so the next ▶ tap builds a fresh 48 kHz context exactly like a cold
 * page load. A context found in any state but running / suspended at the tap is replaced as well.
 */
let holders = 0

/** iOS `buffer` mode: the silent unmuted HTML <audio> that keeps the media-playback audio session (see above). */
let sessionHold: HTMLAudioElement | null = null
let silentUrl: string | null = null
let holdTimer: ReturnType<typeof setTimeout> | undefined
/** The hold never outlives the intro's sound (a 15 s clip): no intro, no buffer → it ends by itself. */
export const SESSION_HOLD_MAX_MS = 30_000
function silentWavUrl(): string | null {
  if (silentUrl) return silentUrl
  try {
    const rate = STAGE_SAMPLE_RATE, frames = rate / 2, bytes = frames * 2
    const view = new DataView(new ArrayBuffer(44 + bytes))
    const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)) }
    text(0, 'RIFF'); view.setUint32(4, 36 + bytes, true); text(8, 'WAVE'); text(12, 'fmt ')
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true)
    view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, bytes, true)
    silentUrl = URL.createObjectURL(new Blob([view.buffer], { type: 'audio/wav' }))
    return silentUrl
  } catch { return null }
}
/** Inside the ▶ tap only (iOS `buffer` mode). Never throws; a refused play() simply leaves no hold. */
function holdPlaybackSession(): void {
  if (sessionHold || typeof Audio === 'undefined') return
  const url = silentWavUrl()
  if (!url) return
  try {
    const el = new Audio()
    el.loop = true
    el.preload = 'auto'
    el.setAttribute('playsinline', '')
    el.setAttribute('x-webkit-airplay', 'deny')
    el.src = url
    sessionHold = el
    clearTimeout(holdTimer)
    holdTimer = setTimeout(() => releasePlaybackSession('timeout'), SESSION_HOLD_MAX_MS)
    const played = el.play() as Promise<void> | undefined
    played?.catch?.(() => { if (sessionHold === el) sessionHold = null; stageLog('audio:session', { hold: false, reason: 'refused' }) })
    stageLog('audio:session', { hold: true })
  } catch { sessionHold = null }
}
/** The intro's buffered sound is over (or never started): the hold ends, the ad / film own the session from now on. */
export function releasePlaybackSession(reason = 'intro-done'): void {
  const el = sessionHold
  sessionHold = null
  clearTimeout(holdTimer)
  if (!el) return
  try { el.pause(); el.removeAttribute('src'); el.load() } catch { /* jsdom */ }
  stageLog('audio:session', { hold: false, reason })
}

function dropContext(reason: string): void {
  const old = ctx
  ctx = null
  resumeRequested = false
  routes = new WeakMap()
  releasePlaybackSession(reason)
  for (const node of graph.splice(0)) { try { node.disconnect?.() } catch { /* already gone */ } }
  if (!old) return
  stageLog('audio:close', { reason, state: old.state })
  try { void (old as { close?(): Promise<void> }).close?.()?.catch?.(() => {}) } catch { /* closed */ }
}

/** Phones: a player mounted (it may route its intro / ad into the stage context). */
export function retainStageAudio(): void {
  holders++
}

/** Phones: a player unmounted; the last one closes the stage context (a fresh one is made at the next ▶ tap). */
export function releaseStageAudio(): void {
  holders = Math.max(0, holders - 1)
  if (holders === 0) dropContext('player-unmounted')
}

/** The entry bundle this page runs (diagnostics: an old tab keeps the bundle of the build it was opened with). */
export function stageBuild(): string {
  try {
    const src = typeof document === 'undefined' ? '' : document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]')?.getAttribute('src') || ''
    return /index-([\w-]+)\.js/.exec(src)?.[1] ?? 'dev'
  } catch { return 'unknown' }
}

type ContextOptions = { latencyHint?: string; sampleRate?: number }
type ContextClass = new (options?: ContextOptions) => ContextLike
function contextClass(): ContextClass | null {
  const scope = globalThis as unknown as { AudioContext?: ContextClass; webkitAudioContext?: ContextClass }
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

/** 48 kHz first (no resampling of the 48 kHz streams); an engine that refuses an option gets the next simpler form. */
function createContext(Context: ContextClass): ContextLike {
  // latencyHint 'playback' is the 0.5.7.8 value, kept as it was (no new guess): the fix here is the sample rate.
  for (const options of [{ latencyHint: 'playback', sampleRate: STAGE_SAMPLE_RATE }, { latencyHint: 'playback' }] as ContextOptions[]) {
    try { return new Context(options) } catch { /* option not supported */ }
  }
  return new Context()
}

/**
 * Inside the ▶ tap, before any await: creates (once) and resumes the stage AudioContext and plays one silent
 * frame (the iOS unlock). True when a context exists. Profile `native`: nothing is created.
 */
export function unlockStageAudio(): boolean {
  const profile = stageAudioProfile()
  const mode = stageAudioMode()
  if (profile === 'native') { stageLog('audio:unlock', { profile, mode, state: 'none' }); return false }
  const Context = contextClass()
  if (!Context) return false
  try {
    // iOS may leave a context `interrupted` (another app / call / Siri took the audio session) or closed.
    if (ctx && ctx.state !== 'running' && ctx.state !== 'suspended') dropContext('state-' + ctx.state)
    if (!ctx) ctx = createContext(Context)
    if (ctx.state !== 'running') { resumeRequested = true; void ctx.resume?.()?.catch?.(() => {}) }
    // The iOS unlock: one silent frame at the context's OWN rate (the old 22050 Hz buffer forced a resampler).
    const buffer = ctx.createBuffer?.(1, 1, ctx.sampleRate || STAGE_SAMPLE_RATE)
    const source = ctx.createBufferSource?.()
    if (buffer && source) { source.buffer = buffer; source.connect(ctx.destination); source.start(0) }
    if (mode === 'buffer') holdPlaybackSession()
    stageLog('audio:unlock', { state: ctx.state, sampleRate: ctx.sampleRate ?? null, profile, mode, build: stageBuild(), holders })
    return true
  } catch {
    return !!ctx
  }
}

export function stageAudioState(): string {
  return ctx?.state ?? 'none'
}

/** iOS `buffer` mode (introBufferAudio.ts): the stage context unlocked in the ▶ tap, or null. */
export function stageAudioContext(): unknown {
  if (!ctx || ctx.state === 'closed' || (ctx.state !== 'running' && !resumeRequested)) return null
  return ctx
}

/** A node built on the stage context outside this module: disconnected with the context. */
export function adoptStageNode(node: unknown): void {
  if (node && typeof node === 'object') graph.push(node as { disconnect?(): unknown })
}

/** Tests: forget the context and the routes. */
export function resetStageAudioForTests(): void {
  ctx = null
  resumeRequested = false
  routes = new WeakMap()
  graph = []
  holders = 0
  sessionHold = null
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * Routes a CORS-clean element through a GainNode of the stage context (once per element). null when it may
 * not be routed: profile `native`, no context unlocked in a tap (running, or its resume() asked for in the tap),
 * no CORS mode, or the engine refused.
 */
export function routeThroughGain(media: HTMLMediaElement | null | undefined, label = 'media'): GainRoute | null {
  if (!media) return null
  const existing = routes.get(media)
  if (existing) return existing
  if (stageAudioProfile() === 'native') return null
  // 0.5.7.11: iOS / iPadOS WebKit phones never get a MediaElementAudioSourceNode (the owner's crackle, intro and ad).
  if (iosStagePhone()) { stageLog('audio:route-refused', { media: label, reason: 'ios-webkit', path: 'native' }); return null }
  if (!ctx || ctx.state === 'closed' || (ctx.state !== 'running' && !resumeRequested) || !corsClean(media)) return null
  const context = ctx
  try {
    const source = context.createMediaElementSource(media)
    const node = context.createGain()
    source.connect(node)
    node.connect(context.destination)
    graph.push(source as { disconnect?(): unknown }, node as { disconnect?(): unknown })
    const start = typeof node.gain.value === 'number' ? node.gain.value : 1
    let level = start
    // Our own model of what the gain does: AudioParam.value lags behind the schedule until the render thread runs (the
    // live log once read «from 1 to 1» right after set(0)). A ramp starts from at(now), never from the lagging getter.
    let sched = { from: start, to: start, t0: 0, t1: 0 }
    let active: { target: number; until: number; done: Promise<void> } | null = null
    const at = (t: number) => {
      if (t <= sched.t0) return sched.from
      if (t >= sched.t1) return sched.to
      const p = (t - sched.t0) / (sched.t1 - sched.t0)
      return sched.to > sched.from ? sched.from + (sched.to - sched.from) * fadeInCurve(p) : sched.to + (sched.from - sched.to) * fadeOutCurve(p)
    }
    const route: GainRoute = {
      webAudio: true,
      get level() { return level },
      set(value: number) {
        level = value
        active = null
        const t = context.currentTime
        sched = { from: value, to: value, t0: t, t1: t }
        try { node.gain.cancelScheduledValues(t); node.gain.setValueAtTime(value, t) } catch { node.gain.value = value }
      },
      fadeTo(target: number, ms: number) {
        if (context.state !== 'running') void context.resume?.()?.catch?.(() => {})
        // A second fade to the same target while one runs (the ad's tail fade, then its `ended`) joins it: the old code
        // cancelled it half-way and restarted «from 0.7», an audible break.
        if (active && active.target === target && Date.now() < active.until) {
          stageLog('audio:fade-join', { media: label, to: target, ms, path: 'gain', ctxState: context.state })
          return active.done
        }
        const now = context.currentTime
        const from = at(now)
        level = target
        if (Math.abs(target - from) < 0.001) {
          // Already there (the tail fade reached 0 before `ended`): nothing is re-scheduled, nothing restarts.
          stageLog('audio:fade-skip', { media: label, at: Math.round(from * 100) / 100, to: target, path: 'gain', ctxState: context.state })
          active = null
          return Promise.resolve()
        }
        stageLog('audio:fade', { media: label, from: Math.round(from * 100) / 100, to: target, ms, path: 'gain', ctxState: context.state, sampleRate: context.sampleRate ?? null })
        const t0 = now + FADE_LOOKAHEAD_S
        try {
          // Anchor: the param holds the level it really has now until the ramp begins (no jump, no click).
          node.gain.cancelScheduledValues(now)
          node.gain.setValueAtTime(from, now)
          if (ms <= 0) {
            node.gain.setValueAtTime(target, t0)
            sched = { from: target, to: target, t0, t1: t0 }
            active = null
            return Promise.resolve()
          }
          const steps = Math.max(32, Math.min(128, Math.round(ms / 8)))
          const curve = new Float32Array(steps)
          const rising = target > from
          for (let i = 0; i < steps; i++) {
            const p = i / (steps - 1)
            curve[i] = rising ? from + (target - from) * fadeInCurve(p) : target + (from - target) * fadeOutCurve(p)
          }
          if (typeof node.gain.setValueCurveAtTime === 'function') node.gain.setValueCurveAtTime(curve, t0, ms / 1000)
          else node.gain.linearRampToValueAtTime(target, t0 + ms / 1000)
        } catch { node.gain.value = target }
        sched = { from, to: target, t0, t1: t0 + ms / 1000 }
        const wait = ms + FADE_LOOKAHEAD_S * 1000
        const done = sleep(wait)
        const mine = { target, until: Date.now() + wait, done }
        active = mine
        void done.then(() => { if (active === mine) active = null })
        return done
      },
    }
    routes.set(media, route)
    stageLog('audio:route', { media: label, ctxState: context.state, sampleRate: context.sampleRate ?? null })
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

const volumeFades = new WeakMap<HTMLMediaElement, { target: number; until: number; done: Promise<void> }>()

/**
 * Fades `media` to `target` over `ms`: through its gain route when it has one, else by its writable
 * `volume`, else it just waits `ms` (iOS without Web Audio: logged honestly as `path: 'none'`, nothing fades) — the
 * caller pauses / switches afterwards. A second fade to the same target while one runs joins it.
 */
export function fadeMedia(media: HTMLMediaElement | null | undefined, target: number, ms: number, label = 'media'): Promise<void> {
  if (!media) return Promise.resolve()
  const route = routes.get(media)
  if (route) return route.fadeTo(target, ms)
  const running = volumeFades.get(media)
  if (running && running.target === target && Date.now() < running.until) {
    stageLog('audio:fade-join', { media: label, to: target, ms, path: 'volume' })
    return running.done
  }
  if (volumeWritable(media)) {
    stageLog('audio:fade', { media: label, from: Math.round(media.volume * 100) / 100, to: target, ms, path: 'volume', ctxState: stageAudioState() })
    const from = media.volume
    const done = rampVolume(media, ms, target > from ? fadeInCurve : fadeOutCurve, target > from ? target : from).done
    const mine = { target, until: Date.now() + ms, done }
    volumeFades.set(media, mine)
    void done.then(() => { if (volumeFades.get(media) === mine) volumeFades.delete(media) }, () => {})
    return done
  }
  // iOS phones (0.5.7.11): the layer plays its own sound natively (`audio: 'native'`), nothing fades a read-only volume.
  stageLog('audio:fade', { media: label, to: target, ms, path: 'none', audio: iosStagePhone() ? 'native' : 'none', ctxState: stageAudioState(), profile: stageAudioProfile() })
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
