/**
 * TZ-mobile-player-redesign-continue §1.1 / §2: TG player (VideoPlayer) joints on a phone, all through the black
 * veil — Prestart → Intro, Prestart → Film with the intro switched OFF in the admin (no ads), a primed intro the
 * fresh config turns off, a failed start (never stuck black), and the SeriesDetailsView episode switch (the old
 * picture keeps its source until the veil covers it). Desktop (no veil at all) is pinned unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('@/lib/cinemaIntro', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cinemaIntro')>()), loadIntroConfig: vi.fn(async () => {}) }))
vi.mock('@/components/AdPlaybackContainer.vue', async () => {
  const { defineComponent, ref } = await import('vue')
  return { default: defineComponent({ setup(_p, { expose }) { expose({ preroll: ref('none'), playing: ref(false), blocked: ref(false), busy: ref(false), unlock: () => {}, tick: () => {}, end: async () => {} }); return () => null } }) }
})
import VideoPlayer from '@/components/VideoPlayer.vue'
import CinemaIntro from '@/components/CinemaIntro.vue'
import { allTargets, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { VEIL_MS, VEIL_HOLD_MS } from '@/lib/stageVeil'
import { useNodeIntro } from './nodeIntro'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SRC = 'https://tg-node-1.scenrix.com/stream/1?token=t'
const SRC2 = 'https://tg-node-1.scenrix.com/stream/2?token=t'
const POSTER = 'https://img.test/poster.jpg'
/** Cover fully done: transition (ms + 400 fallback) + opacity check + painted frames. */
const COVERED = VEIL_MS + 400 + 200
const wrappers: any[] = []
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
const veilOn = (w: any) => w.find('[data-testid="stage-veil"]').exists() && w.get('[data-testid="stage-veil"]').classes().includes('on')
const held = (w: any) => w.find('[data-testid="stage-hold"]').exists()
const introOff = () => useNodeIntro({ enabled: false, targets: allTargets(false) })

/** The film element with a controllable media state (decoded and playing by default). */
function filmPlays(w: any, time = 0) {
  const el = w.get('video').element as HTMLVideoElement & { media: { paused: boolean; readyState: number; videoWidth: number; currentTime: number } }
  const media = { paused: false, readyState: 4, videoWidth: 1280, currentTime: time }
  Object.defineProperties(el, {
    paused: { configurable: true, get: () => media.paused },
    readyState: { configurable: true, get: () => media.readyState },
    videoWidth: { configurable: true, get: () => media.videoWidth },
    currentTime: { configurable: true, get: () => media.currentTime, set: (v: number) => { media.currentTime = v } },
  })
  el.media = media
  return el
}
/** Advances until the poster hold is gone (= the cover resolved and the switch happened), at most 3 s. */
async function untilUnheld(w: any) {
  for (let t = 0; t < 3000 && held(w); t += 10) await vi.advanceTimersByTimeAsync(10)
  expect(held(w)).toBe(false)
}
async function mountPlayer(props: Record<string, unknown> = {}) {
  const w = mount(VideoPlayer, { props: { src: '', requested: false, poster: POSTER, ...props }, global: { stubs: { CinemaIntro: true } }, attachTo: document.body })
  wrappers.push(w)
  await vi.advanceTimersByTimeAsync(0)
  return w
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 206, body: { getReader: () => ({ read: async () => ({ value: new Uint8Array(4) }), cancel: async () => {} }) } })))
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
})
afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount())
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetIntroConfigForTests()
})

describe.each([['iPhone', IPHONE], ['Android', ANDROID]])('%s TG: Prestart → Film with the intro OFF in the admin', (_name, ua) => {
  it('the Play tap fades the poster into black; the film\'s first frame (not a timer) lifts the veil after the hold', async () => {
    device(ua); introOff()
    const w = await mountPlayer()
    ;(w.vm as any).primeIntro()
    await vi.advanceTimersByTimeAsync(0)
    expect(held(w)).toBe(true) // the poster stays while the veil rises
    expect(veilOn(w)).toBe(true)
    await vi.advanceTimersByTimeAsync(COVERED)
    expect(held(w)).toBe(false)
    expect(veilOn(w)).toBe(true) // stream still on its way: black, never an empty player
    await vi.advanceTimersByTimeAsync(4000)
    expect(veilOn(w)).toBe(true)
    await w.setProps({ src: SRC, requested: true })
    await vi.advanceTimersByTimeAsync(0)
    const el = filmPlays(w)
    el.dispatchEvent(new Event('playing'))
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 50)
    expect(veilOn(w)).toBe(false)
    expect(w.findComponent(CinemaIntro).exists() && w.findComponent(CinemaIntro).props('active')).toBeFalsy()
  })
  it('a failed start (no stream): the veil lifts at once, the stage is never stuck black', async () => {
    device(ua); introOff()
    const w = await mountPlayer()
    ;(w.vm as any).primeIntro()
    await vi.advanceTimersByTimeAsync(COVERED)
    expect(veilOn(w)).toBe(true)
    ;(w.vm as any).cancelPrimedIntro()
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 50)
    expect(veilOn(w)).toBe(false)
  })
})

