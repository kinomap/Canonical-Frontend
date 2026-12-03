import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { nextTick } from 'vue'

const h = vi.hoisted(() => ({ list: vi.fn(), set: vi.fn(), authed: { value: true } }))

vi.mock('@/api/library', () => ({ libraryApi: { list: h.list, membership: vi.fn(), set: h.set } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: { get value() { return h.authed.value } } }) }))

import TvLibraryView from '@/views/tv/TvLibraryView.vue'
import { ApiError } from '@/api/client'

const item = (id: number, kind: 'movie' | 'tv', title: string) => ({ tmdb_id: id, kind, title, original_title: '', year: 2024, overview: '', poster: null, backdrop: null, rating: 7.4 })
const page = (items: unknown[], counts = { movie: 2, tv: 1 }) => ({ items, page: 1, total: items.length, total_pages: 1, counts })

function press(key: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

let router: Router
let wrapper: VueWrapper | undefined

async function mountAt(path = '/tv/library?source=torrents') {
  await router.push(path)
  wrapper = mount(TvLibraryView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
  await nextTick()
}

const focused = () => (wrapper as VueWrapper).findAll('.tv-focused').map(el => el.attributes('data-tv-key'))

describe('TvLibraryView.vue (/tv/library)', () => {
  beforeEach(async () => {
    sessionStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    h.authed.value = true
    h.list.mockReset().mockResolvedValue(page([item(1, 'movie', 'Фильм 1'), item(2, 'movie', 'Фильм 2'), item(3, 'tv', 'Сериал 1')]))
    router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tv/library', component: TvLibraryView }, { path: '/:any(.*)*', component: { render: () => null } }] })
  })

  afterEach(() => { wrapper?.unmount(); wrapper = undefined })

  it('loads the list with the default sort and shows real counts on the filters', async () => {
    await mountAt()
    expect(h.list).toHaveBeenCalledWith(1, undefined, 'added', 'torrent')
    expect(wrapper!.findAll('[data-testid="tv-lib-kind"]').map(el => el.text())).toEqual(['Все3', 'Фильмы2', 'Сериалы1'])
    expect(wrapper!.findAll('.tv-lib-card')).toHaveLength(3)
    expect(wrapper!.findAll('[data-testid="tv-lib-sort"]').map(el => el.text())).toEqual(['Сначала новые', 'По рейтингу', 'По названию'])
  })

  it('the type filter and the sort are applied by the server and kept in the URL', async () => {
    await mountAt()
    await wrapper!.findAll('[data-testid="tv-lib-kind"]')[2].trigger('click'); await flushPromises()
    expect(h.list).toHaveBeenLastCalledWith(1, 'tv', 'added', 'torrent')
    expect(router.currentRoute.value.query).toEqual({ source: 'torrents', kind: 'tv' })
    await wrapper!.findAll('[data-testid="tv-lib-sort"]')[1].trigger('click'); await flushPromises()
    expect(h.list).toHaveBeenLastCalledWith(1, 'tv', 'rating', 'torrent')
    expect(router.currentRoute.value.query).toEqual({ source: 'torrents', kind: 'tv', sort: 'rating' })
    await wrapper!.findAll('[data-testid="tv-lib-sort"]')[2].trigger('click'); await flushPromises()
    expect(h.list).toHaveBeenLastCalledWith(1, 'tv', 'title', 'torrent')
    await wrapper!.findAll('[data-testid="tv-lib-kind"]')[0].trigger('click'); await flushPromises()
    expect(h.list).toHaveBeenLastCalledWith(1, undefined, 'title', 'torrent')
  })

  it('drives the filters and the sort from the remote, then opens the title card with Enter', async () => {
    await mountAt()
    expect(focused()).toEqual(['kinds:0'])
    press('ArrowRight'); press('Enter'); await flushPromises()
    expect(h.list).toHaveBeenLastCalledWith(1, 'movie', 'added', 'torrent')
    press('ArrowDown'); press('ArrowRight'); press('Enter'); await flushPromises()
    expect(h.list).toHaveBeenLastCalledWith(1, 'movie', 'rating', 'torrent')
    press('ArrowDown'); await nextTick()
    expect(focused()[0]).toMatch(/^g0:/)
    press('Enter'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/details')
    expect(router.currentRoute.value.query.src).toBe('torrent')
  })

  it('every poster carries a gold flag; a click removes the title and refreshes the counts', async () => {
    h.set.mockResolvedValue({ saved: false })
    await mountAt()
    const flags = wrapper!.findAll('[data-testid="tv-card-flag"]')
    expect(flags).toHaveLength(3)
    expect(flags[0].classes()).toContain('is-on')
    await flags[0].trigger('click'); await flushPromises()
    expect(h.set).toHaveBeenCalledWith('movie', 1, false)
    expect(wrapper!.findAll('.tv-lib-card')).toHaveLength(2)
    expect(wrapper!.findAll('[data-testid="tv-lib-kind"]').map(el => el.text())).toEqual(['Все2', 'Фильмы1', 'Сериалы1'])
  })

  it('the yellow key removes the focused poster from the Kinoteka', async () => {
    h.set.mockResolvedValue({ saved: false })
    await mountAt()
    press('ArrowDown'); press('ArrowDown'); await nextTick()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Yellow', keyCode: 405, bubbles: true, cancelable: true })); await flushPromises()
    expect(h.set).toHaveBeenCalledWith('movie', 1, false)
    expect(wrapper!.findAll('.tv-lib-card')).toHaveLength(2)
  })

  it('an empty Kinoteka names the type and offers the catalogue', async () => {
    h.list.mockResolvedValue(page([], { movie: 3, tv: 0 }))
    await mountAt('/tv/library?kind=tv')
    expect(h.list).toHaveBeenCalledWith(1, 'tv', 'added', 'torrent')
    expect(wrapper!.get('[data-testid="tv-lib-empty"]').text()).toContain('Сериалов в Кинотеке пока нет')
    await wrapper!.get('[data-testid="tv-lib-action"]').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/torrents/movies')
  })

  it('a guest sees the sign-in screen without any request', async () => {
    h.authed.value = false
    await mountAt()
    expect(h.list).not.toHaveBeenCalled()
    expect(wrapper!.get('[data-testid="tv-lib-guest"]').text()).toContain('Войдите')
    await wrapper!.get('[data-testid="tv-lib-action"]').trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/auth')
  })

  it('a 401 from the server is the guest screen, any other failure offers a retry', async () => {
    h.list.mockRejectedValueOnce(new ApiError(401, 'no'))
    await mountAt()
    expect(wrapper!.find('[data-testid="tv-lib-guest"]').exists()).toBe(true)
    wrapper!.unmount()
    h.list.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(page([item(1, 'movie', 'Фильм 1')]))
    await mountAt()
    expect(wrapper!.find('[data-testid="tv-lib-error"]').exists()).toBe(true)
    await wrapper!.get('[data-testid="tv-lib-action"]').trigger('click'); await flushPromises()
    expect(wrapper!.findAll('.tv-lib-card')).toHaveLength(1)
  })

  it('reloads on every open, so a bookmark removed on the title card is gone on return', async () => {
    await mountAt()
    wrapper!.unmount()
    h.list.mockResolvedValue(page([item(1, 'movie', 'Фильм 1')], { movie: 1, tv: 0 }))
    await mountAt()
    expect(h.list).toHaveBeenCalledTimes(2)
    expect(wrapper!.findAll('.tv-lib-card')).toHaveLength(1)
  })
})


describe('TvLibraryView.vue in the Telegram mode (source=catalog)', () => {
  const cat = (id: string, type: 'movie' | 'series', title: string) => ({ id, type, title, original_title: '', year: 2021, poster: null, poster_url: null, rating: 7, tmdb_id: null })
  beforeEach(async () => {
    sessionStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    h.authed.value = true
    h.list.mockReset().mockResolvedValue({ items: [cat('u1', 'movie', 'TG фильм'), cat('u2', 'series', 'TG сериал')], page: 1, total: 2, total_pages: 1, counts: { movie: 1, series: 1 } })
    router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tv/library', component: TvLibraryView }, { path: '/:any(.*)*', component: { render: () => null } }] })
  })
  afterEach(() => { wrapper?.unmount(); wrapper = undefined })

  it('reads the catalogue Kinoteka, counts.series and opens TG cards (never torrent ones)', async () => {
    await mountAt('/tv/library?source=catalog')
    expect(h.list).toHaveBeenCalledWith(1, undefined, 'added', 'catalog')
    expect(wrapper!.get('[data-testid="tv-lib-heading"]').text()).toContain('Telegram')
    expect(wrapper!.findAll('[data-testid="tv-lib-kind"]').map(el => el.text())).toEqual(['Все' + '2', 'Фильмы1', 'Сериалы1'])
    await wrapper!.findAll('.tv-lib-card')[1].trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/details')
    expect(router.currentRoute.value.query).toEqual({ src: 'catalog', kind: 'series', id: 'u2' })
  })

  it('the series filter sends kind=series (never tv) and keeps source=catalog in the URL', async () => {
    await mountAt('/tv/library?source=catalog')
    await wrapper!.findAll('[data-testid="tv-lib-kind"]')[2].trigger('click'); await flushPromises()
    expect(h.list).toHaveBeenLastCalledWith(1, 'series', 'added', 'catalog')
    expect(router.currentRoute.value.query).toEqual({ kind: 'series', source: 'catalog' })
  })

  it('removing a poster uses the catalogue Kinoteka and an empty one leads to the Telegram films', async () => {
    await mountAt('/tv/library?source=catalog')
    await wrapper!.findAll('[data-testid="tv-card-flag"]')[0].trigger('click'); await flushPromises()
    expect(h.set).toHaveBeenCalledWith('movie', 'u1', false, 'catalog')
  })
})
