/**
 * 0.5.7.11, owner on the physical iPhone 8 Plus (iOS 15/16 Safari): `?stageAudio=native` (not one
 * MediaElementAudioSourceNode) played the intro and the ad clean; the default Web Audio route still crackled after
 * 0.5.7.9 / 0.5.7.10. On iOS / iPadOS WebKit phones a MediaElementAudioSourceNode is therefore never built (intro, ad,
 * film; TG VideoPlayer and TorrentPlayer alike): the intro's sound is a decoded AudioBuffer (AudioBufferSourceNode →
 * GainNode, the clip muted) that follows the clip and fades out; the ad plays natively with fades baked by the Media
 * Node (kinomap-node 2.5.1). Android / desktop / Smart TV keep what they had. The sound itself is judged only on the
 * real phone (accepted_at stays null).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import videoSource from '@/components/VideoPlayer.vue?raw'
import torrentSource from '@/components/TorrentPlayer.vue?raw'
import adSource from '@/components/AdPlaybackContainer.vue?raw'
import introSource from '@/components/CinemaIntro.vue?raw'
import {
  INTRO_FADE_OUT_MS, STAGE_AUDIO_PROFILE_KEY, fadeMedia, iosStagePhone, releasePlaybackSession, resetStageAudioForTests,
  routeThroughGain, stageAudioMode, unlockStageAudio,
} from '@/lib/mobileAudioFade'
import { INTRO_DRIFT_S, attachIntroBuffer, introAudioUrl, resetIntroAudioForTests, warmIntroAudio } from '@/lib/introBufferAudio'
import { introConfig, NO_INTRO, type IntroConfig } from '@/lib/cinemaIntro'
import { clearStageLog, stageLogEntries } from '@/lib/mobileStageLog'

vi.mock('@/lib/cinemaIntro', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cinemaIntro')>()), loadIntroConfig: vi.fn(async () => {}) }))
import CinemaIntro from '@/components/CinemaIntro.vue'
import AdPlaybackContainer from '@/components/AdPlaybackContainer.vue'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const IPAD_AS_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Safari/605.1.15'
const ANDROID = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const TIZEN = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.3) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.3 TV Safari/538.1'
const device = (ua: string, touch = 5) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: touch })

const VIDEO_URL = 'https://tg-node-1.scenrix.com/intro/default/v1.mp4?token=abc.def-1'
const config = (over: Partial<IntroConfig> = {}): IntroConfig => ({ ...NO_INTRO, enabled: true, version: 'default-v1', video_url: VIDEO_URL, webm_url: 'https://tg-node-1.scenrix.com/intro/default/v1.webm?token=abc.def-1', poster_url: 'https://tg-node-1.scenrix.com/intro/default/v1.jpg?token=abc.def-1', ...over })

type Call = [string, ...unknown[]]
class Param {
  value = 1
  calls: Call[] = []
  setValueAtTime(v: number, t: number) { this.calls.push(['set', v, t]); return this }
  cancelScheduledValues(t: number) { this.calls.push(['cancel', t]); return this }
  linearRampToValueAtTime(v: number, t: number) { this.calls.push(['linear', v, t]); return this }
  setValueCurveAtTime(c: Float32Array, t: number, d: number) { this.calls.push(['curve', c[0], c[c.length - 1], t, d]); return this }
}
type FakeSource = { buffer: unknown; starts: [number, number][]; stops: number[]; connect(): unknown; disconnect(): void; start(t: number, o: number): void; stop(t: number): void }
class FakeContext {
  static made: FakeContext[] = []
  static elementSources = 0
  state = 'running'
  currentTime = 10
  sampleRate = 48000
  destination = {}
  gains: Param[] = []
  sources: FakeSource[] = []
  constructor() { FakeContext.made.push(this) }
  resume() { return Promise.resolve() }
  close() { this.state = 'closed'; return Promise.resolve() }
  createGain() { const gain = new Param(); this.gains.push(gain); return { gain, connect() { return this }, disconnect() {} } }
  createMediaElementSource() { FakeContext.elementSources++; return { connect() { return this }, disconnect() {} } }
  createBuffer() { return {} }
  createBufferSource(): FakeSource {
    const s: FakeSource = { buffer: null, starts: [], stops: [], connect() { return this }, disconnect() {}, start(t, o) { s.starts.push([t, o]) }, stop(t) { s.stops.push(t) } }
    this.sources.push(s)
    return s
  }
}
class FakeOffline {
  static decoded = 0
  static fail = false
  decodeAudioData() { FakeOffline.decoded++; return FakeOffline.fail ? Promise.reject(new Error('decode')) : Promise.resolve({ duration: 14.9 }) }
}
class FakeAudio {
  static made: FakeAudio[] = []
  loop = false; preload = ''; src = ''; paused = true
  attrs: Record<string, string> = {}
  constructor() { FakeAudio.made.push(this) }
  setAttribute(k: string, v: string) { this.attrs[k] = v }
  removeAttribute() { this.src = '' }
  play() { this.paused = false; return Promise.resolve() }
  pause() { this.paused = true }
  load() {}
}
const okFetch = () => vi.fn(async () => ({ ok: true, status: 200, headers: { get: () => '250000' }, arrayBuffer: async () => new ArrayBuffer(250_000) }))
const events = (name: string) => stageLogEntries().filter((e) => e.event === name)
const ctx = () => FakeContext.made.at(-1)!
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }
/** iOS / iPadOS: HTMLMediaElement.volume is read-only (always 1); jsdom's is writable. */
const readOnlyVolume = <T extends HTMLMediaElement>(el: T): T => { Object.defineProperty(el, 'volume', { configurable: true, get: () => 1, set: () => {} }); return el }

