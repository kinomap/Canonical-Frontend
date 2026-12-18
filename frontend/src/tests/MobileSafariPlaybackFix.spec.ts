/**
 * TZ-mobile-safari-playback-ads-seek-fix.md (2026-12-18): the defects the owner hit on a real iPhone 8 Plus.
 * Each case reproduces the broken condition exactly (no mock that hides it):
 * - iOS 15 has no AbortSignal.timeout: the ad plan / prepare / pre-roll still run (Block 1);
 * - iOS native HLS fires loadedmetadata with readyState 1 and videoWidth 0: no false «no picture» (Block 2 п.3);
 * - the phone notice has no ✕; a film that really plays without picture still gets the honest notice;
 * - three launches in a row each run the whole chain, no HLS instance leaks (Block 2 п.2);
 * - the phone default release is the light, indexable one (Block 3);
 * - a mobile HLS seek waiting > 20 s is never answered with v.load() / a jump to 0:00 (Block 4 п.2).
 * Desktop stays pinned as it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { RECOVERY_DEFAULTS } from '@/lib/streamRecovery'
import { installMobileCompat, pictureWatcher, randomKey, timeoutSignal } from '@/lib/mobileCompat'
import { hlsPrewarm, parseMediaPlaylist, segmentIndexAt } from '@/lib/hlsPrewarm'
import { chooseMobilePlaybackPath } from '@/lib/mobilePlaybackPath'
import { nodeIntroAnswer, useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
const ads = vi.hoisted(() => ({ adRequest: vi.fn() }))
const hlsState = vi.hoisted(() => ({ instances: [] as any[] }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
vi.mock('@/api/client', async (orig) => ({ ...(await orig<typeof import('@/api/client')>()), adRequest: ads.adRequest }))
vi.mock('hls.js', () => {
  class MockHls {
    static Events = { ERROR: 'hlsError' }
    static isSupported = () => true
    options: Record<string, unknown>
    loadSource = vi.fn()
    attachMedia = vi.fn()
    destroy = vi.fn()
    on = vi.fn()
    constructor(options: Record<string, unknown>) { this.options = options; hlsState.instances.push(this) }
  }
  return { default: MockHls }
})

import Player from '@/components/TorrentPlayer.vue'
import AdPlaybackContainer from '@/components/AdPlaybackContainer.vue'
import PlaybackCompatibility from '@/components/PlaybackCompatibility.vue'
import { phoneBestSource, phonePlayablePick } from '@/composables/useTorrentWatch'
import type { TorrentSource } from '@/api/torrents'
import { resetAudioCodecKnowledge } from '@/lib/browserCodecs'

const IPHONE_15 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
const HLS = 'https://torrent-node-1.scenrix.com/hls/token/main.m3u8'
const STREAM = 'https://torrent-node-1.scenrix.com/stream/token'
const hlsPath = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 1 }
const noAds = defineComponent({
  setup(_props, { expose }) {
    expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {} })
    return () => h('div')
  },
})
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } } }
const wrappers: any[] = []
const keep = <T>(w: T) => { wrappers.push(w); return w }
let clock = 0
let play: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  api.playbackTicket.mockReset(); ads.adRequest.mockReset(); hlsState.instances = []
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => nodeIntroAnswer({ enabled: false, targets: allTargets(false) }) })))
  useNodeIntro({ enabled: false, targets: allTargets(false) })
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount())
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); resetIntroConfigForTests(); resetAudioCodecKnowledge()
  document.body.innerHTML = ''
})

/** A film element whose engine state the test drives (the jsdom element has none). */
function drive(el: HTMLVideoElement) {
  const state = { paused: true, time: 0, width: 0, ready: 0, seeking: false }
  const load = vi.fn()
  Object.defineProperties(el, {
    load: { configurable: true, value: load },
    play: { configurable: true, value: vi.fn(() => { state.paused = false; return Promise.resolve() }) },
    paused: { configurable: true, get: () => state.paused },
    readyState: { configurable: true, get: () => state.ready },
    seeking: { configurable: true, get: () => state.seeking },
    duration: { configurable: true, get: () => 5400 },
    currentTime: { configurable: true, get: () => state.time, set: (v: number) => { state.time = v } },
    videoWidth: { configurable: true, get: () => state.width },
    videoHeight: { configurable: true, get: () => (state.width ? 1080 : 0) },
  })
  return { state, load }
}
async function phoneHls(ua = IPHONE_15) {
  device(ua)
  api.playbackTicket.mockResolvedValue({ stream_url: STREAM, expires_at: 'x', hls_url: HLS, hls_available: true })
  const w = keep(mount(Player, { ...options, attachTo: document.body, props: { access: true, accessError: false, kind: 'movie', tmdbId: 1368337, ready: true, choice: { source_id: 'odyssey' }, audioOrdinal: null, mobilePlaybackPath: hlsPath } }))
  await flushPromises()
  await w.get('[data-testid="stage-play"]').trigger('click')
  await flushPromises()
  return w
}
const stageOf = (w: any) => w.get('[data-testid="torrent-video-wrap"]').attributes('data-stage')

