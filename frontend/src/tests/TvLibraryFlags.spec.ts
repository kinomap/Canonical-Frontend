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
import { resetLibraryFlags, cardLibraryKey } from '@/views/tv/tvLibraryFlags'
import { movieCard, seriesCard } from '@/views/tv/tvCards'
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
    h.membership.mockReset().mockResolvedValue({ saved: ['movie:603'] })
    h.set.mockReset().mockImplementation((_kind: string, _id: number, saved: boolean) => Promise.resolve({ saved }))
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

  it('cards carry the library key: movie:<tmdb> for films, tv:<tmdb> for series (also from genre lists)', () => {
    expect(cardLibraryKey(movieCard(movie('a', 'A', { tmdb_id: 5 }) as never))).toBe('movie:5')
    expect(cardLibraryKey(seriesCard({ id: 's', title: 'S', original_title: '', year: 2020, poster_url: null, rating: 1, genres: [], tmdb_id: 7 }))).toBe('tv:7')
    expect(cardLibraryKey(genreItemCard({ ...movie('s', 'S', { tmdb_id: 9 }), type: 'series' } as never))).toBe('tv:9')
    expect(cardLibraryKey(movieCard(movie('a', 'A') as never))).toBeNull()
  })

  it('draws a flag only on posters with a tmdb id and reads membership in ONE batch', async () => {
    await mountHome()
    expect(wrapper!.findAll('[data-testid="tv-card-flag"]')).toHaveLength(3)
    expect(h.membership).toHaveBeenCalledTimes(1)
    expect(h.membership.mock.calls[0][0].sort()).toEqual(['movie:11', 'movie:603', 'tv:1399'])
    const flags = wrapper!.findAll('[data-testid="tv-card-flag"]').map(el => el.classes().includes('is-on'))
    expect(flags).toEqual([true, false, false])
  })

  it('a click on the flag toggles it without opening the title card', async () => {
    await mountHome()
    await wrapper!.findAll('[data-testid="tv-card-flag"]')[1].trigger('click'); await flushPromises()
    expect(h.set).toHaveBeenCalledWith('movie', 11, true)
    expect(wrapper!.findAll('[data-testid="tv-card-flag"]')[1].classes()).toContain('is-on')
    expect(router.currentRoute.value.path).toBe('/tv')
    await wrapper!.findAll('[data-testid="tv-card-flag"]')[0].trigger('click'); await flushPromises()
    expect(h.set).toHaveBeenLastCalledWith('movie', 603, false)
    expect(wrapper!.findAll('[data-testid="tv-card-flag"]')[0].classes()).not.toContain('is-on')
  })

  it('the yellow remote key flags the focused poster (series use the tv kind)', async () => {
    await mountHome()
    press({ key: 'ArrowDown' }); press({ key: 'ArrowDown' }); press({ key: 'ArrowDown' }); await nextTick()
    const event = press({ key: 'Unidentified', keyCode: 405 }); await flushPromises()
    expect(event.defaultPrevented).toBe(true)
    expect(h.set).toHaveBeenCalledWith('tv', 1399, true)
    expect(wrapper!.get('[data-testid="tv-notice"]').text()).toContain('Добавлено')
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
