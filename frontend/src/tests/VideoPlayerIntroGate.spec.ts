import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'

// The ad container is stubbed: only what the intro handoff reads from it (`preroll`, `playing`, `blocked`, `busy`).
const ads = vi.hoisted(() => ({ preroll: null as null | { value: string } }))
vi.mock('@/lib/cinemaIntro', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cinemaIntro')>()), loadIntroConfig: vi.fn(async () => {}) }))
vi.mock('@/components/AdPlaybackContainer.vue', async () => {
  const { defineComponent, ref } = await import('vue')
  ads.preroll = ref('pending')
  return { default: defineComponent({ setup(_p, { expose }) { expose({ preroll: ads.preroll, playing: ref(false), blocked: ref(false), busy: ref(false) }); return () => null } }) }
})
import VideoPlayer from '@/components/VideoPlayer.vue'
import CinemaIntro from '@/components/CinemaIntro.vue'
import { MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { useNodeIntro } from './nodeIntro'

const wrappers: any[] = []
const SRC = 'https://tg-node-1.scenrix.com/stream/1?token=t'

function film(w: any, state: { readyState: number; end?: number }) {
  const el = w.get('video').element as HTMLVideoElement
  Object.defineProperties(el, {
    readyState: { configurable: true, get: () => state.readyState },
    buffered: { configurable: true, get: () => ({ length: state.end ? 1 : 0, end: () => state.end ?? 0 }) },
    paused: { configurable: true, get: () => true },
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

beforeEach(() => {
  vi.useFakeTimers()
  useNodeIntro()
  ads.preroll!.value = 'pending'
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
})
afterEach(() => { wrappers.splice(0).forEach(w => w.unmount()); vi.restoreAllMocks(); vi.useRealTimers(); resetIntroConfigForTests() })

describe('VideoPlayer intro gate (no ad)', () => {
  it('film bytes ready: the intro holds the 5 s minimum, then gives way', async () => {
    const w = await mountPlayer()
    film(w, { readyState: 3 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS - 500)
    expect(introActive(w)).toBe(true) // never before the minimum
    await vi.advanceTimersByTimeAsync(1000)
    expect(introActive(w)).toBe(false)
  })

  it('film bytes NOT ready: the minimum does not end the intro, the clip plays to its end', async () => {
    const w = await mountPlayer()
    const el = film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 6000)
    expect(introActive(w)).toBe(true)
    Object.defineProperty(el, 'readyState', { configurable: true, get: () => 3 }) // film arrives, clip still plays
    await vi.advanceTimersByTimeAsync(2000)
    expect(introActive(w)).toBe(true)
    await clipEnds(w)
    await vi.advanceTimersByTimeAsync(300)
    expect(introActive(w)).toBe(false)
  })

  it('clip over but film still not ready: no hand-over to a black screen', async () => {
    const w = await mountPlayer()
    const el = film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    await clipEnds(w)
    await vi.advanceTimersByTimeAsync(5000)
    expect(introActive(w)).toBe(true)
    Object.defineProperty(el, 'readyState', { configurable: true, get: () => 4 })
    await vi.advanceTimersByTimeAsync(500)
    expect(introActive(w)).toBe(false)
  })
})

describe('VideoPlayer intro gate (with pre-roll)', () => {
  it('fast film + prepared pre-roll: hands over to the ad at the 5 s mark', async () => {
    ads.preroll!.value = 'ready'
    const w = await mountPlayer({ targetId: 'm1', targetType: 'movie' })
    film(w, { readyState: 3 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS - 500)
    expect(introActive(w)).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(introActive(w)).toBe(false)
  })

  it('slow film + prepared pre-roll: the intro is NOT cut at 5 s, it plays to its end', async () => {
    ads.preroll!.value = 'ready'
    const w = await mountPlayer({ targetId: 'm1', targetType: 'movie' })
    film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 8000)
    expect(introActive(w)).toBe(true)
  })

  it('a pre-roll that is still being prepared never ends the intro on its own', async () => {
    const w = await mountPlayer({ targetId: 'm1', targetType: 'movie' })
    film(w, { readyState: 4 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 8000)
    expect(introActive(w)).toBe(true)
    ads.preroll!.value = 'ready'
    await vi.advanceTimersByTimeAsync(500)
    expect(introActive(w)).toBe(false)
  })
})

describe('VideoPlayer intro: errors and source changes', () => {
  it('a broken film source leaves the intro at once (before the 5 s minimum) and reports the error', async () => {
    const w = await mountPlayer()
    const el = film(w, { readyState: 0 })
    Object.defineProperty(el, 'error', { configurable: true, get: () => ({ code: 4 }) })
    await w.get('video').trigger('error')
    await vi.advanceTimersByTimeAsync(0)
    expect(w.emitted('media-error')?.[0]).toEqual([4])
    expect(introActive(w)).toBe(false)
  })

  it('a suspend of the previous source does not make the next source look ready', async () => {
    const w = await mountPlayer()
    const el = film(w, { readyState: 2, end: 3 }) // decoded frame + buffer ahead: trusted only after a suspend
    await w.get('video').trigger('suspend')
    await w.setProps({ src: SRC + '&ep=2' })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 2000)
    expect(el.readyState).toBe(2)
    expect(introActive(w)).toBe(true)
  })
})
