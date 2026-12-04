import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { nextTick } from 'vue'

const api = vi.hoisted(() => ({
  getMovie: vi.fn(),
  getSeriesDetail: vi.fn(),
  detail: vi.fn(),
  sources: vi.fn(),
  membership: vi.fn(),
  set: vi.fn(),
  prepareSource: vi.fn(),
  discover: vi.fn(),
  rebuild: vi.fn(),
}))

vi.mock('@/api/client', () => ({ apiClient: { getMovie: api.getMovie, getSeriesDetail: api.getSeriesDetail }, adRequest: vi.fn() }))
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return { ...actual, torrentsApi: { detail: api.detail }, torrentPlaybackApi: { sources: api.sources, prepareSource: api.prepareSource, discover: api.discover, rebuild: api.rebuild } }
})
vi.mock('@/api/library', () => ({ libraryApi: { membership: api.membership, set: api.set } }))

import TvDetailsModal from '@/views/tv/TvDetailsModal.vue'
import { containsEmoji } from '@/views/tv/tvIcons'
import { isCardSaved, resetLibraryFlags } from '@/views/tv/tvLibraryFlags'

const source = (id: string, quality: string, seeders: number, extra: Record<string, unknown> = {}) => ({
  source_id: id, title: `Release ${quality}`, quality, source_type: 'WEB-DL', languages: ['ru'], seeders, size_bytes: 8 * 1024 ** 3,
  state: 'ready', progress: 1, start_ms: null, default: false, episodes: [], file_count: 1, ...extra,
})

function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  window.dispatchEvent(event)
  return event
}

let router: Router
let wrapper: VueWrapper | undefined

async function mountDetails(query: Record<string, string>) {
  await router.push({ path: '/tv/details', query })
  wrapper = mount(TvDetailsModal, { global: { plugins: [router] }, attachTo: document.body })
  for (let i = 0; i < 3; i++) { await flushPromises(); await nextTick() }
  return wrapper
}

const focused = () => wrapper!.findAll('.tv-focused').map(el => el.attributes('data-tv-key'))
const at = () => ({ path: router.currentRoute.value.path, query: router.currentRoute.value.query })

