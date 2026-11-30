import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import tvClientSource from '../lib/tvClient.ts?raw'
import apiClientSource from '../api/client.ts?raw'
import tvLiteSource from '../../public/assets/tv-lite.js?raw'
import tvViewSource from '../views/tv/TvPlayerView.vue?raw'
import tvNativeSource from '../views/tv/tvNativePlayer.ts?raw'
import tvAdsSource from '../views/tv/tvAds.ts?raw'
import { isSmartTvClient } from '@/lib/tvClient'
import {
  FILM_PROBE_RETRY_MS, INTRO_HINT_KEY, NO_INTRO, TRANSIENT_FILM_STATUSES, introConfig, introPosterHint, probeFilmBytes,
  resetIntroConfigForTests,
} from '@/lib/cinemaIntro'
import { DECODER_RELEASE_MS, createHtml5TvAdapter, normalizeTvMediaUrl, toAbsoluteMediaUrl, type NativePlayerCallbacks } from '@/views/tv/tvNativePlayer'
import { adPlanPath, safeAdUrl } from '@/views/tv/tvAds'
import CinemaIntro from '@/components/CinemaIntro.vue'
import { nodeIntroAnswer, useNodeIntro } from './nodeIntro'

const UA = {
  tizen: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36',
  webos: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager',
  androidTv: 'Mozilla/5.0 (Linux; Android 11; BRAVIA 4K UR3 Build/RTT3.211) AppleWebKit/537.36 Chrome/96.0 Safari/537.36',
  googleTv: 'Mozilla/5.0 (Linux; Android 12; Google TV Streamer Build/STT1) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  androidTvPlain: 'Mozilla/5.0 (Linux; Android 9; Android TV Build/PPR1) AppleWebKit/537.36 Chrome/80.0 Safari/537.36',
  fireTv: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 Chrome/88.0 Safari/537.36',
  vidaa: 'Mozilla/5.0 (Linux; NetCast; Hisense; VIDAA 4.0) AppleWebKit/537.36 Chrome/76.0 Safari/537.36',
  bravia: 'Mozilla/5.0 (Linux; Sony BRAVIA KD-55X80J) AppleWebKit/537.36 Chrome/90.0 Safari/537.36',
  philips: 'Mozilla/5.0 (Linux; Philips TPVision) AppleWebKit/537.36 Chrome/76.0 Safari/537.36',
  hbbtv: 'HbbTV/1.5.1 (+DRM; Samsung; SmartTV2015; T-HKM6DEUC-1490.5; ) Opera/9.80',
  miBox: 'Mozilla/5.0 (Linux; Android 9; MIBOX4 Build/PI) AppleWebKit/537.36 Chrome/80.0 Safari/537.36',
  miTv: 'Mozilla/5.0 (Linux; Android 10; MiTV-AXSO0 Build/QTG3) AppleWebKit/537.36 Chrome/83.0 Safari/537.36',
  androidtvToken: 'Mozilla/5.0 (Linux; androidtv 11; Box) AppleWebKit/537.36 Chrome/90.0 Safari/537.36',
  chromecast: 'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 Chrome/96.0 Safari/537.36 CrKey/1.56.500000',
  shield: 'Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A) AppleWebKit/537.36 Chrome/100.0 Safari/537.36',
  desktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
  android: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
}

function withClient(ua: string, path: string) {
  Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true })
  window.history.pushState({}, '', path)
}

