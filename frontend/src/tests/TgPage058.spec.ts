/** 0.5.8 (Block 7): everything below the player of a TG film / series page (tg-movie-ref.jpg). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createRouter, createMemoryHistory } from 'vue-router'
vi.mock('@/api/library', () => ({ libraryApi: { membership: vi.fn(), set: vi.fn(), list: vi.fn() } }))
import { libraryApi } from '@/api/library'
import { compactCount } from '@/lib/compactCount'
import TgDetailsPanel from '@/components/TgDetailsPanel.vue'
import CatalogLibraryButton from '@/components/CatalogLibraryButton.vue'
import ShareButton from '@/components/ShareButton.vue'
import { useAuthStore } from '@/stores/auth'
import { useAuthModal, closeAuthModal, completeAuthModal } from '@/composables/useAuthModal'
import { toastMessage } from '@/lib/toast'
import videoPlayerSource from '@/components/VideoPlayer.vue?raw'
import panelSource from '@/components/TgDetailsPanel.vue?raw'

const auth = useAuthStore()
const router = () => createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)', component: { template: '<p />' } }] })
const stubs = { ReactionsBlock: { template: '<div class="reactions-stub" />' }, CommentsBlock: { template: '<div class="comments-stub" />' } }
const ID = '11111111-2222-3333-4444-555555555555'
beforeEach(() => { vi.clearAllMocks(); auth.setToken(null); vi.mocked(libraryApi.membership).mockResolvedValue({ saved: [] }); vi.mocked(libraryApi.set).mockResolvedValue({ saved: true }) })
afterEach(() => { closeAuthModal(); auth.setToken(null) })

describe('compact reaction counters', () => {
  it('formats like the mockup', () => {
    expect([0, 86, 999, 1000, 1149, 2400, 12500, 1_200_000].map(compactCount)).toEqual(['0', '86', '999', '1K', '1.1K', '2.4K', '12K', '1.2M'])
  })
})

describe('TG details card below the player', () => {
  const base = { kind: 'movie' as const, id: ID, title: 'Дюна', rating: 8.4, year: 2021, runtime: '2 ч 35 мин', size: '4.2 ГБ', quality: 'UHD', genres: [{ id: 1, name: 'Фантастика', slug: 'fantastika' }, { id: 2, name: 'Драма', slug: 'drama' }], overview: 'Описание фильма' }
  it('shows title, reactions, the meta row, quality pill, genre pills and description', async () => {
    const w = mount(TgDetailsPanel, { props: base, global: { plugins: [router()], stubs } }); await flushPromises()
    expect(w.get('.tg-title').text()).toBe('Дюна')
    expect(w.find('.reactions-stub').exists()).toBe(true)
    expect(w.get('[data-testid="tg-rating"]').text()).toBe('8.4')
    expect(w.text()).toContain('2021'); expect(w.text()).toContain('2 ч 35 мин'); expect(w.text()).toContain('4.2 ГБ')
    expect(w.get('[data-testid="tg-quality"]').text()).toBe('4K')
    const genres = w.findAll('.tg-genre'); expect(genres.map(g => g.text())).toEqual(['Фантастика', 'Драма'])
    expect(genres[0]!.attributes('href')).toBe('/genres?genre=fantastika')
    expect(w.find('.comments-stub').exists()).toBe(true)
    expect(w.find('[data-testid="catalog-library-button"]').exists()).toBe(true)
    expect(w.find('[data-testid="share-button"]').exists()).toBe(true)
  })
  it('never invents data: no IMDb, no empty values', async () => {
    const w = mount(TgDetailsPanel, { props: { kind: 'series' as const, id: ID, title: 'X' }, global: { plugins: [router()], stubs } }); await flushPromises()
    expect(w.text()).not.toContain('IMDb'); expect(w.find('.tg-meta').exists()).toBe(false); expect(w.find('.tg-genres').exists()).toBe(false); expect(w.find('[data-testid="tg-more"]').exists()).toBe(false)
  })
  it('«Показать полностью» expands the 4-line description and «Свернуть» folds it', async () => {
    const w = mount(TgDetailsPanel, { props: base, global: { plugins: [router()], stubs } }); await flushPromises()
    expect(w.get('[data-testid="tg-overview"]').classes()).not.toContain('expanded')
    await w.get('[data-testid="tg-more"]').trigger('click'); expect(w.get('[data-testid="tg-overview"]').classes()).toContain('expanded'); expect(w.get('[data-testid="tg-more"]').text()).toContain('Свернуть')
  })
  it('keeps every row inside 320–430 px (min-width:0, wrapping) and the description clamped to 4 lines', () => {
    expect(panelSource).toMatch(/\.tg-details\{[^}]*max-width:100%;min-width:0/)
    expect(panelSource).toMatch(/-webkit-line-clamp:4/)
    expect(panelSource).toMatch(/\.tg-meta\{[^}]*flex-wrap:wrap/)
    expect(panelSource).toMatch(/\.tg-genres\{[^}]*flex-wrap:wrap/)
  })
  it('the player is not part of it (VideoPlayer source untouched by 0.5.8)', () => {
    expect(panelSource).not.toMatch(/import[^\n]*VideoPlayer/)
    expect(videoPlayerSource).not.toMatch(/0\.5\.8/)
  })
})

describe('🔖 KINOSOTA Kinoteka (catalog API)', () => {
  it('a guest gets the sign-in window and the title is saved right after signing in', async () => {
    const w = mount(CatalogLibraryButton, { props: { kind: 'movie', id: ID } }); await flushPromises()
    expect(libraryApi.membership).not.toHaveBeenCalled()
    await w.get('button').trigger('click')
    expect(useAuthModal().state.value.open).toBe(true); expect(libraryApi.set).not.toHaveBeenCalled()
    vi.mocked(libraryApi.membership).mockResolvedValue({ saved: [`movie:${ID}`] })
    auth.setToken('cookie-session'); await completeAuthModal(); await flushPromises()
    expect(libraryApi.set).toHaveBeenCalledWith('movie', ID, true, 'catalog')
    expect(w.get('button').attributes('aria-pressed')).toBe('true')
  })
  it('a signed-in viewer reads and toggles the catalog bookmark of a series', async () => {
    auth.setToken('cookie-session'); vi.mocked(libraryApi.membership).mockResolvedValue({ saved: [`series:${ID}`] })
    const w = mount(CatalogLibraryButton, { props: { kind: 'series', id: ID } }); await flushPromises()
    expect(libraryApi.membership).toHaveBeenCalledWith([`series:${ID}`], 'catalog'); expect(w.get('button').attributes('aria-pressed')).toBe('true')
    vi.mocked(libraryApi.set).mockResolvedValue({ saved: false }); await w.get('button').trigger('click'); await flushPromises()
    expect(libraryApi.set).toHaveBeenCalledWith('series', ID, false, 'catalog'); expect(w.get('button').attributes('aria-pressed')).toBe('false')
  })
})

describe('🔗 Share', () => {
  const nav = navigator as any
  afterEach(() => { delete nav.share; delete nav.canShare })
  it('uses the system share sheet when available', async () => {
    nav.share = vi.fn().mockResolvedValue(undefined)
    const w = mount(ShareButton, { props: { title: 'Дюна', url: 'https://example.test/movies/1' } }); await w.get('button').trigger('click'); await flushPromises()
    expect(nav.share).toHaveBeenCalledWith({ title: 'Дюна', url: 'https://example.test/movies/1' })
  })
  it('otherwise copies the link and says «Ссылка скопирована»', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined); Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const w = mount(ShareButton, { props: { title: 'Дюна', url: 'https://example.test/movies/1' } }); await w.get('button').trigger('click'); await flushPromises()
    expect(writeText).toHaveBeenCalledWith('https://example.test/movies/1'); expect(toastMessage.value).toBe('Ссылка скопирована')
  })
})
