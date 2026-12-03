import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { defineComponent, h, nextTick, ref } from 'vue'

/**
 * ToR 0.4.2 (Modern /tv): working «Аудио» popup (also for the Telegram catalogue), the quality switch during a
 * preparation, one OK = one action, the readable description card with an arrow and a scroll to the last line.
 */
const api = vi.hoisted(() => ({
  getMovie: vi.fn(),
  getSeriesDetail: vi.fn(),
  getAudioTracks: vi.fn(),
  detail: vi.fn(),
  sources: vi.fn(),
  membership: vi.fn(),
  set: vi.fn(),
  prepareSource: vi.fn(),
  discover: vi.fn(),
  rebuild: vi.fn(),
}))

vi.mock('@/api/client', () => ({ apiClient: { getMovie: api.getMovie, getSeriesDetail: api.getSeriesDetail, getAudioTracks: api.getAudioTracks }, adRequest: vi.fn() }))
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return { ...actual, torrentsApi: { detail: api.detail }, torrentPlaybackApi: { sources: api.sources, prepareSource: api.prepareSource, discover: api.discover, rebuild: api.rebuild } }
})
vi.mock('@/api/library', () => ({ libraryApi: { membership: api.membership, set: api.set } }))

import TvDetailsModal from '@/views/tv/TvDetailsModal.vue'
import { markTvSelectKey, TV_SELECT_CLICK_GUARD_MS, useTvNavigation } from '@/composables/useTvNavigation'
// @ts-expect-error node builtin, no @types/node in this project
import { readFileSync } from 'node:fs'

const LONG = 'Очень длинное описание фильма. '.repeat(30)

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
const realClick = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))

beforeEach(async () => {
  Element.prototype.scrollIntoView = vi.fn()
  for (const fn of Object.values(api)) fn.mockReset()
  api.getMovie.mockResolvedValue({ id: 'm1', title: 'Матрица', original_title: 'The Matrix', year: 1999, rating: 8.7, runtime: 136, poster: 'https://img/p.jpg', backdrop: 'https://img/b.jpg', overview: 'Нео', genres: [], quality: 'HD', file_size: 6 * 1024 ** 3, status: 'ready' })
  api.getAudioTracks.mockResolvedValue([])
  api.detail.mockResolvedValue({ tmdb_id: 550, kind: 'movie', title: 'Бойцовский клуб', original_title: 'Fight Club', year: 1999, overview: 'Тайлер', poster: null, backdrop: null, rating: 8.4, runtime: 139, playback_available: false, genres: [] })
  api.membership.mockResolvedValue({ saved: [] })
  api.set.mockResolvedValue({ saved: true })
  router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/tv/details', component: TvDetailsModal },
    { path: '/:any(.*)*', component: { render: () => null } },
  ] })
  await router.push('/tv')
  await router.isReady()
})

afterEach(() => { wrapper?.unmount(); vi.useRealTimers() })