describe('isSmartTvClient', () => {
  const original = navigator.userAgent
  afterEach(() => {
    Object.defineProperty(window.navigator, 'userAgent', { value: original, configurable: true })
    window.history.pushState({}, '', '/')
    delete (window as unknown as Record<string, unknown>).tizen
    delete (window as unknown as Record<string, unknown>).webapis
    delete (window as unknown as Record<string, unknown>).webOSSystem
  })

  it.each(['tizen', 'webos', 'androidTv', 'googleTv', 'androidTvPlain', 'fireTv', 'vidaa', 'bravia', 'philips', 'hbbtv', 'miBox', 'miTv', 'androidtvToken', 'chromecast', 'shield'] as const)(
    '%s on /tv sends tv=true', (name) => {
      withClient(UA[name], '/tv/player')
      expect(isSmartTvClient()).toBe(true)
    })

  it.each(['desktop', 'mac', 'android'] as const)('%s on /tv stays a browser (tv=false)', (name) => {
    withClient(UA[name], '/tv/player')
    expect(isSmartTvClient()).toBe(false)
  })

  it('no browser or TV outside /tv ever sends tv=true', () => {
    for (const name of ['tizen', 'webos', 'androidTv', 'fireTv', 'desktop'] as const) {
      withClient(UA[name], '/movies/1')
      expect(isSmartTvClient()).toBe(false)
    }
  })

  it('a TV runtime bridge object is enough on /tv (webapis.avplay, tizen, webOSSystem)', () => {
    withClient(UA.desktop, '/tv')
    expect(isSmartTvClient()).toBe(false)
    ;(window as unknown as Record<string, unknown>).webOSSystem = {}
    expect(isSmartTvClient()).toBe(true)
    delete (window as unknown as Record<string, unknown>).webOSSystem
    ;(window as unknown as Record<string, unknown>).webapis = { avplay: {} }
    expect(isSmartTvClient()).toBe(true)
  })

  it('the playback requests send tv=true from the same detector (the client of the player decides, never a frame ceiling)', () => {
    expect(tvClientSource).toContain('isSmartTvClient')
    expect(apiClientSource).not.toMatch(/max_width\s*:\s*1920/)
  })
})

describe('Media Node host (https stays https)', () => {
  const win = window as unknown as { location: Location }
  beforeEach(() => { void win })
  it('tg-node.scenrix.com and torrent-node.scenrix.com are nodes, exactly as tg-node-1 / node-7', () => {
    const http = { ...window.location, protocol: 'http:', host: 'watch.scenrix.com', hostname: 'watch.scenrix.com' }
    vi.spyOn(window, 'location', 'get').mockReturnValue(http as Location)
    for (const host of ['tg-node.scenrix.com', 'torrent-node.scenrix.com', 'tg-node-1.scenrix.com', 'torrent-node-12.scenrix.com', 'node-3.scenrix.com', 'node.scenrix.com']) {
      expect(normalizeTvMediaUrl(`https://${host}/stream/x?token=t`)).toBe(`https://${host}/stream/x?token=t`)
    }
    expect(normalizeTvMediaUrl('https://watch.scenrix.com/a')).toBe('http://watch.scenrix.com/a')
    expect(toAbsoluteMediaUrl('https://tg-node.scenrix.com/ads/a?token=t')).toBe('https://tg-node.scenrix.com/ads/a?token=t')
    vi.restoreAllMocks()
  })

  it('tv-lite.js matches the same hosts', () => {
    const line = tvLiteSource.split('\n').find((row: string) => row.includes('var MEDIA_NODE_HOST'))!
    const pattern = new RegExp(line.slice(line.indexOf('/^') + 1, line.lastIndexOf('/')), 'i')
    for (const host of ['tg-node.scenrix.com', 'torrent-node.scenrix.com', 'tg-node-1.scenrix.com', 'node-4.scenrix.com']) expect(pattern.test(host)).toBe(true)
    expect(pattern.test('watch.scenrix.com')).toBe(false)
  })
})

