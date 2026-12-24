import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import {
  EARLY_END_MARGIN_S, RECOVERY_DEFAULTS, RESUME_PROGRESS_S, RESUME_REWIND_S, StreamRecovery, UNKNOWN_DURATION_MIN_PLAYED_S,
  isEarlyEnd, isFinalRecoveryError,
  recoverableMediaError, type RecoveryAttempt, type RecoveryResult,
} from '@/lib/streamRecovery'
import { StreamRecovery as TvRecovery, TV_RECOVERY_DEFAULTS } from '@/views/tv/tvRecovery'
import { ApiError } from '@/api/client'

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@/api/client', async (orig) => ({ ...(await orig<typeof import('@/api/client')>()), adRequest: mocks.request }))
vi.mock('@/lib/cinemaIntro', async (orig) => ({
  ...(await orig<typeof import('@/lib/cinemaIntro')>()),
  loadIntroConfig: vi.fn(async () => {}),
  introEnabledFor: () => false,
}))
import VideoPlayer from '@/components/VideoPlayer.vue'
import playerSource from '@/components/VideoPlayer.vue?raw'
import torrentSource from '@/components/TorrentPlayer.vue?raw'
import movieSource from '@/views/MovieDetailsView.vue?raw'
import seriesSource from '@/views/SeriesDetailsView.vue?raw'
import tvSource from '@/views/tv/TvPlayerView.vue?raw'

/** A controller on a hand-driven clock. */
function harness(results: RecoveryResult[] = [], make = (run: (a: RecoveryAttempt) => Promise<RecoveryResult>, o: object) => new StreamRecovery(run, o)) {
  let now = 0
  const timers: Array<{ at: number; ms: number; fn: () => void }> = []
  const runs: RecoveryAttempt[] = []
  const recovery = make(async (attempt) => { runs.push(attempt); return results.shift() ?? true }, {
    now: () => now,
    schedule: (fn: () => void, ms: number) => { const timer = { at: now + ms, ms, fn }; timers.push(timer); return timer },
    cancel: (handle: unknown) => { const i = timers.indexOf(handle as never); if (i >= 0) timers.splice(i, 1) },
  })
  const advance = async (ms: number) => {
    now += ms
    for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
      if (timer.at <= now) { timers.splice(timers.indexOf(timer), 1); timer.fn(); await flushPromises() }
    }
  }
  return { recovery, runs, advance, timers }
}