describe('0.4.2 §1 «Аудио»', () => {
  it('the audio popup sits above the details layer (it used to open BEHIND it and swallow the next click)', () => {
    const sfc: string = readFileSync('src/views/tv/TvDetailsModal.vue', 'utf8')
    const z = (selector: string) => Number(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{[^}]*z-index:\\s*(\\d+)`).exec(sfc)?.[1])
    expect(z('.tv-details')).toBe(250)
    expect(z('.tv-audio-modal')).toBeGreaterThan(z('.tv-details'))
  })

  it('torrent: OK on «Аудио» opens the popup, the DOM focus moves into it and back to the button on close', async () => {
    api.sources.mockResolvedValue({ allowed: true, selected_source_id: 's1080', episodes: [], sources: [source('s1080', '1080p', 900, { voices: ['Дубляж'] })] })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    press('ArrowDown'); press('ArrowDown'); press('ArrowRight'); press('ArrowRight'); press('ArrowRight'); await nextTick()
    expect(focused()).toEqual(['language:3'])
    press('Enter'); await flushPromises(); await nextTick()
    expect(wrapper!.find('[data-testid="tv-audio-modal"]').exists()).toBe(true)
    expect(document.activeElement?.classList.contains('tv-audio-option')).toBe(true)
    press('Escape'); await flushPromises(); await nextTick()
    expect(wrapper!.find('[data-testid="tv-audio-modal"]').exists()).toBe(false)
    expect((document.activeElement as HTMLElement | null)?.getAttribute('data-tv-key')).toBe('language:3')
  })

  it('catalogue film: the real tracks of the file are listed and the chosen one goes to the player', async () => {
    api.getAudioTracks.mockResolvedValue([
      { id: 1, track_index: 0, language: 'rus', title: 'Дубляж', codec: 'ac3', channels: 6, sample_rate: 48000, is_default: true },
      { id: 2, track_index: 1, language: 'eng', title: 'Original', codec: 'aac', channels: 2, sample_rate: 48000, is_default: false },
    ])
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(api.getAudioTracks).toHaveBeenCalledWith('m1')
    press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['audio:0'])
    press('Enter'); await nextTick()
    const options = wrapper!.findAll('[data-testid="tv-audio-option"]')
    expect(options.map(o => o.text())).toEqual([expect.stringContaining('Дубляж'), expect.stringContaining('Original')])
    expect(options[0].classes()).toContain('active')
    press('ArrowDown'); press('Enter'); await nextTick()
    expect(wrapper!.find('[data-testid="tv-audio-modal"]').exists()).toBe(false)
    press('ArrowUp'); await nextTick()
    expect(focused()).toEqual(['actions:0'])
    press('Enter'); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'catalog', kind: 'movie', id: 'm1', audio_lang: 'en', audio_track: '1' } })
  })

  it('catalogue film without track metadata: one honest default track, nothing invented', async () => {
    api.getAudioTracks.mockRejectedValue(new Error('offline'))
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    press('ArrowDown'); press('Enter'); await nextTick()
    const options = wrapper!.findAll('[data-testid="tv-audio-option"]')
    expect(options).toHaveLength(1)
    expect(options[0].text()).toContain('Дорожка по умолчанию')
    press('Enter'); await nextTick()
    press('ArrowUp'); press('Enter'); await flushPromises()
    expect(at().query).toEqual({ src: 'catalog', kind: 'movie', id: 'm1' })
  })
})

describe('0.4.2 §2 quality switch during a preparation', () => {
  const two = (a: string, b: string) => ({
    allowed: true, in_library: true, selected_source_id: 'sA', episodes: [], status: { status: 'loading', playable: false, progress: 50 },
    sources: [source('sA', '2160p', 100, { state: a }), source('sB', '1080p', 300, { state: b })],
  })

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })

  it('2160p started, then 1080p chosen: the old poll stops and «Смотреть» prepares and plays 1080p, never 2160p', async () => {
    api.sources.mockResolvedValue(two('candidate', 'candidate'))
    api.prepareSource.mockResolvedValue({ state: 'queued', progress: 0 })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    press('Enter'); await flushPromises()
    expect(api.prepareSource).toHaveBeenCalledTimes(1)
    expect(api.prepareSource).toHaveBeenLastCalledWith('sA')
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(true)

    realClick(wrapper!.get('[data-testid="tv-details-q-3"]').element); await nextTick()
    expect(wrapper!.find('[data-testid="tv-details-progress"]').exists()).toBe(false)   // the 2160p preparation is dropped at once
    press('Enter'); await flushPromises()
    expect(api.prepareSource).toHaveBeenLastCalledWith('sB')                            // the request for 1080p goes out immediately

    // the old 2160p finishes first: it must NOT start the player
    api.sources.mockResolvedValue(two('ready', 'loading'))
    await vi.advanceTimersByTimeAsync(2500); await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tv/details')
    api.sources.mockResolvedValue(two('ready', 'ready'))
    await vi.advanceTimersByTimeAsync(2500); await flushPromises()
    expect(at()).toEqual({ path: '/tv/player', query: { src: 'torrent', kind: 'movie', id: '550', source: 'sB' } })
  })

  it('the reverse way (1080p -> 2160p) and a second «Смотреть» on the SAME release keep one preparation', async () => {
    api.sources.mockResolvedValue({ ...two('candidate', 'candidate'), selected_source_id: 'sB' })
    api.prepareSource.mockResolvedValue({ state: 'queued', progress: 0 })
    await mountDetails({ src: 'torrent', kind: 'movie', id: '550' })
    press('Enter'); await flushPromises()
    press('Enter'); await flushPromises()
    expect(api.prepareSource).toHaveBeenCalledTimes(1)
    expect(api.prepareSource).toHaveBeenLastCalledWith('sB')
    realClick(wrapper!.get('[data-testid="tv-details-q-4"]').element); await nextTick()
    press('Enter'); await flushPromises()
    expect(api.prepareSource).toHaveBeenLastCalledWith('sA')
  })
})

describe('0.4.2 §3 one OK = one action', () => {
  const Probe = defineComponent({
    props: { onPick: { type: Function, required: true } },
    setup(props) {
      const rows = ref([{ id: 'a', size: 1 }])
      const nav = useTvNavigation({ rows, onSelect: () => (props.onPick as () => void)() })
      return () => h('button', { 'data-tv-key': 'a:0', class: nav.isFocused('a', 0) ? 'tv-focused' : '', onClick: () => (props.onPick as () => void)() }, 'toggle')
    },
  })

  it('the click that follows a handled OK key is swallowed; a real pointer click and a later click still work', async () => {
    const pick = vi.fn()
    const probe = mount(Probe, { props: { onPick: pick }, attachTo: document.body })
    await nextTick()
    const button = probe.get('button').element
    press('Enter')
    expect(pick).toHaveBeenCalledTimes(1)
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))   // the synthetic click of the TV browser
    expect(pick).toHaveBeenCalledTimes(1)
    realClick(button)                                                                                  // Magic Remote / mouse
    expect(pick).toHaveBeenCalledTimes(2)
    markTvSelectKey(Date.now() - TV_SELECT_CLICK_GUARD_MS - 50)
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))   // long after the key: honest
    expect(pick).toHaveBeenCalledTimes(3)
    probe.unmount()
  })

  it('a held OK does not repeat the action', async () => {
    const pick = vi.fn()
    const probe = mount(Probe, { props: { onPick: pick }, attachTo: document.body })
    await nextTick()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat: true }))
    expect(pick).toHaveBeenCalledTimes(1)
    probe.unmount()
  })
})

describe('0.4.2 §4 description card', () => {
  const rect = (top: number) => ({ top, bottom: top + 10, left: 0, right: 10, width: 10, height: 10, x: 0, y: top, toJSON: () => ({}) })

  it('a short description has a plate but no arrow and no row', async () => {
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(wrapper!.find('[data-testid="tv-details-overview-card"]').exists()).toBe(true)
    expect(wrapper!.find('[data-testid="tv-details-overview-toggle"]').exists()).toBe(false)
    press('ArrowDown'); press('ArrowDown'); await nextTick()
    expect(focused()).toEqual(['audio:0'])
  })

  it('a long description: 3-line preview, SVG arrow, OK expands, down scrolls step by step to the last line, up goes back', async () => {
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'Матрица', original_title: 'The Matrix', year: 1999, rating: 8.7, runtime: 136, poster: null, backdrop: null, overview: LONG, genres: [], quality: 'HD', file_size: 0, status: 'ready' })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    const toggle = () => wrapper!.get('[data-testid="tv-details-overview-toggle"]')
    expect(toggle().text()).toBe('Развернуть описание')
    expect(toggle().find('svg[data-icon="chevron-down"]').exists()).toBe(true)        // a vector arrow, never an emoji
    expect(wrapper!.get('[data-testid="tv-details-overview"]').classes()).not.toContain('expanded')

    press('ArrowDown'); press('ArrowDown'); await nextTick()                           // actions -> audio -> overview (visual order)
    expect(focused()).toEqual(['overview:0'])
    press('Enter'); await nextTick()
    expect(toggle().text()).toBe('Свернуть')
    expect(toggle().find('svg[data-icon="chevron-up"]').exists()).toBe(true)
    expect(wrapper!.get('[data-testid="tv-details-overview"]').classes()).toContain('expanded')

    const box = wrapper!.get('[data-testid="tv-details"]').element as HTMLElement
    let top = 0
    Object.defineProperty(box, 'scrollHeight', { get: () => 2000, configurable: true })
    Object.defineProperty(box, 'clientHeight', { get: () => 700, configurable: true })
    Object.defineProperty(box, 'scrollTop', { get: () => top, set: (v: number) => { top = v }, configurable: true })
    box.scrollTo = ((opts: ScrollToOptions) => { top = Number(opts.top) }) as typeof box.scrollTo
    const card = wrapper!.get('[data-testid="tv-details-overview-card"]').element as HTMLElement
    card.getBoundingClientRect = () => rect(top > 0 ? -top : 200) as DOMRect

    const seen: number[] = []
    for (let i = 0; i < 10 && top < 1300; i++) { press('ArrowDown'); await nextTick(); seen.push(top) }
    expect(seen[0]).toBe(280)                                                          // ~40% of the screen per press
    expect(top).toBe(1300)                                                             // scrollHeight - clientHeight: the last line is reachable
    expect(focused()).toEqual(['overview:0'])                                          // the focus did not run away while reading
    press('ArrowDown'); await nextTick()
    expect(top).toBe(1300)

    for (let i = 0; i < 10 && top > 0; i++) { press('ArrowUp'); await nextTick() }
    expect(top).toBe(0)
    expect(focused()).toEqual(['overview:0'])
    press('ArrowUp'); await nextTick()
    expect(focused()).toEqual(['audio:0'])                                             // only then the focus moves up, no sticking
    press('ArrowDown'); press('Enter'); await nextTick()
    expect(toggle().text()).toBe('Развернуть описание')
  })

  it('the plate is readable (dark glass, soft light text) and the body leaves room above the hint line', () => {
    const sfc: string = readFileSync('src/views/tv/TvDetailsModal.vue', 'utf8')
    expect(sfc).toContain('background: rgba(10, 14, 22, 0.78)')
    expect(sfc).toContain('backdrop-filter: blur(18px) saturate(135%)')
    expect(sfc).toContain('border: 1px solid rgba(255, 255, 255, 0.12)')
    expect(sfc).toContain('border-radius: 16px')
    expect(sfc).toContain('color: #eef2f7')
    expect(sfc).toContain('line-height: 1.55')
    expect(sfc).toMatch(/\.tv-details-body, \.tv-details-status \{[^}]*padding: 8vh 5vw 14vh/)
  })
})


describe('0.4.2 review fixes', () => {
  it('expanding scrolls the CARD START into view (not the bottom toggle), so a text taller than the screen is read from its first line', async () => {
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'M', original_title: 'M', year: 1999, rating: 8, runtime: 100, poster: null, backdrop: null, overview: LONG, genres: [], quality: 'HD', file_size: 0, status: 'ready' })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    press('ArrowDown'); press('ArrowDown'); await nextTick()
    const card = wrapper!.get('[data-testid="tv-details-overview-card"]').element as HTMLElement
    const spy = vi.fn()
    card.scrollIntoView = spy
    press('Enter'); await flushPromises(); await nextTick()
    expect(spy).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' })
    spy.mockClear()
    press('Enter'); await flushPromises(); await nextTick()   // collapsing does not scroll the card to the top again
    expect(spy).not.toHaveBeenCalled()
  })

  it('the arrow also shows for a multi-line text (> 3 line breaks) and for a real overflow of the 3-line preview', async () => {
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'M', original_title: 'M', year: 1999, rating: 8, runtime: 100, poster: null, backdrop: null, overview: 'a\nb\nc\nd\ne', genres: [], quality: 'HD', file_size: 0, status: 'ready' })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(wrapper!.find('[data-testid="tv-details-overview-toggle"]').exists()).toBe(true)
    wrapper!.unmount()

    api.getMovie.mockResolvedValue({ id: 'm1', title: 'M', original_title: 'M', year: 1999, rating: 8, runtime: 100, poster: null, backdrop: null, overview: 'a\nb\nc', genres: [], quality: 'HD', file_size: 0, status: 'ready' })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(wrapper!.find('[data-testid="tv-details-overview-toggle"]').exists()).toBe(false)
    wrapper!.unmount()

    const heights = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.testid === 'tv-details-overview' ? 200 : 0 })
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.testid === 'tv-details-overview' ? 90 : 0 })
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'M', original_title: 'M', year: 1999, rating: 8, runtime: 100, poster: null, backdrop: null, overview: 'short but wraps', genres: [], quality: 'HD', file_size: 0, status: 'ready' })
    await mountDetails({ src: 'catalog', kind: 'movie', id: 'm1' })
    await flushPromises(); await nextTick()
    expect(wrapper!.find('[data-testid="tv-details-overview-toggle"]').exists()).toBe(true)
    press('ArrowDown'); press('ArrowDown'); await nextTick()
    press('Enter'); await flushPromises(); await nextTick()
    expect(wrapper!.find('[data-testid="tv-details-overview-toggle"]').text()).toBe('Свернуть')   // the arrow survives the expansion
    heights.mockRestore(); client.mockRestore()
  })
})
