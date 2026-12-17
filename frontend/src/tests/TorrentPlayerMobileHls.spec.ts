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
    expect(hls.options).toEqual({ enableWorker: true, lowLatencyMode: false, backBufferLength: 60, maxBufferLength: 30, startPosition: -1 })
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
    expect(hls.loadSource).toHaveBeenLastCalledWith(expect.stringContaining('/hls/token/main.m3u8?a=3&caps=ac3%2Ceac3&start=125'))
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    await w.get('video.torrent-video').trigger('loadedmetadata')
    expect(time).toBe(125)
    w.unmount()
  })

  it('a fresh recovery ticket keeps HLS and includes the resume second', async () => {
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
    expect(hlsState.instances[0].loadSource).toHaveBeenLastCalledWith(expect.stringContaining('&start=117'))

    time = 120
    await w.get('video.torrent-video').trigger('timeupdate')
    api.playbackTicket.mockResolvedValueOnce(ticket({ hls_url: 'https://torrent-node-1.scenrix.com/hls/fresh/main.m3u8' }))
    await w.get('video.torrent-video').trigger('ended')
    await vi.advanceTimersByTimeAsync(2000)
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenLastCalledWith('movie', 42, { source_id: 'source' }, undefined, {
      mobile_hls: true, needs_transcode: true, start_seconds: 117,
    })
    expect(hlsState.instances[0].loadSource).toHaveBeenLastCalledWith(expect.stringContaining('/hls/fresh/main.m3u8?a=2&caps=ac3%2Ceac3&start=117'))
    w.unmount()
  })

  it('a native iOS HLS video error falls back to the progressive ticket URL', async () => {
    const w = await player(IPHONE)
    const video = w.get('video.torrent-video').element as HTMLVideoElement
    let time = 42
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => time, set: (value: number) => { time = value } })
    await w.get('video.torrent-video').trigger('error')
    await flushPromises()
    expect(w.get('video.torrent-video').attributes('src')).toBe(`${STREAM}?a=2`)
    await w.get('video.torrent-video').trigger('loadedmetadata')
    expect(time).toBe(42)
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