describe('probeFilmBytes waits out a warming stream', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const ok = { status: 206, body: { getReader: () => ({ read: async () => ({ value: new Uint8Array(4) }), cancel: async () => undefined }) } }

  it.each([503, 502, 408, 425, 429])('%i is retried (timeout) after a short pause, never failed', async (status) => {
    expect(TRANSIENT_FILM_STATUSES.has(status)).toBe(true)
    const fetcher = vi.fn(async () => ({ status }))
    const result = probeFilmBytes('https://torrent-node.scenrix.com/stream/x?token=t', { fetcher: fetcher as unknown as typeof fetch })
    await vi.advanceTimersByTimeAsync(FILM_PROBE_RETRY_MS)
    expect(await result).toBe('timeout')
  })

  it.each([404, 403, 410, 500])('%i is a real failure', async (status) => {
    const fetcher = vi.fn(async () => ({ status }))
    expect(await probeFilmBytes('https://x/y', { fetcher: fetcher as unknown as typeof fetch })).toBe('failed')
  })

  it('503, 503, 429, then 206 ends in ready after the retries', async () => {
    const answers = [{ status: 503 }, { status: 503 }, { status: 429 }, ok]
    const fetcher = vi.fn(async () => answers.shift())
    let outcome = ''
    for (let i = 0; i < 6 && outcome !== 'ready'; i++) {
      const pending = probeFilmBytes('https://x/y', { fetcher: fetcher as unknown as typeof fetch })
      await vi.advanceTimersByTimeAsync(FILM_PROBE_RETRY_MS)
      outcome = await pending
    }
    expect(outcome).toBe('ready')
    expect(fetcher).toHaveBeenCalledTimes(4)
  })
})

describe('CinemaIntro follows a config that arrives after the mount', () => {
  beforeEach(() => { resetIntroConfigForTests() })
  afterEach(() => { resetIntroConfigForTests() })
  it('an empty TV session (NO_INTRO at the mount) starts the intro once loadIntroConfig() enables it', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
    expect(introConfig.value.enabled).toBe(NO_INTRO.enabled)
    const wrapper = mount(CinemaIntro, { props: { active: true, target: 'tv_telegram' } })
    await flushPromises()
    expect(wrapper.find('video').exists()).toBe(false)
    expect((wrapper.vm as unknown as { enabled: boolean }).enabled).toBe(false)
    introConfig.value = nodeIntroAnswer()
    await flushPromises()
    expect((wrapper.vm as unknown as { enabled: boolean }).enabled).toBe(true)
    expect(wrapper.find('video').exists()).toBe(true)
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled()
    wrapper.unmount()
  })
})

describe('intro poster hint (instant still on /tv/player)', () => {
  beforeEach(() => { resetIntroConfigForTests(); localStorage.clear() })
  afterEach(() => { resetIntroConfigForTests(); localStorage.clear() })
  it('comes from the last known metadata when the fresh answer is still on its way', () => {
    const still = 'https://tg-node-1.scenrix.com/intro/default/v1-still.jpg?token=abc'
    localStorage.setItem(INTRO_HINT_KEY, JSON.stringify({ version: 'v1', still_url: still, poster_url: '' }))
    expect(introPosterHint()).toBe(still)
  })
  it('a foreign or malformed hint is never painted', () => {
    localStorage.setItem(INTRO_HINT_KEY, JSON.stringify({ poster_url: 'http://tg-node.scenrix.com/intro/default/v1.jpg?token=a', still_url: 'javascript:1' }))
    expect(introPosterHint()).toBe('')
    localStorage.setItem(INTRO_HINT_KEY, '{broken')
    expect(introPosterHint()).toBe('')
  })
  it('the live answer wins over the stored hint', () => {
    useNodeIntro()
    expect(introPosterHint()).toContain('/intro/default/v1.jpg')
  })
})