function playable(media: HTMLMediaElement) {
  let paused = true
  Object.defineProperty(media, 'paused', { configurable: true, get: () => paused })
  Object.defineProperty(media, 'currentTime', { configurable: true, writable: true, value: 0 })
  media.play = vi.fn(async () => { paused = false })
  media.pause = vi.fn(() => { paused = true; media.dispatchEvent(new Event('pause')) })
  return { setPaused: (p: boolean) => { paused = p } }
}

beforeEach(() => {
  device(IPHONE)
  clearStageLog(); localStorage.removeItem(STAGE_AUDIO_PROFILE_KEY)
  FakeContext.made = []; FakeContext.elementSources = 0; FakeOffline.decoded = 0; FakeOffline.fail = false; FakeAudio.made = []
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('OfflineAudioContext', FakeOffline)
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: () => 'blob:silent', revokeObjectURL: () => {} }))
  introConfig.value = config()
})
afterEach(() => {
  resetStageAudioForTests(); resetIntroAudioForTests()
  introConfig.value = { ...NO_INTRO }
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.removeItem(STAGE_AUDIO_PROFILE_KEY)
})

describe('which devices are iOS WebKit phones', () => {
  it('iPhone and iPadOS-as-Mac (touch) are; Android, desktop, a Mac without touch and Smart TV are not', () => {
    expect(iosStagePhone()).toBe(true)
    device(IPAD_AS_MAC, 5); expect(iosStagePhone()).toBe(true)
    device(IPAD_AS_MAC, 0); expect(iosStagePhone()).toBe(false)
    device(ANDROID); expect(iosStagePhone()).toBe(false); expect(stageAudioMode()).toBe('gain')
    device(DESKTOP, 0); expect(iosStagePhone()).toBe(false)
    device(TIZEN, 0); expect(iosStagePhone()).toBe(false)
  })
  it('iOS mode: `buffer` by default, also with a stored `gain` and after reset; `native` stays native', () => {
    expect(stageAudioMode()).toBe('buffer')
    localStorage.setItem(STAGE_AUDIO_PROFILE_KEY, 'gain'); expect(stageAudioMode()).toBe('buffer')
    vi.stubGlobal('location', { ...location, search: '?stageAudio=native' }); expect(stageAudioMode()).toBe('native')
    vi.stubGlobal('location', { ...location, search: '?stageAudio=reset' }); expect(stageAudioMode()).toBe('buffer')
  })
})