describe('streamRecovery (0.4.9): one policy for the web players', () => {
  it('backs off 1, 2, 4, 8, 15, 30 s and allows 6 attempts per 15 minutes', async () => {
    expect(RECOVERY_DEFAULTS).toMatchObject({ backoffMs: [1000, 2000, 4000, 8000, 15000, 30000], maxAttempts: 6, windowMs: 900_000, healthyMs: 120_000 })
    const { recovery, timers, advance } = harness(Array(10).fill(false))
    const gaveUp = vi.fn()
    recovery.onGiveUp = gaveUp
    recovery.noteProgress(600)
    const delays: number[] = []
    recovery.trigger('error')
    for (let i = 0; i < 6; i++) { delays.push(timers[0]?.ms ?? -1); await advance(30_000) }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 15000, 30000])
    expect(gaveUp).toHaveBeenCalledTimes(1)
  })

  it('a lost lease asks for a fresh session at once; later attempts always do', async () => {
    const { recovery, runs, advance } = harness([false, true])
    recovery.noteProgress(1200)
    expect(recovery.trigger('lease_lost')).toBe(true)
    await advance(1000)
    expect(runs[0]).toEqual({ attempt: 1, reason: 'lease_lost', position: 1200, refresh: true })
    await advance(2000)
    expect(runs[1]).toMatchObject({ attempt: 2, refresh: true })
  })

  it('a final refusal (no access, gone) gives up at once without burning the budget', async () => {
    const { recovery, runs, advance } = harness(['final'])
    const gaveUp = vi.fn()
    recovery.onGiveUp = gaveUp
    recovery.trigger('error')
    await advance(1000)
    expect(runs).toHaveLength(1)
    expect(gaveUp).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, reason: 'error' }))
    await advance(60_000)
    expect(runs).toHaveLength(1)
  })

  it('a throwing attempt is retried like a failed one', async () => {
    let calls = 0
    const { recovery, advance } = harness([], (_run, o) => new StreamRecovery(async () => { calls++; if (calls === 1) throw new Error('boom'); return true }, o))
    recovery.trigger('stall')
    await advance(1000)
    await advance(2000)
    expect(calls).toBe(2)
    expect(recovery.busy).toBe(false)
  })

  it('reset() in the middle of an attempt: the old film never reports back', async () => {
    let release!: (v: RecoveryResult) => void
    const { recovery, advance } = harness([], (_run, o) => new StreamRecovery(() => new Promise<RecoveryResult>((r) => { release = r }), o))
    const gaveUp = vi.fn()
    recovery.onGiveUp = gaveUp
    recovery.trigger('error')
    await advance(1000)
    expect(recovery.busy).toBe(true)
    recovery.reset(0)
    release(false)
    await flushPromises()
    expect(gaveUp).not.toHaveBeenCalled()
    expect(recovery.busy).toBe(false)
  })

  it('classifies errors, early ends and final HTTP answers', () => {
    expect(recoverableMediaError(2, true)).toBe(true)
    expect(recoverableMediaError(3, true)).toBe(true)       // the browser decoded this very file a moment ago
    expect(recoverableMediaError(4, true)).toBe(true)       // an expired / refused URL mid-film
    expect(recoverableMediaError(1, true)).toBe(false)      // a deliberate abort
    expect(recoverableMediaError(4, false)).toBe(false)     // before the first frames: the codec notice decides
    expect(isEarlyEnd(600, 5400)).toBe(true)
    expect(isEarlyEnd(5400 - EARLY_END_MARGIN_S + 1, 5400)).toBe(false)
    // 0.4.9: an unknown duration (.ts, cut before the metadata) is no pass to the credits once the film played
    expect(isEarlyEnd(600, Infinity)).toBe(true)
    expect(isEarlyEnd(600, 0)).toBe(true)
    expect(isEarlyEnd(600, NaN)).toBe(true)
    expect(isEarlyEnd(600, -1)).toBe(true)
    expect(isEarlyEnd(UNKNOWN_DURATION_MIN_PLAYED_S - 0.5, Infinity)).toBe(false)   // nothing really played
    expect(isEarlyEnd(0, 0)).toBe(false)
    expect(isEarlyEnd(600, Infinity, RESUME_PROGRESS_S - 0.5)).toBe(false)          // a reconnect brought nothing new: the end
    expect(isEarlyEnd(600, Infinity, RESUME_PROGRESS_S + 1)).toBe(true)
    expect(isEarlyEnd(600, 5400, 0)).toBe(true)                                     // a known duration decides alone
    for (const status of [400, 401, 403, 404, 410, 422]) expect(isFinalRecoveryError(new ApiError(status, 'x'))).toBe(true)
    for (const status of [409, 429, 500, 502, 503]) expect(isFinalRecoveryError(new ApiError(status, 'x'))).toBe(false)
    expect(isFinalRecoveryError(new Error('offline'))).toBe(false)
  })

  it('unknown duration: a cut stream is recovered, a reconnect that brings nothing new is the real end (no loop)', async () => {
    const { recovery, runs, advance } = harness([true, true])
    recovery.noteProgress(600)
    expect(recovery.endedEarly(600, Infinity)).toBe(true)          // no recovery yet: the film played, then «ended»
    expect(recovery.trigger('ended_early')).toBe(true)
    await advance(1000)
    expect(runs).toHaveLength(1)
    recovery.notePosition(600 - RESUME_REWIND_S)
    recovery.noteProgress(601)
    expect(recovery.endedEarly(601, 0)).toBe(false)               // 1 s past the cut second: that was the end
    recovery.noteProgress(640)
    expect(recovery.endedEarly(640, 0)).toBe(true)                // 40 s of new film: cut again, recover again
    expect(recovery.trigger('ended_early')).toBe(true)
    await advance(2000)
    expect(recovery.endedEarly(641, NaN)).toBe(false)             // measured from the latest cut second
    recovery.reset(0)
    expect(recovery.endedEarly(0.5, Infinity)).toBe(false)
    expect(recovery.endedEarly(30, Infinity)).toBe(true)
  })

  it('the TV app keeps its own faster tuning on the shared controller', () => {
    const { timers, recovery } = harness([], (run, o) => new TvRecovery(run, o))
    recovery.trigger('error')
    expect(timers[0].ms).toBe(TV_RECOVERY_DEFAULTS.backoffMs[0])
    expect(TV_RECOVERY_DEFAULTS.backoffMs[0]).toBe(700)
  })
})

