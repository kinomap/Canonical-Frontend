/**
 * /tv/player on a Smart TV without AVPlay (webOS, Android TV / Google TV, Fire TV, Bravia, VIDAA, HbbTV): the Html5TvAdapter
 * plays the intro, the pre-roll and the film in turn on ONE <video>, releasing the decoder between the clips.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import type { Ref } from 'vue'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn(), detail: vi.fn(), sources: vi.fn(), adRequest: vi.fn(), stopPlayback: vi.fn() }))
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
import { MIN_INTRO_MS, introClock, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { DECODER_RELEASE_MS, VEIL_MS } from '@/views/tv/tvNativePlayer'
import { useNodeIntro } from './nodeIntro'

const FILM = 'https://torrent-node.scenrix.com/stream/11111111-1111-4111-8111-111111111111?token=film-secret'
const AD = 'https://tg-node.scenrix.com/ads/ad-1?token=ad-secret'

let router: Router
let wrapper: VueWrapper | undefined
let plays: Array<{ src: string | null; muted: boolean }>
let loads: number
let playImpl: () => Promise<void>

const probeBody = { getReader: () => ({ read: async () => ({ value: new Uint8Array(8) }), cancel: async () => undefined }) }
const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flushPromises() }
const video = () => document.querySelector('video') as HTMLVideoElement
const has = (id: string) => (wrapper as VueWrapper).find(`[data-testid="${id}"]`).exists()

async function mountPlayer() {
  await router.push({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550' } })
  wrapper = mount(TvPlayerView, { global: { plugins: [router] }, attachTo: document.body })
  await tick(0)
  return wrapper
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.spyOn(introClock, 'now').mockImplementation(() => Date.now())
  Element.prototype.scrollIntoView = vi.fn()
  plays = []
  loads = 0
  playImpl = () => Promise.resolve()
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLVideoElement) {
    plays.push({ src: this.getAttribute('src'), muted: this.muted })
    return playImpl()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => { loads += 1 })
  for (const fn of Object.values(api)) fn.mockReset()
  api.stopPlayback.mockResolvedValue(undefined)
  api.playbackTicket.mockResolvedValue({ stream_url: FILM, title: 'Бойцовский клуб' })
  api.detail.mockResolvedValue({ title: 'Бойцовский клуб', overview: '', year: 1999, backdrop: null })
  api.sources.mockResolvedValue(null)
  api.adRequest.mockImplementation(async (path: string) => {
    if (path.startsWith('/ads/plan/')) return { cue_points: [{ id: 'pre1', kind: 'pre', at_sec: 0 }], plan_token: 'plan-token' }
    if (path === '/ads/prepare') return { ad: { delivery_id: 'd1', media_url: AD, duration_sec: 10, skip_after: null, cta_url: '', cta_text: '' } }
    return { ok: true }
  })
  vi.stubGlobal('fetch', vi.fn(async () => ({ status: 206, body: probeBody })))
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
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  resetIntroConfigForTests()
})

describe('/tv/player on a Smart TV without AVPlay: Html5TvAdapter on one <video>', () => {
  it('plays the intro, the pre-roll and the film in turn on the SAME single <video>, releasing the decoder between them', async () => {
    await mountPlayer()
    await tick(10)
    expect(document.querySelectorAll('video')).toHaveLength(1)
    const el = video()
    expect(plays[0].src).toMatch(/\/intro\/default\//)
    expect(el.hasAttribute('crossorigin')).toBe(false) // no CORS mode / AudioContext tap on a TV <video>
    el.dispatchEvent(new Event('playing'))
    await tick(MIN_INTRO_MS + 100)
    // 5 s, the film is ready and an ad is prepared: the intro first fades out to black (still on the element) ...
    expect(el.hasAttribute('src')).toBe(true)
    await tick(VEIL_MS)
    // ... then its element is released under the black (src removed + load()) ...
    const loadsBefore = loads
    expect(loadsBefore).toBeGreaterThan(0)
    expect(el.hasAttribute('src')).toBe(false)
    expect(plays).toHaveLength(1) // ... and the ad starts only after DECODER_RELEASE_MS
    await tick(DECODER_RELEASE_MS + 50)
    expect(plays).toHaveLength(2)
    expect(plays[1].src).toBe(AD)
    expect(document.querySelectorAll('video')).toHaveLength(1)
    expect(video()).toBe(el)
    expect(has('tv-ad-hud')).toBe(true)
    expect(has('tv-player-loading')).toBe(false) // no buffering plate over the ad
    el.dispatchEvent(new Event('playing'))
    el.dispatchEvent(new Event('ended'))
    await tick(10)
    await tick(VEIL_MS)
    expect(el.hasAttribute('src')).toBe(false)
    await tick(DECODER_RELEASE_MS + 50)
    expect(plays).toHaveLength(3)
    expect(plays[2].src).toBe(FILM)
    expect(document.querySelectorAll('video')).toHaveLength(1)
    expect(loads).toBeGreaterThan(loadsBefore)
  })

  it('the page is a poster, not a black screen, while the clip loads; the plate "Загружаем фильм…" waits for the clip to end', async () => {
    ;(fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => undefined))
    api.adRequest.mockImplementation(async () => ({ cue_points: [], plan_token: null }))
    await mountPlayer()
    await tick(10)
    expect(has('tv-intro-poster')).toBe(true)
    expect(has('tv-wait-film')).toBe(false)
    video().dispatchEvent(new Event('playing'))
    await tick(MIN_INTRO_MS + 2000)
    expect(has('tv-wait-film')).toBe(false) // the clip still moves
    video().dispatchEvent(new Event('ended'))
    await tick(10)
    expect(has('tv-wait-film')).toBe(true)
    expect(has('tv-player-loading')).toBe(false)
  })

  it('a TV that refuses sound plays muted with an explicit hint and OK brings the sound in', async () => {
    const refused = Object.assign(new Error('blocked'), { name: 'NotAllowedError' })
    let first = true
    playImpl = () => { if (first) { first = false; return Promise.reject(refused) } return Promise.resolve() }
    await mountPlayer()
    await tick(10)
    expect(video().muted).toBe(true)
    expect(has('tv-sound-hint')).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await tick(10)
    expect(video().muted).toBe(false)
    expect(has('tv-sound-hint')).toBe(false)
    expect(document.querySelectorAll('video')).toHaveLength(1) // the intro did not break
  })

  it('an intro that fails to play does not break the hand-over to the film', async () => {
    api.adRequest.mockImplementation(async () => ({ cue_points: [], plan_token: null }))
    await mountPlayer()
    await tick(10)
    video().dispatchEvent(new Event('error'))
    await tick(MIN_INTRO_MS + VEIL_MS + DECODER_RELEASE_MS + 100)
    expect(plays[plays.length - 1].src).toBe(FILM)
    expect(document.querySelectorAll('video')).toHaveLength(1)
  })
})
