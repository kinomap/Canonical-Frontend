import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
const hlsState = vi.hoisted(() => ({ instances: [] as any[], supported: true }))
vi.mock('@/api/torrents', async (original) => ({ ...(await original<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
vi.mock('hls.js', () => {
  class MockHls {
    static Events = { ERROR: 'hlsError' }
    static isSupported = vi.fn(() => hlsState.supported)
    options: Record<string, unknown>
    handler: ((event: string, data: { fatal?: boolean }) => void) | null = null
    loadSource = vi.fn()
    attachMedia = vi.fn()
    destroy = vi.fn()
    on = vi.fn((_event: string, handler: (event: string, data: { fatal?: boolean }) => void) => { this.handler = handler })
    constructor(options: Record<string, unknown>) { this.options = options; hlsState.instances.push(this) }
  }
  return { default: MockHls }
})

import Player from '@/components/TorrentPlayer.vue'

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const HLS = 'https://torrent-node-1.scenrix.com/hls/token/main.m3u8'
const STREAM = 'https://torrent-node-1.scenrix.com/stream/token'
const path = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: true, audioOrdinal: 2 }
const noAds = defineComponent({
  setup(_props, { expose }) {
    expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {} })
    return () => h('div')
  },
})
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } } }
let clock = 0

function ticket(over: Record<string, unknown> = {}) {
  return { stream_url: STREAM, expires_at: '2026-12-17T12:00:00Z', hls_url: HLS, hls_available: true, ...over }
}
async function player(ua = ANDROID, playbackPath = path, response = ticket()) {
  vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: 5 })
  api.playbackTicket.mockResolvedValue(response)
  const w = mount(Player, { ...options, props: { access: true, accessError: false, kind: 'movie', tmdbId: 42, ready: true, choice: { source_id: 'source' }, audioOrdinal: null, mobilePlaybackPath: playbackPath } })
  await w.get('.browser-play').trigger('click')
  await flushPromises()
  return w
}

beforeEach(() => {
  api.playbackTicket.mockReset()
  hlsState.instances = []
  hlsState.supported = true
  useNodeIntro({ enabled: false, targets: allTargets(false) })
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetIntroConfigForTests()
})

