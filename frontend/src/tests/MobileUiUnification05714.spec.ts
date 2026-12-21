/**
 * 0.5.7.14 — one mobile UI for both catalogues (TZ-mobile-ui-unification-and-tg-posters.md):
 * shared 4-hour hero, shared quick chips, the burger menu of burger-menu-ref.jpg, swipe rails in the torrent home,
 * the rail order Новинки → Популярное → genres in both homes, and the «only 2 posters» fix.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import mainSource from '@/views/MainCatalogView.vue?raw'
import torrentsSource from '@/views/TorrentCatalogView.vue?raw'
import heroSource from '@/components/CatalogHero.vue?raw'
import railSource from '@/components/CatalogRail.vue?raw'
import movieRailSource from '@/components/MovieRail.vue?raw'
import drawerSource from '@/components/MobileMenuDrawer.vue?raw'
import { defineComponent, nextTick } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { heroSlot, msUntilNextSlot, nextSlotAt, pickForSlot, HERO_SLOT_MS } from '@/utils/heroRotation'
import { TORRENT_HOME_GENRES, TORRENT_MOVIE_GENRES, TORRENT_TV_GENRES, TORRENT_GENRES_URL } from '@/utils/torrentGenres'
import MovieCard from '@/components/MovieCard.vue'
import MovieRail from '@/components/MovieRail.vue'
import QuickCategories from '@/components/QuickCategories.vue'
import MobileMenuDrawer from '@/components/MobileMenuDrawer.vue'
import type { MovieSummary } from '@/types/movie'

const movie = (id: string, poster: string | null = `/media/posters/${id}.jpg`): MovieSummary => ({ id, type: 'movie', title: `Фильм ${id}`, original_title: '', year: 2026, poster, rating: 7, runtime: 100, quality: 'HD', status: 'available', genres: [] })
const SOURCES: Record<string, string> = { 'views/MainCatalogView.vue': mainSource, 'views/TorrentCatalogView.vue': torrentsSource, 'components/CatalogHero.vue': heroSource, 'components/CatalogRail.vue': railSource, 'components/MovieRail.vue': movieRailSource, 'components/MobileMenuDrawer.vue': drawerSource }
const read = (path: string) => SOURCES[path]!

/** An IntersectionObserver that never reports an intersection — the iOS WebKit failure mode the TZ names. */
class SilentObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } }
const realIO = globalThis.IntersectionObserver
const stage = () => ({ app: null as VueWrapper | null })
let ctx = stage()
afterEach(() => { ctx.app?.unmount(); ctx = stage(); (globalThis as any).IntersectionObserver = realIO; vi.restoreAllMocks(); vi.useRealTimers() })

function router(path = '/') {
  const r = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: { template: '<p/>' } }, { path: '/movies', component: { template: '<p/>' } },
    { path: '/movies/:id/:slug?', component: { template: '<p/>' } }, { path: '/series', component: { template: '<p/>' } },
    { path: '/genres', component: { template: '<p/>' } }, { path: '/torrents', name: 'torrent-catalog', component: { template: '<p/>' } },
    { path: '/torrents/library', component: { template: '<p/>' } }, { path: '/torrents/:kind/:id', component: { template: '<p/>' } },
    { path: '/profile', component: { template: '<p/>' } }, { path: '/login', component: { template: '<p/>' } }, { path: '/register', component: { template: '<p/>' } },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: { template: '<p/>' } },
  ] })
  void r.push(path)
  return r
}

describe('4-hour hero rotation (both catalogues)', () => {
  const pool = ['c', 'a', 'b', 'd', 'e'].map(id => movie(id))
  it('picks the same title for the whole slot, whatever the API order', () => {
    const t = Date.UTC(2026, 11, 21, 8, 0, 0)
    expect(pickForSlot(pool, heroSlot(t))!.id).toBe(pickForSlot([...pool].reverse(), heroSlot(t + 3.9 * 3600e3))!.id)
  })
  it('changes the title at the next 4-hour UTC boundary', () => {
    const t = Date.UTC(2026, 11, 21, 11, 59, 59)
    expect(nextSlotAt(t)).toBe('2026-12-21T12:00:00.000Z')
    expect(msUntilNextSlot(t)).toBe(1000)
    expect(pickForSlot(pool, heroSlot(t))!.id).not.toBe(pickForSlot(pool, heroSlot(t + 1000))!.id)
  })
  it('walks the whole pool slot by slot and never picks from an empty pool', () => {
    const seen = new Set(Array.from({ length: pool.length }, (_, i) => pickForSlot(pool, 1000 + i)!.id))
    expect(seen.size).toBe(pool.length)
    expect(pickForSlot([], 5)).toBeNull()
    expect(HERO_SLOT_MS).toBe(4 * 3600 * 1000)
  })
  it('both homes render the one CatalogHero; the mascot ShowcaseHero is gone from the TG home', () => {
    const main = read('views/MainCatalogView.vue'), torrents = read('views/TorrentCatalogView.vue')
    expect(main).toContain('<CatalogHero')
    expect(main).not.toContain('<ShowcaseHero')
    expect(torrents).toContain('<CatalogHero')
    expect(torrents).not.toContain('class="torrent-hero"')
    expect(read('components/CatalogHero.vue')).toContain('Новая история каждые 4 часа')
  })
})

