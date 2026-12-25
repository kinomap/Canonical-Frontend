// 0.6.3 paired sources (Mobile + PC without a compromise): «Смотреть» on a phone browser tells the server
// `client: 'mobile'` in the optional body of PUT /account/library/{kind}/{id}, so the first preparation of a new
// title loads the light phone release first and the rich PC / TV release next. PC, Smart TV, card bookmarks,
// removals and 0.5.8 callers keep the exact request they sent before (no body).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises } from '@vue/test-utils'

const client = vi.hoisted(() => ({ adRequest: vi.fn() }))
vi.mock('@/api/client', async (original) => ({ ...(await original<any>()), adRequest: client.adRequest }))
const auth = vi.hoisted(() => ({ token: null as any, user: null as any, isAuthenticated: null as any }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))

import { libraryApi } from '@/api/library'
import { useLibrary } from '@/stores/library'
import { libraryClientHint } from '@/composables/useTorrentWatch'

const item = { tmdb_id: 27205, kind: 'movie', title: 'Начало', original_title: 'Inception', year: 2010, rating: 8.8, overview: '', poster: null, backdrop: null, playback_available: false } as const
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const TIZEN = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36'
let ua = DESKTOP

beforeEach(() => {
  client.adRequest.mockReset()
  client.adRequest.mockImplementation(async (url: string, init: RequestInit = {}) => (url.includes('membership') ? { saved: [] } : { saved: init.method === 'PUT' }))
  vi.spyOn(navigator, 'userAgent', 'get').mockImplementation(() => ua)
  if (!auth.token) { auth.token = ref(null); auth.user = ref(null); auth.isAuthenticated = ref(true) }
  auth.token.value = 'cookie-session'; auth.user.value = { id: crypto.randomUUID() }; auth.isAuthenticated.value = true
})
afterEach(() => { vi.restoreAllMocks(); ua = DESKTOP; window.history.replaceState({}, '', '/') })

describe('0.6.3 library request: the optional client field', () => {
  it('a phone add carries {"client":"mobile"}; PC / old callers / removals / catalog send no body', async () => {
    await libraryApi.set('movie', 27205, true, 'torrent', 'mobile')
    expect(client.adRequest).toHaveBeenLastCalledWith('/account/library/movie/27205', { method: 'PUT', cache: 'no-store', body: '{"client":"mobile"}' })
    await libraryApi.set('movie', 27205, true)
    expect(client.adRequest).toHaveBeenLastCalledWith('/account/library/movie/27205', { method: 'PUT', cache: 'no-store' })
    await libraryApi.set('movie', 27205, false, 'torrent', 'mobile')
    expect(client.adRequest).toHaveBeenLastCalledWith('/account/library/movie/27205', { method: 'DELETE', cache: 'no-store' })
    await libraryApi.set('series', 77, true, 'catalog', 'mobile')
    expect(client.adRequest).toHaveBeenLastCalledWith('/account/library/catalog/series/77', { method: 'PUT', cache: 'no-store' })
  })

  it('the store passes the hint only on an add; a plain toggle keeps the 0.5.8 call', async () => {
    const spy = vi.spyOn(libraryApi, 'set')
    const library = useLibrary()
    library.ensure(item); await new Promise((r) => setTimeout(r, 5)); await flushPromises()
    expect(await library.toggle(item, 'mobile')).toBe('ok')
    expect(spy).toHaveBeenLastCalledWith('movie', 27205, true, 'torrent', 'mobile')
    expect(library.entry(item).saved).toBe(true)
    expect(await library.toggle(item, 'mobile')).toBe('ok')            // a removal never carries the hint
    expect(spy).toHaveBeenLastCalledWith('movie', 27205, false)
    expect(await library.toggle(item)).toBe('ok')                      // PC / TV / cards: unchanged
    expect(spy).toHaveBeenLastCalledWith('movie', 27205, true)
  })
})

describe('0.6.3 who opens the title first', () => {
  it('a phone browser says mobile; a PC, a Smart TV (even on a phone-like UA) and the desktop say nothing', () => {
    expect(libraryClientHint(true, false)).toBe('mobile')
    expect(libraryClientHint(false, false)).toBeUndefined()
    expect(libraryClientHint(true, true)).toBeUndefined()
    ua = IPHONE
    expect(libraryClientHint()).toBe('mobile')
    ua = DESKTOP
    expect(libraryClientHint()).toBeUndefined()
    ua = TIZEN
    window.history.replaceState({}, '', '/tv')
    expect(libraryClientHint()).toBeUndefined()
  })
})
