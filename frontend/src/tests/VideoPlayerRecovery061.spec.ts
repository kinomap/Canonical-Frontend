/**
 * playback-recovery-061 P0.1 item 5 (TG web player, TZ section 4): VideoPlayer.vue.
 * A reopen after a drop never plays unconditionally at loadedmetadata: a paused viewer stays paused; the viewer's
 * own seek during a busy recovery wins at once and is restored exactly (no -3 s, no return to the old second).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@/api/client', async (orig) => ({ ...(await orig<typeof import('@/api/client')>()), adRequest: mocks.request }))
vi.mock('@/lib/cinemaIntro', async (orig) => ({
  ...(await orig<typeof import('@/lib/cinemaIntro')>()),
  loadIntroConfig: vi.fn(async () => {}),
  introEnabledFor: () => false,
}))
import VideoPlayer from '@/components/VideoPlayer.vue'

const SRC = 'https://tg-node-1.example/stream/1?token=old'
const wrappers: any[] = []
beforeEach(() => {
  vi.useFakeTimers()
  mocks.request.mockReset().mockResolvedValue({})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => { wrappers.splice(0).forEach(w => w.unmount()); vi.useRealTimers(); vi.restoreAllMocks() })

async function playing() {
  const w = mount(VideoPlayer, { props: { src: SRC }, global: { stubs: { CinemaIntro: true, AdPlaybackContainer: { template: '<div />', methods: { end: async () => {}, tick: () => {} } } } } })
  wrappers.push(w)
  await vi.advanceTimersByTimeAsync(0)
  const el = w.get('video').element as HTMLVideoElement
  const state = { time: 0, error: 0, paused: false, ready: 4, sets: [] as number[] }
  const load = vi.fn()
  const play = vi.fn(() => { state.paused = false; return Promise.resolve() })
  Object.defineProperties(el, {
    duration: { configurable: true, get: () => 5400 },
    paused: { configurable: true, get: () => state.paused },
    readyState: { configurable: true, get: () => state.ready },
    seeking: { configurable: true, get: () => state.ready < 2 },
    currentTime: { configurable: true, get: () => state.time, set: (v: number) => { state.time = v; state.sets.push(v) } },
    error: { configurable: true, get: () => (state.error ? { code: state.error } : null) },
    load: { configurable: true, value: load },
    play: { configurable: true, value: play },
  })
  await w.get('video').trigger('loadedmetadata')
  await w.get('video').trigger('playing')
  state.time = 600
  await w.get('video').trigger('timeupdate')
  state.sets.length = 0
  return { w, el, state, load, play }
}

describe('TG VideoPlayer (0.6.1): reopen rules of section 4', () => {
  it('a paused viewer stays paused after a reopen: frame at the second, no play(), no sound', async () => {
    const { w, state, load, play } = await playing()
    state.paused = true
    await w.get('video').trigger('pause')
    state.error = 2
    await w.get('video').trigger('error')
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
    state.error = 0
    play.mockClear()
    await w.get('video').trigger('loadedmetadata')
    expect(Math.abs(state.time - 600) <= 3).toBe(true)
    expect(play).not.toHaveBeenCalled()
  })

  it('the viewer seeks during a busy recovery: the reopen lands exactly at the new target (no -3, no old second)', async () => {
    const { w, state, load, play } = await playing()
    state.error = 2
    await w.get('video').trigger('error')          // recovery busy (backoff 1 s)
    state.time = 1800
    await w.get('video').trigger('seeking')         // the viewer's own seek wins at once
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
    state.error = 0
    state.sets.length = 0
    await w.get('video').trigger('loadedmetadata')
    expect(state.sets).toEqual([1800])
    expect(play).toHaveBeenCalled()
  })

  it('a playing viewer is played again after the reopen (guard)', async () => {
    const { w, state, play } = await playing()
    state.error = 2
    await w.get('video').trigger('error')
    await vi.advanceTimersByTimeAsync(1000)
    state.error = 0
    play.mockClear()
    await w.get('video').trigger('loadedmetadata')
    expect(play).toHaveBeenCalled()
  })
})


// 0.6.1 TZ section 5 (STAGE-1-CONTINUE-TZ 2.2): a separate TG budget. Without the target frame 20 s after the viewer's
// seek / the start of a recovery the automatic wait ends: an honest status with «Повторить» at the same second,
// the pause kept, no intro again.
describe('TG VideoPlayer (0.6.1): 20 s target-frame budget', () => {
  const stuck = (w: any) => w.find('[data-testid="tg-target-stuck"]')

  it('a paused seek without its frame for 20 s: honest status + «Повторить» at the same second, pause kept', async () => {
    const { w, state, load, play } = await playing()
    state.paused = true
    await w.get('video').trigger('pause')
    state.time = 1800
    state.ready = 1
    await w.get('video').trigger('seeking')
    await vi.advanceTimersByTimeAsync(19_000)
    expect(stuck(w).exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(stuck(w).exists()).toBe(true)
    expect(stuck(w).find('[data-testid="tg-target-retry"]').exists()).toBe(true)
    expect(w.findComponent({ name: 'CinemaIntro' }).exists()).toBe(false)
    load.mockClear(); play.mockClear(); state.sets.length = 0
    await stuck(w).get('button').trigger('click')
    await vi.advanceTimersByTimeAsync(1_500)
    expect(load).toHaveBeenCalledTimes(1)
    state.ready = 2
    await w.get('video').trigger('loadedmetadata')
    expect(state.sets).toEqual([1800])
    expect(play).not.toHaveBeenCalled()
    expect(stuck(w).exists()).toBe(false)
    expect(w.emitted('media-error')).toBeUndefined()
  })

  it('a reopen that brings no frame for 20 s stops the automatic attempts (no endless reconnect)', async () => {
    const { w, state, load } = await playing()
    state.error = 2
    await w.get('video').trigger('error')
    await vi.advanceTimersByTimeAsync(22_500)          // backoff 1 s + 20 s from the start of the reopen
    expect(stuck(w).exists()).toBe(true)
    expect(w.find('[data-testid="player-reconnecting"]').exists()).toBe(false)
    const calls = load.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(load.mock.calls.length).toBe(calls)
    expect(w.emitted('media-error')).toBeUndefined()
  })

  it('a frame that arrives within 20 s keeps the film going (guard)', async () => {
    const { w, state } = await playing()
    state.time = 1800
    state.ready = 1
    await w.get('video').trigger('seeking')
    await vi.advanceTimersByTimeAsync(8_000)
    state.ready = 4
    await w.get('video').trigger('seeked')
    state.time = 1801
    await w.get('video').trigger('timeupdate')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(stuck(w).exists()).toBe(false)
  })
})
