/**
 * iOS / iPadOS WebKit phones only (0.5.7.11, owner on the physical iPhone 8 Plus, iOS 15/16 Safari):
 * `?stageAudio=native` (not one MediaElementAudioSourceNode) played the intro and the ad clean, the default Web Audio
 * route (`<video>` → MediaElementAudioSourceNode → GainNode) crackled even after the 48 kHz / anchor / SPA fixes of
 * 0.5.7.9 and 0.5.7.10. MediaElementAudioSourceNode is therefore never built on those phones any more
 * (mobileAudioFade.routeThroughGain refuses it) and the intro's sound — the one layer that must fade out at a moment
 * nobody knows in advance (the film / ad is ready) — comes from a decoded buffer instead:
 *
 *   Media Node `…/intro/<kind>/<version>.m4a` (audio only, AAC 48 kHz, CORS, same intro-view token as the clip)
 *     → fetch (when the page opens, long before ▶) → OfflineAudioContext.decodeAudioData (no gesture needed)
 *     → at ▶: AudioBufferSourceNode → GainNode → stage AudioContext, while the intro `<video>` plays `muted`.
 *
 * The buffer follows the picture: it starts at the clip's `currentTime` on every `playing`, stops on `pause` /
 * `waiting` / `ended` / `emptied`, is re-aligned when it drifts away from the clip, and `fadeOut()` ramps its gain to
 * 0 (equal power) before CinemaIntro pauses the clip. Anything not ready at ▶ (no .m4a on that node — e.g. a custom
 * intro synced before 2.5.1 —, a failed fetch / decode, no stage context, profile `native`) is an honest `native`
 * intro: the clip plays its own sound, nothing pretends to fade a read-only `volume`, and the show is never held.
 * No byte of it goes through VPS1 / VPS2: the URL is the Media Node URL of the admin intro config.
 *
 * Desktop browsers, Android phones and the Smart TV portal never use this module (`iosStagePhone()` is false there).
 */
import type { IntroConfig } from '@/lib/cinemaIntro'
import { fadeOutCurve } from '@/lib/cinemaIntro'
import { FADE_LOOKAHEAD_S, STAGE_SAMPLE_RATE, adoptStageNode, iosStagePhone, stageAudioContext, stageAudioMode } from '@/lib/mobileAudioFade'
import { stageLog } from '@/lib/mobileStageLog'

/** The intro's audio-only file is ~250 KB (15 s AAC 128 kb/s); anything far bigger is not that file. */
export const INTRO_AUDIO_MAX_BYTES = 2 * 1024 * 1024
export const INTRO_AUDIO_TIMEOUT_MS = 10_000
/** The buffer is re-aligned when it is this far from the clip's own clock (a stall the `waiting` event missed). */
export const INTRO_DRIFT_S = 0.25
/** A buffer start / stop ramps over this (no click on the first sample: the clip has sound from its first frame). */
export const INTRO_EDGE_S = 0.03

