/**
 * TZ-mobile-player-redesign-continue §2: the phone black veil (lib/stageVeil.ts) — cover resolves only once the veil
 * is REALLY opaque (transitionend / bounded timer, computed opacity, painted frame), lift keeps the black for
 * VEIL_HOLD_MS so the stage switch under it is never seen, liftOn waits for the next stream's first frame with a
 * VEIL_SAFETY_MS fallback, reduced motion switches at once, exitFilmFullscreen leaves both fullscreen kinds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createStageVeil, exitFilmFullscreen, VEIL_MS, VEIL_HOLD_MS, VEIL_SAFETY_MS, VEIL_OPAQUE } from '@/lib/stageVeil'

const reducedMotion = (on: boolean) => vi.stubGlobal('matchMedia', (q: string) => ({ matches: on && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }))
const opacity = (value: string) => vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({ opacity: value } as CSSStyleDeclaration))
function el() { const d = document.createElement('div'); document.body.appendChild(d); return d }
function transitionEnd(target: Element, propertyName = 'opacity') {
  const e = new Event('transitionend') as TransitionEvent
  Object.defineProperty(e, 'propertyName', { value: propertyName })
  target.dispatchEvent(e)
}
function media(over: Partial<Record<string, unknown>> = {}) {
  const m = document.createElement('video')
  for (const [k, v] of Object.entries({ readyState: 0, videoWidth: 0, paused: true, muted: true, ...over })) Object.defineProperty(m, k, { value: v, configurable: true, writable: true })
  return m
}
async function settled(p: Promise<unknown>) { let done = false; void p.then(() => { done = true }); await vi.advanceTimersByTimeAsync(0); return () => done }

beforeEach(() => {
  vi.useFakeTimers()
  // frames follow the fake clock (16 ms each) so the «painted» step is deterministic
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number)
  reducedMotion(false)
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = '' })

describe('stageVeil: cover', () => {
  it('goes up at once, resolves on the opacity transitionend + a painted frame, not before', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    expect(v.ms).toBe(VEIL_MS)
    const done = await settled(v.cover())
    expect(v.shown.value).toBe(true)
    await vi.advanceTimersByTimeAsync(VEIL_MS - 1)
    expect(done()).toBe(false)
    transitionEnd(box, 'transform') // another property never counts
    await vi.advanceTimersByTimeAsync(10)
    expect(done()).toBe(false)
    transitionEnd(box)
    await vi.advanceTimersByTimeAsync(0)
    expect(done()).toBe(false) // the opaque frame is painted first (two frames)
    await vi.advanceTimersByTimeAsync(40)
    expect(done()).toBe(true)
  })
  it('a skipped / late CSS transition: the bounded timer (ms + 400) still resolves, after the veil really is opaque', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const style = opacity('0.4')
    const done = await settled(v.cover())
    await vi.advanceTimersByTimeAsync(VEIL_MS + 400)
    expect(done()).toBe(false) // computed opacity still 0.4: the stage may not switch yet
    style.mockImplementation(() => ({ opacity: String(VEIL_OPAQUE) } as CSSStyleDeclaration))
    await vi.advanceTimersByTimeAsync(100)
    expect(done()).toBe(true)
  })
  it('never hangs: an element that never becomes opaque resolves at the deadline (ms + 400 more)', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    opacity('0.2')
    const done = await settled(v.cover())
    await vi.advanceTimersByTimeAsync(2 * (VEIL_MS + 400) + 200)
    expect(done()).toBe(true)
  })
  it('no bound element: a plain ms timer', async () => {
    const v = createStageVeil()
    const done = await settled(v.cover())
    await vi.advanceTimersByTimeAsync(VEIL_MS + 120)
    expect(done()).toBe(true)
  })
  it('is idempotent: a second cover shares the first one (no restart)', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const a = v.cover(); await vi.advanceTimersByTimeAsync(200)
    expect(v.cover()).toBe(a)
  })
  it('fades the sound of the given playing media out with the picture', async () => {
    const v = createStageVeil()
    const m = media({ paused: false, muted: false })
    m.volume = 1
    void v.cover(m)
    await vi.advanceTimersByTimeAsync(VEIL_MS)
    expect(m.volume).toBeLessThan(0.05)
  })
  it('prefers-reduced-motion: no transition, resolves at once and lifts at once', async () => {
    reducedMotion(true)
    const v = createStageVeil(); v.bind(el())
    expect(v.ms).toBe(0)
    const done = await settled(v.cover())
    expect(done()).toBe(true)
    v.lift()
    expect(v.shown.value).toBe(false)
  })
})

describe('stageVeil: lift keeps the black long enough for the switch', () => {
  it('after a full cover the veil stays black VEIL_HOLD_MS before it fades (the Android «prestart → intro» joint)', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const p = v.cover(); transitionEnd(box); await vi.advanceTimersByTimeAsync(40); await p
    v.lift()
    expect(v.shown.value).toBe(true)
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS - 50)
    expect(v.shown.value).toBe(true)
    await vi.advanceTimersByTimeAsync(60)
    expect(v.shown.value).toBe(false)
  })
  it('a lift long after the cover is immediate', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const p = v.cover(); transitionEnd(box); await vi.advanceTimersByTimeAsync(40); await p
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 10)
    v.lift()
    expect(v.shown.value).toBe(false)
  })
  it('a lift while the veil is still rising aborts the joint at once', async () => {
    const v = createStageVeil(); v.bind(el())
    void v.cover(); await vi.advanceTimersByTimeAsync(100)
    v.lift()
    expect(v.shown.value).toBe(false)
  })
  it('a cover during the hold cancels the pending lift (the veil simply stays up)', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const p = v.cover(); transitionEnd(box); await vi.advanceTimersByTimeAsync(40); await p
    v.lift()
    const again = await settled(v.cover())
    expect(again()).toBe(true)
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS * 3)
    expect(v.shown.value).toBe(true)
  })
})

describe('stageVeil: liftOn waits for the next stream', () => {
  it('lifts on the first frame (playing), after the cover and the hold', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const next = media()
    const p = v.cover(); v.liftOn(next)
    transitionEnd(box); await vi.advanceTimersByTimeAsync(40); await p
    await vi.advanceTimersByTimeAsync(1000)
    expect(v.shown.value).toBe(true) // no frame yet
    Object.defineProperty(next, 'paused', { value: false, configurable: true })
    next.dispatchEvent(new Event('playing'))
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 20)
    expect(v.shown.value).toBe(false)
  })
  it('an already decoded stream lifts right after the cover', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const p = v.cover(); v.liftOn(media({ readyState: 4, videoWidth: 1280, paused: false }))
    transitionEnd(box); await vi.advanceTimersByTimeAsync(40); await p
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 20)
    expect(v.shown.value).toBe(false)
  })
  it('a stream that never reports a frame: VEIL_SAFETY_MS lifts anyway (never stuck black)', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const p = v.cover(); v.liftOn(media())
    transitionEnd(box); await vi.advanceTimersByTimeAsync(40); await p
    await vi.advanceTimersByTimeAsync(VEIL_SAFETY_MS - 100)
    expect(v.shown.value).toBe(true)
    await vi.advanceTimersByTimeAsync(100 + VEIL_HOLD_MS + 20)
    expect(v.shown.value).toBe(false)
  })
  it('no media: lifts after the cover', async () => {
    const v = createStageVeil(); const box = el(); v.bind(box)
    const p = v.cover(); v.liftOn(null)
    transitionEnd(box); await vi.advanceTimersByTimeAsync(40); await p
    await vi.advanceTimersByTimeAsync(VEIL_HOLD_MS + 20)
    expect(v.shown.value).toBe(false)
  })
  it('dispose drops the veil and every pending wait', async () => {
    const v = createStageVeil(); v.bind(el())
    void v.cover(); v.liftOn(media())
    v.dispose()
    expect(v.shown.value).toBe(false)
    await expect(v.cover()).resolves.toBeUndefined()
    expect(v.shown.value).toBe(false)
  })
})

describe('exitFilmFullscreen', () => {
  it('leaves the document fullscreen held by the film', async () => {
    const film = media()
    const exit = vi.fn(() => Promise.resolve())
    Object.defineProperty(document, 'fullscreenElement', { value: film, configurable: true })
    Object.defineProperty(document, 'exitFullscreen', { value: exit, configurable: true })
    exitFilmFullscreen(film)
    expect(exit).toHaveBeenCalledTimes(1)
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true })
  })
  it('leaves the iOS native video fullscreen (webkitDisplayingFullscreen)', () => {
    const film = media() as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean; webkitExitFullscreen?: () => void }
    const exit = vi.fn()
    Object.defineProperty(film, 'webkitDisplayingFullscreen', { value: true, configurable: true })
    film.webkitExitFullscreen = exit
    exitFilmFullscreen(film)
    expect(exit).toHaveBeenCalledTimes(1)
  })
  it('a fullscreen container that holds the ad layer is left alone; no fullscreen: nothing happens', () => {
    const film = media()
    const box = el()
    const exit = vi.fn(() => Promise.resolve())
    Object.defineProperty(document, 'fullscreenElement', { value: box, configurable: true })
    Object.defineProperty(document, 'exitFullscreen', { value: exit, configurable: true })
    exitFilmFullscreen(film)
    exitFilmFullscreen(null)
    expect(exit).not.toHaveBeenCalled()
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true })
  })
})