describe('iOS: never a MediaElementAudioSourceNode (intro, ad, film)', () => {
  it('after the ▶ unlock every route is refused and createMediaElementSource is never called', () => {
    expect(unlockStageAudio()).toBe(true)
    for (const label of ['intro', 'ad', 'film']) {
      const el = document.createElement('video'); el.crossOrigin = 'anonymous'
      expect(routeThroughGain(el, label)).toBeNull()
    }
    expect(FakeContext.elementSources).toBe(0)
    expect(events('audio:route-refused').map((e) => e.media)).toEqual(['intro', 'ad', 'film'])
    expect(events('audio:unlock').at(-1)).toMatchObject({ mode: 'buffer', profile: 'gain' })
  })
  it('an ad fade on iOS is honest: path none, audio native (the fades are baked into the file)', async () => {
    vi.useFakeTimers()
    unlockStageAudio()
    const ad = document.createElement('video'); ad.crossOrigin = 'anonymous'
    readOnlyVolume(ad)
    routeThroughGain(ad, 'ad')
    const done = fadeMedia(ad, 0, 420, 'ad')
    expect(events('audio:fade').at(-1)).toMatchObject({ media: 'ad', path: 'none', audio: 'native' })
    await vi.advanceTimersByTimeAsync(430); await done
    expect(FakeContext.elementSources).toBe(0)
  })
  it('the ad container imports the refusal and logs the native path at `playing`; it never routes on its own', () => {
    expect(adSource).toContain("const ios=iosStagePhone();if(ios)releasePlaybackSession('ad-playing');stageLog('ad:playing',{fadeInMs:AD_FADE_IN_MS,path:ios?'native':'gain',baked:ios})")
    expect(adSource).not.toContain('createMediaElementSource')
    expect(introSource).not.toContain('createMediaElementSource')
    expect(torrentSource).not.toContain('createMediaElementSource')
    expect(videoSource).not.toContain('createMediaElementSource')
  })
  it('Android keeps its gain route (one MediaElementAudioSource per element)', () => {
    device(ANDROID)
    unlockStageAudio()
    const el = document.createElement('video'); el.crossOrigin = 'anonymous'
    expect(routeThroughGain(el, 'ad')).not.toBeNull()
    expect(FakeContext.elementSources).toBe(1)
    expect(FakeAudio.made).toHaveLength(0) // no session hold outside iOS
  })
  it('a mounted phone ad container: the ▶ unlock never builds a MediaElementAudioSource on an iPhone', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    unlockStageAudio()
    const wrapper = mount(AdPlaybackContainer, { props: { main: null, source: '', manual: true } })
    await nextTick()
    ;(wrapper.vm as unknown as { unlock(): void }).unlock()
    expect(wrapper.find('[data-testid="ad-media"]').exists()).toBe(true)
    expect(FakeContext.elementSources).toBe(0)
    expect(events('audio:route-refused').at(-1)).toMatchObject({ media: 'ad', reason: 'ios-webkit' })
    wrapper.unmount()
  })
})