const NODE_INTRO_MP4 = /^(https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/intro\/(?:default|custom)\/[0-9A-Za-z]{1,64})\.mp4(\?[^#]*)?$/

/** The audio-only sibling of the intro clip on the same Media Node (same token), or null. */
export function introAudioUrl(config: Pick<IntroConfig, 'video_url'> | null | undefined): string | null {
  const match = NODE_INTRO_MP4.exec(config?.video_url || '')
  return match ? match[1] + '.m4a' + (match[2] || '') : null
}
/** Content-addressed files: the token changes with every config answer, the bytes never do. */
const keyOf = (url: string) => url.split('?')[0]

type BufferLike = { duration: number }
type DecodeContext = { decodeAudioData(data: ArrayBuffer, ok?: (b: BufferLike) => void, fail?: (e: unknown) => void): Promise<BufferLike> | void }
type DecodeClass = new (channels: number, length: number, rate: number) => DecodeContext
type Warm = { key: string; state: 'loading' | 'ready' | 'failed'; buffer: BufferLike | null; reason: string; done: Promise<void> }
let warm: Warm | null = null

function decodeClass(): DecodeClass | null {
  const scope = globalThis as unknown as { OfflineAudioContext?: DecodeClass; webkitOfflineAudioContext?: DecodeClass }
  return scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext ?? null
}

/** decodeAudioData in its promise form (Safari 14.1+) and its callback form (older WebKit). */
function decode(context: DecodeContext, data: ArrayBuffer): Promise<BufferLike> {
  return new Promise<BufferLike>((resolve, reject) => {
    try {
      const result = context.decodeAudioData(data, resolve, reject)
      if (result && typeof (result as Promise<BufferLike>).then === 'function') (result as Promise<BufferLike>).then(resolve, reject)
    } catch (error) { reject(error) }
  })
}

async function load(url: string, fetcher: typeof fetch): Promise<BufferLike> {
  const Decoder = decodeClass()
  if (!Decoder) throw new Error('no-offline-context')
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), INTRO_AUDIO_TIMEOUT_MS) : undefined
  try {
    const response = await fetcher(url, { mode: 'cors', credentials: 'omit', signal: controller?.signal })
    if (!response.ok) throw new Error('http-' + response.status)
    const length = Number(response.headers?.get?.('content-length') || 0)
    if (length > INTRO_AUDIO_MAX_BYTES) throw new Error('too-large')
    const data = await response.arrayBuffer()
    if (!data || data.byteLength < 32 || data.byteLength > INTRO_AUDIO_MAX_BYTES) throw new Error('bad-size')
    // Decoded at the stage rate (48 kHz, like every stream of the platform): the realtime context never resamples it.
    const buffer = await decode(new Decoder(2, 1, STAGE_SAMPLE_RATE), data)
    if (!buffer || !(buffer.duration > 0)) throw new Error('empty')
    return buffer
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Phones on iOS WebKit, profile not `native`: fetches and decodes the intro's audio once per clip version (the page
 * opens long before ▶, so it is ready at the tap). Safe to call on every config answer. Never throws.
 */
export function warmIntroAudio(config: Pick<IntroConfig, 'video_url'> | null | undefined, fetcher: typeof fetch | undefined = typeof fetch === 'function' ? fetch.bind(globalThis) : undefined): Promise<void> {
  try {
    if (!iosStagePhone() || stageAudioMode() !== 'buffer' || !fetcher) return Promise.resolve()
    const url = introAudioUrl(config)
    if (!url) return Promise.resolve()
    const key = keyOf(url)
    if (warm && warm.key === key && warm.state !== 'failed') return warm.done
    const entry: Warm = { key, state: 'loading', buffer: null, reason: 'loading', done: Promise.resolve() }
    warm = entry
    stageLog('intro:audio-warm', { state: 'loading' })
    entry.done = load(url, fetcher).then((buffer) => {
      entry.state = 'ready'; entry.buffer = buffer; entry.reason = 'ready'
      stageLog('intro:audio-warm', { state: 'ready', duration: Math.round(buffer.duration * 100) / 100 })
    }, (error: unknown) => {
      entry.state = 'failed'; entry.reason = String((error as { message?: string })?.message || (error as { name?: string })?.name || 'failed').slice(0, 40)
      stageLog('intro:audio-warm', { state: 'failed', reason: entry.reason })
    })
    return entry.done
  } catch {
    return Promise.resolve()
  }
}

/** Tests: forget the decoded intro audio. */
export function resetIntroAudioForTests(): void {
  warm = null
}

export type IntroAudioPath = 'buffer' | 'native'
export interface IntroBufferAudio {
  readonly path: 'buffer'
  /** Equal-power gain ramp to 0 over `ms`, then the source stops; resolves when it is done. */
  fadeOut(ms: number): Promise<void>
  /** Listeners off, source stopped, nodes disconnected (CinemaIntro unmount / a refused play). */
  dispose(): void
}
export type IntroAudioDecision = IntroBufferAudio | { readonly path: 'native'; readonly reason: string }

type Param = { value: number; setValueAtTime(v: number, t: number): unknown; linearRampToValueAtTime(v: number, t: number): unknown; cancelScheduledValues(t: number): unknown; setValueCurveAtTime?(c: Float32Array, t: number, d: number): unknown }
type Gain = { gain: Param; connect(node: unknown): unknown; disconnect?(): unknown }
type Source = { buffer: unknown; connect(node: unknown): unknown; disconnect?(): unknown; start(when?: number, offset?: number): unknown; stop?(when?: number): unknown }
type Stage = { state: string; currentTime: number; destination: unknown; resume?(): Promise<void>; createGain(): Gain; createBufferSource?(): Source }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))
const MEDIA_EVENTS = ['playing', 'pause', 'waiting', 'ended', 'emptied', 'timeupdate'] as const

/**
 * Decides the intro's sound at its start (inside the ▶ flow, synchronously: nothing is awaited). `buffer`: the clip
 * must play `muted` (the caller starts it so) and this object plays its sound; `native`: the clip plays its own sound.
 */
