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

// ── Defects 1 and 2: Safari / iOS suspend, the direct Media Node probe, the status, the Play-click start ──
const probeBody = { getReader: () => ({ read: async () => ({ value: new Uint8Array(4) }), cancel: async () => {} }) }
const stubFetch = (impl: (...args: any[]) => Promise<any>) => { const fetcher = vi.fn(impl); vi.stubGlobal('fetch', fetcher); return fetcher }
const waitStatus = (w: any) => w.find('[data-testid="intro-film-wait"]').exists()

describe('VideoPlayer: no 120 s freeze on Safari / iOS and a real Media Node probe', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('a paused film that the browser suspended after its header (readyState 1) is ready: the intro gives way at the mark', async () => {
    stubFetch(() => new Promise(() => {}))
    const w = await mountPlayer()
    film(w, { readyState: 1, end: 0.4 })
    await w.get('video').trigger('suspend')
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS - 500)
    expect(introActive(w)).toBe(true) // never before the minimum
    await vi.advanceTimersByTimeAsync(1000)
    expect(introActive(w)).toBe(false) // long before FILM_WAIT_LIMIT_MS (120 s)
  })

  it('the same header-only film WITHOUT a suspend is still loading: the intro keeps playing', async () => {
    stubFetch(() => new Promise(() => {}))
    const w = await mountPlayer()
    film(w, { readyState: 1, end: 0.4 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 6000)
    expect(introActive(w)).toBe(true)
  })

  it('the Range probe of the Media Node (never this site) proves the bytes: ready at the mark whatever a paused video does', async () => {
    const fetcher = stubFetch(async () => ({ status: 206, body: probeBody }))
    const w = await mountPlayer()
    film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledWith(SRC, expect.objectContaining({ credentials: 'omit', headers: { Range: 'bytes=0-65535' } }))
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 500)
    expect(introActive(w)).toBe(false)
    expect(w.emitted('media-error')).toBeUndefined()
  })

  it('bytes that are really not there at the mark: the intro plays on, with a loading status once its clip is over', async () => {
    stubFetch(() => new Promise(() => {}))
    const w = await mountPlayer()
    film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    expect(introActive(w)).toBe(true)
    expect(waitStatus(w)).toBe(false) // the clip still plays: no status over a moving picture
    await clipEnds(w)
    await vi.advanceTimersByTimeAsync(500)
    expect(introActive(w)).toBe(true)
    expect(waitStatus(w)).toBe(true) // a held frame with a visible status, never a dead screen
  })

  it('an unreachable source (probe failed, not one byte in the element) shows the error at once, not after 120 s', async () => {
    stubFetch(async () => ({ status: 404 }))
    const w = await mountPlayer()
    film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    await clipEnds(w)
    await vi.advanceTimersByTimeAsync(500)
    expect(w.emitted('media-error')).toBeTruthy()
    expect(introActive(w)).toBe(false)
  })

  it('a probe that fails (e.g. CORS) while the element itself got its bytes never kills a good stream', async () => {
    stubFetch(async () => { throw new TypeError('Failed to fetch') })
    const w = await mountPlayer()
    film(w, { readyState: 3 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    expect(introActive(w)).toBe(false)
    expect(w.emitted('media-error')).toBeUndefined()
  })

  it('a source that gives nothing for the whole wait limit ends with an explicit error', async () => {
    stubFetch((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))))
    const w = await mountPlayer()
    film(w, { readyState: 0 })
    await vi.advanceTimersByTimeAsync(110_000)
    expect(introActive(w)).toBe(true)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(w.emitted('media-error')).toBeTruthy()
    expect(introActive(w)).toBe(false)
  })

  it('a film whose audible start is refused (NotAllowedError) starts muted instead of freezing on a pause', async () => {
    stubFetch(async () => ({ status: 206, body: probeBody }))
    const play = vi.mocked(HTMLMediaElement.prototype.play)
    play.mockReset()
    play.mockRejectedValueOnce(new DOMException('', 'NotAllowedError')).mockResolvedValue(undefined)
    const w = await mountPlayer()
    const el = film(w, { readyState: 3 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1000)
    await vi.advanceTimersByTimeAsync(10)
    expect(play.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(el.muted).toBe(true)
  })
})

describe('VideoPlayer: the intro starts inside the Play click', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('primeIntro() mounts the intro before the stream URL is known and the stream then continues it (no restart)', async () => {
    stubFetch(async () => ({ status: 206, body: probeBody }))
    const w = mount(VideoPlayer, { props: { src: '', requested: false }, global: { stubs: { CinemaIntro: true } } }); wrappers.push(w)
    await vi.advanceTimersByTimeAsync(0)
    expect(w.findComponent(CinemaIntro).exists()).toBe(false)
    ;(w.vm as any).primeIntro()
    await vi.advanceTimersByTimeAsync(0)
    expect(introActive(w)).toBe(true) // inside the click, seconds before the resume / stream answers
    const first = w.findComponent(CinemaIntro).vm.$.uid
    await vi.advanceTimersByTimeAsync(2000)
    await w.setProps({ src: SRC, requested: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(introActive(w)).toBe(true)
    expect(w.findComponent(CinemaIntro).vm.$.uid).toBe(first) // the same intro, not restarted
    film(w, { readyState: 3 })
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS)
    expect(introActive(w)).toBe(false)
  })

  it('a stream that cannot be started cancels the primed intro (no endless intro without a film)', async () => {
    const w = mount(VideoPlayer, { props: { src: '', requested: false }, global: { stubs: { CinemaIntro: true } } }); wrappers.push(w)
    ;(w.vm as any).primeIntro()
    await vi.advanceTimersByTimeAsync(0)
    expect(introActive(w)).toBe(true)
    ;(w.vm as any).cancelPrimedIntro()
    await vi.advanceTimersByTimeAsync(0)
    expect(introActive(w)).toBe(false)
  })

  it('a primed intro that never gets a stream goes away by itself', async () => {
    const w = mount(VideoPlayer, { props: { src: '', requested: false }, global: { stubs: { CinemaIntro: true } } }); wrappers.push(w)
    ;(w.vm as any).primeIntro()
    await vi.advanceTimersByTimeAsync(25_000)
    expect(introActive(w)).toBe(false)
  })
})