describe('ad plan helpers: JSON only, Media Node creatives only', () => {
  it('plan paths follow the surface', () => {
    expect(adPlanPath({ targetId: 'm1', targetType: 'movie' }, 'tv_telegram')).toBe('/ads/plan/movie/m1?surface=tv_telegram')
    expect(adPlanPath({ torrentKind: 'tv', tmdbId: 5, season: 1, episode: 2 }, 'tv_torrent')).toBe('/ads/plan/torrent/tv/5?surface=tv_torrent&season=1&episode=2')
    expect(adPlanPath(null, 'tv_torrent')).toBe('')
  })
  it('only an https creative without credentials is played', () => {
    expect(safeAdUrl('https://tg-node.scenrix.com/ads/a?token=t')).toContain('https://tg-node.scenrix.com/ads/a')
    for (const bad of ['http://x/a', 'vlc://x/a', 'intent://x#Intent;end', 'https://u:p@x/a', '', 7]) expect(safeAdUrl(bad)).toBeNull()
  })
  it('no TV file opens an external player', () => {
    for (const text of [tvViewSource, tvNativeSource, tvAdsSource]) expect(text).not.toMatch(/vlc:\/\/|vimu:\/\/|android-app:|intent:/)
  })
})

describe('createHtml5TvAdapter', () => {
  function callbacks(): NativePlayerCallbacks & Record<string, ReturnType<typeof vi.fn>> {
    return { onCanPlay: vi.fn(), onPlaying: vi.fn(), onWaiting: vi.fn(), onTimeUpdate: vi.fn(), onTracksChanged: vi.fn(), onEnded: vi.fn(), onError: vi.fn(), onPlay: vi.fn(), onPause: vi.fn() }
  }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
  })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('releases the element and waits for the decoder between two clips, on the same element', async () => {
    const video = document.createElement('video')
    const cb = callbacks()
    const adapter = createHtml5TvAdapter(() => video, cb)
    expect(adapter.open('https://tg-node.scenrix.com/intro/default/v1.mp4?token=t')).toBe(true)
    expect(video.getAttribute('src')).toContain('/intro/')
    expect(adapter.open('https://tg-node.scenrix.com/ads/a?token=t')).toBe(true)
    expect(video.hasAttribute('src')).toBe(false) // released at once
    await vi.advanceTimersByTimeAsync(DECODER_RELEASE_MS - 10)
    expect(video.hasAttribute('src')).toBe(false)
    await vi.advanceTimersByTimeAsync(20)
    expect(video.getAttribute('src')).toContain('/ads/a')
    expect(video.hasAttribute('crossorigin')).toBe(false)
  })

  it('a clip that was replaced before the decoder was free never starts', async () => {
    const video = document.createElement('video')
    const adapter = createHtml5TvAdapter(() => video, callbacks())
    adapter.open('https://tg-node.scenrix.com/intro/default/v1.mp4?token=t')
    adapter.open('https://tg-node.scenrix.com/ads/a?token=t')
    adapter.open('https://tg-node.scenrix.com/stream/f?token=t')
    await vi.advanceTimersByTimeAsync(DECODER_RELEASE_MS + 10)
    expect(video.getAttribute('src')).toContain('/stream/f')
  })

  it('forwards the element events to the callbacks and stop() frees the element', () => {
    const video = document.createElement('video')
    const cb = callbacks()
    const adapter = createHtml5TvAdapter(() => video, cb)
    adapter.open('https://tg-node.scenrix.com/stream/f?token=t')
    video.dispatchEvent(new Event('playing'))
    video.dispatchEvent(new Event('waiting'))
    video.dispatchEvent(new Event('canplay'))
    video.dispatchEvent(new Event('ended'))
    video.dispatchEvent(new Event('error'))
    expect(cb.onPlaying).toHaveBeenCalled()
    expect(cb.onWaiting).toHaveBeenCalled()
    expect(cb.onCanPlay).toHaveBeenCalled()
    expect(cb.onEnded).toHaveBeenCalled()
    expect(cb.onError).toHaveBeenCalled()
    adapter.stop()
    expect(video.hasAttribute('src')).toBe(false)
    video.dispatchEvent(new Event('ended'))
    expect(cb.onEnded).toHaveBeenCalledTimes(1)
  })

  it('has no element: open() says so', () => {
    expect(createHtml5TvAdapter(() => null, callbacks()).open('https://x/y')).toBe(false)
  })
})