describe('posters: «only 2 posters load» (WebKit error on a src-less <img>)', () => {
  it('a card waiting for its poster renders no src-less <img> and never the error fallback', async () => {
    ;(globalThis as any).IntersectionObserver = SilentObserver
    ctx.app = mount(MovieCard, { props: { movie: movie('m1') }, global: { plugins: [router()] } })
    await flushPromises()
    expect(ctx.app.find('img.poster-img').exists()).toBe(false)
    expect(ctx.app.find('.poster-pending').exists()).toBe(true)
    expect(ctx.app.find('.poster-fallback').exists()).toBe(false)
  })
  it('an error event from an <img> without src (what WebKit fires) is ignored; a real failed URL still falls back', async () => {
    ctx.app = mount(MovieCard, { props: { movie: movie('m2'), eager: true }, global: { plugins: [router()] } })
    await flushPromises()
    const img = ctx.app.get('img.poster-img')
    const el = img.element as HTMLImageElement
    const src = el.getAttribute('src')!
    el.removeAttribute('src')
    await img.trigger('error')
    expect(ctx.app.find('.poster-fallback').exists()).toBe(false)
    el.setAttribute('src', src)
    await img.trigger('error')
    expect(ctx.app.find('.poster-fallback').exists()).toBe(true)
  })
  it('more than 2 rail posters load although the IntersectionObserver never fires (geometric sweep), the rest on swipe', async () => {
    ;(globalThis as any).IntersectionObserver = SilentObserver
    let offset = 0
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const box = (left: number, width: number) => ({ left, right: left + width, width, top: 0, bottom: 200, height: 200, x: left, y: 0, toJSON() {} }) as DOMRect
      if (this.classList.contains('rail-track')) return box(0, 390)
      const item = this.closest('.rail-item')
      if (item) return box([...item.parentElement!.children].indexOf(item) * 130 - offset, 120)
      return box(0, 0)
    })
    const movies = Array.from({ length: 16 }, (_, i) => movie(`p${i}`))
    ctx.app = mount(MovieRail, { props: { title: 'Новинки', movies, eager: true }, global: { plugins: [router()] } })
    await flushPromises(); await new Promise(r => setTimeout(r, 40)); await nextTick()
    const loaded = () => ctx.app!.findAll('img.poster-img').filter(i => i.attributes('src')).length
    // track 390 px + 1.5 widths (585 px) on the right: cards at 0..910 px -> 8 posters, not 2
    expect(loaded()).toBe(8)
    expect(ctx.app.findAll('.poster-fallback')).toHaveLength(0)
    offset = 900
    ctx.app.get('.rail-track').element.dispatchEvent(new Event('scroll'))
    await new Promise(r => setTimeout(r, 40)); await nextTick()
    expect(loaded()).toBe(15)
    offset = 1300
    ctx.app.get('.rail-track').element.dispatchEvent(new Event('scroll'))
    await new Promise(r => setTimeout(r, 40)); await nextTick()
    expect(loaded()).toBe(16)
    expect(ctx.app.findAll('img.poster-img').every(i => !!i.attributes('src'))).toBe(true)
  })
})

describe('swipe rails and order in BOTH homes', () => {
  it('the torrent home uses the shared swipe rail and hides no card (no nth-child(n+5))', () => {
    const torrents = read('views/TorrentCatalogView.vue')
    expect(torrents).not.toContain('nth-child(n+5)')
    expect(torrents).toContain('<CatalogRail')
    expect(read('components/CatalogRail.vue')).toContain('scroll-snap-type: x mandatory')
    expect(read('components/MovieRail.vue')).toContain('<CatalogRail')
  })
  it('TG home: Новинки, then Популярное (collections.popular), then the genre rails', () => {
    const main = read('views/MainCatalogView.vue')
    const newest = main.indexOf(":movies=\"collections.newest\""), popular = main.indexOf(":movies=\"collections.popular\""), genres = main.indexOf('v-for="genreItem in genreCollections"')
    expect(newest).toBeGreaterThan(0)
    expect(popular).toBeGreaterThan(newest)
    expect(genres).toBeGreaterThan(popular)
  })
  it('torrent genre shelves follow the TG alphabetical genre order, every one a real TMDB film genre', () => {
    const names = TORRENT_HOME_GENRES.map(g => g.name)
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'ru')))
    expect(names[0]).toBe('Боевик')
    expect(TORRENT_HOME_GENRES.every(g => TORRENT_MOVIE_GENRES.includes(g))).toBe(true)
    expect(names).not.toContain('Телефильм')
  })
})

