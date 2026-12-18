/**
 * TZ-mobile-player-redesign-continue §1.2 / §2: phone ad breaks under a STRICT autoplay policy
 * (iOS Safari, Chrome --autoplay-policy=user-gesture-required). Every pre-/mid-/post-roll goes through the black
 * veil (cover → pause film → ad → first ad frame lifts), the film leaves its native / element fullscreen first,
 * a refused audible start falls back to muted + «звук», a refused muted start shows «Продолжить просмотр рекламы»
 * with the veil lifted (never a stuck black stage), and nothing of it reaches a desktop container (no veil prop).
 */
import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import AdPlayback from '@/components/AdPlaybackContainer.vue'
import { createStageVeil, type StageVeil } from '@/lib/stageVeil'
import type { Cue } from '@/utils/adTimeline'
import { AD_FADE_OUT_MS } from '@/lib/mobileAudioFade'
/** TZ «unified mobile player» Блок Б п.2: the ad's sound fades out (AD_FADE_OUT_MS) with the veil BEFORE pause(). */
const adFadeOut = () => new Promise((r) => setTimeout(r, AD_FADE_OUT_MS + 80))

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@/api/client', () => ({ adRequest: request }))

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
const creative = { delivery_id: 'd1', media_url: 'https://media.test/ads/a.mp4', duration_sec: 10, skip_after: 5, cta_url: 'https://example.com', cta_text: 'Перейти' }
const notAllowed = () => Object.assign(new Error('play() needs a user gesture'), { name: 'NotAllowedError' })
let wrappers: ReturnType<typeof mount>[] = []
let order: string[] = []

function plan(kinds: Cue['kind'][]) {
  const cues: Cue[] = kinds.map((kind, i) => ({ id: `${kind}${i}`, kind, at_sec: kind === 'mid' ? 30 : 0 }))
  request.mockImplementation((url: string) => Promise.resolve(url.includes('/plan/') ? { cue_points: cues, plan_token: 'p' } : url.includes('/prepare') ? { ad: { ...creative } } : { ok: true }))
}
function film(playing = true) {
  const main = document.createElement('video')
  main.src = 'https://main.test/film.m3u8'
  Object.defineProperty(main, 'duration', { value: 120, configurable: true })
  Object.defineProperty(main, 'paused', { get: () => !playing, configurable: true })
  main.pause = vi.fn(() => { playing = false; order.push('film:pause') }) as never
  main.play = vi.fn(() => { playing = true; order.push('film:play'); return Promise.resolve() }) as never
  return main
}
/** A veil whose cover() resolves on demand: proves the ad never starts before the stage is black. */
function controlledVeil() {
  const veil = createStageVeil()
  let release: (() => void) | null = null
  let pending: Promise<void> | null = null
  const cover = vi.fn((media?: HTMLMediaElement | null) => {
    order.push('veil:cover')
    // As createStageVeil: a cover while the veil is already up returns the same promise (the ad's complete()
    // covers before pause(), the break's own cover after it is then a no-op).
    if (veil.shown.value && pending) return pending
    veil.shown.value = true
    pending = new Promise<void>((r) => { release = () => { order.push('veil:covered'); r() } })
    return pending
  })
  const lift = vi.fn(() => { order.push('veil:lift'); veil.shown.value = false; pending = null })
  const v = { ...veil, shown: veil.shown, cover, lift, liftOn: vi.fn(() => { order.push('veil:liftOn'); veil.shown.value = false; pending = null }) } as unknown as StageVeil
  return { v, release: () => release?.() }
}
function mountPhone(main: HTMLVideoElement, veil: StageVeil, props: Record<string, unknown> = {}) {
  const w = mount(AdPlayback, { props: { main, targetId: 'movie', source: 'https://main.test/film.m3u8', veil, hostStarts: true, ...props } })
  wrappers.push(w)
  return w
}

