/**
 * TZ «unified mobile player» round 3 (TG), VideoPlayer on phones: no desktop HTML HUD, native controls on the film
 * stage only (Блок А п.3), «Загрузка фрагмента…» after ~600 ms (Блок В п.3), /ads/prepare held until ▶ started a stream
 * (Блок Б п.3), media error 4 under the intro aborts it at once (Блок Г п.1). Desktop pinned; layout rules pinned.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import movieSource from '@/views/MovieDetailsView.vue?raw'
import seriesSource from '@/views/SeriesDetailsView.vue?raw'
import torrentCatalogSource from '@/views/TorrentCatalogView.vue?raw'
import commentsSource from '@/components/CommentsBlock.vue?raw'
vi.mock('@/lib/cinemaIntro', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cinemaIntro')>()), loadIntroConfig: vi.fn(async () => {}) }))
vi.mock('@/components/AdPlaybackContainer.vue', async () => {
  const { defineComponent, ref } = await import('vue')
  return { default: defineComponent({ name: 'AdPlaybackContainer', props: ['prepareAllowed', 'requested', 'main', 'targetId', 'targetType', 'source', 'covered', 'surface', 'veil'], setup(_p, { expose }) { expose({ preroll: ref('none'), playing: ref(false), blocked: ref(false), busy: ref(false), unlock: () => {}, tick: () => {}, end: async () => {} }); return () => null } }) }
})
import VideoPlayer from '@/components/VideoPlayer.vue'
import { allTargets, resetIntroConfigForTests, MIN_INTRO_MS } from '@/lib/cinemaIntro'
import { useNodeIntro } from './nodeIntro'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SRC = 'https://tg-node-1.scenrix.com/stream/1?token=t'
const wrappers: any[] = []
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
async function mountPlayer(props: Record<string, unknown> = {}) {
  const w = mount(VideoPlayer, { props: { src: '', requested: false, poster: 'https://img.test/p.jpg', targetId: 'm1', ...props }, global: { stubs: { CinemaIntro: true } }, attachTo: document.body })
  wrappers.push(w); await vi.advanceTimersByTimeAsync(0); return w
}
function playing(w: any) {
  const el = w.get('video').element as HTMLVideoElement
  Object.defineProperty(el, 'paused', { configurable: true, get: () => false })
  Object.defineProperty(el, 'readyState', { configurable: true, get: () => 4 })
  return el
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 206, body: { getReader: () => ({ read: async () => ({ value: new Uint8Array(4) }), cancel: async () => {} }) } })))
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
})
afterEach(() => { wrappers.splice(0).forEach((w) => w.unmount()); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetIntroConfigForTests() })

describe.each([['iPhone', IPHONE], ['Android', ANDROID]])('%s TG VideoPlayer phone mode', (_n, ua) => {
  it('no desktop HUD, no ✕, no native controls before the film; native controls on the film stage', async () => {
    device(ua); useNodeIntro({ enabled: false, targets: allTargets(false) })
    const w = await mountPlayer()
    expect(w.find('.top-controls-overlay').exists()).toBe(false)
    expect(w.find('.bottom-controls-overlay').exists()).toBe(false)
    expect(w.text()).not.toContain('✕')
    expect(w.get('video').attributes('controls')).toBeUndefined()
    expect(w.get('.video-player-container').classes()).toContain('is-mobile-stage')
    await w.setProps({ src: SRC, requested: true }); await vi.advanceTimersByTimeAsync(10)
    expect(w.get('video').attributes('controls')).toBeDefined()
  })
  it('/ads/prepare is held until the ▶ started a stream (prepareAllowed)', async () => {
    device(ua); useNodeIntro({ enabled: false, targets: allTargets(false) })
    const w = await mountPlayer()
    expect(w.findComponent({ name: 'AdPlaybackContainer' }).props('prepareAllowed')).toBe(false)
    await w.setProps({ src: SRC, requested: true }); await vi.advanceTimersByTimeAsync(0)
    expect(w.findComponent({ name: 'AdPlaybackContainer' }).props('prepareAllowed')).toBe(true)
  })
  it('«Загрузка фрагмента…» after ~600 ms of waiting / seeking, gone on playing', async () => {
    device(ua); useNodeIntro({ enabled: false, targets: allTargets(false) })
    const w = await mountPlayer({ targetId: undefined })
    await w.setProps({ src: SRC, requested: true }); await vi.advanceTimersByTimeAsync(10)
    const el = playing(w)
    el.dispatchEvent(new Event('playing')); await vi.advanceTimersByTimeAsync(0)
    el.dispatchEvent(new Event('seeking')); await vi.advanceTimersByTimeAsync(550)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(true)
    el.dispatchEvent(new Event('seeked')); await vi.advanceTimersByTimeAsync(0)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(false)
    el.dispatchEvent(new Event('waiting')); await vi.advanceTimersByTimeAsync(700)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(true)
    el.dispatchEvent(new Event('playing')); await vi.advanceTimersByTimeAsync(0)
    expect(w.find('[data-testid="seek-wait"]').exists()).toBe(false)
  })
  it('media error 4 during the intro warm-up aborts the intro at once (never waits for the 5 s)', async () => {
    device(ua); useNodeIntro({ enabled: true, targets: allTargets(true) })
    const w = await mountPlayer({ targetId: undefined })
    await w.setProps({ src: SRC, requested: true }); await vi.advanceTimersByTimeAsync(1000)
    expect(w.find('[data-testid="telegram-intro"]').exists()).toBe(true)
    const el = w.get('video').element as HTMLVideoElement
    Object.defineProperty(el, 'error', { configurable: true, get: () => ({ code: 4 }) })
    el.dispatchEvent(new Event('error')); await vi.advanceTimersByTimeAsync(0)
    expect(w.emitted('media-error')?.[0]).toEqual([4])
    await vi.advanceTimersByTimeAsync(1500)
    expect(1000 + 1500).toBeLessThan(MIN_INTRO_MS)
    expect(w.find('[data-testid="telegram-intro"]').exists()).toBe(false)
  })
})

describe('desktop TG VideoPlayer pin (unchanged)', () => {
  it('HTML HUD stays, no native controls, /ads/prepare never held', async () => {
    device(WINDOWS); useNodeIntro({ enabled: false, targets: allTargets(false) })
    const w = await mountPlayer()
    expect(w.find('.bottom-controls-overlay').exists()).toBe(true)
    expect(w.find('.top-controls-overlay').exists()).toBe(true)
    expect(w.get('video').attributes('controls')).toBeUndefined()
    expect(w.get('.video-player-container').classes()).not.toContain('is-mobile-stage')
    expect(w.findComponent({ name: 'AdPlaybackContainer' }).props('prepareAllowed')).toBe(true)
    await w.setProps({ src: SRC, requested: true }); await vi.advanceTimersByTimeAsync(10)
    expect(w.get('video').attributes('controls')).toBeUndefined()
  })
})

describe('layout 320/375/390/430 px (Блок А п.3): phone rules that keep every field inside the screen', () => {
  const SOURCES: Record<string, string> = { '../views/MovieDetailsView.vue': movieSource, '../views/SeriesDetailsView.vue': seriesSource, '../views/TorrentCatalogView.vue': torrentCatalogSource, '../components/CommentsBlock.vue': commentsSource }
  const src = (rel: string) => SOURCES[rel]
  it.each([
    ['../views/MovieDetailsView.vue', /\.movie-details-page\.is-mobile\{overflow-x:hidden;overflow-x:clip\}/],
    ['../views/SeriesDetailsView.vue', /\.series-details-page\.is-mobile\{overflow-x:hidden;overflow-x:clip\}/],
    ['../views/TorrentCatalogView.vue', /\.torrent-title\{overflow-x:hidden;overflow-x:clip\}/],
    ['../components/CommentsBlock.vue', /textarea,input\{max-width:100%;min-width:0;box-sizing:border-box\}/],
  ])('%s', (file, rule) => { expect(src(file)).toMatch(rule) })
  it('the TG stage is edge to edge (negative page gutter), 16:9, no radius', () => {
    for (const f of ['../views/MovieDetailsView.vue', '../views/SeriesDetailsView.vue']) expect(src(f)).toMatch(/\.tg-stage\{position:relative;z-index:21;width:auto;margin:0 calc\(-1 \* var\(--page-frame-gutter, 16px\)\);aspect-ratio:16\/9/)
  })
})
