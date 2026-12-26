// 0.6.3.1: the phone hint `client: 'mobile'` (optional body of PUT /account/library/{kind}/{id}) on every way a
// phone browser adds a torrent title: the bookmark (LibraryButton) and the save right after a guest signs in
// (library.save), not only «Смотреть». PC, Smart TV, removals (DELETE), the catalog Kinoteka and old callers keep the
// exact request they sent before (no body).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'

const client = vi.hoisted(() => ({ adRequest: vi.fn() }))
vi.mock('@/api/client', async (original) => ({ ...(await original<any>()), adRequest: client.adRequest }))
const auth = vi.hoisted(() => ({ token: null as any, user: null as any, isAuthenticated: null as any }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))

import LibraryButton from '@/components/LibraryButton.vue'
import { libraryApi } from '@/api/library'
import { useLibrary } from '@/stores/library'
import { completeAuthModal, useAuthModal } from '@/composables/useAuthModal'
import { libraryClientHint } from '@/lib/libraryClient'
import { libraryClientHint as reexported } from '@/composables/useTorrentWatch'

const base = { kind: 'movie', title: 'Начало', original_title: 'Inception', year: 2010, rating: 8.8, overview: '', poster: null, backdrop: null, playback_available: false } as const
let next = 31000
const fresh = () => ({ ...base, tmdb_id: next++ })
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const TIZEN = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36'
let ua = DESKTOP
const wrappers: any[] = []

beforeEach(() => {
  client.adRequest.mockReset()
  client.adRequest.mockImplementation(async (url: string, init: RequestInit = {}) => (url.includes('membership') ? { saved: [] } : { saved: init.method === 'PUT' }))
  vi.spyOn(navigator, 'userAgent', 'get').mockImplementation(() => ua)
  if (!auth.token) { auth.token = ref(null); auth.user = ref(null); auth.isAuthenticated = ref(true) }
  auth.token.value = 'cookie-session'; auth.user.value = { id: crypto.randomUUID() }; auth.isAuthenticated.value = true
})
afterEach(() => { wrappers.splice(0).forEach((w) => w.unmount()); vi.restoreAllMocks(); ua = DESKTOP; window.history.replaceState({}, '', '/') })

const writes = () => client.adRequest.mock.calls.filter(([url]) => !String(url).includes('membership'))
  .map(([url, init]) => [String(url).replace(/^.*\/account\/library\//, ''), init?.method, init?.body ?? null])

async function bookmark(item: any) {
  const w = mount(LibraryButton, { props: { item } }); wrappers.push(w)
  await new Promise((r) => setTimeout(r, 10)); await flushPromises()   // the membership batch answered (as Library.spec)
  await w.get('button').trigger('click'); await flushPromises()
  return w
}

describe('0.6.3.1 phone hint on every way to add a torrent title', () => {
  it('one hint for «Смотреть», the bookmark and the guest save', () => {
    expect(reexported).toBe(libraryClientHint)
    ua = IPHONE; expect(libraryClientHint()).toBe('mobile')
    ua = ANDROID; expect(libraryClientHint()).toBe('mobile')
    ua = DESKTOP; expect(libraryClientHint()).toBeUndefined()
    window.history.replaceState({}, '', '/tv'); ua = TIZEN; expect(libraryClientHint()).toBeUndefined()
  })

  it('the bookmark on an iPhone sends {"client":"mobile"}; removing it stays a DELETE without a body', async () => {
    ua = IPHONE
    const item = fresh(), w = await bookmark(item)
    expect(w.get('button').attributes('aria-pressed')).toBe('true')
    await w.get('button').trigger('click'); await flushPromises()
    expect(writes()).toEqual([[`movie/${item.tmdb_id}`, 'PUT', '{"client":"mobile"}'], [`movie/${item.tmdb_id}`, 'DELETE', null]])
  })

  it('the bookmark on an Android phone sends the hint too', async () => {
    ua = ANDROID
    const item = fresh(); await bookmark(item)
    expect(writes()).toEqual([[`movie/${item.tmdb_id}`, 'PUT', '{"client":"mobile"}']])
  })

  it('the bookmark on a PC and on a Smart TV keeps the request without a body', async () => {
    const pc = fresh(); await bookmark(pc)
    window.history.replaceState({}, '', '/tv'); ua = TIZEN
    const tv = fresh(); await bookmark(tv)
    expect(writes()).toEqual([[`movie/${pc.tmdb_id}`, 'PUT', null], [`movie/${tv.tmdb_id}`, 'PUT', null]])
  })

  it('a guest on a phone: the title saved right after signing in carries the hint', async () => {
    ua = IPHONE
    auth.isAuthenticated.value = false; auth.token.value = null
    const item = fresh(); await bookmark(item)
    expect(useAuthModal().state.value.open).toBe(true)
    expect(writes()).toEqual([])
    auth.isAuthenticated.value = true; auth.token.value = 'cookie-session'
    await completeAuthModal(); await flushPromises()
    expect(writes()).toEqual([[`movie/${item.tmdb_id}`, 'PUT', '{"client":"mobile"}']])
  })

  it('a guest on a PC: the save after signing in has no body', async () => {
    auth.isAuthenticated.value = false; auth.token.value = null
    const item = fresh(); await bookmark(item)
    auth.isAuthenticated.value = true; auth.token.value = 'cookie-session'
    await completeAuthModal(); await flushPromises()
    expect(writes()).toEqual([[`movie/${item.tmdb_id}`, 'PUT', null]])
  })

  it('library.save: the hint only when passed; the catalog Kinoteka never sends a body', async () => {
    const library = useLibrary()
    const a = fresh(), b = fresh()
    await library.save(a)
    await library.save(b, 'mobile')
    await libraryApi.set('movie', 1, true, 'catalog', 'mobile')
    expect(writes()).toEqual([[`movie/${a.tmdb_id}`, 'PUT', null], [`movie/${b.tmdb_id}`, 'PUT', '{"client":"mobile"}'], ['catalog/movie/1', 'PUT', null]])
  })
})