describe('VideoPlayer (0.4.9): a broken stream reopens at the same second, never closes', () => {
  const SRC = 'https://tg-node-1.example/stream/1?token=old'
  const FRESH = 'https://tg-node-1.example/stream/1?token=fresh'
  const wrappers: any[] = []
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.request.mockReset().mockResolvedValue({})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve())
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  })
  afterEach(() => { wrappers.splice(0).forEach(w => w.unmount()); vi.useRealTimers(); vi.restoreAllMocks() })

  async function playing(props: Record<string, unknown> = {}, filmDuration = 5400) {
    const w = mount(VideoPlayer, { props: { src: SRC, ...props }, global: { stubs: { CinemaIntro: true, AdPlaybackContainer: { template: '<div />', methods: { end: async () => {}, tick: () => {} } } } } })
    wrappers.push(w)
    await vi.advanceTimersByTimeAsync(0)
    const el = w.get('video').element as HTMLVideoElement
    const state = { time: 0, error: 0 }
    const load = vi.fn()
    const play = vi.fn(() => Promise.resolve())
    Object.defineProperties(el, {
      duration: { configurable: true, get: () => filmDuration },
      currentTime: { configurable: true, get: () => state.time, set: (v: number) => { state.time = v } },
      error: { configurable: true, get: () => (state.error ? { code: state.error } : null) },
      load: { configurable: true, value: load },
      play: { configurable: true, value: play },
    })
    await w.get('video').trigger('loadedmetadata')
    await w.get('video').trigger('playing')
    state.time = 600
    await w.get('video').trigger('timeupdate')
    return { w, el, state, load, play }
  }

  it('a network error mid-film: no media-error, a notice, reload and seek back to the last second', async () => {
    const { w, state, load, play } = await playing()
    state.error = 2
    await w.get('video').trigger('error')
    expect(w.emitted('media-error')).toBeUndefined()
    expect(w.find('[data-testid="player-reconnecting"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
    state.error = 0
    state.time = 0
    play.mockClear()
    await w.get('video').trigger('loadedmetadata')
    expect(state.time).toBe(600 - RESUME_REWIND_S)
    expect(play).toHaveBeenCalled()
    await w.get('video').trigger('playing')
    await flushPromises()
    expect(w.find('[data-testid="player-reconnecting"]').exists()).toBe(false)
    expect(w.emitted('ended')).toBeUndefined()
  })

  it('«ended» at minute 10 of a 90-minute film is a cut stream: no ended, no completed history', async () => {
    const { w, load } = await playing({ historySessionId: 'session' })
    mocks.request.mockClear()
    await w.get('video').trigger('ended')
    await flushPromises()
    expect(w.emitted('ended')).toBeUndefined()
    expect(mocks.request.mock.calls.some(c => String(c[1]?.body ?? '').includes('"ended":true'))).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('«ended» of a stream with an unknown duration (.ts / Infinity) is a cut stream; a reconnect with nothing new ends normally', async () => {
    const { w, state, load } = await playing({ historySessionId: 'session' }, Infinity)
    mocks.request.mockClear()
    await w.get('video').trigger('ended')
    await flushPromises()
    expect(w.emitted('ended')).toBeUndefined()
    expect(mocks.request.mock.calls.some(c => String(c[1]?.body ?? '').includes('"ended":true'))).toBe(false)
    expect(w.find('[data-testid="player-reconnecting"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
    state.time = 0
    await w.get('video').trigger('loadedmetadata')
    expect(state.time).toBe(600 - RESUME_REWIND_S)
    await w.get('video').trigger('playing')
    await flushPromises()
    state.time = 600.5
    await w.get('video').trigger('timeupdate')
    await w.get('video').trigger('ended')                      // nothing past the cut second: the real end
    await flushPromises()
    expect(w.emitted('ended')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(load).toHaveBeenCalledTimes(1)                       // no loop on the real end
  })

  it('the 2nd attempt plays a fresh URL on the element only (src prop, intro and ads untouched)', async () => {
    const refreshStream = vi.fn(async () => FRESH)
    const { w, el, state } = await playing({ refreshStream })
    state.error = 2
    await w.get('video').trigger('error')
    await vi.advanceTimersByTimeAsync(1000)
    expect(refreshStream).not.toHaveBeenCalled()             // the 1st attempt reopens the same URL
    await w.get('video').trigger('error')                     // ...and fails
    await vi.advanceTimersByTimeAsync(2000)
    expect(refreshStream).toHaveBeenCalledTimes(1)
    await flushPromises()
    expect(el.getAttribute('src')).toBe(FRESH)
    expect(w.props('src')).toBe(SRC)
  })

  it('a lost lease refreshes the session at once', async () => {
    const refreshStream = vi.fn(async () => FRESH)
    const { w } = await playing({ refreshStream })
    expect((w.vm as any).leaseLost()).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(refreshStream).toHaveBeenCalledWith('lease_lost')
  })

  it('a final refusal of the fresh session ends with an explicit media-error', async () => {
    const refreshStream = vi.fn(async () => { throw new ApiError(403, 'forbidden') })
    const { w } = await playing({ refreshStream })
    ;(w.vm as any).leaseLost()
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(w.emitted('media-error')).toHaveLength(1)
    expect(w.find('[data-testid="player-reconnecting"]').exists()).toBe(false)
  })

  it('a frozen picture while playing is a stall: reopened after 45 s', async () => {
    const { load } = await playing()
    await vi.advanceTimersByTimeAsync(RECOVERY_DEFAULTS.stallMs - 2000)
    expect(load).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4000 + 1000)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('a reopen that never brings the frame ends in an honest status with «Повторить», never a silent ended', async () => {
    // 0.6.1 (TZ section 5): TG has its own finite budget — 20 s from the start of the reopen — instead of six
    // 30-second reopen attempts; the viewer sees the reason and retries at the same second.
    const { w, state } = await playing()
    state.error = 2
    await w.get('video').trigger('error')
    for (let i = 0; i < 6; i++) { await vi.advanceTimersByTimeAsync(30_000); await w.get('video').trigger('error') }
    expect(w.find('[data-testid="tg-target-stuck"]').exists()).toBe(true)
    expect(w.find('[data-testid="tg-target-retry"]').exists()).toBe(true)
    expect(w.emitted('ended')).toBeUndefined()
  })

  it('an error before the first frames still reaches the owner at once (codec / unavailable diagnosis)', async () => {
    const w = mount(VideoPlayer, { props: { src: SRC }, global: { stubs: { CinemaIntro: true, AdPlaybackContainer: { template: '<div />', methods: { end: async () => {}, tick: () => {} } } } } })
    wrappers.push(w)
    Object.defineProperty(w.get('video').element, 'error', { configurable: true, value: { code: 4 } })
    await w.get('video').trigger('error')
    expect(w.emitted('media-error')).toEqual([[4]])
  })
})

describe('owners wire the recovery (0.4.9)', () => {
  it('movie / series pages hand a fresh-session factory to the player; the movie page reacts to a lost lease', () => {
    expect(movieSource).toContain(':refresh-stream="refreshStream"')
    expect(movieSource).toMatch(/videoPlayer\.value\?\.leaseLost\?\.\(\)/)
    // the old session ends (awaited) before the new one starts: no false concurrent-stream limit
    expect(movieSource).toMatch(/await apiClient\.stopPlayback\(previous\)[\s\S]{0,200}startPlayback/)
    expect(seriesSource).toContain(':refresh-stream="refreshStream"')
  })

  it('the torrent player pins the release on a fresh ticket and the TV app reacts to a lost lease', () => {
    expect(torrentSource).toContain("source_id: playingSourceId")
    expect(torrentSource).toContain("recovery.trigger('ended_early')")
    expect(tvSource).toContain("recovery.trigger('lease_lost')")
    expect(tvSource).toMatch(/await apiClient\.stopPlayback\(previous\)/)
  })

  it('every player asks the controller about an «ended» (unknown-duration aware), never the bare duration check', () => {
    expect(playerSource).toContain('recovery.endedEarly(position, knownDuration)')
    expect(torrentSource).toContain('recovery.endedEarly(position, knownDuration)')
    expect(tvSource).toContain('recovery.endedEarly(position, duration.value)')
    for (const source of [playerSource, torrentSource, tvSource]) expect(source).not.toMatch(/\bisEarlyEnd\(/)
  })

  it('recovery logs never carry the stream URL', () => {
    for (const source of [playerSource, torrentSource]) {
      for (const line of source.split('\n').filter(l => l.includes('logRecovery('))) expect(line).not.toMatch(/src|url|Url/)
    }
  })
})