describe('phone TG: Prestart → Intro', () => {
  it('the intro comes up under the veil; the veil lifts only after the cover AND the intro\'s first frame', async () => {
    device(IPHONE); useNodeIntro()
    const w = await mountPlayer()
    ;(w.vm as any).primeIntro()
    await vi.advanceTimersByTimeAsync(0)
    expect(held(w)).toBe(true)
    w.findComponent(CinemaIntro).vm.$emit('started', 'sound') // the clip starts inside the tap, under the poster
    await vi.advanceTimersByTimeAsync(VEIL_MS)
    expect(veilOn(w)).toBe(true)
    expect(held(w)).toBe(true) // no switch before the veil is opaque, although the intro already plays
    await untilUnheld(w)
    expect(veilOn(w)).toBe(true) // the switch (poster → intro) happened under black: still black for the hold
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS - 40)
    expect(veilOn(w)).toBe(true)
    await vi.advanceTimersByTimeAsync(60)
    expect(veilOn(w)).toBe(false)
  })
  it('the fresh admin answer turns the primed intro off: it goes under the veil, black until the film plays', async () => {
    device(IPHONE); useNodeIntro()
    const w = await mountPlayer()
    ;(w.vm as any).primeIntro()
    introOff()
    await vi.advanceTimersByTimeAsync(COVERED)
    expect(veilOn(w)).toBe(true)
    expect(w.findComponent(CinemaIntro).exists() && w.findComponent(CinemaIntro).props('active')).toBeFalsy()
    await w.setProps({ src: SRC, requested: true })
    await vi.advanceTimersByTimeAsync(0)
    filmPlays(w).dispatchEvent(new Event('playing'))
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 50)
    expect(veilOn(w)).toBe(false)
  })
})

describe('phone TG: episode switch (SeriesDetailsView keeps requested, swaps src)', () => {
  it('the old episode keeps its source and fades into black; the next source goes on only under the opaque veil', async () => {
    device(IPHONE); introOff()
    const w = await mountPlayer({ src: SRC, requested: true })
    const el = filmPlays(w, 600)
    el.dispatchEvent(new Event('playing'))
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 50)
    expect(veilOn(w)).toBe(false)
    await w.setProps({ src: SRC2 })
    await vi.advanceTimersByTimeAsync(0)
    expect(el.getAttribute('src')).toBe(SRC) // no cut to the poster / an empty element
    expect(veilOn(w)).toBe(true)
    expect(held(w)).toBe(false) // an episode switch never flashes the poster
    await vi.advanceTimersByTimeAsync(VEIL_MS)
    expect(el.getAttribute('src')).toBe(SRC) // still covering: the old picture stays
    // the new source loads from scratch (no frame yet)
    Object.assign(el.media, { readyState: 0, videoWidth: 0, currentTime: 0 })
    await vi.advanceTimersByTimeAsync(COVERED)
    expect(el.getAttribute('src')).toBe(SRC2)
    expect(veilOn(w)).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(veilOn(w)).toBe(true) // no frame of the next episode yet: still black
    Object.assign(el.media, { readyState: 4, videoWidth: 1280 })
    el.dispatchEvent(new Event('playing'))
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 50)
    expect(veilOn(w)).toBe(false)
  })
  it('with the intro ON the next episode\'s intro starts under the veil and lifts it', async () => {
    device(IPHONE); introOff()
    const w = await mountPlayer({ src: SRC, requested: true })
    filmPlays(w, 600).dispatchEvent(new Event('playing'))
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 50)
    useNodeIntro()
    await w.setProps({ src: SRC2 })
    await vi.advanceTimersByTimeAsync(COVERED)
    expect(w.findComponent(CinemaIntro).props('active')).toBe(true)
    expect(veilOn(w)).toBe(true)
    w.findComponent(CinemaIntro).vm.$emit('started', 'sound')
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 50)
    expect(veilOn(w)).toBe(false)
  })
})

describe('desktop TG (PC «KINOSOTA Player» area) is pinned unchanged', () => {
  it('no veil, no stage hold; primeIntro with the intro off does nothing; an episode switch swaps the source at once', async () => {
    device(WINDOWS); introOff()
    const w = await mountPlayer()
    expect(w.find('[data-testid="stage-veil"]').exists()).toBe(false)
    ;(w.vm as any).primeIntro()
    await vi.advanceTimersByTimeAsync(0)
    expect(held(w)).toBe(false)
    await w.setProps({ src: SRC, requested: true })
    const el = filmPlays(w, 600)
    await w.setProps({ src: SRC2 })
    expect(el.getAttribute('src')).toBe(SRC2)
  })
})
