/**
 * Release 1 fixes, VideoPlayer (TZ-mobile-playback-and-torrents-continue.md §2 п.2): a phone whose
 * audible start was refused shows «Звук выключен — нажмите» over the film, and a phone never waits
 * 120 s on a HAVE_METADATA element once the probe failed and the clip ended. Desktop is pinned unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'

const ads = vi.hoisted(() => ({ preroll: null as null | { value: string } }))
vi.mock('@/lib/cinemaIntro', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cinemaIntro')>()), loadIntroConfig: vi.fn(async () => {}) }))
vi.mock('@/components/AdPlaybackContainer.vue', async () => {
  const { defineComponent, ref } = await import('vue')
  ads.preroll = ref('pending')
  return { default: defineComponent({ setup(_p, { expose }) { expose({ preroll: ads.preroll, playing: ref(false), blocked: ref(false), busy: ref(false), unlock: () => {} }); return () => null } }) }
})
import VideoPlayer from '@/components/VideoPlayer.vue'
import CinemaIntro from '@/components/CinemaIntro.vue'
import { MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { useNodeIntro } from './nodeIntro'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SRC = 'https://tg-node-1.scenrix.com/stream/1?token=t'
const wrappers: any[] = []
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
const stubFetch = (impl: (...args: any[]) => Promise<any>) => vi.stubGlobal('fetch', vi.fn(impl))
const probeBody = { getReader: () => ({ read: async () => ({ value: new Uint8Array(4) }), cancel: async () => {} }) }

function film(w: any, state: { readyState: number }) {
  const el = w.get('video').element as HTMLVideoElement
  Object.defineProperties(el, {
    readyState: { configurable: true, get: () => state.readyState },
    buffered: { configurable: true, get: () => ({ length: 0, end: () => 0 }) },
  })
  return el
}
async function mountPlayer(props: Record<string, unknown> = {}) {
  const w = mount(VideoPlayer, { props: { src: SRC, requested: true, ...props }, global: { stubs: { CinemaIntro: true } } })
  wrappers.push(w)
  await vi.advanceTimersByTimeAsync(0)
  return w
}
const introActive = (w: any) => w.findComponent(CinemaIntro).exists() && w.findComponent(CinemaIntro).props('active') === true
const clipEnds = async (w: any) => { w.findComponent(CinemaIntro).vm.$emit('finished'); await vi.advanceTimersByTimeAsync(0) }
const chip = (w: any) => w.find('[data-testid="film-sound-chip"]')

beforeEach(() => {
  vi.useFakeTimers()
  useNodeIntro()
  ads.preroll!.value = 'pending'
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
})
afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount())
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetIntroConfigForTests()
})

describe('probe failed + clip over + HAVE_METADATA (defect 2b)', () => {
  it('phone: hands over to the element at once (no 120 s wait, no error)', async () => {
    device(IPHONE)
    stubFetch(async () => { throw new TypeError('Failed to fetch') })
    const w = await mountPlayer()
    film(w, { readyState: 1 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    expect(introActive(w)).toBe(true)
    await clipEnds(w)
    await vi.advanceTimersByTimeAsync(500)
    expect(introActive(w)).toBe(false)
    expect(w.emitted('media-error')).toBeUndefined()
  })
  it('desktop: unchanged — a header-only element keeps the intro (wait), no hand-over to black', async () => {
    device(WINDOWS)
    stubFetch(async () => { throw new TypeError('Failed to fetch') })
    const w = await mountPlayer()
    film(w, { readyState: 1 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    await clipEnds(w)
    await vi.advanceTimersByTimeAsync(500)
    expect(introActive(w)).toBe(true)
    expect(w.emitted('media-error')).toBeUndefined()
  })
  it('desktop: unchanged — not one byte (readyState 0) is still an explicit error', async () => {
    device(WINDOWS)
    stubFetch(async () => ({ status: 404 }))
    const w = await mountPlayer()
    film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    await clipEnds(w)
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('media-error')).toBeTruthy()
  })
})

describe('«Звук выключен — нажмите» (defect 2a)', () => {
  async function refusedStart(ua: string) {
    device(ua)
    stubFetch(async () => ({ status: 206, body: probeBody }))
    const play = vi.mocked(HTMLMediaElement.prototype.play)
    play.mockReset()
    play.mockRejectedValueOnce(new DOMException('', 'NotAllowedError')).mockResolvedValue(undefined)
    const w = await mountPlayer()
    const el = film(w, { readyState: 3 })
    expect(chip(w).exists()).toBe(false) // never over the intro
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    await vi.advanceTimersByTimeAsync(10)
    expect(el.muted).toBe(true)
    return { w, el }
  }
  it('phone: the muted fallback shows the chip over the film; a tap gives the sound back', async () => {
    const { w, el } = await refusedStart(IPHONE)
    expect(introActive(w)).toBe(false)
    expect(chip(w).exists()).toBe(true)
    expect(chip(w).text()).toMatch(/Звук выключен|Sound is off/)
    await chip(w).trigger('click')
    expect(el.muted).toBe(false)
    expect(chip(w).exists()).toBe(false)
  })
  it('phone: the chip goes away on unmute from the controls and on a new start', async () => {
    const { w } = await refusedStart(IPHONE)
    expect(chip(w).exists()).toBe(true)
    await w.setProps({ src: 'https://tg-node-1.scenrix.com/stream/2?token=t' })
    expect(chip(w).exists()).toBe(false)
  })
  it('desktop: unchanged — muted fallback, no chip', async () => {
    const { w } = await refusedStart(WINDOWS)
    expect(chip(w).exists()).toBe(false)
  })
})