describe('Block 1: iOS 15 without AbortSignal.timeout', () => {
  it('timeoutSignal aborts on its own deadline and with its parent, without AbortSignal.timeout / any', async () => {
    vi.useFakeTimers()
    const savedTimeout = (AbortSignal as any).timeout, savedAny = (AbortSignal as any).any
    Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: undefined })
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined })
    try {
      const own = timeoutSignal(5000)!
      expect(own.aborted).toBe(false)
      vi.advanceTimersByTime(4999); expect(own.aborted).toBe(false)
      vi.advanceTimersByTime(1); expect(own.aborted).toBe(true)
      const parent = new AbortController()
      const child = timeoutSignal(5000, parent.signal)!
      parent.abort(); expect(child.aborted).toBe(true)
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: savedTimeout })
      Object.defineProperty(AbortSignal, 'any', { configurable: true, value: savedAny })
    }
  })

  it('AdPlaybackContainer still asks /ads/plan, then /ads/prepare, and starts the pre-roll WITH sound', async () => {
    device(IPHONE_15)
    const saved = (AbortSignal as any).timeout
    Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: undefined })
    try {
      const media = 'https://torrent-node-1.scenrix.com/ads/c24aa6ed.mp4?token=t'
      ads.adRequest.mockImplementation(async (path: string) => {
        if (path.startsWith('/ads/plan/')) return { cue_points: [{ id: 'c24aa6ed-pre', kind: 'pre', at_sec: 0 }], plan_token: 'plan' }
        if (path === '/ads/prepare') return { ad: { delivery_id: 'd1', media_url: media, duration_sec: 10, skip_after: null, cta_url: '', cta_text: '' } }
        return {}
      })
      const w = keep(mount(AdPlaybackContainer, { props: { main: null, source: '', requested: true, hostStarts: true, surface: 'torrent_browser', torrentKind: 'movie', tmdbId: 1368337 } }))
      await flushPromises()
      const [planPath, planOptions] = ads.adRequest.mock.calls[0]
      expect(planPath).toBe('/ads/plan/torrent/movie/1368337?surface=torrent_browser')
      expect(planOptions.signal).toBeInstanceOf(AbortSignal)
      expect(ads.adRequest.mock.calls.some((call: any[]) => call[0] === '/ads/prepare')).toBe(true)
      const el = w.get('[data-testid="ad-media"]')
      expect(el.attributes('src')).toBe(media)
      expect(play.mock.contexts).toContain(el.element)
      expect((el.element as HTMLVideoElement).muted).toBe(false)
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: saved })
    }
  })

  it('installMobileCompat adds Array/String#at only where missing and never on /tv; randomKey without crypto.randomUUID', () => {
    const saved = Array.prototype.at
    try {
      Object.defineProperty(Array.prototype, 'at', { configurable: true, writable: true, value: undefined })
      window.history.replaceState(null, '', '/tv')
      expect(installMobileCompat()).toEqual([])
      window.history.replaceState(null, '', '/torrents/movie/1368337')
      expect(installMobileCompat()).toContain('Array.prototype.at')
      expect([1, 2, 3].at(-1)).toBe(3)
      expect([1, 2, 3].at(5)).toBeUndefined()
    } finally {
      Object.defineProperty(Array.prototype, 'at', { configurable: true, writable: true, value: saved })
      window.history.replaceState(null, '', '/')
    }
    expect(installMobileCompat()).toEqual([])                  // a modern engine: nothing is touched
    vi.stubGlobal('crypto', { getRandomValues: (b: Uint8Array) => b.fill(7) })
    expect(randomKey()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('Block 2: no false «no picture» on iOS native HLS, no ✕ on phones', () => {
  it('loadedmetadata with readyState 1 and videoWidth 0 (manifest parsed, no frame yet) neither stops the launch nor shows the notice', async () => {
    const w = await phoneHls()
    const el = w.get('video.torrent-video')
    expect(el.attributes('src')).toContain('/hls/token/main.m3u8')
    const { state } = drive(el.element as HTMLVideoElement)
    state.ready = 1; state.width = 0
    await el.trigger('loadedmetadata')
    expect(w.find('[data-testid="codec-notice"]').exists()).toBe(false)
    expect(stageOf(w)).toBe('intro')                           // the launch goes on
    expect(el.attributes('controls')).toBeUndefined()
    // The first frames come: the film takes the stage with its own controls, no notice ever.
    state.ready = 4; state.paused = false; state.width = 1920
    await el.trigger('playing'); state.time = 0.05; await el.trigger('timeupdate'); state.time = 0.3; await el.trigger('timeupdate')
    // The shared phone intro gate (mobileStageFlow.createPhoneIntroGate) now decides the exit: >= 5 s (the
    // intro clock is mocked +5 s per read) AND first bytes / frames, then the black veil (real timers)
    // covers the joint. Drive the film on until the gate has let it through instead of a fixed 1.2 s
    // sleep (which was too short on a loaded full-suite run); the point stays: no notice, no stop.
    let t = 0.5
    await vi.waitFor(async () => {
      state.time = t; t += 0.25; await el.trigger('timeupdate'); await flushPromises()
      expect(w.find('[data-testid="codec-notice"]').exists()).toBe(false)
      expect(stageOf(w)).toBe('film')
    }, { timeout: 8000, interval: 100 })
    for (let k = 0; k < 8; k += 1) { state.time = t; t += 0.5; await el.trigger('timeupdate') }
    expect(w.find('[data-testid="codec-notice"]').exists()).toBe(false)
    expect(stageOf(w)).toBe('film')
    expect(w.get('video.torrent-video').attributes('controls')).toBeDefined()
  }, 15000)

  it('a film that really plays for 2.5 s without any picture gets the one honest notice, without ✕', async () => {
    const w = await phoneHls()
    const el = w.get('video.torrent-video')
    const { state } = drive(el.element as HTMLVideoElement)
    state.ready = 1; await el.trigger('loadedmetadata')
    state.ready = 4; state.paused = false                       // sound plays, the picture never comes
    for (const t of [0, 1, 2, 2.6]) { state.time = t; await el.trigger('timeupdate') }
    const notice = w.get('[data-testid="codec-notice"]')
    expect(notice.text()).toContain('не может показать изображение')
    expect(w.find('[data-testid="codec-notice-close"]').exists()).toBe(false)
    expect(stageOf(w)).toBe('notice')
  })

  it('PlaybackCompatibility: ✕ only on desktop', () => {
    device(IPHONE_15)
    const phone = keep(mount(PlaybackCompatibility, { props: { overlay: true, canBrowse: true, issue: 'video' }, global: options.global }))
    expect(phone.find('[data-testid="codec-notice-close"]').exists()).toBe(false)
    device(WINDOWS)
    const pc = keep(mount(PlaybackCompatibility, { props: { overlay: true, canBrowse: true, issue: 'video' }, global: options.global }))
    expect(pc.find('[data-testid="codec-notice-close"]').exists()).toBe(true)
  })

  it('pictureWatcher counts only real playback (paused, seeking or no current frame never qualify)', () => {
    const watcher = pictureWatcher(2.5)
    const v: Record<string, any> = { paused: false, ended: false, seeking: false, readyState: 4, currentTime: 0, videoWidth: 0, videoHeight: 0 }
    const check = () => watcher.check(v as unknown as HTMLVideoElement)
    expect(check()).toBe(false)
    v.currentTime = 2.4; expect(check()).toBe(false)
    v.seeking = true; v.currentTime = 9; expect(check()).toBe(false)
    v.seeking = false; v.readyState = 1; expect(check()).toBe(false)
    v.readyState = 4; expect(check()).toBe(true)
    expect(check()).toBe(false)                         // once
    watcher.reset(); v.videoWidth = 1920; v.currentTime = 0; check(); v.currentTime = 3
    expect(check()).toBe(false)
  })
})

describe('Block 2: three launches in a row each run the whole chain', () => {
  it('Android HLS: start → another quality (restart) → end → start again: each start is a fresh launch, no hls.js instance leaks', async () => {
    const w = await phoneHls(ANDROID)
    expect(stageOf(w)).toBe('intro')
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(hlsState.instances).toHaveLength(1)
    await w.setProps({ choice: { source_id: 'odyssey-webdl' } })    // another quality while watching: launch 2
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(2)
    expect(stageOf(w)).toBe('intro')
    expect(hlsState.instances).toHaveLength(2)
    expect(hlsState.instances[0].destroy).toHaveBeenCalledTimes(1)
    await w.get('video.torrent-video').trigger('ended')         // the end: through black back to the prestart
    await new Promise((r) => setTimeout(r, 1200)); await flushPromises()
    expect(stageOf(w)).toBe('prestart')
    expect(hlsState.instances.every((i) => i.destroy.mock.calls.length === 1)).toBe(true)
    await w.get('[data-testid="stage-play"]').trigger('click')  // launch 3
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(3)
    expect(stageOf(w)).toBe('intro')
    expect(hlsState.instances).toHaveLength(3)
    expect(hlsState.instances.slice(0, 2).every((i) => i.destroy.mock.calls.length === 1)).toBe(true)
    expect(hlsState.instances[2].destroy).not.toHaveBeenCalled()
  })
})

describe('Block 4: a mobile HLS seek waiting longer than 20 s', () => {
  it('iOS native HLS: no v.load(), no jump to 0:00, no reconnect banner — the seek simply goes on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = await phoneHls()
    const el = () => w.get('video.torrent-video')
    const { state, load } = drive(el().element as HTMLVideoElement)
    state.ready = 1; await el().trigger('loadedmetadata')
    state.ready = 4; state.paused = false; state.width = 1920
    await el().trigger('playing'); state.time = 0.05; await el().trigger('timeupdate'); state.time = 0.3; await el().trigger('timeupdate')
    await vi.advanceTimersByTimeAsync(1500)
    state.time = 600; await el().trigger('timeupdate'); await el().trigger('playing')
    expect(stageOf(w)).toBe('film')
    state.time = 3000; state.seeking = true; state.ready = 1     // the viewer jumps to 50:00, a cold 48 GB remux
    await el().trigger('seeking')
    await vi.advanceTimersByTimeAsync(RECOVERY_DEFAULTS.seekStallMs + 5000)
    expect(load).not.toHaveBeenCalled()
    expect(state.time).toBe(3000)
    expect(w.find('[data-testid="torrent-reconnecting"]').exists()).toBe(false)
    state.seeking = false; state.ready = 4; await el().trigger('seeked')   // the node delivered the segment
    for (let s = 1; s <= 5; s++) { await vi.advanceTimersByTimeAsync(1000); state.time = 3000 + s; await el().trigger('timeupdate') }
    expect(load).not.toHaveBeenCalled()
    expect(state.time).toBe(3005)
  })

  it('the viewer\'s own seek wins over the landing guard (it is never pulled back to the resume second)', async () => {
    const w = await phoneHls()
    const el = w.get('video.torrent-video')
    const { state } = drive(el.element as HTMLVideoElement)
    await w.setProps({ mobilePlaybackPath: { ...hlsPath, audioOrdinal: 2 } })   // a voice switch: lands at the same second
    await flushPromises()
    state.time = 1200; await el.trigger('seeking')               // the viewer seeks meanwhile
    state.ready = 4; await el.trigger('timeupdate')
    expect(state.time).toBe(1200)
  })
})

describe('Block 3: the phone default release', () => {
  const GB = 1024 ** 3
  const src = (over: Partial<TorrentSource>): TorrentSource => ({
    source_id: 's', title: '', quality: '1080p', source_type: null, languages: ['ru'], seeders: 50, size_bytes: 8 * GB,
    state: 'ready', progress: 100, start_ms: null, default: false, episodes: [], file_count: 1, rank: 1,
    audio_tracks: [{ index: 0, language: 'ru', title: 'Дубляж', codec: 'aac' }], ...over,
  })
  const remux = src({ source_id: 'remux', title: 'The Odyssey (2026) BDRemux 1080p', source_type: 'BDRemux', size_bytes: 48.45 * GB, rank: 1, seeders: 90,
    file_name: 'The.Odyssey.2026.BDRemux.1080p.mkv', audio_tracks: [{ index: 0, language: 'ru', title: 'Дубляж', codec: 'ac3' }] })
  const webdl = src({ source_id: 'webdl', title: 'The Odyssey (2026) WEB-DL 1080p H.264', source_type: 'WEB-DL', size_bytes: 8 * GB, rank: 2, file_name: 'The.Odyssey.2026.WEB-DL.1080p.H.264.mp4' })
  const ts = src({ source_id: 'ufc', title: 'UFC 324 1080p HDTV', source_type: 'HDTV', size_bytes: 6 * GB, rank: 1, file_name: 'UFC.324.1080p.HDTV.ts' })

  it('Android: 48 GB BDRemux + 8 GB WEB-DL H.264 + .ts → the WEB-DL; PC keeps the server pick', () => {
    device(ANDROID)
    expect(phonePlayablePick(remux, [remux, webdl, ts], {}, true)?.source_id).toBe('webdl')
    expect(phonePlayablePick(remux, [remux, webdl, ts], {}, false)?.source_id).toBe('remux')
  })
  it('iPhone: the same set → the WEB-DL', () => {
    device(IPHONE_15)
    expect(phonePlayablePick(remux, [remux, webdl, ts], {}, true)?.source_id).toBe('webdl')
  })
  it('a .ts (no HLS index) yields to an indexable MKV / MP4 of the same quality', () => {
    device(ANDROID)
    const mkv = src({ source_id: 'mkv', title: 'UFC 324 1080p WEB-DL', source_type: 'WEB-DL', file_name: 'UFC.324.1080p.WEB-DL.mkv', rank: 3 })
    expect(phonePlayablePick(ts, [ts, mkv], {}, true)?.source_id).toBe('mkv')
    expect(phonePlayablePick(ts, [ts], {}, true)?.source_id).toBe('ufc')       // nothing better: the pick stays
  })
  it('a giant remux yields to a normal 720p when no light 1080p is ready; a lighter release must keep the voice', () => {
    device(ANDROID)
    const giant = src({ source_id: 'giant', title: 'Interstellar BDRemux 1080p', source_type: 'BDRemux', size_bytes: 55.5 * GB, file_name: 'Interstellar.BDRemux.mkv' })
    const hd = src({ source_id: '720', quality: '720p', title: 'Interstellar BDRip 720p', source_type: 'BDRip', size_bytes: 4 * GB, file_name: 'Interstellar.720p.mkv' })
    const english = src({ source_id: 'en', title: 'Interstellar WEB-DL 1080p', languages: ['en'], file_name: 'Interstellar.WEB-DL.mkv' })
    expect(phonePlayablePick(giant, [giant, hd, english], {}, true)?.source_id).toBe('720')
    const heavy = src({ source_id: 'heavy', title: 'Interstellar BDRemux 1080p', source_type: 'BDRemux', size_bytes: 22 * GB, file_name: 'Interstellar.BDRemux.mkv' })
    expect(phonePlayablePick(heavy, [heavy, hd], {}, true)?.source_id).toBe('heavy') // heavy, not giant: the quality stays
    const candidate = { ...webdl, state: 'candidate' as const }
    expect(phonePlayablePick(remux, [remux, candidate], {}, true)?.source_id).toBe('remux') // only READY releases replace it
  })
  it('an explicit quality pick on a phone prefers the light release of that quality (readiness first)', () => {
    device(ANDROID)
    expect(phoneBestSource([remux, webdl])?.source_id).toBe('webdl')
    expect(phoneBestSource([remux, { ...webdl, state: 'candidate' }])?.source_id).toBe('remux')
  })
  it('no audio tracks in the DB (Breaking Bad): Android MKV goes over the node HLS, MP4 stays progressive; iOS MKV HLS', () => {
    const android = { mediaSourceAvailable: true, mediaSourceSupportsType: () => false, canPlayType: () => '' }
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'Breaking.Bad.S01E01.mkv', audioCodec: null, probes: android })).toMatchObject({ mode: 'hls', needsTranscode: true })
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'Breaking.Bad.S01E01.mp4', audioCodec: null, probes: android }).mode).toBe('progressive')
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'Film.mkv', audioCodec: 'aac', probes: android }).mode).toBe('progressive')
    const ios = { canPlayType: (m: string) => (m === 'application/vnd.apple.mpegurl' ? 'maybe' : '') }
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'Breaking.Bad.S01E01.mkv', audioCodec: null, probes: ios }).mode).toBe('hls')
  })
})

