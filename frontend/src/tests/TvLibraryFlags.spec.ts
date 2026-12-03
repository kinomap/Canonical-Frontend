import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { nextTick } from 'vue'

const h = vi.hoisted(() => ({
  list: vi.fn(),
  getHomeCollections: vi.fn(),
  membership: vi.fn(),
  set: vi.fn(),
  authed: { value: true },
}))

vi.mock('@/api/client', () => ({ apiClient: { getHomeCollections: h.getHomeCollections, listSeries: vi.fn() }, adRequest: vi.fn() }))
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return { ...actual, torrentsApi: { list: h.list } }
})
vi.mock('@/api/library', () => ({ libraryApi: { membership: h.membership, set: h.set, list: vi.fn() } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: { get value() { return h.authed.value } } }) }))

import TvHomeView from '@/views/tv/TvHomeView.vue'
import { resetLibraryFlags, cardLibraryKey, ensureLibraryMembership, CATALOG_CHUNK } from '@/views/tv/tvLibraryFlags'
import { movieCard, seriesCard, torrentCard } from '@/views/tv/tvCards'
import { genreItemCard } from '@/views/tv/tvShowcases'

const movie = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id, title, original_title: '', year: 2023, poster: null, rating: 7.5, runtime: 100, quality: null, status: 'ready', genres: [], ...extra })

function press(init: KeyboardEventInit & { keyCode?: number }) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  if (init.keyCode) Object.defineProperty(event, 'keyCode', { value: init.keyCode })
  window.dispatchEvent(event)
  return event
}

let router: Router
let wrapper: VueWrapper | undefined

async function mountHome() {
  wrapper = mount(TvHomeView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
  await nextTick()
}

describe('Kinoteka flags on TV posters', () => {
  beforeEach(async () => {
    sessionStorage.clear()
    resetLibraryFlags()
    h.authed.value = true
    Element.prototype.scrollIntoView = vi.fn()
    h.list.mockReset().mockResolvedValue({ items: [], refresh_at: new Date(Date.now() + 3600_000).toISOString() })
    h.membership.mockReset().mockResolvedValue({ saved: ['movie:n1'] })
    h.set.mockReset().mockImplementation((_kind: string, _id: number | string, saved: boolean) => Promise.resolve({ saved }))
    h.getHomeCollections.mockReset().mockResolvedValue({
      hero: null, popular: [], top_rated: [], by_year: [],
      newest: [movie('n1', 'Нов 1', { tmdb_id: 603 }), movie('n2', 'Нов 2', { tmdb_id: 11 }), movie('n3', 'Без tmdb')],
      by_genre: [{ genre: { id: 1, name: 'Драма', slug: 'drama' }, movies: [{ ...movie('s1', 'Сериал', { tmdb_id: 1399 }), type: 'series' }] }],
    })
    router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tv', component: TvHomeView }, { path: '/:any(.*)*', component: { render: () => null } }] })
    router.push('/tv')
    await router.isReady()
  })

  afterEach(() => { wrapper?.unmount(); wrapper = undefined })

  it('catalogue cards carry an isolated key by catalogue id (no tmdb id needed); torrent cards keep the TMDB key', () => {
    expect(cardLibraryKey(movieCard(movie('a', 'A', { tmdb_id: 5 }) as never))).toBe('catalog:movie:a')
    expect(cardLibraryKey(movieCard(movie('a', 'A') as never))).toBe('catalog:movie:a')
    expect(cardLibraryKey(seriesCard({ id: 's', title: 'S', original_title: '', year: 2020, poster_url: null, rating: 1, genres: [], tmdb_id: 7 }))).toBe('catalog:series:s')
    expect(cardLibraryKey(genreItemCard({ ...movie('s', 'S', { tmdb_id: 9 }), type: 'series' } as never))).toBe('catalog:series:s')
    expect(cardLibraryKey(torrentCard({ kind: 'tv', tmdb_id: 7, title: 'T', year: 2020, rating: 1, poster: null } as never))).toBe('tv:7')
  })

  it('draws a flag on every catalogue poster and reads membership in ONE catalogue batch (never the TMDB one)', async () => {
    await mountHome()
    expect(wrapper!.findAll('[data-testid="tv-card-flag"]')).toHaveLength(4)
    expect(h.membership).toHaveBeenCalledTimes(1)
    expect(h.membership.mock.calls[0][1]).toBe('catalog')
    expect(h.membership.mock.calls[0][0].sort()).toEqual(['movie:n1', 'movie:n2', 'movie:n3', 'series:s1'])
    const flags = wrapper!.findAll('[data-testid="tv-card-flag"]').map(el => el.classes().includes('is-on'))
    expect(flags).toEqual([true, false, false, false])
  })

  it('a click on the flag toggles it in the catalogue Kinoteka without opening the title card', async () => {
    await mountHome()
    await wrapper!.findAll('[data-testid="tv-card-flag"]')[1].trigger('click'); await flushPromises()
    expect(h.set).toHaveBeenCalledWith('movie', 'n2', true, 'catalog')
    expect(wrapper!.findAll('[data-testid="tv-card-flag"]')[1].classes()).toContain('is-on')
    expect(router.currentRoute.value.path).toBe('/tv')
    await wrapper!.findAll('[data-testid="tv-card-flag"]')[0].trigger('click'); await flushPromises()
    expect(h.set).toHaveBeenLastCalledWith('movie', 'n1', false, 'catalog')
    expect(wrapper!.findAll('[data-testid="tv-card-flag"]')[0].classes()).not.toContain('is-on')
  })

  it('the yellow remote key flags the focused poster (series use the series kind in the catalogue)', async () => {
    await mountHome()
    press({ key: 'ArrowDown' }); press({ key: 'ArrowDown' }); press({ key: 'ArrowDown' }); await nextTick()
    const event = press({ key: 'Unidentified', keyCode: 405 }); await flushPromises()
    expect(event.defaultPrevented).toBe(true)
    expect(h.set).toHaveBeenCalledWith('series', 's1', true, 'catalog')
    expect(wrapper!.get('[data-testid="tv-notice"]').text()).toContain('Добавлено')
  })

  it('a long catalogue list is read in chunks the backend accepts (<= 2000 characters per request)', async () => {
    const uuid = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`
    const cards = Array.from({ length: 95 }, (_, i) => movieCard(movie(uuid(i), `T${i}`) as never))
    h.membership.mockResolvedValue({ saved: [] })
    await ensureLibraryMembership(cards)
    const sizes = h.membership.mock.calls.map(call => call[0].length)
    expect(sizes).toEqual([CATALOG_CHUNK, CATALOG_CHUNK, 15])
    for (const call of h.membership.mock.calls) {
      expect(call[1]).toBe('catalog')
      expect(call[0].join(',').length).toBeLessThan(2000)
    }
  })

  it('a failed save rolls the flag back', async () => {
    h.set.mockRejectedValueOnce(new Error('down'))
    await mountHome()
    await wrapper!.findAll('[data-testid="tv-card-flag"]')[1].trigger('click'); await flushPromises()
    expect(wrapper!.findAll('[data-testid="tv-card-flag"]')[1].classes()).not.toContain('is-on')
  })

  it('a guest makes no membership request and is sent to the TV sign-in', async () => {
    h.authed.value = false
    await mountHome()
    expect(h.membership).not.toHaveBeenCalled()
    await wrapper!.findAll('[data-testid="tv-card-flag"]')[0].trigger('click'); await flushPromises()
    expect(h.set).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/tv/auth')
  })
})
