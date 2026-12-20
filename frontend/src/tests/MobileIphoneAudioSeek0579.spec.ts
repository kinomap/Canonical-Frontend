/**
 * Release 0.5.7.9 (TZ-mobile-iphone-audio-crackle-tg-seek-intro-fade.md), phones only — owner acceptance on a
 * physical iPhone 8 Plus (iOS 15/16) failed on 0.5.7.8:
 *  1. intro + ad crackle at their start (the only two elements routed through MediaElementAudioSource);
 *  2. TG films do not seek in the small inline stage (and late in fullscreen);
 *  3. the intro cuts into the ad without a fade-out.
 * These specs pin the code side; the sound itself can only be judged on the real phone (accepted_at stays null).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import videoSource from '@/components/VideoPlayer.vue?raw'
import adSource from '@/components/AdPlaybackContainer.vue?raw'
import introSource from '@/components/CinemaIntro.vue?raw'
import torrentSource from '@/components/TorrentPlayer.vue?raw'
import audioSource from '@/lib/mobileAudioFade.ts?raw'
import {
  FADE_LOOKAHEAD_S, INTRO_FADE_OUT_MS, STAGE_AUDIO_PROFILE_KEY, STAGE_SAMPLE_RATE, fadeMedia, resetStageAudioForTests,
  routeThroughGain, stageAudioProfile, unlockStageAudio,
} from '@/lib/mobileAudioFade'
import { clearStageLog, stageLogEntries } from '@/lib/mobileStageLog'

vi.mock('@/lib/cinemaIntro', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cinemaIntro')>()), loadIntroConfig: vi.fn(async () => {}) }))
vi.mock('@/components/AdPlaybackContainer.vue', async () => {
  const { defineComponent, ref } = await import('vue')
  return { default: defineComponent({ setup(_p, { expose }) { expose({ preroll: ref('none'), playing: ref(false), blocked: ref(false), busy: ref(false), tick: () => {}, unlock: () => {} }); return () => null } }) }
})
import VideoPlayer from '@/components/VideoPlayer.vue'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
// 0.5.7.11: the MediaElementAudioSource gain route lives on Android phones only (iOS never builds one, see
// MobileIosStageAudioBuffer05711.spec.ts): its fade mechanics are pinned on an Android phone from here on.
const ANDROID = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: 5 })

type Call = [string, ...unknown[]]
class Param {
  value = 1
  calls: Call[] = []
  setValueAtTime(v: number, t: number) { this.calls.push(['set', v, t]); return this }
  cancelScheduledValues(t: number) { this.calls.push(['cancel', t]); return this }
  linearRampToValueAtTime(v: number, t: number) { this.calls.push(['linear', v, t]); return this }
  setValueCurveAtTime(c: Float32Array, t: number, d: number) { this.calls.push(['curve', c[0], c[c.length - 1], t, d]); return this }
}
class FakeContext {
  static made: FakeContext[] = []
  state = 'suspended'
  currentTime = 0
  sampleRate: number
  destination = {}
  options: unknown
  buffers: number[][] = []
  gains: Param[] = []
  constructor(options?: { sampleRate?: number }) { this.options = options; this.sampleRate = options?.sampleRate ?? 44100; FakeContext.made.push(this) }
  resume() { return Promise.resolve() }
  createGain() { const gain = new Param(); this.gains.push(gain); return { gain, connect() { return this } } }
  createMediaElementSource() { return { connect() { return this } } }
  createBuffer(channels: number, length: number, rate: number) { this.buffers.push([channels, length, rate]); return {} }
  createBufferSource() { return { buffer: null, connect() { return this }, start() { return undefined } } }
}
const setContext = (c: unknown) => { (globalThis as { AudioContext?: unknown }).AudioContext = c }
const cors = () => { const v = document.createElement('video'); v.crossOrigin = 'anonymous'; return v }
const events = (name: string) => stageLogEntries().filter((e) => e.event === name)

beforeEach(() => { device(IPHONE); clearStageLog(); localStorage.removeItem(STAGE_AUDIO_PROFILE_KEY); FakeContext.made = [] })
afterEach(() => {
  resetStageAudioForTests(); delete (globalThis as { AudioContext?: unknown }).AudioContext
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.removeItem(STAGE_AUDIO_PROFILE_KEY)
})

describe('Defect 1: the stage context runs at the streams\' 48 kHz, no 22050 Hz unlock buffer', () => {
  it('created with sampleRate 48000 (latencyHint unchanged) and a one-frame silent buffer at the context rate', () => {
    setContext(FakeContext)
    expect(unlockStageAudio()).toBe(true)
    const c = FakeContext.made[0]
    expect(c.options).toEqual({ latencyHint: 'playback', sampleRate: STAGE_SAMPLE_RATE })
    expect(c.buffers).toEqual([[1, 1, 48000]])
    expect(audioSource).not.toContain('createBuffer?.(1, 1, 22050)')
    expect(events('audio:unlock')[0]).toMatchObject({ sampleRate: 48000, profile: 'gain' })
  })
  it('an engine refusing sampleRate falls back to latencyHint only; the buffer follows the context rate', () => {
    const seen: unknown[] = []
    setContext(class extends FakeContext {
      constructor(o?: { sampleRate?: number; latencyHint?: string }) { if (o?.sampleRate) throw new TypeError('sampleRate'); super(o); seen.push(o) }
    })
    unlockStageAudio()
    expect(seen).toEqual([{ latencyHint: 'playback' }])
    expect(FakeContext.made[0].buffers[0][2]).toBe(44100)
  })
})

describe('Defect 3: a context still `suspended` after the tap routes the intro at once', () => {
  beforeEach(() => device(ANDROID))
  it('route exists although state is suspended (resume asked for in the tap); the fade-out is a real gain ramp', async () => {
    setContext(FakeContext)
    unlockStageAudio()
    expect(FakeContext.made[0].state).toBe('suspended')
    const intro = cors()
    expect(routeThroughGain(intro, 'intro')).not.toBeNull()
    vi.useFakeTimers()
    const done = fadeMedia(intro, 0, INTRO_FADE_OUT_MS, 'intro')
    expect(events('audio:fade').at(-1)).toMatchObject({ media: 'intro', from: 1, to: 0, ms: 750, path: 'gain', ctxState: 'suspended', sampleRate: 48000 })
    await vi.advanceTimersByTimeAsync(INTRO_FADE_OUT_MS + 30)
    await done
  })
  it('without a tap (no resume asked for) a suspended context still refuses: never a mute element', () => {
    setContext(FakeContext)
    expect(routeThroughGain(cors(), 'intro')).toBeNull()
  })
  it('CinemaIntro on a phone never builds a second private AudioContext (attachIntroAudio is desktop only)', () => {
    expect(introSource).toContain("audio = route ? { webAudio: true, fadeOut: (ms: number) => route.fadeTo(0, ms) } : mobileStageEnabled() ? { webAudio: false, fadeOut: (ms: number) => fadeMedia(media, 0, ms, 'intro') } : attachIntroAudio(media)")
  })
})

describe('fadeTo: anchor, lookahead, one fade per target', () => {
  beforeEach(() => device(ANDROID))
  function routed() {
    setContext(FakeContext)
    unlockStageAudio()
    const c = FakeContext.made[0]
    c.state = 'running'
    const media = cors()
    const route = routeThroughGain(media, 'ad')!
    return { c, media, route, gain: c.gains[0] }
  }
  it('cancels, anchors the CURRENT level at now, then ramps from now + lookahead', () => {
    const { c, route, gain } = routed()
    c.currentTime = 3
    route.set(0)
    gain.calls = []
    void route.fadeTo(1, 500)
    expect(gain.calls[0]).toEqual(['cancel', 3])
    expect(gain.calls[1]).toEqual(['set', 0, 3])
    const [kind, first, last, t0, d] = gain.calls[2] as [string, number, number, number, number]
    expect(kind).toBe('curve'); expect(first).toBe(0); expect(last).toBeCloseTo(1, 6)
    expect(t0).toBeCloseTo(3 + FADE_LOOKAHEAD_S, 6); expect(d).toBe(0.5)
  })
  it('a fade interrupted half-way restarts from where the gain really is (not from the lagging getter)', () => {
    const { c, route, gain } = routed()
    void route.fadeTo(0, 400)
    c.currentTime = 0.22
    gain.calls = []
    void route.fadeTo(1, 400)
    const anchor = gain.calls[1] as [string, number, number]
    expect(anchor[0]).toBe('set')
    expect(anchor[1]).toBeGreaterThan(0.2); expect(anchor[1]).toBeLessThan(0.95)
  })
  it('the ad: tail fade then `ended` = ONE `audio:fade`, the second joins it (no restart «from 0.7»)', async () => {
    vi.useFakeTimers()
    const { media } = routed()
    const tail = fadeMedia(media, 0, 420, 'ad')
    await vi.advanceTimersByTimeAsync(200)
    const completion = fadeMedia(media, 0, 420, 'ad')
    expect(completion).toBe(tail)
    expect(events('audio:fade')).toHaveLength(1)
    expect(events('audio:fade-join')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(300)
    await completion
  })
  it('a fade to the level the gain already has is skipped, never logged as a second fade', () => {
    const { route } = routed()
    route.set(0)
    void route.fadeTo(0, 420)
    expect(events('audio:fade')).toHaveLength(0)
    expect(events('audio:fade-skip')).toHaveLength(1)
  })
})

describe('owner A/B on the real phone: ?stageAudio=native|gain|reset', () => {
  it('native: no context, no MediaElementAudioSource; an iOS fade is logged honestly as path none', () => {
    setContext(FakeContext)
    vi.stubGlobal('location', { ...location, search: '?stageAudio=native' })
    expect(stageAudioProfile()).toBe('native')
    expect(unlockStageAudio()).toBe(false)
    expect(FakeContext.made).toHaveLength(0)
    const ad = cors()
    expect(routeThroughGain(ad, 'ad')).toBeNull()
    Object.defineProperty(ad, 'volume', { configurable: true, get: () => 1, set: () => {} })
    void fadeMedia(ad, 0, 420, 'ad')
    expect(events('audio:fade').at(-1)).toMatchObject({ media: 'ad', path: 'none', profile: 'native' })
    vi.stubGlobal('location', { ...location, search: '' })
    expect(stageAudioProfile()).toBe('native')
    vi.stubGlobal('location', { ...location, search: '?stageAudio=reset' })
    expect(stageAudioProfile()).toBe('gain')
  })
})

describe('Block Б: one intro -> ad contract on TG and Torrent', () => {
  it('phones: CinemaIntro gets INTRO_FADE_OUT_MS (750), desktop keeps DISSOLVE_MS; one `intro:fade-out` marker', () => {
    expect(videoSource).toContain('const introFadeMs = mobileUi ? INTRO_FADE_OUT_MS : DISSOLVE_MS')
    expect(videoSource).toContain(':fade-ms="introFadeMs"')
    expect(videoSource).not.toContain("stageLog('intro:fade-out'")
    expect(videoSource).toContain("stageLog('intro:handoff'")
    expect(introSource).toContain("if (!ending) stageLog('intro:fade-out', { ms: props.fadeMs })")
    expect(torrentSource).toContain(':fade-ms="INTRO_FADE_OUT_MS" target="browser_torrents"')
  })
  it('iOS phones get the mp4 intro only; the clip really played is logged without its URL', () => {
    expect(introSource).toContain("iosPhone ? introSources(config.value).filter((source) => source.type === 'video/mp4')")
    expect(introSource).toContain("clip: /\\.webm(?:[?#]|$)/i.test(media.currentSrc || '') ? 'webm' : 'mp4'")
  })
})

describe('Step 3 (source pins): the phone stage of the TG player', () => {
  it('no 20 s seek clock on phones (target -> resume point), desktop keeps noteSeeking', () => {
    expect(videoSource).toContain('if(mobileUi)recovery.notePosition(videoRef.value.currentTime);else recovery.noteSeeking(videoRef.value.currentTime)')
  })
  it('the seek lands also on pause (readyState >= 2, not seeking); the indicator never shows on a paused film', () => {
    expect(videoSource).toContain('if (mobileUi && !videoRef.value.seeking && videoRef.value.readyState >= 2) {')
    expect(videoSource).toContain('if (mobileUi && filmPlayed && !videoRef.value?.paused) seekIndicator.wait()')
    expect(videoSource).toContain('if (mobileUi) seekIndicator.clear()')
  })
  it('phones register no page-wide touchmove / touchend and no desktop HUD handlers on the stage', () => {
    expect(videoSource).toMatch(/if \(!mobileUi\) \{\n\s+document\.addEventListener\('mousemove', onDocumentMouseMove\)\n\s+document\.addEventListener\('touchmove', onDocumentMouseMove\)/)
    expect(videoSource).toContain('const containerHandlers = mobileUi ? {} : { mousemove: showControls, mouseleave: handleMouseLeave, click: showControls }')
    expect(videoSource).toContain("'hide-cursor': !mobileUi && !isControlsVisible && isPlaying")
  })
  it('outside a break the phone ad <video> is hidden; the desktop warm-up rule is kept', () => {
    expect(adSource).toContain('.ad-playback-container.is-mobile video.preload{visibility:hidden;opacity:0}')
    expect(adSource).toContain('.ad-playback-container video.preload{visibility:visible;opacity:.001;pointer-events:none}')
  })
  it('every reopen of the film records its reason (phones)', () => {
    expect(videoSource).toContain("stageLog('film:recovery', { attempt: attempt.attempt, reason: attempt.reason")
  })
})

describe('TG player on an iPhone: seeking (mounted, no intro, no ads)', () => {
  function film(el: HTMLVideoElement, s: { paused: boolean; seeking: boolean; readyState: number; t: number }) {
    Object.defineProperties(el, {
      paused: { configurable: true, get: () => s.paused },
      seeking: { configurable: true, get: () => s.seeking },
      readyState: { configurable: true, get: () => s.readyState },
      currentTime: { configurable: true, get: () => s.t, set: (v: number) => { s.t = v } },
      duration: { configurable: true, get: () => 6000 },
      buffered: { configurable: true, get: () => ({ length: 0, end: () => 0 }) },
    })
  }
  it('paused scrub: no indicator, no reopen; a playing seek that lands slowly: indicator clears, still no reopen', async () => {
    vi.useFakeTimers()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const w = mount(VideoPlayer, { props: { src: 'https://tg-node-1.scenrix.com/stream/1?token=t', requested: true } })
    await vi.advanceTimersByTimeAsync(10)
    const el = w.get('video').element as HTMLVideoElement
    const s = { paused: false, seeking: false, readyState: 4, t: 100 }
    film(el, s)
    el.dispatchEvent(new Event('playing'))
    el.dispatchEvent(new Event('timeupdate'))
    await vi.advanceTimersByTimeAsync(0)
    const loadsBefore = load.mock.calls.length
    s.paused = true; el.dispatchEvent(new Event('pause'))
    for (const t of [900, 1800, 2400]) { s.t = t; s.seeking = true; s.readyState = 1; el.dispatchEvent(new Event('seeking')); await vi.advanceTimersByTimeAsync(300) }
    s.seeking = false; s.readyState = 2; el.dispatchEvent(new Event('timeupdate')) // WebKit: no `seeked` event
    await vi.advanceTimersByTimeAsync(1500)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(false)
    s.paused = false; el.dispatchEvent(new Event('playing'))
    s.t = 4000; s.seeking = true; s.readyState = 1; el.dispatchEvent(new Event('seeking'))
    await vi.advanceTimersByTimeAsync(700)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(8000)
    s.seeking = false; s.readyState = 2; el.dispatchEvent(new Event('timeupdate'))
    await vi.advanceTimersByTimeAsync(0)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(false)
    for (let i = 0; i < 20; i++) { s.t += 1; el.dispatchEvent(new Event('timeupdate')); await vi.advanceTimersByTimeAsync(1000) }
    expect(load.mock.calls.length).toBe(loadsBefore)
    expect(events('film:recovery')).toHaveLength(0)
    w.unmount()
  })
})
