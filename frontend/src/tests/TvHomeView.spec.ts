import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { nextTick } from 'vue'

const api = vi.hoisted(() => ({
  list: vi.fn(),
  getHomeCollections: vi.fn(),
  listSeries: vi.fn(),
}))

vi.mock('@/api/client', () => ({
  apiClient: { getHomeCollections: api.getHomeCollections, listSeries: api.listSeries },
  adRequest: vi.fn(),
}))
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return { ...actual, torrentsApi: { list: api.list } }
})

import TvHomeView from '@/views/tv/TvHomeView.vue'
import { tvLauncher } from '@/views/tv/tvLauncher'
import { tvMenuIndex } from '@/views/tv/tvMenu'

const movie = (id: string, title: string) => ({ id, title, original_title: '', year: 2023, poster: null, rating: 7.5, runtime: 100, quality: null, status: 'ready', genres: [] })
const torrent = (id: number, title: string, extra: Record<string, unknown> = {}) => ({
  tmdb_id: id, kind: 'movie', title, original_title: '', year: 2025, overview: '', poster: null, backdrop: null, rating: 8.1, playback_available: false, ...extra,
})

function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  window.dispatchEvent(event)
  return event
}

let router: Router
let wrapper: VueWrapper | undefined

async function mountHome() {
  wrapper = mount(TvHomeView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
  await nextTick()
  return wrapper
}

const focused = () => (wrapper as VueWrapper).findAll('.tv-focused').map(el => el.attributes('data-tv-key'))

describe('TvHomeView.vue', () => {
  beforeEach(async () => {
    sessionStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    api.list.mockReset().mockImplementation((filters: { collection?: string }) => Promise.resolve(filters.collection === 'spotlight'
      ? { items: [torrent(550, 'Бойцовский клуб', { genres: [{ id: 18, name: 'драма' }] })], refresh_at: new Date(Date.now() + 3600_000).toISOString() }
      : { items: [torrent(1, 'Торрент 1'), torrent(2, 'Торрент 2')] }))
    api.getHomeCollections.mockReset().mockResolvedValue({ hero: null, popular: [movie('p1', 'Поп 1')], newest: [movie('n1', 'Нов 1'), movie('n2', 'Нов 2'), movie('n3', 'Нов 3')], top_rated: [], by_year: [], by_genre: [
      { genre: { id: 1, name: 'Боевик', slug: 'boevik' }, movies: [movie('b1', 'Боевик 1'), { ...movie('b2', 'Боевик-сериал'), type: 'series' }] },
      { genre: { id: 11, name: 'боевик ', slug: 'action' }, movies: [movie('b1', 'Боевик 1'), movie('b3', 'Боевик 3')] },
      { genre: { id: 2, name: 'Комедия', slug: 'komedija' }, movies: [movie('k1', 'Комедия 1')] },
    ] })
    api.listSeries.mockReset().mockResolvedValue({ items: [{ id: 's1', title: 'Сериал 1', original_title: '', year: 2020, poster_url: null, rating: 9, genres: [] }], total: 1, page: 1, page_size: 20, total_pages: 1 })

    router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/tv', component: TvHomeView },
      { path: '/:any(.*)*', component: { render: () => null } },
    ] })
    router.push('/tv')
    await router.isReady()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
  })

  it('loads the hero, then «Новинки» first and the merged genre shelves like MainCatalogView', async () => {
    await mountHome()
    // Главная is the Telegram mode: no torrent spotlight is requested for the banner
    expect(api.list).not.toHaveBeenCalled()
    expect(api.listSeries).not.toHaveBeenCalled()
    expect(wrapper!.get('[data-testid="tv-hero-title"]').text()).toBe('Поп 1')
    expect(wrapper!.get('[data-testid="tv-hero-label"]').text()).toContain('TELEGRAM')
    expect(wrapper!.findAll('.tv-shelf-title').map(el => el.text())).toEqual(['Новинки', 'Боевик', 'Комедия'])
    // the duplicate-named genre is merged: 3 unique titles, the series keeps its own card
    expect(wrapper!.findAll('[data-tv-key^="genre-boevik:"]')).toHaveLength(3)
  })

  it('renders the quick categories row between the hero and the shelves', async () => {
    await mountHome()
    const chips = wrapper!.findAll('[data-testid="tv-quick"] .tv-quick-chip').map(el => el.text())
    expect(chips).toEqual(['Новинки', 'Популярное', 'Фильмы', 'Сериалы', 'Боевик', 'Комедия', 'Фантастика', 'Ужасы', 'Триллер', 'Все жанры'])
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['quick:0'])
    for (let i = 0; i < 3; i++) press('ArrowRight')
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/series')
  })

  it('a genre chip opens the catalogue genre showcase, «Все жанры» the genres grid', async () => {
    await mountHome()
    press('ArrowDown')
    for (let i = 0; i < 4; i++) press('ArrowRight')
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/genres/catalog/boevik')
    await router.push('/tv')
    wrapper!.unmount()
    sessionStorage.clear()
    await mountHome()
    press('ArrowDown'); press('ArrowLeft'); press('ArrowLeft')
    await nextTick()
    await wrapper!.get('[data-tv-key="quick:9"]').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/genres')
    expect(router.currentRoute.value.query).toEqual({ source: 'catalog' })
  })

  it('puts the primary remote focus on «Смотреть»', async () => {
    await mountHome()
    expect(focused()).toEqual(['hero:0'])
    expect(document.activeElement).toBe(wrapper!.get('[data-testid="tv-hero-watch"]').element)
  })

  it('walks the shelves with the arrows and opens the title card of the focused card with Enter', async () => {
    await mountHome()
    press('ArrowDown'); press('ArrowDown'); press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['newest:1'])
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['genre-boevik:0'])
    press('ArrowUp'); await nextTick()
    expect(focused()).toEqual(['newest:1'])
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/details')
    expect(router.currentRoute.value.query).toEqual({ src: 'catalog', kind: 'movie', id: 'n2' })
  })

  it('«Смотреть» opens the TELEGRAM title card of the banner (never a torrent one, never a blind start)', async () => {
    await mountHome()
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/details')
    expect(router.currentRoute.value.query).toEqual({ src: 'catalog', kind: 'movie', id: 'p1' })
  })

  it('opens the left menu with ArrowLeft from the first card and opens a section screen', async () => {
    await mountHome()
    press('ArrowDown'); press('ArrowDown'); press('ArrowLeft'); await nextTick()
    expect(wrapper!.get('[data-testid="tv-menu"]').classes()).toContain('open')
    expect(focused()).toEqual(['menu:0'])
    const torrents = tvMenuIndex('torrents')
    for (let i = 0; i < torrents; i++) press('ArrowDown')
    await nextTick()
    expect(focused()).toEqual([`menu:${torrents}`])
    press('Enter'); await flushPromises()
    expect(wrapper!.get('[data-testid="tv-menu"]').classes()).not.toContain('open')
    expect(router.currentRoute.value.path).toBe('/tv/torrents')
  })

  it('menu «Главная» on the home screen returns the focus to the banner', async () => {
    await mountHome()
    press('ArrowDown'); press('ArrowDown'); press('ArrowLeft'); await nextTick()
    for (let i = 0; i < tvMenuIndex('home'); i++) press('ArrowDown')
    press('Enter'); await nextTick()
    expect(focused()).toEqual(['hero:0'])
    expect(router.currentRoute.value.path).toBe('/tv')
  })

  it('menu «Поиск» opens the search of the active mode and «Профиль» opens the TV sign-in', async () => {
    await mountHome()
    press('ArrowLeft'); press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/search')
    expect(router.currentRoute.value.query).toEqual({ source: 'catalog' })
    await router.push('/tv')
    await flushPromises()
    press('ArrowLeft'); for (let i = 0; i < tvMenuIndex('profile'); i++) press('ArrowDown')
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/auth')
  })

  it('Back on a shelf returns to the banner, Back on the banner asks before leaving to the launcher', async () => {
    const exit = vi.spyOn(tvLauncher, 'exit').mockImplementation(() => {})
    await mountHome()
    press('ArrowDown'); press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['newest:0'])
    expect(press('Escape').defaultPrevented).toBe(true)
    await nextTick()
    expect(focused()).toEqual(['hero:0'])
    expect(wrapper!.find('[data-testid="tv-exit-modal"]').exists()).toBe(false)

    expect(press('Escape').defaultPrevented).toBe(true)
    await nextTick()
    expect(wrapper!.get('[data-testid="tv-exit-modal"]').text()).toContain('Выйти в Launcher KINOSOTA?')
    expect(wrapper!.get('[data-testid="tv-exit-stay"]').classes()).toContain('tv-focused')

    // «Остаться» closes the dialog, the arrows do not move the content behind it
    press('ArrowDown'); press('Enter'); await nextTick()
    expect(wrapper!.find('[data-testid="tv-exit-modal"]').exists()).toBe(false)
    expect(focused()).toEqual(['hero:0'])
    expect(exit).not.toHaveBeenCalled()

    // «Выйти» returns to the launcher
    press('Escape'); await nextTick()
    press('ArrowLeft'); await nextTick()
    expect(wrapper!.get('[data-testid="tv-exit-confirm"]').classes()).toContain('tv-focused')
    press('Enter'); await nextTick()
    expect(exit).toHaveBeenCalledTimes(1)
    exit.mockRestore()
  })

  it('memory return: coming back from a title focuses the same card', async () => {
    await mountHome()
    press('ArrowDown'); press('ArrowDown'); press('ArrowRight'); press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['newest:2'])
    press('Enter'); await flushPromises()
    wrapper!.unmount()

    await router.push('/tv')
    await mountHome()
    expect(focused()).toEqual(['newest:2'])
  })

  it('still shows the hero and the quick categories when the collections fail to load', async () => {
    api.getHomeCollections.mockRejectedValue(new Error('down'))
    await mountHome()
    expect(wrapper!.findAll('.tv-shelf-title')).toHaveLength(0)
    expect(wrapper!.find('[data-testid="tv-empty"]').exists()).toBe(true)
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['quick:0'])
  })
})