beforeEach(() => {
  order = []
  device(IPHONE)
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  request.mockReset()
})
afterEach(() => { wrappers.forEach((w) => w.unmount()); wrappers = []; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('phone ad break: strictly sequential under the veil', () => {
  it('pre-roll: the veil covers BEFORE the ad element plays; the first ad frame lifts it', async () => {
    plan(['pre'])
    const adPlay = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) { order.push('ad:play'); return Promise.resolve() })
    const { v, release } = controlledVeil()
    const w = mountPhone(film(false), v)
    await flushPromises()
    expect(order).toContain('veil:cover')
    expect(adPlay).not.toHaveBeenCalled() // still rising: nothing switches yet
    release(); await flushPromises()
    expect(order.indexOf('ad:play')).toBeGreaterThan(order.indexOf('veil:covered'))
    await w.get('[data-testid="ad-media"]').trigger('playing')
    expect(v.lift).toHaveBeenCalled()
    expect(w.vm.playing).toBe(true)
  })
  it('mid-roll: the film leaves fullscreen and fades under the veil, pauses only then, resumes after the ad', async () => {
    plan(['mid'])
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) { order.push('ad:play'); return Promise.resolve() })
    const main = film(true)
    const exit = vi.fn(() => { order.push('fullscreen:exit'); return Promise.resolve() })
    Object.defineProperty(document, 'fullscreenElement', { value: main, configurable: true })
    Object.defineProperty(document, 'exitFullscreen', { value: exit, configurable: true })
    const { v, release } = controlledVeil()
    const w = mountPhone(main, v)
    await flushPromises()
    main.currentTime = 31
    w.vm.tick(); await flushPromises()
    expect(exit).toHaveBeenCalledTimes(1)
    expect(order.indexOf('fullscreen:exit')).toBeLessThan(order.indexOf('veil:cover'))
    expect(main.pause).not.toHaveBeenCalled() // the film keeps playing while the veil rises
    release(); await flushPromises()
    expect(order.indexOf('film:pause')).toBeGreaterThan(order.indexOf('veil:covered'))
    expect(order.indexOf('ad:play')).toBeGreaterThan(order.indexOf('film:pause'))
    await w.get('[data-testid="ad-media"]').trigger('playing')
    await w.get('[data-testid="ad-media"]').trigger('ended')
    release(); await adFadeOut(); await flushPromises()
    expect(main.play).toHaveBeenCalled()
    expect(v.liftOn).toHaveBeenCalledWith(main)
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true })
  })
  it('post-roll: iOS native fullscreen (webkitDisplayingFullscreen) is left before the veil and the ad', async () => {
    plan(['post'])
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const main = film(false) as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean; webkitExitFullscreen?: () => void }
    Object.defineProperty(main, 'webkitDisplayingFullscreen', { value: true, configurable: true })
    main.webkitExitFullscreen = vi.fn(() => order.push('ios:exitFullscreen')) as never
    const { v, release } = controlledVeil()
    const w = mountPhone(main, v)
    await flushPromises()
    let ended = false
    const done = w.vm.end().then(() => { ended = true })
    await flushPromises()
    expect(main.webkitExitFullscreen).toHaveBeenCalled()
    expect(order.indexOf('ios:exitFullscreen')).toBeLessThan(order.indexOf('veil:cover'))
    release(); await flushPromises()
    await w.get('[data-testid="ad-media"]').trigger('playing')
    await w.get('[data-testid="ad-media"]').trigger('ended')
    release(); await adFadeOut(); await done
    expect(ended).toBe(true)
  })
})

describe('phone ad break: strict autoplay fallbacks never hide the ad and never leave the stage black', () => {
  it('audible start refused (NotAllowedError): plays muted with a «звук» button; the tap unmutes', async () => {
    plan(['pre'])
    const calls: boolean[] = []
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      calls.push(this.muted)
      return this.muted ? Promise.resolve() : Promise.reject(notAllowed())
    })
    const { v, release } = controlledVeil()
    const w = mountPhone(film(false), v)
    await flushPromises(); release(); await flushPromises()
    expect(calls).toEqual([false, true]) // sound first, muted only after the refusal
    expect(w.vm.adMuted).toBe(true)
    expect(w.find('[data-testid="ad-sound"]').exists()).toBe(true)
    expect(w.vm.blocked).toBe(false)
    await w.get('[data-testid="ad-media"]').trigger('playing')
    expect(v.lift).toHaveBeenCalled()
    await w.get('[data-testid="ad-sound"]').trigger('click')
    expect(w.vm.adMuted).toBe(false)
    expect((w.get('[data-testid="ad-media"]').element as HTMLVideoElement).muted).toBe(false)
  })
  it('even the muted start refused: «Продолжить просмотр рекламы», the veil is lifted, the tap plays the ad', async () => {
    plan(['pre'])
    let allow = false
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => allow ? Promise.resolve() : Promise.reject(notAllowed()))
    const { v, release } = controlledVeil()
    const w = mountPhone(film(false), v)
    await flushPromises(); release(); await flushPromises()
    expect(w.vm.blocked).toBe(true)
    expect(v.lift).toHaveBeenCalled()
    expect(w.find('.ad-play').exists()).toBe(true)
    expect(w.vm.active).toBe(true) // the ad is NOT silently dropped
    allow = true
    await w.get('.ad-play').trigger('click'); await flushPromises()
    await w.get('[data-testid="ad-media"]').trigger('playing')
    expect(w.vm.blocked).toBe(false)
    expect(w.find('.ad-play').exists()).toBe(false)
  })
  it('the tap unlock primes the ad element inside the user gesture (load), never plays it there', async () => {
    plan(['pre'])
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const { v } = controlledVeil()
    const w = mountPhone(film(false), v, { requested: false })
    await flushPromises()
    const load = HTMLMediaElement.prototype.load as unknown as ReturnType<typeof vi.fn>
    load.mockClear(); play.mockClear()
    w.vm.unlock()
    expect(load).toHaveBeenCalled()
    expect(play).not.toHaveBeenCalled()
  })
})

describe('desktop container (no veil) is untouched by the phone flow', () => {
  it('a desktop pre-roll never touches fullscreen and shows no phone controls', async () => {
    device(WINDOWS)
    plan(['pre'])
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const main = film(false)
    const exit = vi.fn(() => Promise.resolve())
    Object.defineProperty(document, 'fullscreenElement', { value: main, configurable: true })
    Object.defineProperty(document, 'exitFullscreen', { value: exit, configurable: true })
    const w = mount(AdPlayback, { props: { main, targetId: 'movie', source: 'https://main.test/film.m3u8' } })
    wrappers.push(w)
    await flushPromises()
    expect(w.vm.busy).toBe(true)
    expect(exit).not.toHaveBeenCalled()
    expect(w.find('.ad-playback-container').classes()).not.toContain('is-mobile')
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true })
  })
})