describe('TorrentPlayer mobile HLS', () => {
  it('iOS uses the native HLS URL and leaves the direct node host intact', async () => {
    const w = await player(IPHONE)
    const src = w.get('video.torrent-video').attributes('src')!
    const url = new URL(src)
    expect(url.origin).toBe('https://torrent-node-1.scenrix.com')
    expect(url.pathname).toBe('/hls/token/main.m3u8')
    expect(url.searchParams.get('a')).toBe('2')
    expect(url.searchParams.get('caps')).toBe('ac3,eac3')
    expect(api.playbackTicket).toHaveBeenCalledWith('movie', 42, { source_id: 'source' }, undefined, { mobile_hls: true, needs_transcode: true })
    w.unmount()
  })

  it('Android dynamically loads hls.js, attaches the source to the same video and does not set m3u8 as src', async () => {
    const w = await player()
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    expect(w.get('video.torrent-video').attributes('src')).toBeUndefined()
    expect(hlsState.instances).toHaveLength(1)
    const hls = hlsState.instances[0]
    // 0.6.1 (TZ section 5): explicit fragLoadPolicy / manifestLoadPolicy replace the legacy fragLoading* knobs.
    expect(hls.options).toMatchObject({ enableWorker: true, lowLatencyMode: false, backBufferLength: 60, maxBufferLength: 24, startPosition: -1 })
    expect(hls.options.fragLoadingTimeOut).toBeUndefined()
    expect(hls.options.fragLoadPolicy.default).toMatchObject({ maxTimeToFirstByteMs: 50_000, maxLoadTimeMs: 65_000, errorRetry: { maxNumRetry: 3, retryDelayMs: 1_000, maxRetryDelayMs: 4_000, backoff: 'exponential' } })
    expect(hls.loadSource).toHaveBeenCalledWith(expect.stringContaining('/hls/token/main.m3u8?a=2&caps=ac3%2Ceac3'))
    expect(hls.attachMedia).toHaveBeenCalledWith(video)
    w.unmount()
    expect(hls.destroy).toHaveBeenCalledTimes(1)
  })

  it('a fatal hls.js error destroys HLS and falls back once at the same second with ?a=N', async () => {
    const w = await player()
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 87
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => time, set: (value: number) => { time = value } })
    const hls = hlsState.instances[0]
    hls.handler?.('hlsError', { fatal: true })
    await flushPromises()
    expect(hls.destroy).toHaveBeenCalledTimes(1)
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    await w.get('video.torrent-video').trigger('loadedmetadata')
    expect(time).toBe(87)
    hls.handler?.('hlsError', { fatal: true })
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    w.unmount()
  })

  it('an unavailable HLS ticket uses progressive playback without importing hls.js', async () => {
    const w = await player(ANDROID, path, ticket({ hls_url: null, hls_available: false }))
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    expect(hlsState.instances).toHaveLength(0)
    w.unmount()
  })

  it('Android falls back progressively when hls.js reports that MediaSource is unsupported', async () => {
    hlsState.supported = false
    const w = await player()
    expect(hlsState.instances).toHaveLength(0)
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    w.unmount()
  })

  it('voice changes rebuild the playlist at the same second without another ticket', async () => {
    const w = await player()
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 125
    Object.defineProperties(video, {
      currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value } },
      paused: { configurable: true, value: false },
      play: { configurable: true, value: vi.fn(() => Promise.resolve()) },
    })
    const hls = hlsState.instances[0]
    await w.setProps({ mobilePlaybackPath: { ...path, audioOrdinal: 3 } })
    await flushPromises()
    // hls.js re-applies its configured startPosition on loadSource(): a new instance starts at the second.
    expect(hls.destroy).toHaveBeenCalledTimes(1)
    expect(hlsState.instances).toHaveLength(2)
    const next = hlsState.instances[1]
    expect(next.options.startPosition).toBe(125)
    expect(next.loadSource).toHaveBeenLastCalledWith(expect.stringContaining('/hls/token/main.m3u8?a=3&caps=ac3%2Ceac3&start=125'))
    expect(next.attachMedia).toHaveBeenCalledWith(video)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    await w.get('video.torrent-video').trigger('loadedmetadata')
    expect(time).toBe(125)
    w.unmount()
  })

  it('a repeated early EOF after the first frame reattaches the same HLS source at the resume second (0.6.1: no fresh ticket)', async () => {
    const w = await player()
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 0
    Object.defineProperties(video, {
      currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value } },
      paused: { configurable: true, value: false },
      videoWidth: { configurable: true, value: 1920 },
      videoHeight: { configurable: true, value: 1080 },
      duration: { configurable: true, value: 3600 },
      error: { configurable: true, value: { code: 2 } },
      play: { configurable: true, value: vi.fn(() => Promise.resolve()) },
      load: { configurable: true, value: vi.fn() },
    })
    await w.get('video.torrent-video').trigger('loadedmetadata')
    await w.get('video.torrent-video').trigger('playing')
    time = 1
    await w.get('video.torrent-video').trigger('timeupdate')
    time = 120
    await w.get('video.torrent-video').trigger('timeupdate')
    vi.useFakeTimers()

    await w.get('video.torrent-video').trigger('ended')
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    await w.get('video.torrent-video').trigger('loadedmetadata')
    await w.get('video.torrent-video').trigger('playing')
    await flushPromises()
    expect(hlsState.instances.at(-1).loadSource).toHaveBeenLastCalledWith(expect.stringContaining('&start=117'))
    expect(hlsState.instances.at(-1).options.startPosition).toBe(117)

    time = 120
    await w.get('video.torrent-video').trigger('timeupdate')
    api.playbackTicket.mockResolvedValueOnce(ticket({ hls_url: 'https://torrent-node-1.scenrix.com/hls/fresh/main.m3u8' }))
    await w.get('video.torrent-video').trigger('ended')
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    // 0.6.1 (TZ sections 2/4): after the first frame a fresh ticket is taken only for a confirmed lease / ticket loss;
    // an early EOF is recovered in place on the same source, at position - 3 (no explicit seek here).
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(hlsState.instances.at(-1).loadSource).toHaveBeenLastCalledWith(expect.stringContaining('/hls/token/main.m3u8?a=2&caps=ac3%2Ceac3&start=117'))
    expect(hlsState.instances.at(-1).options.startPosition).toBe(117)
    expect(hlsState.instances.slice(0, -1).every((instance) => instance.destroy.mock.calls.length === 1)).toBe(true)
    w.unmount()
  })

  it('a native iOS HLS video error falls back to the progressive ticket URL with the banner', async () => {
    // 0.5.7.12: the start probe (with an AbortSignal) passes; only the status asked after the video error is 503.
    const probe = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => (init?.signal ? { ok: true, status: 200, text: async () => '' } : { ok: false, status: 503 }))
    vi.stubGlobal('fetch', probe)
    const w = await player(IPHONE)
    // TZ Блок Г п.2.3: iOS falls back to the progressive file only when it is an MP4 (never MKV / TS / AVI).
    await w.setProps({ sourceTitle: 'Film.2024.1080p.WEB-DL.mp4' })
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 42
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => time, set: (value: number) => { time = value } })
    await w.get('video.torrent-video').trigger('error')
    await flushPromises()
    // WebKit's native HLS reports no HTTP status: the playlist is asked once for it.
    expect(probe).toHaveBeenCalledWith(expect.stringContaining('/hls/token/main.m3u8?a=2'), { cache: 'no-store', credentials: 'omit' })
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    expect(w.get('[data-testid="hls-fallback-banner"]').text()).toContain('Режим для телефона сейчас занят — фильм идёт в обычном режиме.')
    await w.get('video.torrent-video').trigger('loadedmetadata')
    expect(time).toBe(42)
    w.unmount()
  })

  it('iOS: a native HLS error (503) on an MKV never falls back to the progressive .mkv (Блок Г п.2.3)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 })))
    const w = await player(IPHONE)
    await w.setProps({ sourceTitle: 'Film.2024.1080p.BDRip.mkv' })
    await w.get('video.torrent-video').trigger('error')
    await flushPromises()
    expect(w.get('video.torrent-video').attributes('src')).toBeUndefined()
    expect(w.find('[data-testid="hls-fallback-banner"]').exists()).toBe(false)
    // 0.5.7.12: one honest screen in the stage — 503 is a really loaded node (busy), with «Повторить».
    expect(w.text()).toContain('Сервер для телефона сейчас перегружен')
    expect(w.text()).not.toContain('Режим для телефона сейчас занят')
    expect(w.find('[data-testid="codec-notice-retry"]').exists()).toBe(true)
    w.unmount()
  })

  it('iOS 415 hls_unsupported_codec says so honestly and never retries progressively', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 415 })))
    const w = await player(IPHONE)
    await w.get('video.torrent-video').trigger('error')
    await flushPromises()
    // TZ «unified mobile player» Блок Б п.3: the film shell stays pre-mounted on phones; no stream is left on it.
    expect(w.get('video.torrent-video').attributes('src')).toBeUndefined()
    expect(w.text()).toContain('Видеокодек этой раздачи (например, VC-1, MPEG-2 или XviD) в браузере телефона не воспроизводится.')
    expect(w.find('[data-testid="hls-fallback-banner"]').exists()).toBe(false)
    expect(w.find('[data-testid="codec-notice-browser"]').exists()).toBe(false)
    expect(w.find('[data-testid="codec-notice-mobile"]').exists()).toBe(true)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    w.unmount()
  })

  it('Android 415 from hls.js says so honestly without a progressive fallback', async () => {
    const w = await player()
    hlsState.instances[0].handler?.('hlsError', { fatal: true, response: { code: 415 } })
    await flushPromises()
    // TZ «unified mobile player» Блок Б п.3: the film shell stays pre-mounted on phones; no stream is left on it.
    expect(w.get('video.torrent-video').attributes('src')).toBeUndefined()
    expect(w.text()).toContain('Видеокодек этой раздачи')
    expect(hlsState.instances[0].destroy).toHaveBeenCalled()
    w.unmount()
  })

  it.each([
    [422, 'Эту раздачу не удалось подготовить для телефона — фильм идёт в обычном режиме.'],
    [503, 'Режим для телефона сейчас занят — фильм идёт в обычном режиме.'],
    [0, 'Режим для телефона не запустился — фильм идёт в обычном режиме.'],
  ])('Android start failure %s falls back to progressive ?a=N with an honest banner', async (code, text) => {
    const w = await player()
    hlsState.instances[0].handler?.('hlsError', { fatal: true, response: { code } })
    await flushPromises()
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    expect(w.get('[data-testid="hls-fallback-banner"]').text()).toContain(text)
    w.unmount()
  })

  it('an hls_available: false ticket shows the busy banner over progressive playback', async () => {
    const w = await player(ANDROID, path, ticket({ hls_url: null, hls_available: false }))
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    expect(w.get('[data-testid="hls-fallback-banner"]').text()).toContain('Режим для телефона сейчас занят')
    w.unmount()
  })

  it('a fatal hls.js error after playback reconnects over HLS instead of falling back', async () => {
    const w = await player()
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 0
    Object.defineProperties(video, {
      currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value } },
      paused: { configurable: true, value: false },
      videoWidth: { configurable: true, value: 1920 },
      videoHeight: { configurable: true, value: 1080 },
      duration: { configurable: true, value: 3600 },
      play: { configurable: true, value: vi.fn(() => Promise.resolve()) },
      load: { configurable: true, value: vi.fn() },
    })
    await w.get('video.torrent-video').trigger('loadedmetadata')
    await w.get('video.torrent-video').trigger('playing')
    time = 1
    await w.get('video.torrent-video').trigger('timeupdate')
    time = 300
    await w.get('video.torrent-video').trigger('timeupdate')
    vi.useFakeTimers()
    hlsState.instances[0].handler?.('hlsError', { fatal: true, response: { code: 0 } })
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    const next = hlsState.instances.at(-1)
    expect(hlsState.instances.length).toBeGreaterThan(1)
    expect(next.options.startPosition).toBe(297)
    expect(next.loadSource).toHaveBeenLastCalledWith(expect.stringContaining('/hls/token/main.m3u8?a=2&caps=ac3%2Ceac3&start=297'))
    expect(w.get('video.torrent-video').attributes('src')).toBeUndefined()
    expect(w.find('[data-testid="hls-fallback-banner"]').exists()).toBe(false)
    vi.useRealTimers()
    w.unmount()
  })

  it('a voice switch from HLS to a progressive voice leaves HLS at the same second', async () => {
    const w = await player()
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 610
    const load = vi.fn()
    Object.defineProperties(video, {
      currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value } },
      paused: { configurable: true, value: false },
      play: { configurable: true, value: vi.fn(() => Promise.resolve()) },
      load: { configurable: true, value: load },
    })
    await w.setProps({ audioOrdinal: 3, mobilePlaybackPath: { mode: 'progressive', caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 3 } })
    await flushPromises()
    expect(hlsState.instances[0].destroy).toHaveBeenCalledTimes(1)
    expect(hlsState.instances).toHaveLength(1)
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=3`)
    expect(load).toHaveBeenCalled()
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    time = 0
    await w.get('video.torrent-video').trigger('loadedmetadata')
    expect(time).toBe(610)
    w.unmount()
  })

  it('a progressive launch asks a fresh HLS ticket for a voice that needs HLS, at the same second', async () => {
    const progressive = { mode: 'progressive' as const, caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 1 }
    const w = await player(ANDROID, progressive as unknown as typeof path, ticket({ hls_url: null, hls_available: false }))
    expect(w.get('video.torrent-video').attributes('src')).toBe(STREAM)
    expect(w.find('[data-testid="hls-fallback-banner"]').exists()).toBe(false)
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 905
    Object.defineProperties(video, {
      currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value } },
      paused: { configurable: true, value: false },
      play: { configurable: true, value: vi.fn(() => Promise.resolve()) },
      load: { configurable: true, value: vi.fn() },
    })
    api.playbackTicket.mockResolvedValueOnce(ticket())
    await w.setProps({ mobilePlaybackPath: path })
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenLastCalledWith('movie', 42, { source_id: 'source' }, undefined, {
      mobile_hls: true, needs_transcode: true, start_seconds: 905,
    })
    expect(hlsState.instances).toHaveLength(1)
    expect(hlsState.instances[0].options.startPosition).toBe(905)
    expect(hlsState.instances[0].loadSource).toHaveBeenCalledWith(expect.stringContaining('/hls/token/main.m3u8?a=2&caps=ac3%2Ceac3&start=905'))
    w.unmount()
  })

  it('iOS native HLS re-seeks once when a source change snaps back from the resume second', async () => {
    const w = await player(IPHONE)
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 125
    Object.defineProperties(video, {
      currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value } },
      paused: { configurable: true, value: false },
      seeking: { configurable: true, value: false },
      readyState: { configurable: true, value: 4 },
      play: { configurable: true, value: vi.fn(() => Promise.resolve()) },
      load: { configurable: true, value: vi.fn() },
    })
    await w.setProps({ mobilePlaybackPath: { ...path, audioOrdinal: 3 } })
    await flushPromises()
    expect(w.get('video.torrent-video').attributes('src')).toContain('/hls/token/main.m3u8?a=3&caps=ac3%2Ceac3&start=125')
    time = 0
    await w.get('video.torrent-video').trigger('loadedmetadata')
    expect(time).toBe(125)
    time = 0 // WebKit started the playlist from its first segment anyway
    await w.get('video.torrent-video').trigger('timeupdate')
    expect(time).toBe(125)
    time = 126
    await w.get('video.torrent-video').trigger('timeupdate')
    time = 3 // a seek of the viewer afterwards is left alone
    await w.get('video.torrent-video').trigger('timeupdate')
    expect(time).toBe(3)
    w.unmount()
  })

  it('has no static hls.js import in the player source', async () => {
    const [{ default: playerSource }, { default: watchSource }] = await Promise.all([
      import('@/components/TorrentPlayer.vue?raw'),
      import('@/composables/useTorrentWatch.ts?raw'),
    ])
    expect(playerSource).toMatch(/import\(['"]hls\.js['"]\)/)
    expect(playerSource).not.toMatch(/import\s+[^;]*?from\s*['"]hls\.js['"]/s)
    expect(watchSource).not.toMatch(/(?:import|export)\s+[^;]*?from\s*['"]hls\.js['"]/s)
  })
})