describe('Block 4 п.3: the node warm-up of the first segment', () => {
  const playlist = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:11', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-START:TIME-OFFSET=20.000,PRECISE=YES',
    '#EXT-X-MAP:URI="a1c/init.mp4"', '#EXTINF:10.000,', 'a1c/0.m4s', '#EXTINF:10.000,', 'a1c/1.m4s', '#EXTINF:10.000,', 'a1c/2.m4s', '#EXT-X-ENDLIST'].join('\n')
  it('parses the playlist and finds the segment of a second', () => {
    const parsed = parseMediaPlaylist(playlist)
    expect(parsed).toMatchObject({ init: 'a1c/init.mp4', start: 20 })
    expect(parsed.segments.map((s) => s.uri)).toEqual(['a1c/0.m4s', 'a1c/1.m4s', 'a1c/2.m4s'])
    expect(segmentIndexAt(parsed.segments, 0)).toBe(0)
    expect(segmentIndexAt(parsed.segments, 25)).toBe(2)
    expect(segmentIndexAt(parsed.segments, 999)).toBe(2)
  })
  it('asks the node for the playlist, the init and only the HEADERS of the resume segment (straight to the node)', async () => {
    const seen: string[] = []
    let segmentSignal: AbortSignal | undefined
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push(url)
      if (url.includes('main.m3u8')) return { ok: true, text: async () => playlist } as Response
      if (url.endsWith('init.mp4')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) } as Response
      segmentSignal = init?.signal ?? undefined
      return { ok: true } as Response
    })
    const result = await hlsPrewarm(`${HLS}?a=1&caps=ac3&start=12`, new AbortController().signal, fetcher as unknown as typeof fetch)
    expect(result).toBe('warm')
    expect(seen).toEqual([`${HLS}?a=1&caps=ac3&start=12`, 'https://torrent-node-1.scenrix.com/hls/token/a1c/init.mp4', 'https://torrent-node-1.scenrix.com/hls/token/a1c/1.m4s'])
    expect(seen.every((u) => u.startsWith('https://torrent-node-1.scenrix.com/'))).toBe(true)
    expect(segmentSignal?.aborted).toBe(true)                      // the body is dropped: a few KB, not 20–30 MB
  })
})
