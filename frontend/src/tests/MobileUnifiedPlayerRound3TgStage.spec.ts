/**
 * TZ «unified mobile player», round 3 (TG side), views: MovieDetailsView / SeriesDetailsView on phones get the
 * edge-to-edge 16:9 top stage of TorrentCatalogView (Блок А п.1) — backdrop || poster, 68 px ▶, vignette, the
 * player and its prestart in ONE stage (no v-show swap), a 16:9 skeleton — and the instant TG notice (Блок Г п.1 /
 * п.2.4: telegramPhoneVerdict → PlaybackCompatibility in the stage, no intro / unlock / session). Desktop pinned.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import MovieDetailsView from '@/views/MovieDetailsView.vue'
import SeriesDetailsView from '@/views/SeriesDetailsView.vue'

const mocks = vi.hoisted(() => ({ getMovie: vi.fn(), getResume: vi.fn(), startPlayback: vi.fn(), stopPlayback: vi.fn().mockResolvedValue({}), heartbeatPlayback: vi.fn(), getSeriesDetail: vi.fn(), startSeriesPlayback: vi.fn(), diagnosePlayback: vi.fn() }))
vi.mock('@/api/watchHistory', async (original) => ({ ...(await original<any>()), getResume: mocks.getResume }))
vi.mock('@/api/client', () => ({ apiClient: { ...mocks, getAudioTracks: vi.fn().mockResolvedValue([]) }, ApiError: class extends Error { status = 500 } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ user: ref({ id: 'viewer' }), isAuthenticated: ref(true), token: ref('cookie-session'), fetchCurrentUser: vi.fn() }) }))

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const calls: string[] = []
const PlayerStub = { name: 'VideoPlayer', props: ['src', 'requested', 'poster', 'targetId'], methods: { primeIntro() { calls.push('prime') }, unlockMedia() { calls.push('unlock') }, cancelPrimedIntro() { calls.push('cancel') }, pause() {}, resume() {} }, template: '<div class="stub-video"><slot name="overlay" /></div>' }
const FILM = { id: 'film', title: 'Палмер', status: 'available', mime_type: 'video/mp4', backdrop: 'https://img.test/backdrop.jpg', poster: 'https://img.test/poster.jpg', genres: [] }
let wrapper: any
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
const stubs = { VideoPlayer: PlayerStub, ReactionsBlock: true, CommentsBlock: true }

async function openMovie(ua: string, film: Record<string, unknown> | null = FILM) {
  device(ua)
  if (film) mocks.getMovie.mockResolvedValue(film)
  else mocks.getMovie.mockReturnValue(new Promise(() => {}))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/movies/:id', component: MovieDetailsView }] })
  await router.push('/movies/film'); await router.isReady()
  wrapper = mount(MovieDetailsView, { global: { plugins: [router], stubs } })
  await flushPromises()
}
const SERIES = { id: 's1', title: 'Сериал', poster_url: 'https://img.test/sp.jpg', backdrop_url: 'https://img.test/sb.jpg', genres: [], overview: '', seasons: [{ id: 'season-1', season_number: 1, episodes: [
  { id: 'ep-1', episode_number: 1, title: 'Пилот', overview: '', file_size: 100, mime_type: 'video/mp4', is_playable: true },
  { id: 'ep-2', episode_number: 2, title: 'AVI', overview: '', file_size: 100, mime_type: 'video/x-msvideo', is_playable: true },
] }] }
async function openSeries(ua: string, query = '') {
  device(ua)
  mocks.getSeriesDetail.mockResolvedValue(SERIES)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/series/:id', component: SeriesDetailsView }] })
  await router.push('/series/s1' + query); await router.isReady()
  wrapper = mount(SeriesDetailsView, { global: { plugins: [router], stubs } })
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks(); calls.length = 0
  mocks.getResume.mockResolvedValue({ item: null })
  mocks.startPlayback.mockResolvedValue({ session_id: 'session', media_url: 'https://tg-node-1.scenrix.com/stream/abc?token=t' })
  mocks.startSeriesPlayback.mockResolvedValue({ media_url: 'https://tg-node-1.scenrix.com/stream/ep?token=t' })
})
afterEach(() => { wrapper?.unmount(); wrapper = null; vi.unstubAllGlobals() })

describe.each([['iPhone', IPHONE], ['Android', ANDROID]])('%s MovieDetailsView: ONE edge-to-edge 16:9 stage (Блок А п.1)', (_n, ua) => {
  it('the stage holds the player AND its prestart: 16:9 backdrop (not the 9:16 poster), ▶, no splash', async () => {
    await openMovie(ua)
    const stage = wrapper.get('[data-testid="mobile-stage"]')
    expect(stage.classes()).toContain('tg-stage')
    expect((stage.get('.stub-video').element as HTMLElement).style.display).not.toBe('none')
    expect(stage.get('[data-testid="stage-backdrop"]').attributes('src')).toBe(FILM.backdrop)
    expect(stage.find('[data-testid="stage-play"]').exists()).toBe(true)
    expect(wrapper.find('.player-splash').exists()).toBe(false)
    expect(wrapper.findAllComponents({ name: 'VideoPlayer' })).toHaveLength(1)
  })
  it('the tap unlocks + primes inside the gesture; the prestart goes, the SAME player stays in the stage', async () => {
    await openMovie(ua)
    await wrapper.get('[data-testid="stage-play"]').trigger('click')
    // (a prefetched resume primes once more after its answer: idempotent in the real player, as in MobileTgPlayback)
    expect(calls.slice(0, 2)).toEqual(['unlock', 'prime'])
    expect(wrapper.find('[data-testid="mobile-prestart"]').exists()).toBe(false)
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'VideoPlayer' })).toHaveLength(1)
    expect(wrapper.findComponent({ name: 'VideoPlayer' }).props('src')).toContain('tg-node-1')
  })
  it('the loading skeleton already is the 16:9 edge-to-edge stage', async () => {
    await openMovie(ua, null)
    expect(wrapper.get('.player-skeleton').classes()).toContain('is-mobile-stage')
    expect(wrapper.get('.movie-details-page').classes()).toContain('is-mobile')
  })
})

describe.each([['iPhone', IPHONE], ['Android', ANDROID]])('%s MovieDetailsView: instant TG notice (Блок Г п.1 / п.2.4)', (_n, ua) => {
  it.each([
    ['status unavailable', { status: 'unavailable' }, 'unavailable'],
    ['image/jpeg source', { mime_type: 'image/jpeg' }, 'container'],
    ['AVI source', { mime_type: 'video/x-msvideo' }, 'container'],
  ])('%s → PlaybackCompatibility in the stage on ▶: no unlock, no intro, no session', async (_c, patch, issue) => {
    await openMovie(ua, { ...FILM, ...patch })
    await wrapper.get('[data-testid="stage-play"]').trigger('click')
    await flushPromises()
    expect(calls).toEqual([])
    expect(mocks.startPlayback).not.toHaveBeenCalled()
    const notice = wrapper.get('[data-testid="mobile-stage"]').findComponent({ name: 'PlaybackCompatibility' })
    expect(notice.exists()).toBe(true)
    expect(notice.props('issue')).toBe(issue)
    expect(notice.props('overlay')).toBe(true)
    expect(wrapper.get('[data-testid="mobile-stage"]').classes()).toContain('has-notice')
  })
  it('a playable MP4 starts normally (the verdict never blocks a good film)', async () => {
    await openMovie(ua)
    await wrapper.get('[data-testid="stage-play"]').trigger('click'); await flushPromises()
    expect(mocks.startPlayback).toHaveBeenCalled()
    expect(wrapper.findComponent({ name: 'PlaybackCompatibility' }).exists()).toBe(false)
  })
})

describe('desktop MovieDetailsView pin (unchanged)', () => {
  it('splash + v-show player, no stage, the verdict is not consulted', async () => {
    await openMovie(WINDOWS, { ...FILM, mime_type: 'video/x-msvideo' })
    expect(wrapper.find('[data-testid="mobile-stage"]').exists()).toBe(false)
    expect(wrapper.find('.player-splash').exists()).toBe(true)
    expect(wrapper.get('.movie-details-page').classes()).not.toContain('is-mobile')
    expect((wrapper.get('.stub-video').element as HTMLElement).style.display).toBe('none')
    await wrapper.get('.player-container').trigger('click'); await flushPromises()
    expect(mocks.startPlayback).toHaveBeenCalled()
  })
  it('desktop skeleton keeps its classes', async () => {
    await openMovie(WINDOWS, null)
    expect(wrapper.get('.player-skeleton').classes()).not.toContain('is-mobile-stage')
  })
})

describe.each([['iPhone', IPHONE], ['Android', ANDROID]])('%s SeriesDetailsView: the same stage + instant notice', (_n, ua) => {
  it('stage with backdrop + ▶ + player; the tap primes inside the gesture', async () => {
    await openSeries(ua)
    const stage = wrapper.get('[data-testid="mobile-stage"]')
    expect(stage.find('.stub-video').exists()).toBe(true)
    expect(stage.get('[data-testid="stage-backdrop"]').attributes('src')).toBe(SERIES.backdrop_url)
    await stage.get('[data-testid="stage-play"]').trigger('click')
    expect(calls).toEqual(['unlock', 'prime'])
    await flushPromises()
    expect(mocks.startSeriesPlayback).toHaveBeenCalledWith('ep-1')
  })
  it('an AVI episode shows the notice in the stage at once (no session, no intro)', async () => {
    await openSeries(ua, '?season=1&episode=2')
    await wrapper.get('[data-testid="stage-play"]').trigger('click'); await flushPromises()
    expect(calls).toEqual([])
    expect(mocks.startSeriesPlayback).not.toHaveBeenCalled()
    expect(wrapper.get('[data-testid="mobile-stage"]').findComponent({ name: 'PlaybackCompatibility' }).props('issue')).toBe('container')
  })
})

describe('desktop SeriesDetailsView pin (unchanged)', () => {
  it('no stage, original splash', async () => {
    await openSeries(WINDOWS)
    expect(wrapper.find('[data-testid="mobile-stage"]').exists()).toBe(false)
    expect(wrapper.find('.player-splash').exists()).toBe(true)
  })
})