describe('QuickCategories under the hero of both catalogues', () => {
  const QC = defineComponent({ components: { QuickCategories }, props: ['mode'], template: '<QuickCategories :mode="mode" />' })
  it.each(['catalog', 'torrents'])('%s: ten chips in the same order, no broken route', async mode => {
    const r = router(); await r.isReady()
    ctx.app = mount(QC, { props: { mode }, global: { plugins: [r] } })
    const links = ctx.app.findAll('.quick-categories a')
    expect(links.map(a => a.text())).toEqual(['Новинки', 'Популярное', 'Фильмы', 'Сериалы', 'Боевик', 'Комедия', 'Фантастика', 'Ужасы', 'Триллер', 'Все жанры'])
    for (const a of links) {
      const href = a.attributes('href')!
      const resolved = r.resolve(href)
      expect(resolved.name).not.toBe('not-found')
      if (mode === 'torrents') {
        expect(resolved.path).toBe('/torrents')
        // only the parameters TorrentCatalogView understands, with real values
        for (const [key, value] of Object.entries(resolved.query)) {
          expect(['kind', 'genre', 'year', 'view']).toContain(key)
          if (key === 'kind') expect(['movie', 'tv']).toContain(value)
          if (key === 'genre') expect(TORRENT_MOVIE_GENRES.some(g => String(g.id) === value)).toBe(true)
          if (key === 'year') expect(value).toMatch(/^\d{4}$/)
          if (key === 'view') expect(value).toBe('genres')
        }
      } else expect(href.startsWith('/torrents')).toBe(false)
    }
  })
  it('the torrent home renders the chips in torrent mode under its hero', () => {
    const torrents = read('views/TorrentCatalogView.vue')
    expect(torrents).toContain('<QuickCategories mode="torrents" />')
    expect(torrents.indexOf('<CatalogHero')).toBeLessThan(torrents.indexOf('<QuickCategories mode="torrents" />'))
    expect(TORRENT_GENRES_URL).toBe('/torrents?view=genres')
    expect(TORRENT_TV_GENRES.length).toBe(16)
  })
})

describe('burger menu 1:1 with burger-menu-ref.jpg', () => {
  async function open(path: string) {
    const r = router(path); await r.isReady()
    ctx.app = mount(MobileMenuDrawer, { props: { torrentMode: path.startsWith('/torrents'), query: '' }, global: { plugins: [r] } })
    await flushPromises()
    return ctx.app
  }
  it('KINOSOTA mode: brand + ×, search pill, «Каталоги», yellow KINOSOTA segment, one list, divider, account', async () => {
    const w = await open('/')
    expect(w.find('.menu-head .cinema-brand').text()).toBe('KINOSOTA')
    expect(w.find('[data-testid="menu-close"]').exists()).toBe(true)
    expect(w.find('.menu-search input').attributes('placeholder')).toBe('Поиск фильмов, сериалов...')
    expect(w.find('.menu-caption').text()).toBe('Каталоги')
    const k = w.get('[data-testid="switch-kinosota"]'), t = w.get('[data-testid="switch-torrents"]')
    expect(k.text()).toBe('KINOSOTAФильмы и сериалы')
    expect(t.text()).toBe('ТоррентыРаздачи и magnet-ссылки')
    expect(k.classes()).toContain('active'); expect(t.classes()).not.toContain('active')
    expect(k.attributes('href')).toBe('/'); expect(t.attributes('href')).toBe('/torrents')
    const rows = w.findAll('nav.mobile-nav .menu-row')
    expect(rows.map(r => r.text())).toEqual(['Главная', 'Фильмы', 'Сериалы', 'Жанры', 'ТВ'])
    expect(rows.slice(0, 4).map(r => r.attributes('href'))).toEqual(['/', '/movies', '/series', '/genres'])
    expect(rows[0]!.classes()).toContain('active')
    expect(w.find('.menu-divider').exists()).toBe(true)
  })
  it('Torrent mode: the yellow segment moves to Торренты and the same list leads into the torrent catalogue', async () => {
    const w = await open('/torrents?kind=tv')
    expect(w.get('[data-testid="switch-torrents"]').classes()).toContain('active')
    expect(w.get('[data-testid="switch-kinosota"]').classes()).not.toContain('active')
    const rows = w.findAll('nav.mobile-nav .menu-row')
    expect(rows.map(r => r.text())).toEqual(['Главная', 'Фильмы', 'Сериалы', 'Жанры', 'ТВ'])
    expect(rows.slice(0, 4).map(r => r.attributes('href'))).toEqual(['/torrents', '/torrents?kind=movie', '/torrents?kind=tv', '/torrents?view=genres'])
    expect(rows[2]!.classes()).toContain('active')
  })
  it('Выйти is the red row, × / backdrop / Escape close, ТВ opens the TV dialog', async () => {
    const css = read('components/MobileMenuDrawer.vue')
    expect(css).toMatch(/\.menu-row\.logout, \.menu-row\.logout \.row-icon \{ color: var\(--menu-red\); \}/)
    expect(css).toContain('--menu-red: #e5544b')
    const w = await open('/')
    await w.get('[data-testid="menu-close"]').trigger('click')
    await w.get('.menu-backdrop').trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(w.emitted('close')).toHaveLength(3)
    await w.get('[data-testid="header-tv-mobile"]').trigger('click')
    expect(w.emitted('tv')).toHaveLength(1)
  })
})