export function attachIntroBuffer(media: HTMLMediaElement, config: Pick<IntroConfig, 'video_url'> | null | undefined): IntroAudioDecision {
  const native = (reason: string): IntroAudioDecision => ({ path: 'native', reason })
  if (stageAudioMode() !== 'buffer') return native('profile-' + stageAudioMode())
  const url = introAudioUrl(config)
  if (!url) return native('no-audio-url')
  if (!warm || warm.key !== keyOf(url)) { void warmIntroAudio(config); return native('buffer-missing') }
  if (warm.state !== 'ready' || !warm.buffer) return native('buffer-' + warm.state)
  const stage = stageAudioContext() as Stage | null
  if (!stage || typeof stage.createBufferSource !== 'function') return native('no-context')
  const buffer = warm.buffer
  let gain: Gain
  try {
    gain = stage.createGain()
    gain.gain.setValueAtTime(0, stage.currentTime)
    gain.connect(stage.destination)
    adoptStageNode(gain)
  } catch {
    return native('graph-refused')
  }
  let source: Source | null = null
  let startedAt = 0
  let startedOffset = 0
  let ending = false
  let disposed = false

  const stopSource = (edge = INTRO_EDGE_S) => {
    const old = source
    source = null
    if (!old) return
    try {
      const now = stage.currentTime
      gain.gain.cancelScheduledValues(now)
      gain.gain.setValueAtTime(gain.gain.value, now)
      gain.gain.linearRampToValueAtTime(0, now + edge)
      old.stop?.(now + edge + 0.01)
    } catch { try { old.stop?.() } catch { /* already stopped */ } }
    setTimeout(() => { try { old.disconnect?.() } catch { /* gone */ } }, (edge + 0.05) * 1000)
  }
  const startSource = (why: string) => {
    if (disposed || ending || source || media.paused) return
    const offset = (media.currentTime || 0) + FADE_LOOKAHEAD_S
    if (!(offset < buffer.duration - 0.05)) return
    if (stage.state !== 'running') void stage.resume?.()?.catch?.(() => {})
    try {
      const next = stage.createBufferSource!()
      next.buffer = buffer
      next.connect(gain)
      const t = stage.currentTime + FADE_LOOKAHEAD_S
      gain.gain.cancelScheduledValues(stage.currentTime)
      gain.gain.setValueAtTime(0, t)
      gain.gain.linearRampToValueAtTime(1, t + INTRO_EDGE_S)
      next.start(t, offset)
      source = next
      startedAt = t
      startedOffset = offset
      stageLog('intro:audio-sync', { on: why, offset: Math.round(offset * 1000) / 1000, path: 'buffer', ctxState: stage.state })
    } catch {
      // The engine refused the source: the clip's own sound takes over at once (never a silent intro).
      source = null
      stageLog('intro:audio', { path: 'native', reason: 'source-refused' })
      dispose()
      try { media.muted = false } catch { /* read-only */ }
    }
  }
  const onEvent = (event: Event) => {
    switch (event.type) {
      case 'playing': startSource('playing'); break
      case 'pause': case 'waiting': case 'ended': case 'emptied': stopSource(); break
      case 'timeupdate': {
        if (!source || stage.state !== 'running' || ending) break
        const expected = startedOffset + (stage.currentTime - startedAt)
        if (Math.abs((media.currentTime || 0) - expected) > INTRO_DRIFT_S) { stopSource(); startSource('drift') }
        break
      }
    }
  }
  MEDIA_EVENTS.forEach((name) => media.addEventListener(name, onEvent))
  function dispose() {
    if (disposed) return
    disposed = true
    MEDIA_EVENTS.forEach((name) => media.removeEventListener(name, onEvent))
    stopSource()
    setTimeout(() => { try { gain.disconnect?.() } catch { /* gone */ } }, 100)
  }
  // The clip may already be playing (a re-render): follow it from now on.
  if (!media.paused) startSource('attach')

  return {
    path: 'buffer',
    fadeOut(ms: number): Promise<void> {
      if (ending) return sleep(0)
      ending = true
      const live = source
      const now = stage.currentTime
      const from = live ? Math.max(0, Math.min(1, gain.gain.value)) : 0
      stageLog('audio:fade', { media: 'intro', from: Math.round(from * 100) / 100, to: 0, ms, path: 'buffer', ctxState: stage.state, playing: !!live })
      if (!live || ms <= 0) { stopSource(); return sleep(ms) }
      const t0 = now + FADE_LOOKAHEAD_S
      const span = ms / 1000
      try {
        gain.gain.cancelScheduledValues(now)
        gain.gain.setValueAtTime(from, now)
        gain.gain.setValueAtTime(from, t0)
        if (typeof gain.gain.setValueCurveAtTime === 'function') {
          const steps = Math.max(32, Math.min(128, Math.round(ms / 8)))
          const curve = new Float32Array(steps)
          for (let i = 0; i < steps; i++) curve[i] = from * fadeOutCurve(i / (steps - 1))
          gain.gain.setValueCurveAtTime(curve, t0, span)
        } else gain.gain.linearRampToValueAtTime(0, t0 + span)
        live.stop?.(t0 + span + 0.02)
      } catch { stopSource() }
      return sleep(ms + FADE_LOOKAHEAD_S * 1000).then(() => { if (source === live) source = null })
    },
    dispose,
  }
}
