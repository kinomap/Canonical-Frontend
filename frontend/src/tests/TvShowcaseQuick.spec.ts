import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { nextTick } from 'vue'

const h = vi.hoisted(() => ({ list: vi.fn(), membership: vi.fn(), authed: { value: false } }))

vi.mock('@/api/client', () => ({ apiClient: { getHomeCollections: vi.fn().mockResolvedValue({}), listSeries: vi.fn().mockResolvedValue({ items: [] }), listMovies: vi.fn().mockResolvedValue({ items: [] }) }, adRequest: vi.fn().mockResolvedValue({ items: [] }) }))
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return { ...actual, torrentsApi: { list: h.list, genres: vi.fn() } }
})
vi.mock('@/api/library', () => ({ libraryApi: { membership: h.membership, set: vi.fn(), list: vi.fn().mockResolvedValue({ items: [] }) } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: { get value() { return h.authed.value } } }) }))

import TvShowcaseView from '@/views/tv/TvShowcaseView.vue'
import { TV_TORRENT_QUICK_CATEGORIES, TV_QUICK_CATEGORIES } from '@/views/tv/tvQuickCategories'
import { setPortalMode } from '@/views/tv/tvPortalMode'

const torrent = (id: number, title: string) => ({ tmdb_id: id, kind: 'movie', title, original_title: '', year: 2024, overview: '', poster: null, backdrop: null, rating: 7, genres: [] })

function press(key: string) { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) }

let router: Router
let wrapper: VueWrapper | undefined

async function mountAt(path: string) {
  await router.push(path)
  wrapper = mount(TvShowcaseView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises(); await nextTick()
}

const focused = () => wrapper!.findAll('.tv-focused').map(el => el.attributes('data-tv-key'))

describe('torrent quick categories (/tv/torrents)', () => {
  beforeEach(async () => {
    sessionStorage.clear(); setPortalMode('torrents')
    Element.prototype.scrollIntoView = vi.fn()
    h.authed.value = false
    h.list.mockReset().mockResolvedValue({ items: [torrent(1, 'Торрент 1'), torrent(2, 'Торрент 2')], refresh_at: new Date(Date.now() + 3600_000).toISOString() })
    router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/tv/torrents', component: TvShowcaseView, meta: { showcase: 'torrents' } },
      { path: '/tv/movies', component: TvShowcaseView, meta: { showcase: 'movies' } },
      { path: '/:any(.*)*', component: { render: () => null } },
    ] })
  })
  afterEach(() => { wrapper?.unmount(); wrapper = undefined })

  it('the torrent chips lead ONLY into the torrent mode (never the Telegram catalogue)', () => {
    expect(TV_TORRENT_QUICK_CATEGORIES.map(c => c.name)).toEqual(['Популярное', 'Новинки', 'Фильмы', 'Сериалы', 'Боевик', 'Комедия', 'Фантастика', 'Ужасы', 'Триллер', 'Все жанры'])
    for (const chip of TV_TORRENT_QUICK_CATEGORIES) {
      expect(chip.to === '/tv/torrents' || chip.to.startsWith('/tv/torrents/') || chip.to.startsWith('/tv/genres/torrents/') || chip.to === '/tv/genres?source=torrents').toBe(true)
    }
    // and the Telegram set keeps leading into the Telegram catalogue
    expect(TV_QUICK_CATEGORIES.some(c => c.to.startsWith('/tv/torrents') || c.to.includes('source=torrents'))).toBe(false)
  })

  it('draws the chip strip between the banner and the shelves on /tv/torrents only', async () => {
    await mountAt('/tv/torrents')
    expect(wrapper!.find('[data-testid="tv-quick"]').exists()).toBe(true)
    expect(wrapper!.findAll('.tv-quick-chip').map(el => el.text())).toEqual(TV_TORRENT_QUICK_CATEGORIES.map(c => c.name))
    wrapper!.unmount(); wrapper = undefined
    await mountAt('/tv/movies')
    expect(wrapper!.find('[data-testid="tv-quick"]').exists()).toBe(false)
  })

  it('D-pad: banner <-> chips <-> shelves; OK on a chip opens the torrent target; Back returns to the banner', async () => {
    await mountAt('/tv/torrents')
    expect(focused()).toEqual(['hero:0'])
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['quick:0'])
    press('ArrowRight'); press('ArrowRight'); press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['quick:3'])
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/tv/torrents/series')
    await router.push('/tv/torrents'); await flushPromises()
    press('ArrowDown'); await nextTick()
    press('ArrowDown'); await nextTick()
    expect(focused()[0]?.startsWith('quick:') ).toBe(false)
    press('Escape'); await nextTick()
    expect(focused()).toEqual(['hero:0'])
  })

  it('the genre chips open torrent genre showcases with the TMDB id and the kinds', async () => {
    await mountAt('/tv/torrents')
    press('ArrowDown'); for (let i = 0; i < 4; i++) press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['quick:4'])
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/genres/torrents/28')
    expect(router.currentRoute.value.query).toEqual({ name: 'Боевик', kinds: 'movie' })
  })
})
