import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { nextTick } from 'vue'

const h = vi.hoisted(() => ({ searchMovies: vi.fn(), list: vi.fn(), membership: vi.fn(), set: vi.fn() }))

vi.mock('@/api/client', () => ({ apiClient: { searchMovies: h.searchMovies }, adRequest: vi.fn() }))
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return { ...actual, torrentsApi: { list: h.list } }
})
vi.mock('@/api/library', () => ({ libraryApi: { membership: h.membership, set: h.set, list: vi.fn() } }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: { value: false } }) }))

import TvSearchView from '@/views/tv/TvSearchView.vue'
import { SEARCH_DEBOUNCE_MS, interleave } from '@/views/tv/tvSearch'
import { setPortalMode } from '@/views/tv/tvPortalMode'

const tg = (id: string, title: string, type: 'movie' | 'series' = 'movie') => ({ id, type, title, original_title: '', year: 2020, poster: null, rating: 7, tmdb_id: null, genres: [] })
const tor = (id: number, kind: 'movie' | 'tv', title: string) => ({ tmdb_id: id, kind, title, original_title: '', year: 2021, overview: '', poster: null, backdrop: null, rating: 7 })

let router: Router
let wrapper: VueWrapper | undefined

async function mountAt(path: string) {
  await router.push(path)
  wrapper = mount(TvSearchView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises(); await nextTick()
}

async function type(letter: string) {
  const key = wrapper!.findAll('[data-testid="tv-search-key"]').find(el => el.text() === letter)
  await key!.trigger('click')
}

describe('TvSearchView.vue (/tv/search)', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    sessionStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    h.searchMovies.mockReset().mockResolvedValue({ items: [tg('a1', 'TG фильм'), tg('a2', 'TG сериал', 'series')] })
    h.list.mockReset().mockImplementation((f: { kind: string }) => Promise.resolve(f.kind === 'movie' ? { items: [tor(1, 'movie', 'Торрент фильм')], interpreted_as: 'дьявол' } : { items: [tor(2, 'tv', 'Торрент сериал')] }))
    router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/tv/search', component: TvSearchView }, { path: '/:any(.*)*', component: { render: () => null } }] })
  })
  afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.useRealTimers() })

  it('starts searching from the FIRST typed character (after the short debounce), Telegram mode', async () => {
    setPortalMode('tg')
    await mountAt('/tv/search?source=catalog')
    expect(wrapper!.get('[data-testid="tv-search-heading"]').text()).toContain('Telegram')
    await type('д')
    expect(h.searchMovies).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); await flushPromises()
    expect(h.searchMovies).toHaveBeenCalledTimes(1)
    expect(h.searchMovies.mock.calls[0][0]).toBe('д')
    expect(h.list).not.toHaveBeenCalled()
    expect(wrapper!.findAll('[data-testid="tv-search-card"]')).toHaveLength(2)
  })

  it('Telegram results open Telegram cards (series as series), never torrent ones', async () => {
    await mountAt('/tv/search?source=catalog')
    await type('т'); await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); await flushPromises()
    await wrapper!.findAll('[data-testid="tv-search-card"]')[1].trigger('click'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/details')
    expect(router.currentRoute.value.query).toEqual({ src: 'catalog', kind: 'series', id: 'a2' })
  })

  it('torrent mode searches /torrents/catalog for movies AND series, shows «Ищем …», opens torrent cards', async () => {
    await mountAt('/tv/search?source=torrents')
    expect(wrapper!.get('[data-testid="tv-search-heading"]').text()).toContain('Торренты')
    await type('д'); await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); await flushPromises()
    expect(h.searchMovies).not.toHaveBeenCalled()
    expect(h.list.mock.calls.map(c => [c[0].kind, c[0].q]).sort()).toEqual([['movie', 'д'], ['tv', 'д']])
    expect(wrapper!.get('[data-testid="tv-search-interpreted"]').text()).toContain('дьявол')
    expect(wrapper!.findAll('[data-testid="tv-search-card"]').map(el => el.attributes('aria-label'))).toEqual(['Торрент фильм', 'Торрент сериал'])
    await wrapper!.findAll('[data-testid="tv-search-card"]')[0].trigger('click'); await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ src: 'torrent', kind: 'movie', id: '1' })
  })

  it('only the last query counts: a stale answer never overwrites a newer one', async () => {
    let resolveOld: (v: unknown) => void = () => {}
    h.searchMovies.mockReset()
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
      .mockResolvedValue({ items: [tg('n1', 'Новый')] })
    await mountAt('/tv/search?source=catalog')
    await type('а'); await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5)
    await type('б'); await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); await flushPromises()
    resolveOld({ items: [tg('o1', 'Старый')] }); await flushPromises()
    expect(wrapper!.findAll('[data-testid="tv-search-card"]').map(el => el.attributes('aria-label'))).toEqual(['Новый'])
  })

  it('the keyboard switches layout (RU / EN), deletes and clears; empty input shows no results', async () => {
    await mountAt('/tv/search?source=catalog')
    await wrapper!.get('[data-testid="tv-search-layout"]').trigger('click')
    expect(wrapper!.findAll('[data-testid="tv-search-key"]').some(el => el.text() === 'q')).toBe(true)
    await type('q'); await type('w')
    expect(wrapper!.get('[data-testid="tv-search-input"]').text()).toBe('qw')
    await wrapper!.get('[data-testid="tv-search-back"]').trigger('click')
    expect(wrapper!.get('[data-testid="tv-search-input"]').text()).toBe('q')
    await wrapper!.get('[data-testid="tv-search-clear"]').trigger('click'); await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); await flushPromises()
    expect(wrapper!.findAll('[data-testid="tv-search-card"]')).toHaveLength(0)
  })

  it('interleaves movies and series', () => {
    expect(interleave([1, 3, 5], [2])).toEqual([1, 2, 3, 5])
  })
})
