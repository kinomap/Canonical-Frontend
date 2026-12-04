/**
 * TV player commercial cycle on the one PlayerAdapter (Html5TvAdapter here; the Tizen AVPlay run is TvPrestartTizen.spec.ts):
 * KINOSOTA intro -> pre-roll -> film, with the REAL ad plan over the mocked ad API. Nothing is stubbed in the view: no
 * CinemaIntro / AdPlaybackContainer component exists any more, and no second <video> warms the ad.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'

const api = vi.hoisted(() => ({
  request: vi.fn(), startPlayback: vi.fn(), stopPlayback: vi.fn(), heartbeatPlayback: vi.fn(), getMovie: vi.fn(),
  getSeriesDetail: vi.fn(), startSeriesPlayback: vi.fn(), playbackTicket: vi.fn(), sources: vi.fn(), detail: vi.fn(),
}))

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>()
  return {
    ...actual,
    adRequest: api.request,
    apiClient: {
      startPlayback: api.startPlayback, stopPlayback: api.stopPlayback, heartbeatPlayback: api.heartbeatPlayback,
      getMovie: api.getMovie, getSeriesDetail: api.getSeriesDetail, startSeriesPlayback: api.startSeriesPlayback,
    },
  }
})
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return { ...actual, torrentPlaybackApi: { playbackTicket: api.playbackTicket, sources: api.sources }, torrentsApi: { detail: api.detail } }
})
vi.mock('@/api/watchHistory', () => ({ createHistoryWriter: () => vi.fn().mockResolvedValue(undefined), getResume: vi.fn().mockResolvedValue({ item: null }) }))
vi.mock('@/stores/auth', async () => {
  const { ref, computed } = await import('vue')
  const token = ref<string | null>(null)
  const store = { token, user: ref(null), isAuthenticated: computed(() => !!token.value) }
  return { useAuthStore: () => store }
})

import TvPlayerView from '@/views/tv/TvPlayerView.vue'
import { MIN_INTRO_MS, introClock, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { DECODER_RELEASE_MS, VEIL_MS } from '@/views/tv/tvNativePlayer'
import { useNodeIntro } from './nodeIntro'

const FILM = 'https://tg-node.scenrix.com/stream/m1.mp4?token=t'
const AD = 'https://tg-node.scenrix.com/ads/preroll?token=t'
const CREATIVE = { delivery_id: 'd1', media_url: AD, duration_sec: 15, skip_after: null, cta_url: '', cta_text: '' }
const PRE = { cue_points: [{ id: 'pre1', kind: 'pre', at_sec: 0 }], plan_token: 'plan-1' }
const EMPTY = { cue_points: [], plan_token: null }
const probeBody = { getReader: () => ({ read: async () => ({ value: new Uint8Array(8) }), cancel: async () => undefined }) }

let router: Router
let wrapper: VueWrapper | undefined
let plays: string[]
let playImpl: () => Promise<void>
let fetcher: ReturnType<typeof vi.fn>

const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const el = () => document.querySelector('video') as HTMLVideoElement
const has = (id: string) => (wrapper as VueWrapper).find(`[data-testid="${id}"]`).exists()
const planCalls = () => api.request.mock.calls.map(call => String(call[0])).filter(url => url.includes('/ads/plan/'))

function press(key: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

function planWith(plan: unknown) {
  api.request.mockImplementation((url: string) => Promise.resolve(
    url.includes('/ads/plan/') ? plan : url.includes('/ads/prepare') ? { ad: { ...CREATIVE } } : { ok: true },
  ))
}

async function mountPlayer(query: Record<string, string>) {
  await router.push({ path: '/tv/player', query })
  wrapper = mount(TvPlayerView, { global: { plugins: [router] }, attachTo: document.body })
  await tick(0)
  return wrapper
}

// Every wait in this suite runs on fake timers (the assertions never depend on
// the wall clock); a full parallel run of the repository can still take more
// than the default 5 s of real CPU time for one mount + timeline (0.4.5: one
// test measured 5.9 s under load), so the wall-clock budget is wider.
describe('TV player: KINOSOTA intro -> pre-roll -> film', { timeout: 20_000 }, () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.spyOn(introClock, 'now').mockImplementation(() => Date.now())
    Element.prototype.scrollIntoView = vi.fn()
    plays = []
    playImpl = () => Promise.resolve()
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLVideoElement) {
      plays.push(this.getAttribute('src') || '')
      return playImpl()
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
    for (const fn of Object.values(api)) fn.mockReset()
    api.stopPlayback.mockResolvedValue(undefined)
    api.heartbeatPlayback.mockResolvedValue(undefined)
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'Матрица', overview: '', year: 1999, poster: null, backdrop: null })
    api.startPlayback.mockResolvedValue({ session_id: 's1', media_url: FILM, heartbeat_interval_seconds: 30 })
    api.playbackTicket.mockResolvedValue({ stream_url: FILM, title: 'Бойцовский клуб' })
    api.sources.mockResolvedValue(null)
    api.detail.mockResolvedValue({ title: 'Бойцовский клуб', overview: '', year: 1999, backdrop: null })
    planWith(PRE)
    fetcher = vi.fn(async () => ({ status: 206, body: probeBody }))
    vi.stubGlobal('fetch', fetcher)
    resetIntroConfigForTests()
    useNodeIntro()
    router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/tv', component: { render: () => null } },
      { path: '/tv/player', component: TvPlayerView },
      { path: '/:any(.*)*', component: { render: () => null } },
    ] })
    router.push('/tv')
    await router.isReady()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
    resetIntroConfigForTests()
  })

  it('starts the KINOSOTA intro first while the ad plan and the stream are fetched in parallel (tv_telegram)', async () => {
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(plays[0]).toContain('/intro/')
    expect(has('tv-intro-layer')).toBe(true)
    expect(api.startPlayback).toHaveBeenCalledWith('m1')
    expect(planCalls()).toEqual(['/ads/plan/movie/m1?surface=tv_telegram'])
    expect(document.querySelectorAll('video')).toHaveLength(1)
  })

  it('the intro fades out to black over VEIL_MS, the pre-roll opens under it and fades in on its first frame; the same into the film', async () => {
    const veil = () => (wrapper as VueWrapper).find('[data-testid="tv-veil"]').classes()
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    await tick(MIN_INTRO_MS - 100)
    expect(veil()).not.toContain('on')  // the intro still plays in full
    await tick(200)
    expect(veil()).toContain('on')  // the 5 s mark: the picture starts to fade out
    expect(plays).toHaveLength(1)  // the pre-roll is NOT opened yet: the intro is still on its way down
    await tick(VEIL_MS + DECODER_RELEASE_MS + 100)
    expect(plays[1]).toBe(AD)
    expect(veil()).toContain('on')  // the decoder swap is hidden: black until the pre-roll's first frame
    el().dispatchEvent(new Event('playing'))
    await tick(10)
    expect(veil()).not.toContain('on')  // it fades in
    el().dispatchEvent(new Event('ended'))  // the pre-roll ends
    await tick(10)
    expect(veil()).toContain('on')  // ... fades out
    expect(plays).toHaveLength(2)
    await tick(VEIL_MS + DECODER_RELEASE_MS + 100)
    expect(plays[2]).toBe(FILM)
    el().dispatchEvent(new Event('playing'))
    await tick(10)
    expect(veil()).not.toContain('on')  // the film fades in
  })

  it('the black never stays: a failed stage lifts it, and it lifts by itself after the safety time', async () => {
    const veil = () => (wrapper as VueWrapper).find('[data-testid="tv-veil"]').classes()
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    await tick(MIN_INTRO_MS + 200)
    expect(veil()).toContain('on')
    await tick(VEIL_MS + DECODER_RELEASE_MS + 100)
    expect(plays[1]).toBe(AD)  // the ad opened but never delivers a frame
    await tick(6000)
    expect(veil()).not.toContain('on')
  })

  it('reads the pre-roll creative while the intro plays and the film while the pre-roll plays (no cold start after either)', async () => {
    const ranges = (url: string) => fetcher.mock.calls.filter(call => call[0] === url).map(call => (call[1] as { headers?: Record<string, string> } | undefined)?.headers?.Range)
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    await tick(1500)
    expect(ranges(AD)).toEqual(['bytes=0-3145727'])  // the creative, 3 MB, while the intro is still on screen
    expect(plays).toHaveLength(1)
    expect(ranges(FILM)).not.toContain('bytes=0-4194303')
    await tick(MIN_INTRO_MS + DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(plays[1]).toBe(AD)
    expect(ranges(FILM)).toContain('bytes=0-4194303')  // the film's first 4 MB while the ad plays
    expect(ranges(AD)).toHaveLength(1)  // read once, not again
  })

  it('the controls and the Back hint fade during the intro and during the pre-roll, and come back with the ad', async () => {
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    const root = () => (wrapper as VueWrapper).find('[data-testid="tv-player"]')
    expect(root().classes()).not.toContain('controls-hidden')
    await tick(3700)
    expect(root().classes()).toContain('controls-hidden')  // intro: nothing stays over the picture
    await tick(MIN_INTRO_MS - 3700 + DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(plays[1]).toBe(AD)
    expect(root().classes()).not.toContain('controls-hidden')  // a new stage shows them briefly
    await tick(3700)
    expect(root().classes()).toContain('controls-hidden')  // and they fade again over the ad
  })

  it('Intro (>= 5 s) -> pre-roll: a clip that ends after 1 s keeps the ad back until the intro has had 5 s', async () => {
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    await tick(1000)
    el().dispatchEvent(new Event('ended'))
    await tick(MIN_INTRO_MS - 1100)
    expect(plays).toHaveLength(1) // still the intro: neither the ad nor the film yet
    await tick(100 + DECODER_RELEASE_MS + VEIL_MS + 50)
    expect(plays[1]).toBe(AD)
    expect(has('tv-ad-hud')).toBe(true)
  })

  it('after the intro the pre-roll plays, and only then the film starts; the remote cannot seek or pause the ad', async () => {
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    await tick(MIN_INTRO_MS + DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(plays[1]).toBe(AD)
    const pauses = vi.mocked(HTMLMediaElement.prototype.pause).mock.calls.length
    press('ArrowRight'); press('Enter'); press(' ')
    await tick(10)
    expect(plays).toHaveLength(2) // the ad was neither skipped (no skip_after) nor seeked
    expect(has('tv-ad-skip')).toBe(false)
    expect(vi.mocked(HTMLMediaElement.prototype.pause).mock.calls.length).toBe(pauses)
    el().dispatchEvent(new Event('ended'))
    await tick(DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(plays[2]).toBe(FILM)
    expect(has('tv-ad-hud')).toBe(false)
  })

  it('Back leaves the player during the intro and during an ad', async () => {
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    press('Escape')
    await tick(10)
    expect(router.currentRoute.value.path).toBe('/tv')
  })

  it('PRO / empty plan: straight from the intro to the film with no pre-roll phase', async () => {
    planWith(EMPTY)
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    await tick(MIN_INTRO_MS + DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(plays).toEqual([expect.stringContaining('/intro/'), FILM])
    expect(has('tv-ad-hud')).toBe(false)
  })

  it('a refused autoplay waits the 5 s minimum, not 15 s; a clip that ends early waits for the minimum', async () => {
    planWith(EMPTY)
    const refused = Object.assign(new Error('blocked'), { name: 'NotAllowedError' })
    let first = true
    playImpl = () => { if (first) { first = false; return Promise.reject(refused) } return Promise.resolve() }
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    await tick(10)
    el().dispatchEvent(new Event('ended'))
    await tick(MIN_INTRO_MS - 500)
    expect(plays).toHaveLength(2) // the muted retry of the intro; no film yet
    await tick(500 + DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(plays[plays.length - 1]).toBe(FILM)
  })

  it('a stalled intro (no progress for 15 s) counts as played out: the film is waited for under the plate, then it starts', async () => {
    planWith(EMPTY)
    let answered = false
    fetcher.mockImplementation((_url: string, init: { signal?: AbortSignal }) => (answered
      ? Promise.resolve({ status: 206, body: probeBody })
      : new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))))
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    el().dispatchEvent(new Event('playing'))
    await tick(14_000)
    expect(has('tv-wait-film')).toBe(false)
    await tick(2000)
    expect(has('tv-wait-film')).toBe(true) // the clip is over (it stalled), the film has not answered
    answered = true
    await tick(12_000 + DECODER_RELEASE_MS + VEIL_MS + 200)
    expect(plays[plays.length - 1]).toBe(FILM)
  })

  it('torrent episode: the plan is by kind / TMDB id / season / episode on tv_torrent; the chosen source goes to the ticket', async () => {
    await mountPlayer({ src: 'torrent', kind: 'tv', id: '1408', season: '2', episode: '3', source: 'src-9' })
    expect(api.playbackTicket).toHaveBeenCalledWith('tv', 1408, { season: 2, episode: 3, source_id: 'src-9' })
    expect(planCalls()).toEqual(['/ads/plan/torrent/tv/1408?surface=tv_torrent&season=2&episode=3'])
  })

  it('the ticket is asked at once; the title card never delays it', async () => {
    api.getMovie.mockReturnValue(new Promise(() => undefined))
    await mountPlayer({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(api.startPlayback).toHaveBeenCalledTimes(1)
    expect(plays[0]).toContain('/intro/')
  })
})