describe('TvDetailsModal.vue', () => {
  beforeEach(async () => {
    Element.prototype.scrollIntoView = vi.fn()
    for (const fn of Object.values(api)) fn.mockReset()
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'Матрица', original_title: 'The Matrix', year: 1999, rating: 8.7, runtime: 136, poster: 'https://img/p.jpg', backdrop: 'https://img/b.jpg', overview: 'Нео выбирает таблетку', genres: [{ id: 1, name: 'Фантастика', slug: 'sf' }], quality: null, status: 'ready' })
    api.getSeriesDetail.mockResolvedValue({ id: 's1', title: 'Тьма', original_title: 'Dark', year: 2017, rating: 8.8, poster_url: null, backdrop_url: 'https://img/dark.jpg', overview: '', genres: [], seasons: [
      { id: 'se2', season_number: 2, episodes: [{ id: 'e21', episode_number: 1, title: 'Начало и конец', overview: null, file_size: null, mime_type: null }] },
      { id: 'se1', season_number: 1, episodes: [
        { id: 'e12', episode_number: 2, title: 'Ложь', overview: null, file_size: null, mime_type: null },
        { id: 'e11', episode_number: 1, title: 'Секреты', overview: null, file_size: null, mime_type: null },
      ] },
    ] })
    api.detail.mockResolvedValue({ tmdb_id: 550, kind: 'movie', title: 'Бойцовский клуб', original_title: 'Fight Club', year: 1999, overview: 'Тайлер Дёрден', poster: null, backdrop: 'https://img/fc.jpg', rating: 8.4, runtime: 139, playback_available: false, genres: [{ id: 18, name: 'драма' }], director_list: [{ name: 'Дэвид Финчер', photo: null }] })
    api.sources.mockResolvedValue({ allowed: true, selected_source_id: null, episodes: [], sources: [
      source('s720', '720p', 300), source('s4k', '2160p', 40, { title: 'Fight Club 2160p HDR' }), source('s1080', '1080p', 900, { voices: ['Дубляж', 'МВО'] }),
    ] })
    api.membership.mockResolvedValue({ saved: [] })
    api.set.mockResolvedValue({ saved: true })
    router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/tv/details', component: TvDetailsModal },
      { path: '/:any(.*)*', component: { render: () => null } },
    ] })
    await router.push('/tv')
    await router.isReady()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
  })

  it('catalogue film: backdrop, facts, «Смотреть фильм» in focus, OK starts the player (never a blind start from the shelf)', async () => {
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(api.getMovie).toHaveBeenCalledWith('m1')
    expect(wrapper!.get('[data-testid="tv-details-title"]').text()).toBe('Матрица')
    expect(wrapper!.text()).toContain('The Matrix')
    const facts = wrapper!.get('[data-testid="tv-details-facts"]').text()
    expect(facts).toContain('8.7')
    expect(facts).toContain('1999')
    expect(facts).toContain('2 ч 16 мин')
    expect(facts).toContain('Фантастика')
    expect(wrapper!.get('.tv-details-bg').attributes('src')).toBe('https://img/b.jpg')
    expect(wrapper!.get('[data-testid="tv-details-watch"]').text()).toContain('Смотреть фильм')
    expect(focused()).toEqual(['actions:0'])
    expect(wrapper!.find('[data-testid="tv-details-sources"]').exists()).toBe(false)
    press('Enter'); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'catalog', kind: 'movie', id: 'm1' } })
  })

  it('catalogue film: the same panel style as the torrent card, but honest: the real file, no language / audio choice', async () => {
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'Дьявол носит Prada 2', original_title: '', year: 2026, rating: 7, runtime: 120, poster: null, backdrop: null, overview: '', genres: [], quality: 'HD', file_size: 6 * 1024 ** 3 })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(wrapper!.get('[data-testid="tv-details-catalog-selected"]').text()).toBe('✓ Источник: каталог KINOSOTA · HD · 6.0 ГБ')
    expect(wrapper!.get('[data-testid="tv-details-catalog-ready"]').text()).toBe('Готово к просмотру')
    expect(wrapper!.get('[data-testid="tv-details-catalog-panel"]').classes()).toContain('tv-details-panel')
    // nothing to choose: no quality / language / audio chips and no extra remote rows
    expect(wrapper!.find('[data-testid="tv-details-quality"]').exists()).toBe(false)
    expect(wrapper!.find('[data-testid="tv-details-language"]').exists()).toBe(false)
    expect(wrapper!.find('[data-testid="tv-details-audio"]').exists()).toBe(false)
    expect(wrapper!.find('[data-testid="tv-details-panel"]').exists()).toBe(false)
    // the unified panel keeps the «🔊 Аудио» button, empty and inactive (no invented tracks)
    const audio = wrapper!.get('[data-testid="tv-details-catalog-audio"]')
    expect(audio.text()).toBe('Аудио')
    // 0.4.2: the button is alive: focusable, opens the popup with the one honest default track (nothing invented)
    expect(audio.attributes('disabled')).toBeUndefined()
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['audio:0'])
    press('Enter'); await nextTick()
    const options = wrapper!.findAll('[data-testid="tv-audio-option"]')
    expect(wrapper!.find('[data-testid="tv-audio-modal"]').exists()).toBe(true)
    expect(options).toHaveLength(1)
    expect(options[0].text()).toContain('Дорожка по умолчанию')
    press('Escape'); await nextTick()
    expect(wrapper!.find('[data-testid="tv-audio-modal"]').exists()).toBe(false)
    expect(focused()).toEqual(['audio:0'])
  })

  it('catalogue series: the panel names the focused episode and its real size; still no language / audio choice', async () => {
    api.getSeriesDetail.mockResolvedValue({ id: 's1', title: 'Тьма', original_title: 'Dark', year: 2017, rating: 8.8, poster_url: null, backdrop_url: null, overview: '', genres: [], seasons: [
      { id: 'se1', season_number: 1, episodes: [
        { id: 'e11', episode_number: 1, title: 'Секреты', overview: null, file_size: 5 * 1024 ** 3, mime_type: null },
        { id: 'e12', episode_number: 2, title: 'Ложь', overview: null, file_size: 4 * 1024 ** 3, mime_type: null },
      ] },
    ] })
    await mountDetails({ src: 'catalog', kind: 'series', id: 's1' })
    expect(wrapper!.get('[data-testid="tv-details-catalog-selected"]').text()).toBe('✓ Источник: каталог KINOSOTA · S1 · Серия 1 · 5.0 ГБ')
    press('ArrowDown'); press('ArrowDown'); press('ArrowDown'); press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['episodes:1'])
    expect(wrapper!.get('[data-testid="tv-details-catalog-selected"]').text()).toBe('✓ Источник: каталог KINOSOTA · S1 · Серия 2 · 4.0 ГБ')
    expect(wrapper!.find('[data-testid="tv-details-language"]').exists()).toBe(false)
  })

  it('catalogue series: seasons strip and episodes carousel; OK on an episode plays exactly it', async () => {
    await mountDetails({ src: 'catalog', kind: 'series', id: 's1' })
    expect(wrapper!.findAll('[data-testid^="tv-details-season-"]').map(el => el.text())).toEqual(['Сезон 1', 'Сезон 2'])
    expect(wrapper!.findAll('.tv-details-episode').map(el => el.text())).toEqual(['1Секреты', '2Ложь'])
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['audio:0'])   // rows follow the visual order: the sound button sits above the seasons
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['seasons:0'])
    press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['seasons:1'])
    expect(wrapper!.findAll('.tv-details-episode').map(el => el.text())).toEqual(['1Начало и конец'])
    press('ArrowLeft'); await nextTick()
    press('ArrowDown'); await nextTick()
    press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['episodes:1'])
    press('Enter'); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'catalog', kind: 'series', id: 's1', ep: 'e12' } })
  })

  it('catalogue series: «Смотреть» starts the first episode of the chosen season', async () => {
    await mountDetails({ src: 'catalog', kind: 'series', id: 's1' })
    press('Enter'); await flushPromises()
    expect(at().query).toEqual({ src: 'catalog', kind: 'series', id: 's1', ep: 'e11' })
  })

  it('torrent release: the site panel (quality chips, language chips, Audio, chosen release, ready line); the chosen release goes to the player', async () => {
    api.sources.mockResolvedValue({ allowed: true, selected_source_id: null, episodes: [], sources: [
      source('s720', '720p', 300), source('s4k', '2160p', 40, { title: 'Fight Club 2160p HDR', start_ms: 4266 }), source('s1080', '1080p', 900, { voices: ['Дубляж', 'МВО'] }),
      source('s1080en', '1080p', 200, { languages: ['en'], voices: ['Original'] }),
    ] })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    expect(api.detail).toHaveBeenCalledWith('movie', '550')
    expect(api.sources).toHaveBeenCalledWith('movie', 550)
    expect(wrapper!.text()).toContain('Режиссёр: Дэвид Финчер')
    expect(wrapper!.get('[data-testid="tv-details-facts"]').text()).toContain('TMDB')
    // as the site: four quality chips (a missing one is struck out), RU / UA / EN and «Аудио», the chosen release and its readiness
    const chips = (id: string) => wrapper!.findAll(`[data-testid="tv-details-${id}"] .tv-details-pill`).map(el => el.text())
    expect(chips('quality')).toEqual(['2160p WEB-DL', '1080p WEB-DL', '720p WEB-DL', '480p'])
    expect(wrapper!.get('[data-testid="tv-details-q-1"]').classes()).toContain('off')
    expect(chips('language')).toEqual(['RU', 'UA', 'EN', 'Аудио'])
    expect(wrapper!.get('[data-testid="tv-details-l-uk"]').classes()).toContain('off')
    expect(wrapper!.get('[data-testid="tv-details-selected"]').text()).toBe('✓ Выбрано: 4K HDR WEB-DL · ▲ 40 сидов · 8.0 ГБ')
    expect(wrapper!.get('[data-testid="tv-details-ready"]').text()).toBe('Готово: старт 4266 мс')

    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['quality:0'])
    await wrapper!.get('[data-testid="tv-details-q-3"]').trigger('click')  // 1080p: the best release of that quality in the chosen language
    expect(wrapper!.get('[data-testid="tv-details-q-3"]').classes()).toContain('active')
    expect(wrapper!.get('[data-testid="tv-details-selected"]').text()).toContain('1080p WEB-DL · ▲ 900 сид')
    await wrapper!.get('[data-testid="tv-details-l-en"]').trigger('click')  // EN: the English release of the same quality
    expect(wrapper!.get('[data-testid="tv-details-l-en"]').classes()).toContain('active')
    expect(wrapper!.get('[data-testid="tv-details-selected"]').text()).toContain('▲ 200 сид')
    await wrapper!.get('[data-testid="tv-details-audio"]').trigger('click')  // «Аудио» opens the central «Выбор аудиодорожки» with the other voice-overs of this quality
    const listed = wrapper!.findAll('[data-testid="tv-audio-option"]')
    expect(listed).toHaveLength(2)
    expect(listed[0].classes()).toContain('active')
    expect(listed[0].text()).toContain('Original')
    expect(listed[1].text()).toContain('▲ 900 сидов')
    expect(wrapper!.get('[data-testid="tv-audio-modal"]').text()).toContain('Дубляж, МВО')
    press('ArrowDown'); press('Enter'); await nextTick()
    expect(wrapper!.find('[data-testid="tv-audio-modal"]').exists()).toBe(false)
    expect(wrapper!.get('[data-testid="tv-notice"]').text()).toBe('Озвучка: Дубляж, МВО')
    expect(wrapper!.get('[data-testid="tv-details-l-ru"]').classes()).toContain('active')
    wrapper!.get('[data-testid="tv-details-q-1"]').element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); await nextTick()  // a missing quality changes nothing (a real pointer click: detail >= 1)
    expect(wrapper!.get('[data-testid="tv-notice"]').text()).toBe('Такого качества нет')
    expect(wrapper!.get('[data-testid="tv-details-q-3"]').classes()).toContain('active')
    press('Escape'); await nextTick()
    expect(focused()).toEqual(['actions:0'])
    press('Enter'); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550', source: 's1080' } })
  })

  it('torrent series: seasons and episodes from the sources; OK on an episode plays it with a source holding it', async () => {
    api.detail.mockResolvedValue({ tmdb_id: 1399, kind: 'tv', title: 'Игра престолов', original_title: 'Game of Thrones', year: 2011, overview: '', poster: null, backdrop: null, rating: 8.5, playback_available: false })
    api.sources.mockResolvedValue({ allowed: true, selected_source_id: 'pack1', episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }, { season: 2, episode: 1 }], sources: [
      source('pack1', '1080p', 500, { episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] }),
      source('pack2', '720p', 100, { episodes: [{ season: 2, episode: 1 }] }),
    ] })
    await mountDetails({ src: 'torrent', kind: 'tv', id: '1399' })
    expect(wrapper!.findAll('[data-testid^="tv-details-season-"]').map(el => el.text())).toEqual(['Сезон 1', 'Сезон 2'])
    press('ArrowDown'); press('ArrowDown'); press('ArrowDown'); press('ArrowDown'); press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['episodes:1'])
    expect(wrapper!.get('[data-testid="tv-details-selected"]').text()).toContain('1080p')  // only the pack that holds the chosen episode
    press('Enter'); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'torrent', kind: 'tv', id: '1399', season: '1', episode: '2', source: 'pack1' } })
  })

  it('«В закладки / Кинотеку» saves a torrent title in the account library', async () => {
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    expect(api.membership).toHaveBeenCalledWith(['movie:550'])
    press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['actions:1'])
    press('Enter'); await flushPromises(); await nextTick()
    expect(api.set).toHaveBeenCalledWith('movie', 550, true)
    expect(wrapper!.get('[data-testid="tv-details-bookmark"]').text()).toContain('В Кинотеке')
  })

  it('no sources yet: «Смотреть» still starts the best available release', async () => {
    api.sources.mockRejectedValue(new Error('discovering'))
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    expect(wrapper!.find('[data-testid="tv-details-no-sources"]').exists()).toBe(true)
    press('Enter'); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550' } })
  })

  it('catalogue title: the bookmark lives in the ISOLATED catalogue Kinoteka by its UUID (membership read, toggle writes it)', async () => {
    api.getMovie.mockResolvedValue({ id: 'm1', tmdb_id: 603, title: 'Матрица', original_title: '', year: 1999, rating: 8, runtime: 100, poster: null, backdrop: null, overview: '', genres: [], quality: 'HD', file_size: 0 })
    api.membership.mockResolvedValue({ saved: ['movie:m1'] })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(api.membership).toHaveBeenCalledWith(['movie:m1'], 'catalog')
    expect(wrapper!.get('[data-testid="tv-details-bookmark"]').text()).toContain('В Кинотеке')
    expect(wrapper!.find('[data-testid="tv-details-rebuild"]').exists()).toBe(false)
    api.set.mockResolvedValue({ saved: false })
    press('ArrowRight'); press('Enter'); await flushPromises()
    expect(api.set).toHaveBeenCalledWith('movie', 'm1', false, 'catalog')
    expect(wrapper!.get('[data-testid="tv-details-bookmark"]').text()).toContain('В Кинотеку')
  })

  it('a catalogue title WITHOUT a TMDB id still has a working bookmark, and the poster flag key matches', async () => {
    api.membership.mockResolvedValue({ saved: [] })
    api.set.mockResolvedValue({ saved: true })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(api.membership).toHaveBeenCalledWith(['movie:m1'], 'catalog')
    const bookmark = wrapper!.get('[data-testid="tv-details-bookmark"]')
    expect(bookmark.text()).toContain('В Кинотеку')
    press('ArrowRight'); press('Enter'); await flushPromises()
    expect(api.set).toHaveBeenCalledWith('movie', 'm1', true, 'catalog')
    expect(wrapper!.get('[data-testid="tv-details-bookmark"]').text()).toContain('В Кинотеке')
    expect(isCardSaved({ librarySource: 'catalog', libraryKind: 'movie', catalogId: 'm1' } as never)).toBe(true)
  })

  it('a catalogue series uses kind=series in the catalogue Kinoteka', async () => {
    api.membership.mockResolvedValue({ saved: [] })
    await mountDetails({ src: 'catalog', kind: 'series', id: 's1' })
    expect(api.membership).toHaveBeenCalledWith(['series:s1'], 'catalog')
  })

  it('episodes show three colours (watched grey, new yellow, current highlighted) and open on the episode to continue', async () => {
    localStorage.setItem('kinosota:tv-episodes:v1', JSON.stringify({ 'catalog:s1': { w: ['1-1'], last: '1-1', t: 1 } }))
    await mountDetails({ src: 'catalog', kind: 'series', id: 's1' })
    const episode = (n: number) => wrapper!.get(`[data-testid="tv-details-episode-1-${n}"]`)
    expect(episode(1).classes()).toContain('watched')
    expect(episode(2).classes()).toEqual(expect.arrayContaining(['current']))  // the finished episode hands the highlight to the next one
    expect(episode(2).find('.tv-details-ep-play svg').exists()).toBe(true)
    expect(focused()).toEqual(['episodes:1'])
    press('Enter'); await flushPromises()
    expect(at().query).toEqual({ src: 'catalog', kind: 'series', id: 's1', ep: 'e12' })
    localStorage.clear()
  })

  it('episodes without saved progress are all «new»', async () => {
    localStorage.clear()
    await mountDetails({ src: 'catalog', kind: 'series', id: 's1' })
    expect(wrapper!.findAll('.tv-details-episode.fresh')).toHaveLength(2)
    expect(wrapper!.findAll('.tv-details-episode.watched, .tv-details-episode.current')).toHaveLength(0)
    expect(focused()).toEqual(['actions:0'])
  })

  describe('torrent preparation', () => {
    const view = (state: string, extra: Record<string, unknown> = {}, status: Record<string, unknown> = { status: 'playable', playable: true, progress: 100 }) => ({
      allowed: true, in_library: false, selected_source_id: 'c1', episodes: [], status,
      sources: [source('c1', '1080p', 50, { state, ...extra })],
    })

    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
    afterEach(() => { vi.useRealTimers() })

    it('«Смотреть» on a not ready release: library → prepare → poll every 2.5 s with a progress bar under the poster → the player opens by itself', async () => {
      api.sources
        .mockResolvedValueOnce(view('candidate', {}, { status: 'not_queued', playable: false }))
        .mockResolvedValueOnce(view('loading', {}, { status: 'loading', playable: false, progress: 75 }))
        .mockResolvedValue(view('ready', { start_ms: 1200 }))
      api.prepareSource.mockResolvedValue({ source_id: 'c1', state: 'queued', progress: 0 })
      await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
      press('Enter'); await flushPromises()
      expect(api.set).toHaveBeenCalledWith('movie', 550, true)
      expect(api.prepareSource).toHaveBeenCalledWith('c1')
      expect(router.currentRoute.value.path).toBe('/tv/details')
      const bar = wrapper!.get('[data-testid="tv-details-progress"]')
      expect(wrapper!.get('.tv-details-poster-col').element.contains(bar.element)).toBe(true)
      expect(wrapper!.get('[data-testid="tv-details-progress-percent"]').text()).toBe('75%')
      expect(wrapper!.get('[data-testid="tv-details-progress-label"]').text()).toBe('Проверка потока...')
      const calls = api.sources.mock.calls.length
      await vi.advanceTimersByTimeAsync(2499)
      expect(api.sources.mock.calls.length).toBe(calls)
      await vi.advanceTimersByTimeAsync(1); await flushPromises()
      expect(at()).toEqual({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550', source: 'c1' } })
    })

    it('Back while preparing cancels the poll for good', async () => {
      api.sources.mockResolvedValueOnce(view('candidate')).mockResolvedValue(view('loading', {}, { status: 'loading', playable: false, progress: 40 }))
      api.prepareSource.mockResolvedValue({ source_id: 'c1', state: 'queued', progress: 0 })
      await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
      press('Enter'); await flushPromises()
      expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(true)
      press('Escape'); await flushPromises()
      expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(false)
      const calls = api.sources.mock.calls.length
      await vi.advanceTimersByTimeAsync(10000); await flushPromises()
      expect(api.sources.mock.calls.length).toBe(calls)
      expect(router.currentRoute.value.path).toBe('/tv/details')
    })

    it('no sources yet but the list loaded: discover is requested instead of prepare', async () => {
      api.sources.mockResolvedValueOnce({ allowed: true, in_library: true, selected_source_id: null, episodes: [], sources: [], status: { status: 'not_queued', playable: false } })
        .mockResolvedValue(view('ready'))
      api.discover.mockResolvedValue({ result: 'queued' })
      await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
      press('Enter'); await flushPromises()
      expect(api.discover).toHaveBeenCalledWith('movie', 550)
      expect(api.prepareSource).not.toHaveBeenCalled()
      expect(at().query.source).toBe('c1')
    })

    it('«🔄» rebuilds the source and polls until the new one is ready', async () => {
      api.sources.mockResolvedValue(view('ready'))
      api.rebuild.mockResolvedValue({ ...view('ready'), rebuilding: true, rebuild: 'rebuilding' })
      await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
      const rebuildBtn = wrapper!.get('[data-testid="tv-details-rebuild"]')
      expect(rebuildBtn.attributes('aria-label')).toBe('Пересобрать источник')
      expect(rebuildBtn.text()).toContain('Пересобрать источник')
      expect(rebuildBtn.element.querySelector('.tv-sr-only')).toBeNull()
      expect(rebuildBtn.find('svg[data-icon="refresh"]').exists()).toBe(true)
      expect(containsEmoji(wrapper!.text())).toBe(false)
      press('ArrowRight'); press('ArrowRight'); await nextTick()
      expect(focused()).toEqual(['actions:2'])
      press('Enter'); await flushPromises()
      expect(api.rebuild).toHaveBeenCalledWith('movie', 550, 'c1')
      expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(true)
      api.sources.mockResolvedValue({ ...view('ready'), rebuilding: false })
      await vi.advanceTimersByTimeAsync(2500); await flushPromises()
      expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(false)
      expect(wrapper!.get('[data-testid="tv-notice"]').text()).toContain('Подобран новый источник')
      expect(router.currentRoute.value.path).toBe('/tv/details')
    })
  })

  it('seeders are declined (1 сид / 3 сида / 5 сидов); few seeders turn the line amber', async () => {
    for (const [seeders, text, tone] of [[1, '▲ 1 сид', 'low'], [3, '▲ 3 сида', 'low'], [21, '▲ 21 сид', 'ok'], [25, '▲ 25 сидов', 'ok']] as const) {
      api.sources.mockResolvedValue({ allowed: true, selected_source_id: null, episodes: [], sources: [source('x', '1080p', seeders)] })
      await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
      const line = wrapper!.get('[data-testid="tv-details-selected"]')
      expect(line.text()).toContain(text)
      expect(line.classes()).toContain(tone)
      wrapper!.unmount(); wrapper = undefined
    }
  })

  it('the audio button uses a vector icon, never an emoji', async () => {
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    const audio = wrapper!.get('[data-testid="tv-details-audio"]')
    expect(audio.find('svg[data-icon="audio"]').exists()).toBe(true)
    expect(containsEmoji(wrapper!.text())).toBe(false)
  })

  it('releases without a named language add a UND pill', async () => {
    api.sources.mockResolvedValue({ allowed: true, selected_source_id: null, episodes: [], sources: [source('u', '1080p', 50, { languages: [] }), source('r', '720p', 10)] })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    expect(wrapper!.findAll('[data-testid="tv-details-language"] .tv-details-pill').map(el => el.text())).toEqual(['RU', 'UA', 'EN', 'UND', 'Аудио'])
    expect(wrapper!.get('[data-testid="tv-details-l-und"]').classes()).toContain('active')
  })

  it('the audio popup lists the file tracks; the pick goes to the player as audio_lang / audio_track; Back closes it', async () => {
    api.sources.mockResolvedValue({ allowed: true, selected_source_id: 'a', episodes: [], sources: [source('a', '1080p', 50, { audio_tracks: [
      { index: 0, language: 'ru', title: 'Дубляж', codec: 'ac3', channels: 6 },
      { index: 1, language: 'en', title: 'Original', codec: 'aac', channels: 2 },
    ] })] })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    press('ArrowDown'); press('ArrowDown'); press('ArrowRight'); press('ArrowRight'); press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['language:3'])
    press('Enter'); await nextTick()
    const options = wrapper!.findAll('[data-testid="tv-audio-option"]')
    expect(options).toHaveLength(2)
    expect(options[0].text()).toContain('Дубляж')
    expect(options[0].text()).toContain('RU')
    expect(options[0].text()).not.toMatch(/AC3|5\.1|kbps/) // 0.4.4: no codecs / channels on TV modals
    expect(options[1].text()).not.toMatch(/AAC|2\.0/)
    press('Escape'); await nextTick()
    expect(wrapper!.find('[data-testid="tv-audio-modal"]').exists()).toBe(false)
    press('Enter'); press('ArrowDown'); press('Enter'); await nextTick()
    expect(wrapper!.get('[data-testid="tv-notice"]').text()).toBe('Озвучка: Original')
    press('Escape'); await nextTick()
    expect(focused()).toEqual(['actions:0'])
    press('Enter'); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550', source: 'a', audio_lang: 'en', audio_track: '1' } })
  })

  it('shows an error when the title cannot be loaded; Back returns to the catalogue', async () => {
    api.getMovie.mockRejectedValue(new Error('404'))
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'gone' })
    expect(wrapper!.find('[data-testid="tv-details-error"]').exists()).toBe(true)
    press('Escape'); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv')
  })

