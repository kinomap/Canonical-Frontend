/**
 * /tv/player on a Samsung Tizen TV, end to end on a mocked `window.webapis.avplay`, with NO stub of the intro or the ad
 * component: the intro, the pre-roll, the film and the mid-roll are opened on the one AVPlay engine in turn, and no
 * <video> exists in the DOM in any phase.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import type { Ref } from 'vue'

const api = vi.hoisted(() => ({
  playbackTicket: vi.fn(),
  detail: vi.fn(),
  sources: vi.fn(),
  adRequest: vi.fn(),
  stopPlayback: vi.fn(),
}))
const authMock = vi.hoisted(() => ({ token: null as null | Ref<string | null> }))

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  adRequest: api.adRequest,
  apiClient: { stopPlayback: api.stopPlayback, heartbeatPlayback: vi.fn(async () => undefined) },
}))
vi.mock('@/api/torrents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/torrents')>()),
  torrentPlaybackApi: { playbackTicket: api.playbackTicket, sources: api.sources },
  torrentsApi: { detail: api.detail },
}))
vi.mock('@/api/watchHistory', () => ({ createHistoryWriter: () => vi.fn(async () => undefined), getResume: vi.fn(async () => ({ item: null })) }))
vi.mock('@/stores/auth', async () => {
  const { ref, computed } = await import('vue')
  const token = ref<string | null>(null)
  authMock.token = token
  const store = { token, user: ref(null), isAuthenticated: computed(() => !!token.value) }
  return { useAuthStore: () => store }
})

import TvPlayerView from '@/views/tv/TvPlayerView.vue'
import tvViewSource from '../views/tv/TvPlayerView.vue?raw'
import { ApiError } from '@/api/client'
import { MIN_INTRO_MS, introClock, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { DECODER_RELEASE_MS, VEIL_MS } from '@/views/tv/tvNativePlayer'
import { useNodeIntro } from './nodeIntro'

const FILM = 'https://torrent-node.scenrix.com/stream/11111111-1111-4111-8111-111111111111?token=film-secret'
const AD = 'https://tg-node.scenrix.com/ads/ad-1?token=ad-secret'
const MID_AD = 'https://tg-node.scenrix.com/ads/ad-2?token=ad-secret'
const creative = (id: string, url: string, skip: number | null = 5) => ({ delivery_id: id, media_url: url, duration_sec: 10, skip_after: skip, cta_url: '', cta_text: '' })

interface Avplay { log: string[]; opens: string[]; emit: (name: string) => void; set: (time: number, duration: number) => void; seeks: number[]; hold: () => void; releasePrepare: () => void }

function installAvplay(): Avplay {
  const log: string[] = []
  const opens: string[] = []
  const seeks: number[] = []
  let listener: Record<string, (...args: unknown[]) => void> = {}
  let state = 'NONE'
  let time = 0
  let total = 600_000
  let holding = false
  let pending: (() => void) | null = null
  const avplay = {
    open: vi.fn((url: string) => { log.push('open'); opens.push(url); state = 'IDLE' }),
    close: vi.fn(() => { log.push('close'); state = 'NONE' }),
    prepareAsync: vi.fn((ok: () => void) => { state = 'READY'; if (holding) pending = ok; else setTimeout(ok, 0) }),
    play: vi.fn(() => { log.push('play'); state = 'PLAYING' }),
    pause: vi.fn(() => { state = 'PAUSED' }),
    stop: vi.fn(() => { log.push('stop'); state = 'IDLE' }),
    seekTo: vi.fn((ms: number) => { seeks.push(ms / 1000) }),
    getState: () => state,
    getCurrentTime: () => time,
    getDuration: () => total,
    setDisplayRect: vi.fn(),
    setDisplayMethod: vi.fn(),
    setSilentSubtitle: vi.fn(),
    setListener: vi.fn((next: Record<string, (...args: unknown[]) => void>) => { listener = next }),
    getTotalTrackInfo: () => [],
    getCurrentStreamInfo: () => [],
    setSelectTrack: vi.fn(),
  }
  ;(window as unknown as { webapis: unknown }).webapis = { avplay }
  return { log, opens, seeks, hold: () => { holding = true }, releasePrepare: () => { holding = false; pending?.(); pending = null }, emit: (name) => listener[name]?.(), set: (nextTime, nextTotal) => { time = nextTime * 1000; total = nextTotal * 1000 } }
}

const probeBody = { getReader: () => ({ read: async () => ({ value: new Uint8Array(8) }), cancel: async () => undefined }) }

let router: Router
let wrapper: VueWrapper | undefined
let fetcher: ReturnType<typeof vi.fn>

async function mountPlayer() {
  await router.push({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550' } })
  wrapper = mount(TvPlayerView, { global: { plugins: [router] }, attachTo: document.body })
  await vi.advanceTimersByTimeAsync(0)
  await flushPromises()
  return wrapper
}

const videos = () => document.querySelectorAll('video').length
const has = (id: string) => (wrapper as VueWrapper).find(`[data-testid="${id}"]`).exists()
const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }

function planAnswers(cues: Array<{ id: string; kind: 'pre' | 'mid' | 'post'; at_sec: number }>) {
  api.adRequest.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path.startsWith('/ads/plan/')) return { cue_points: cues, plan_token: cues.length ? 'plan-token' : null }
    if (path === '/ads/prepare') {
      const cue = JSON.parse(init?.body || '{}').cue_id
      return { ad: cue === 'mid1' ? creative('d-mid', MID_AD, null) : creative('d-pre', AD) }
    }
    return { ok: true }
  })
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.spyOn(introClock, 'now').mockImplementation(() => Date.now())
  Element.prototype.scrollIntoView = vi.fn()
  for (const fn of Object.values(api)) fn.mockReset()
  api.stopPlayback.mockResolvedValue(undefined)
  api.playbackTicket.mockResolvedValue({ stream_url: FILM, title: 'Бойцовский клуб' })
  api.detail.mockResolvedValue({ title: 'Бойцовский клуб', overview: '', year: 1999, backdrop: null })
  api.sources.mockResolvedValue(null)
  planAnswers([{ id: 'pre1', kind: 'pre', at_sec: 0 }])
  fetcher = vi.fn(async () => ({ status: 206, body: probeBody }))
  vi.stubGlobal('fetch', fetcher)
  authMock.token!.value = 'jwt'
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
  delete (window as unknown as { webapis?: unknown }).webapis
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  resetIntroConfigForTests()
})

describe('/tv/player on Tizen: one AVPlay for the intro, the ad and the film', () => {
  it('plays Intro -> Pre-roll -> Film in turn, each opened after the previous was closed, never a <video> in the DOM', async () => {
    const av = installAvplay()
    await mountPlayer()
    await tick(10)
    // The Play click handed control to AVPlay: the intro is the first (and so far only) clip.
    expect(av.opens).toEqual([expect.stringMatching(/\/intro\/default\/v1\.mp4\?token=/)])
    expect(has('tv-avplayer')).toBe(true)
    expect(videos()).toBe(0)
    expect(has('tv-wait-film')).toBe(false)
    av.emit('onbufferingcomplete')
    await tick(MIN_INTRO_MS + 100)
    // 5 s: the film's bytes are ready (Range probe straight on its node), the ad is prepared -> the pre-roll.
    await tick(DECODER_RELEASE_MS + VEIL_MS + 50)
    expect(av.opens).toHaveLength(2)
    expect(av.opens[1]).toBe(AD)
    expect(av.log.slice(av.log.indexOf('open') + 1)).toContain('close') // the intro was closed before the ad opened
    expect(videos()).toBe(0)
    expect(has('tv-ad-hud')).toBe(true)
    expect(has('tv-wait-film')).toBe(false)
    expect(has('tv-player-loading')).toBe(false) // no buffering plate over the ad
    av.emit('onstreamcompleted')
    await tick(DECODER_RELEASE_MS + VEIL_MS + 50)
    expect(av.opens).toHaveLength(3)
    expect(av.opens[2]).toBe(FILM)
    expect(videos()).toBe(0)
    expect(av.log.join(',')).toMatch(/open.*close.*open.*close.*open/)
    // Ad telemetry: an impression when its picture moved, a completion at its end.
    const events = api.adRequest.mock.calls.filter(([path]) => String(path).startsWith('/ads/events/'))
    expect(events.map(([, init]) => JSON.parse(init.body).event)).toEqual(['impression', 'completion'])
  })

  it('the ticket and the intro do not wait for a slow title card, and the ad creative is only JSON until AVPlay opens it', async () => {
    const av = installAvplay()
    api.detail.mockReturnValue(new Promise(() => undefined)) // loadInfo never answers
    await mountPlayer()
    await tick(10)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(av.opens).toHaveLength(1) // only the intro
    expect(api.adRequest.mock.calls.some(([path]) => path === '/ads/prepare')).toBe(true)
    expect(videos()).toBe(0) // no hidden <video preload> warms the creative
    expect(fetcher).toHaveBeenCalledWith(FILM, expect.objectContaining({ credentials: 'omit' }))
  })

  it('a cold torrent (503, 502, 429 answers) is waited for, not declared dead, and the intro is not cut before the film answers', async () => {
    const av = installAvplay()
    api.adRequest.mockImplementation(async () => ({ cue_points: [], plan_token: null }))
    let asked = 0
    fetcher.mockImplementation(async () => { asked += 1; return asked <= 6 ? { status: [503, 502, 429, 503, 503, 425][asked - 1] } : { status: 206, body: probeBody } })
    await mountPlayer()
    await tick(MIN_INTRO_MS + 100)
    expect(av.opens).toHaveLength(1) // 5 s are over, the film has not answered: the intro plays on
    expect(has('tv-player-error')).toBe(false)
    av.emit('onstreamcompleted') // the clip ended; the film is still warming up
    await tick(10)
    expect(has('tv-wait-film')).toBe(true) // the plate appears only now
    await tick(10_000)
    expect(asked).toBeGreaterThanOrEqual(7)
    await tick(DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(av.opens).toEqual([expect.stringContaining('/intro/'), FILM])
    expect(has('tv-wait-film')).toBe(false)
  })

  it('without a pre-roll the 5 s minimum applies only when the film is ready; a not ready film lets the clip play to its end', async () => {
    const av = installAvplay()
    api.adRequest.mockImplementation(async () => ({ cue_points: [], plan_token: null }))
    fetcher.mockImplementation(() => new Promise(() => undefined)) // the node has not answered yet
    await mountPlayer()
    await tick(MIN_INTRO_MS + 6000)
    expect(av.opens).toHaveLength(1)
    expect(has('tv-wait-film')).toBe(false) // the clip still moves: nothing is written over it
  })

  it('a pre-roll has a HUD and the remote skips it only once its campaign allows; Back leaves the player', async () => {
    const av = installAvplay()
    await mountPlayer()
    await tick(MIN_INTRO_MS + 100 + DECODER_RELEASE_MS + VEIL_MS + 50)
    expect(av.opens[1]).toBe(AD)
    av.emit('onbufferingcomplete')
    await tick(10)
    expect(wrapperText()).toContain('Реклама')
    expect(has('tv-ad-skip-in')).toBe(true) // skip_after 5 s: not yet
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await tick(10)
    expect(av.opens).toHaveLength(2) // OK did not skip: the ad plays on
    av.set(6, 600)
    av.emit('oncurrentplaytime')
    await tick(10)
    expect(has('tv-ad-skip')).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await tick(DECODER_RELEASE_MS + VEIL_MS + 50)
    expect(av.opens[2]).toBe(FILM)
    const events = api.adRequest.mock.calls.filter(([path]) => String(path).startsWith('/ads/events/'))
    expect(events.map(([, init]) => JSON.parse(init.body).event)).toContain('skip')
  })

  it('a mid-roll keeps the position, plays on the same engine and the film continues from there', async () => {
    const av = installAvplay()
    planAnswers([{ id: 'mid1', kind: 'mid', at_sec: 120 }])
    await mountPlayer()
    await tick(MIN_INTRO_MS + 100 + DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(av.opens).toEqual([expect.stringContaining('/intro/'), FILM])
    av.emit('onbufferingcomplete')
    await tick(10)
    av.set(121, 600)
    av.emit('oncurrentplaytime') // the mid-roll cue (120 s) is crossed
    await tick(DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(av.opens[2]).toBe(MID_AD)
    expect(videos()).toBe(0)
    av.emit('onstreamcompleted')
    await tick(DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(av.opens[3]).toBe(FILM)
    av.emit('onbufferingcomplete')
    await tick(10)
    expect(av.seeks).toContain(121) // back to the saved position
  })

  it('never writes a stream token into the debug log', async () => {
    installAvplay()
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    await mountPlayer()
    await tick(MIN_INTRO_MS + 500)
    const text = log.mock.calls.flat().join(' ')
    expect(text).not.toContain('film-secret')
    expect(text).not.toContain('ad-secret')
  })
})

describe('round 2: review fixes', () => {
  it('Tizen: the page layers are transparent over av-player, and the plane class is set while AVPlay is active and removed on leave', async () => {
    const html = tvViewSource.slice(tvViewSource.lastIndexOf('<style>'))
    for (const selector of ['html.tv-native-plane,', 'html.tv-native-plane body,', 'html.tv-native-plane #app,', 'html.tv-native-plane .app-wrapper,', 'html.tv-native-plane .app-main {']) {
      expect(html).toContain(selector)
    }
    expect(html).toMatch(/background: transparent !important;\s*background-color: transparent !important;/)
    installAvplay()
    await mountPlayer()
    expect(document.documentElement.classList.contains('tv-native-plane')).toBe(true)
    expect((wrapper as VueWrapper).find('[data-testid="tv-player"]').classes()).toContain('tv-native-plane')
    expect(has('tv-avplayer')).toBe(true)
    expect(videos()).toBe(0)
    wrapper?.unmount()
    wrapper = undefined
    expect(document.documentElement.classList.contains('tv-native-plane')).toBe(false)
  })

  it('AVPlay that is already loaded renders the <object> plane from the first frame (no <video> flash)', async () => {
    installAvplay()
    await router.push({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550' } })
    wrapper = mount(TvPlayerView, { global: { plugins: [router] }, attachTo: document.body })
    // Synchronously after the mount, before any promise settled:
    expect(has('tv-avplayer')).toBe(true)
    expect(videos()).toBe(0)
  })

  it('no intro and no ad: while the film opens there is the spinner, never the pause glyph; a real pause shows it', async () => {
    resetIntroConfigForTests() // the intro is off in the admin
    api.adRequest.mockImplementation(async () => ({ cue_points: [], plan_token: null }))
    const av = installAvplay()
    av.hold()
    await mountPlayer()
    await tick(50)
    expect(av.opens).toEqual([FILM])
    expect(has('tv-player-loading')).toBe(true)
    expect(has('tv-paused')).toBe(false)
    expect(wrapper!.find('[data-testid="tv-veil"]').classes()).not.toContain('on')  // nothing to fade out of: no intro, no black flash
    av.releasePrepare()
    await tick(10)
    av.emit('onbufferingcomplete')
    await tick(10)
    expect(has('tv-player-loading')).toBe(false)
    expect(has('tv-paused')).toBe(false)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await tick(10)
    expect(has('tv-paused')).toBe(true)
  })

  it.each([401, 403, 409])('a ticket that failed with %i goes straight to the error screen: no pre-roll over the failed film', async (code) => {
    const av = installAvplay()
    api.playbackTicket.mockRejectedValue(new ApiError(code, 'TICKET'))
    await mountPlayer()
    await tick(MIN_INTRO_MS + 200)
    await tick(DECODER_RELEASE_MS + VEIL_MS + 3000)
    expect(av.opens).toEqual([expect.stringContaining('/intro/')]) // the creative was never opened
    expect(av.opens).not.toContain(AD)
    expect(api.adRequest.mock.calls.some(([path]) => String(path).startsWith('/ads/events/'))).toBe(false)
    expect(has('tv-player-error')).toBe(true)
    expect(has('tv-ad-hud')).toBe(false)
    expect(av.log).toContain('stop') // the intro clip does not keep playing under the error screen
  })

  it('another episode gets its own ad plan: the old one is cancelled, mid / post-rolls follow the new episode, the pre-roll is not prepared again', async () => {
    const av = installAvplay()
    api.sources.mockResolvedValue({ episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] })
    await router.push({ path: '/tv/player', query: { src: 'torrent', kind: 'tv', id: '1408', season: '1', episode: '1' } })
    wrapper = mount(TvPlayerView, { global: { plugins: [router] }, attachTo: document.body })
    await tick(MIN_INTRO_MS + DECODER_RELEASE_MS + VEIL_MS + 100)
    av.emit('onstreamcompleted') // the pre-roll of episode 1 ends
    await tick(DECODER_RELEASE_MS + VEIL_MS + 100)
    av.emit('onbufferingcomplete')
    await tick(10)
    const plans = () => api.adRequest.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith('/ads/plan/'))
    const prepares = () => api.adRequest.mock.calls.filter(([path]) => path === '/ads/prepare').length
    expect(plans()).toEqual(['/ads/plan/torrent/tv/1408?surface=tv_torrent&season=1&episode=1'])
    const preparesBefore = prepares()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    await tick(10)
    await (wrapper as VueWrapper).get('[data-testid="tv-panel-tab-episodes"]').trigger('click')
    await (wrapper as VueWrapper).get('[data-testid="tv-panel-option-1"]').trigger('click')
    await tick(DECODER_RELEASE_MS + VEIL_MS + 100)
    expect(plans()).toEqual([
      '/ads/plan/torrent/tv/1408?surface=tv_torrent&season=1&episode=1',
      '/ads/plan/torrent/tv/1408?surface=tv_torrent&season=1&episode=2',
    ])
    expect(prepares()).toBe(preparesBefore) // the new plan did not prepare a pre-roll nobody shows
    expect(api.playbackTicket).toHaveBeenLastCalledWith('tv', 1408, { season: 1, episode: 2 })
  })
})

function wrapperText() {
  return (wrapper as VueWrapper).text()
}
