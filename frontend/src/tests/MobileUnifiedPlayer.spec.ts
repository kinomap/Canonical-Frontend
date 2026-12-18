/**
 * TZ-mobile-unified-player-transitions-seek-and-compat.md (2026-12-18), frontend: each case reproduces a defect
 * (it fails on main a57ffc71) and proves the fix; desktop pins stay as they were.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { createSeekIndicator, decodableVideoCodecs, hlsFailureFatal, introExitDecision, normalizeVideoCodec, phoneReleaseVerdict, probeHlsStart, withVideoCodecs } from '@/lib/mobileStageFlow'
import { chooseMobilePlaybackPath, hlsServesAudio, normalizeAudioCodec } from '@/lib/mobilePlaybackPath'
import { clearStageLog, stageLogEntries } from '@/lib/mobileStageLog'
import { nodeIntroAnswer, useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
const ads = vi.hoisted(() => ({ adRequest: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
vi.mock('@/api/client', async (orig) => ({ ...(await orig<typeof import('@/api/client')>()), adRequest: ads.adRequest }))
vi.mock('hls.js', () => {
  class MockHls {
    static Events = { ERROR: 'hlsError' }
    static isSupported = () => true
    loadSource = vi.fn(); attachMedia = vi.fn(); destroy = vi.fn(); on = vi.fn()
  }
  return { default: MockHls }
})

import Player from '@/components/TorrentPlayer.vue'
import AdPlaybackContainer from '@/components/AdPlaybackContainer.vue'
import PlaybackCompatibility from '@/components/PlaybackCompatibility.vue'
import { phoneStreamBytes, phoneWeight } from '@/composables/useTorrentWatch'
import type { TorrentSource } from '@/api/torrents'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
const HLS = 'https://torrent-node-1.scenrix.com/hls/token/main.m3u8'
const STREAM = 'https://torrent-node-1.scenrix.com/stream/token'
const hlsPath = { mode: 'hls' as const, caps: 'ac3', needsTranscode: false, audioOrdinal: 1 }
const noAds = defineComponent({
  setup(_p, { expose }) {
    expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {} })
    return () => h('div')
  },
})
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } } }
const wrappers: any[] = []
const keep = <T>(w: T) => { wrappers.push(w); return w }
let clock = 0
let nodeAnswer: (url: string) => { ok: boolean; status: number; text?: () => Promise<string>; json?: () => Promise<unknown> } | null = () => null
let pause: ReturnType<typeof vi.spyOn>
let load: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  api.playbackTicket.mockReset(); ads.adRequest.mockReset(); clearStageLog(); nodeAnswer = () => null
  vi.stubGlobal('fetch', vi.fn(async (url: string) => nodeAnswer(String(url)) ?? { ok: true, status: 200, json: async () => nodeIntroAnswer({ enabled: false, targets: allTargets(false) }) }))
  useNodeIntro({ enabled: false, targets: allTargets(false) })
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
  load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount())
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); resetIntroConfigForTests()
  document.body.innerHTML = ''
})
const mountPlayer = (props: Record<string, unknown>, opts: any = options) => keep(mount(Player, { ...opts, attachTo: document.body, props: { access: true, accessError: false, kind: 'movie', tmdbId: 1368337, ready: true, choice: { source_id: 's1' }, audioOrdinal: null, ...props } }))

describe('Блок А: one 16:9 phone stage, no flash', () => {
  it('access === null keeps the 16:9 stage with the backdrop on a phone (no 96 px compact box); desktop unchanged', async () => {
    device(IPHONE)
    const w = mountPlayer({ access: null, poster: '/media/backdrop.jpg' })
    const stage = w.get('[data-testid="torrent-access-stage"]')
    expect(stage.classes()).toEqual(expect.arrayContaining(['torrent-video-wrap', 'is-stage']))
    expect(stage.find('img').attributes('src')).toBe('/media/backdrop.jpg')
    expect(w.find('.is-compact').exists()).toBe(false)
    w.unmount()
    device(WINDOWS)
    const d = mountPlayer({ access: null })
    expect(d.find('.is-compact').exists()).toBe(true)
    expect(d.find('[data-testid="torrent-access-stage"]').exists()).toBe(false)
  })

  it('the film shell <video> is pre-mounted and unlocked synchronously inside the ▶ tap (no nextTick); the intro overlay fades (no 0 ms)', async () => {
    device(IPHONE)
    api.playbackTicket.mockResolvedValue({ stream_url: STREAM, expires_at: 'x', hls_url: HLS, hls_available: true })
    const w = mountPlayer({ mobilePlaybackPath: hlsPath })
    await flushPromises()
    const film = w.get('[data-testid="stage-film"]').element
    ;(w.get('[data-testid="stage-play"]').element as HTMLButtonElement).click()
    expect(load.mock.contexts).toContain(film)          // same task as the tap
    await flushPromises()
    expect(w.get('[data-testid="launch-overlay"]').attributes('style')).toContain('750ms')
  })
})

describe('Блок Г: instant honest notice, no intro, no /ads/prepare', () => {
  it('a .ts release shows the notice at once on ▶: no ticket, no ad request, no browse button', async () => {
    device(IPHONE)
    const w = mountPlayer({ sourceTitle: 'UFC 324 1080p HDTV.ts' }, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true } } })
    await flushPromises()
    // TZ Блок Г п.1 («сразу на экране выбора»): the notice is in the stage already on the pick, before any ▶.
    expect(w.find('[data-testid="stage-play"]').exists()).toBe(false)
    expect(w.get('[data-testid="codec-notice"]').attributes('data-picked')).toBe('true')
    expect(stageLogEntries().map((e) => e.event)).toContain('flow:fatal-on-pick')
    await (w.vm as any).startPlayback(); await flushPromises()
    expect(w.get('[data-testid="codec-notice"]').text()).toContain('не поддерживается на этом устройстве')
    expect(w.find('[data-testid="codec-notice-browser"]').exists()).toBe(false)
    expect(w.find('[data-testid="launch-overlay"]').exists()).toBe(false)
    expect(api.playbackTicket).not.toHaveBeenCalled()
    expect(ads.adRequest).not.toHaveBeenCalled()
    expect(stageLogEntries().map((e) => e.event)).toContain('flow:fatal-before-intro')
  })

  it('an MKV H.264 on the HLS path starts normally (HLS-solvable, no warning) and asks the node with vc=', async () => {
    device(IPHONE)
    api.playbackTicket.mockResolvedValue({ stream_url: STREAM, expires_at: 'x', hls_url: HLS, hls_available: true })
    const w = mountPlayer({ sourceTitle: 'Film.2024.1080p.WEB-DL.H.264.mkv', mobilePlaybackPath: hlsPath })
    await flushPromises()
    await w.get('[data-testid="stage-play"]').trigger('click')
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(w.find('[data-testid="codec-notice"]').exists()).toBe(false)
    expect(new URL(w.get('[data-testid="stage-film"]').attributes('src')!).searchParams.get('vc')).toMatch(/^h264/)
  })

  it('415 hls_unsupported_codec found by the probe under the intro aborts the launch at once', async () => {
    device(IPHONE)
    nodeAnswer = (url) => (url.includes('/hls/') ? { ok: false, status: 415 } : null)
    api.playbackTicket.mockResolvedValue({ stream_url: STREAM, expires_at: 'x', hls_url: HLS, hls_available: true })
    const w = mountPlayer({ sourceTitle: 'Film.2024.1080p.mkv', mobilePlaybackPath: hlsPath })
    await flushPromises()
    await w.get('[data-testid="stage-play"]').trigger('click')
    await flushPromises(); await flushPromises()
    expect(w.find('[data-testid="codec-notice"]').exists()).toBe(true)
    expect(w.find('[data-testid="launch-overlay"]').exists()).toBe(false)
  })

  it('iOS + 422 hls_no_index never falls back to a progressive .mkv: honest notice instead', async () => {
    device(IPHONE)
    nodeAnswer = (url) => (url.includes('/hls/') ? { ok: false, status: 422 } : null)
    api.playbackTicket.mockResolvedValue({ stream_url: STREAM, expires_at: 'x', hls_url: HLS, hls_available: true })
    const w = mountPlayer({ sourceTitle: 'Film.2024.1080p.mkv', mobilePlaybackPath: hlsPath })
    await flushPromises()
    await w.get('[data-testid="stage-play"]').trigger('click')
    await flushPromises(); await flushPromises()
    expect(w.find('[data-testid="codec-notice"]').exists()).toBe(true)
    expect(w.findAll('video').some((v) => (v.attributes('src') || '').includes('/stream/token'))).toBe(false)
  })

  it('server fields win over the name; 10-bit H.264, VC-1, undecodable AV1 / HEVC are fatal; MKV H.264 / HEVC over HLS are not', () => {
    const decodable = ['h264', 'hevc']
    expect(phoneReleaseVerdict({ name: 'Film 1080p', media: { video_codec: 'V_MS/VFW/WVC1' }, hlsPath: true, decodable }).reason).toBe('video-codec')
    expect(phoneReleaseVerdict({ name: 'Film 1080p', media: { video_codec: 'h264', video_bit_depth: 10 }, hlsPath: true, decodable }).reason).toBe('bit-depth')
    expect(phoneReleaseVerdict({ name: 'Film HEVC.mkv', media: { video_codec: 'av1' }, hlsPath: true, decodable }).fatal).toBe(true)
    expect(phoneReleaseVerdict({ name: 'Film.x265.mkv', media: { video_codec: 'hevc' }, hlsPath: true, decodable }).fatal).toBe(false)
    expect(phoneReleaseVerdict({ name: 'Film.H.264.mkv', hlsPath: true, decodable }).fatal).toBe(false)
    expect(phoneReleaseVerdict({ name: 'Anime Hi10p x264.mkv', hlsPath: true, decodable }).reason).toBe('bit-depth')
    expect(phoneReleaseVerdict({ name: 'Film.avi', hlsPath: true, decodable }).reason).toBe('container')
    expect(normalizeVideoCodec('V_MPEG4/ISO/AVC')).toBe('h264')
    expect(hlsFailureFatal(415, true)).toBe(true)
    expect(hlsFailureFatal(422, false)).toBe(true)
    expect(hlsFailureFatal(422, true)).toBe(false)
    expect(hlsFailureFatal(503, false)).toBe(false)
  })

  it('mobile PlaybackCompatibility: no «Смотреть в браузере» for a picture problem, kept for sound; desktop pinned', () => {
    device(IPHONE)
    const stubs = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } }
    expect(keep(mount(PlaybackCompatibility, { ...stubs, props: { overlay: true, canBrowse: true, issue: 'video' } })).find('[data-testid="codec-notice-browser"]').exists()).toBe(false)
    expect(keep(mount(PlaybackCompatibility, { ...stubs, props: { overlay: true, canBrowse: true, issue: 'audio' } })).find('[data-testid="codec-notice-browser"]').exists()).toBe(true)
    const fatal = keep(mount(PlaybackCompatibility, { ...stubs, props: { overlay: true, issue: 'format', codecs: 'формат файла AVI' } }))
    expect(fatal.text()).not.toContain('KINOSOTA Player')
    device(WINDOWS)
    expect(keep(mount(PlaybackCompatibility, { ...stubs, props: { overlay: true, canBrowse: true, issue: 'video' } })).find('[data-testid="codec-notice-browser"]').exists()).toBe(true)
  })
})

describe('Блок Б: intro timing and the ad fade', () => {
  it('the intro never leaves before 5 s, leaves only with first bytes, aborts at once when fatal', () => {
    const base = { bytesReady: true, framesReady: true, preroll: 'none' as const, clipEnded: false, fullClip: false, fatal: false }
    expect(introExitDecision({ ...base, elapsedMs: 4999 })).toBe('wait')
    expect(introExitDecision({ ...base, elapsedMs: 5000 })).toBe('to-film')
    expect(introExitDecision({ ...base, elapsedMs: 5000, bytesReady: false, framesReady: false })).toBe('wait')
    expect(introExitDecision({ ...base, elapsedMs: 5000, framesReady: false, preroll: 'ready' })).toBe('to-ad')
    expect(introExitDecision({ ...base, elapsedMs: 9000, fullClip: true })).toBe('wait')
    expect(introExitDecision({ ...base, elapsedMs: 100, fatal: true })).toBe('abort')
  })

  it('probeHlsStart: 415 is reported, a playlist + init answer is first bytes', async () => {
    const signal = new AbortController().signal
    expect(await probeHlsStart(HLS, signal, (async () => ({ ok: false, status: 415 })) as any)).toEqual({ state: 'failed', status: 415 })
    const fetcher = vi.fn(async (url: string) => (url.endsWith('.m3u8') ? { ok: true, status: 200, text: async () => '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\n0.m4s\n' } : { ok: true, status: 200 }))
    expect(await probeHlsStart(HLS, signal, fetcher as any)).toEqual({ state: 'ready', status: 200 })
    expect(fetcher.mock.calls[1][0]).toBe('https://torrent-node-1.scenrix.com/hls/token/init.mp4')
  })

  it('phone ad: the sound fades out BEFORE media.pause() (never a pause at 100 %), crossorigin set; desktop pauses at once', async () => {
    const media = 'https://torrent-node-1.scenrix.com/ads/c.mp4?token=t'
    ads.adRequest.mockImplementation(async (path: string) => {
      if (path.startsWith('/ads/plan/')) return { cue_points: [{ id: 'pre', kind: 'pre', at_sec: 0 }], plan_token: 'plan' }
      if (path === '/ads/prepare') return { ad: { delivery_id: 'd1', media_url: media, duration_sec: 10, skip_after: null, cta_url: '', cta_text: '' } }
      return {}
    })
    for (const ua of [IPHONE, WINDOWS]) {
      device(ua)
      const w = keep(mount(AdPlaybackContainer, { props: { main: null, source: '', requested: true, hostStarts: true, surface: 'torrent_browser', torrentKind: 'movie', tmdbId: 1 } }))
      await flushPromises()
      const el = w.get('[data-testid="ad-media"]')
      expect(el.attributes('crossorigin')).toBe(ua === IPHONE ? 'anonymous' : undefined)
      pause.mockClear()
      await el.trigger('ended')
      const pausedAtOnce = pause.mock.contexts.includes(el.element)
      expect(pausedAtOnce).toBe(ua === WINDOWS)
      if (ua === IPHONE) {
        await new Promise((r) => setTimeout(r, 700))
        expect(pause.mock.contexts).toContain(el.element)
        expect(stageLogEntries().map((e) => e.event)).toEqual(expect.arrayContaining(['ad:fade-out', 'ad:paused']))
      }
      w.unmount()
    }
  })
})

describe('Блок В / Г п.2: series weight, seek indicator, vc, mp2', () => {
  const src = (size: number, episodes: number): TorrentSource => ({ source_id: 'x', title: 'Show S01-S05 1080p', quality: '1080p', source_type: 'WEB-DL', languages: ['ru'], seeders: 10, size_bytes: size, state: 'ready', progress: 1, start_ms: null, default: false, episodes: Array.from({ length: episodes }, (_, i) => ({ season: 1, episode: i + 1 })), file_count: episodes })
  const GIB = 1024 ** 3
  it('phoneWeight compares one episode of a series pack, not the 891 GB pack', () => {
    expect(phoneStreamBytes(src(891 * GIB, 80))).toBeCloseTo(891 * GIB / 80)
    expect(phoneWeight(src(891 * GIB, 80))).toBe(0)
    expect(phoneWeight(src(891 * GIB, 80), { episodeBytes: () => 30 * GIB })).toBe(2)
    expect(phoneWeight(src(30 * GIB, 1))).toBe(2)                    // a film: its own size
  })
  it('«Загрузка фрагмента…» only after 600 ms of waiting, gone on playing / seeked', () => {
    vi.useFakeTimers()
    const seen: boolean[] = []
    const s = createSeekIndicator((on) => seen.push(on))
    s.wait(); vi.advanceTimersByTime(599); expect(s.shown).toBe(false)
    vi.advanceTimersByTime(1); expect(s.shown).toBe(true)
    s.clear(); expect(seen).toEqual([true, false])
    s.wait(); vi.advanceTimersByTime(300); s.clear(); vi.advanceTimersByTime(1000); expect(seen).toEqual([true, false])
  })
  it('vc= lists the decodable video codecs (H.264 always)', () => {
    expect(decodableVideoCodecs(() => false)).toEqual(['h264'])
    expect(decodableVideoCodecs((m) => m.some((x) => x.includes('hvc1')))).toEqual(['h264', 'hevc'])
    expect(new URL(withVideoCodecs(`${HLS}?caps=ac3`, ['h264', 'hevc'])).searchParams.get('vc')).toBe('h264,hevc')
  })
  it('mp2 goes over HLS on iOS (MP4), stays progressive on Android; hlsServesAudio(mp2)', () => {
    expect(normalizeAudioCodec('MP2')).toBe('mp2')
    expect(normalizeAudioCodec('MP3')).toBe('mp3')
    expect(hlsServesAudio('mp2')).toBe(true)
    const probes = { canPlayType: (m: string) => (m.includes('mpegurl') ? 'maybe' : ''), mediaSourceAvailable: true, mediaSourceSupportsType: () => false }
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'Film.mp4', audioCodec: 'mp2', probes })).toMatchObject({ mode: 'hls', needsTranscode: true })
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'Film.mp4', audioCodec: 'mp2', probes }).mode).toBe('progressive')
  })
})