describe('the intro audio file: Media Node sibling, warmed before ▶', () => {
  it('the .m4a next to the clip keeps the node host and the token; anything else has none', () => {
    expect(introAudioUrl(config())).toBe('https://tg-node-1.scenrix.com/intro/default/v1.m4a?token=abc.def-1')
    expect(introAudioUrl(config({ video_url: 'https://torrent-node-1.scenrix.com/intro/custom/ab12.mp4' }))).toBe('https://torrent-node-1.scenrix.com/intro/custom/ab12.m4a')
    expect(introAudioUrl(config({ video_url: 'https://watch.scenrix.com/tv-stream/x.mp4' }))).toBeNull()
    expect(introAudioUrl(config({ video_url: 'http://tg-node-1.scenrix.com/intro/default/v1.mp4' }))).toBeNull()
    expect(introAudioUrl(config({ video_url: '' }))).toBeNull()
  })
  it('fetched once (CORS, no credentials) and decoded offline; a new token for the same file is not a refetch', async () => {
    const fetcher = okFetch()
    await warmIntroAudio(config(), fetcher as unknown as typeof fetch)
    await warmIntroAudio(config({ video_url: VIDEO_URL.replace('abc.def-1', 'other') }), fetcher as unknown as typeof fetch)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith('https://tg-node-1.scenrix.com/intro/default/v1.m4a?token=abc.def-1', expect.objectContaining({ mode: 'cors', credentials: 'omit' }))
    expect(FakeOffline.decoded).toBe(1)
    expect(events('intro:audio-warm').at(-1)).toMatchObject({ state: 'ready' })
  })
  it('nothing is fetched on Android, on desktop or with ?stageAudio=native', async () => {
    const fetcher = okFetch()
    device(ANDROID); await warmIntroAudio(config(), fetcher as unknown as typeof fetch)
    device(DESKTOP, 0); await warmIntroAudio(config(), fetcher as unknown as typeof fetch)
    device(IPHONE); vi.stubGlobal('location', { ...location, search: '?stageAudio=native' })
    await warmIntroAudio(config(), fetcher as unknown as typeof fetch)
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('both phone players warm it when the page opens (the tap never waits for it)', () => {
    expect(videoSource).toContain('void loadIntroConfig().then((config) => { if (mobileUi) void warmIntroAudio(config) }, () => {})')
    expect(torrentSource).toContain('void loadIntroConfig().then((config) => { introAnswered = true; void warmIntroAudio(config) }, () => { introAnswered = true })')
  })
})

describe('the buffered intro follows the clip and fades out', () => {
  async function ready() {
    await warmIntroAudio(config(), okFetch() as unknown as typeof fetch)
    unlockStageAudio()
  }
  it('playing → AudioBufferSourceNode at the clip time; pause stops it; drift re-aligns; fade-out is a gain curve to 0', async () => {
    await ready()
    const media = document.createElement('video')
    const { setPaused } = playable(media)
    const player = attachIntroBuffer(media, config())
    expect(player.path).toBe('buffer')
    const c = ctx()
    const base = c.sources.length // the one-frame unlock buffer of the tap
    setPaused(false); (media as { currentTime: number }).currentTime = 1.2
    media.dispatchEvent(new Event('playing'))
    expect(c.sources).toHaveLength(base + 1)
    const [t, offset] = c.sources[base].starts[0]
    expect(t).toBeCloseTo(10.02, 6); expect(offset).toBeCloseTo(1.22, 6)
    // the clip stalls: the buffer stops with it, and restarts at the clip's time
    media.dispatchEvent(new Event('waiting'))
    expect(c.sources[base].stops).toHaveLength(1)
    ;(media as { currentTime: number }).currentTime = 2
    media.dispatchEvent(new Event('playing'))
    expect(c.sources).toHaveLength(base + 2)
    // a drift past INTRO_DRIFT_S (no `waiting` seen) re-aligns the buffer to the clip
    c.currentTime = 11; (media as { currentTime: number }).currentTime = 2 + 1 + INTRO_DRIFT_S + 0.2
    media.dispatchEvent(new Event('timeupdate'))
    expect(c.sources).toHaveLength(base + 3)
    vi.useFakeTimers()
    const gain = c.gains.at(-1)!
    gain.calls = []
    const done = player.path === 'buffer' ? player.fadeOut(INTRO_FADE_OUT_MS) : Promise.resolve()
    const curve = gain.calls.find((call) => call[0] === 'curve') as [string, number, number, number, number]
    expect(curve[2]).toBeCloseTo(0, 6); expect(curve[4]).toBe(0.75)
    expect(c.sources[base + 2].stops.at(-1)).toBeGreaterThan(c.currentTime + 0.75)
    expect(events('audio:fade').at(-1)).toMatchObject({ media: 'intro', to: 0, ms: 750, path: 'buffer', playing: true })
    await vi.advanceTimersByTimeAsync(800); await done
    expect(FakeContext.elementSources).toBe(0)
  })
  it('not ready at ▶ (still loading / failed / no context) is an honest native intro, never a hang', async () => {
    const media = document.createElement('video')
    unlockStageAudio()
    expect(attachIntroBuffer(media, config())).toMatchObject({ path: 'native', reason: 'buffer-missing' })
    resetIntroAudioForTests(); FakeOffline.fail = true
    await warmIntroAudio(config(), okFetch() as unknown as typeof fetch)
    expect(attachIntroBuffer(media, config())).toMatchObject({ path: 'native', reason: 'buffer-failed' })
    resetIntroAudioForTests(); FakeOffline.fail = false; resetStageAudioForTests()
    await warmIntroAudio(config(), okFetch() as unknown as typeof fetch)
    expect(attachIntroBuffer(media, config())).toMatchObject({ path: 'native', reason: 'no-context' })
  })
})

describe('CinemaIntro on an iPhone', () => {
  function mountIntro() {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) { return undefined })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const wrapper = mount(CinemaIntro, { props: { active: true, fadeMs: INTRO_FADE_OUT_MS }, attachTo: document.body })
    return { wrapper, play, media: wrapper.find('video').element as HTMLVideoElement }
  }
  it('buffer ready: the clip starts muted, path buffer is logged, the silent session hold ends after the fade', async () => {
    await warmIntroAudio(config(), okFetch() as unknown as typeof fetch)
    unlockStageAudio()
    expect(FakeAudio.made).toHaveLength(1); expect(FakeAudio.made[0].loop).toBe(true); expect(FakeAudio.made[0].paused).toBe(false)
    const { wrapper, play, media } = mountIntro()
    await flush()
    expect(play).toHaveBeenCalled()
    expect(media.muted).toBe(true)
    expect(events('intro:audio').at(-1)).toMatchObject({ path: 'buffer' })
    expect(events('intro:start').at(-1)).toMatchObject({ result: 'sound', path: 'buffer' })
    expect(wrapper.vm.soundBlocked).toBe(false)
    vi.useFakeTimers()
    const ended = (wrapper.vm as unknown as { end(): Promise<void> }).end()
    await vi.advanceTimersByTimeAsync(INTRO_FADE_OUT_MS + 50); await ended
    expect(events('audio:fade').at(-1)).toMatchObject({ media: 'intro', path: 'buffer' })
    expect(FakeAudio.made[0].paused).toBe(true)
    expect(events('audio:session').at(-1)).toMatchObject({ hold: false, reason: 'intro-faded' })
    expect(FakeContext.elementSources).toBe(0)
    wrapper.unmount()
  })
  it('buffer missing: the clip plays its own sound (unmuted), the fade is path none / audio native, no crash', async () => {
    unlockStageAudio()
    const { wrapper, media } = mountIntro()
    await flush()
    readOnlyVolume(media)
    expect(media.muted).toBe(false)
    expect(events('intro:audio').at(-1)).toMatchObject({ path: 'native', reason: 'buffer-missing' })
    expect(events('audio:session').at(-1)).toMatchObject({ hold: false, reason: 'intro-native' })
    vi.useFakeTimers()
    const ended = (wrapper.vm as unknown as { end(): Promise<void> }).end()
    await vi.advanceTimersByTimeAsync(INTRO_FADE_OUT_MS + 50); await ended
    expect(events('audio:fade').at(-1)).toMatchObject({ media: 'intro', path: 'none', audio: 'native' })
    expect(FakeContext.elementSources).toBe(0)
    wrapper.unmount()
  })
  it('?stageAudio=native: no context, no buffer, no hold — the plain <video> reference of the owner\'s A/B', async () => {
    vi.stubGlobal('location', { ...location, search: '?stageAudio=native' })
    expect(unlockStageAudio()).toBe(false)
    const { wrapper, media } = mountIntro()
    await flush()
    expect(media.muted).toBe(false)
    expect(events('intro:audio').at(-1)).toMatchObject({ path: 'native', reason: 'profile-native' })
    expect(FakeContext.made).toHaveLength(0); expect(FakeAudio.made).toHaveLength(0)
    wrapper.unmount()
  })
  it('the session hold never outlives 30 s and is released by hand at most once', async () => {
    vi.useFakeTimers()
    unlockStageAudio()
    expect(FakeAudio.made[0].paused).toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(FakeAudio.made[0].paused).toBe(true)
    expect(events('audio:session').at(-1)).toMatchObject({ hold: false, reason: 'timeout' })
    releasePlaybackSession('again')
    expect(events('audio:session').filter((e) => e.hold === false)).toHaveLength(1)
  })
})

describe('Android / desktop CinemaIntro is unchanged', () => {
  it('the non-iOS begin() keeps its 0.5.7.10 line (gain route on Android phones, attachIntroAudio on desktop)', () => {
    expect(introSource).toContain("audio = route ? { webAudio: true, fadeOut: (ms: number) => route.fadeTo(0, ms) } : mobileStageEnabled() ? { webAudio: false, fadeOut: (ms: number) => fadeMedia(media, 0, ms, 'intro') } : attachIntroAudio(media)")
    expect(introSource).toContain('if (iosPhone) return beginIos(media)')
  })
  it('a desktop mount never touches the buffer path', async () => {
    device(DESKTOP, 0)
    await nextTick()
    expect(stageAudioMode()).toBe('gain')
    expect(attachIntroBuffer(document.createElement('video'), config())).toMatchObject({ path: 'native' })
  })
})