describe('0.4.1: live progress, visible button texts, SVG flags', () => {
  const live = (state: string, extra: Record<string, unknown> = {}, status: Record<string, unknown> = { status: 'loading', playable: false, progress: 40 }, flags: Record<string, unknown> = {}) => ({
    allowed: true, in_library: true, selected_source_id: 'c1', episodes: [], status, ...flags,
    sources: [source('c1', '1080p', 50, { state, ...extra })],
  })

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); resetLibraryFlags() })
  afterEach(() => { vi.useRealTimers() })

  it('opening a title that is already loading on the server shows the bar and polls by itself (no key pressed)', async () => {
    api.sources.mockResolvedValue(live('loading', { progress: 0.35 }))
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(true)
    expect(wrapper!.get('[data-testid="tv-details-progress-percent"]').text()).toBe('35%')
    api.sources.mockResolvedValue(live('loading', { progress: 0.6 }))
    await vi.advanceTimersByTimeAsync(2500); await flushPromises()
    expect(wrapper!.get('[data-testid="tv-details-progress-percent"]').text()).toBe('60%')
    // background preparation never starts the player by itself
    api.sources.mockResolvedValue(live('ready', { start_ms: 900 }, { status: 'playable', playable: true, progress: 100 }))
    await vi.advanceTimersByTimeAsync(2500); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/details')
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(false)
  })

  it('an idle title does not show a bar and does not poll', async () => {
    api.sources.mockResolvedValue(live('ready', {}, { status: 'playable', playable: true, progress: 100 }))
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(false)
    const calls = api.sources.mock.calls.length
    await vi.advanceTimersByTimeAsync(10000); await flushPromises()
    expect(api.sources.mock.calls.length).toBe(calls)
  })

  it.each(['busy', 'cooldown'] as const)('rebuild answered «%s» while the server is already building keeps the live bar polling', async (outcome) => {
    api.sources.mockResolvedValue(live('ready', {}, { status: 'playable', playable: true, progress: 100 }))
    api.rebuild.mockResolvedValue({ ...live('loading', { progress: 0.5 }, { status: 'loading', playable: false, progress: 50 }, { rebuilding: true }), rebuild: outcome })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    press('ArrowRight'); press('ArrowRight'); press('Enter'); await flushPromises()
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(true)
    expect(wrapper!.get('[data-testid="tv-details-rebuild"]').text()).toContain('Пересобираем')
    const calls = api.sources.mock.calls.length
    api.sources.mockResolvedValue({ ...live('loading', { progress: 0.7 }, { status: 'loading', playable: false, progress: 70 }, { rebuilding: true }) })
    await vi.advanceTimersByTimeAsync(2500); await flushPromises()
    expect(api.sources.mock.calls.length).toBeGreaterThan(calls)
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(true)
    expect(wrapper!.get('[data-testid="tv-details-progress-percent"]').text()).toBe('70%')
  })

  it('0.4.3: a running rebuild names its steps and never shows the old release as 100%', async () => {
    api.sources.mockResolvedValue(live('ready', {}, { status: 'playable', playable: true, progress: 100 }))
    api.rebuild.mockResolvedValue({ ...live('ready', {}, { status: 'playable', playable: true, progress: 100 }, { rebuilding: true }), rebuild: 'rebuilding' })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    press('ArrowRight'); press('ArrowRight'); press('Enter'); await flushPromises()
    expect(wrapper!.get('[data-testid="tv-details-progress-label"]').text()).toBe('Ищем новую раздачу…')
    expect(wrapper!.get('[data-testid="tv-details-progress-percent"]').text()).not.toBe('100%')
    api.sources.mockResolvedValue({ ...live('loading', { progress: 0.8 }, { status: 'loading', playable: false, progress: 80 }, { rebuilding: true }) })
    await vi.advanceTimersByTimeAsync(2500); await flushPromises()
    expect(wrapper!.get('[data-testid="tv-details-progress-label"]').text()).toBe('Проверяем раздачу…')
    api.sources.mockResolvedValue({ ...live('loading', { progress: 0.93 }, { status: 'loading', playable: false, progress: 93 }, { rebuilding: true }) })
    await vi.advanceTimersByTimeAsync(2500); await flushPromises()
    expect(wrapper!.get('[data-testid="tv-details-progress-label"]').text()).toBe('Сохраняем на сервер…')
    expect(wrapper!.get('[data-testid="tv-details-progress-percent"]').text()).toBe('93%')
  })

  it('rebuild answered busy with NOTHING running on the server stops the bar and explains why', async () => {
    api.sources.mockResolvedValue(live('ready', {}, { status: 'playable', playable: true, progress: 100 }))
    api.rebuild.mockResolvedValue({ ...live('ready', {}, { status: 'playable', playable: true, progress: 100 }), rebuild: 'busy' })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    press('ArrowRight'); press('ArrowRight'); press('Enter'); await flushPromises()
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(false)
    expect(wrapper!.get('[data-testid="tv-notice"]').text()).toContain('уже собирается')
  })

  it('the three action buttons carry visible texts (no icon-only button, no screen-reader-only label)', async () => {
    api.sources.mockResolvedValue(live('ready', {}, { status: 'playable', playable: true, progress: 100 }))
    api.membership.mockResolvedValue({ saved: [] })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    expect(wrapper!.get('[data-testid="tv-details-watch"]').text()).toContain('Смотреть фильм')
    expect(wrapper!.get('[data-testid="tv-details-bookmark"]').text()).toContain('В Кинотеку')
    expect(wrapper!.get('[data-testid="tv-details-rebuild"]').text()).toContain('Пересобрать источник')
    expect(wrapper!.find('.tv-sr-only').exists()).toBe(false)
    expect(wrapper!.find('.icon-only').exists()).toBe(false)
    expect(containsEmoji(wrapper!.text())).toBe(false)
  })

  it('language chips show inline SVG flags RU / UA / EN, never emoji flags', async () => {
    api.sources.mockResolvedValue(live('ready', {}, { status: 'playable', playable: true, progress: 100 }))
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    const chips = wrapper!.get('[data-testid="tv-details-language"]')
    expect(chips.find('[data-testid="tv-flag-ru"]').exists()).toBe(true)
    expect(chips.find('[data-testid="tv-flag-uk"]').exists()).toBe(true)
    expect(chips.find('[data-testid="tv-flag-en"]').exists()).toBe(true)
    expect(containsEmoji(chips.text())).toBe(false)
  })
})
})
