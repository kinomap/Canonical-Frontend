import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { RECOVERY_DEFAULTS, RESUME_REWIND_S, StreamRecovery, resumeTarget, type RecoveryAttempt } from '@/lib/streamRecovery'
import { useNodeIntro } from './nodeIntro'
const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
import Player from '@/components/TorrentPlayer.vue'

// 0.4.10 (TZ player-occlusion-seek-smoothness, block 2): a seek over a torrent never hangs forever.
describe('StreamRecovery seek stall (0.4.10)', () => {
  function controller() {
    let now = 0
    const timers: Array<{ fn: () => void; at: number }> = []
    const runs: RecoveryAttempt[] = []
    const recovery = new StreamRecovery(async (a) => { runs.push(a); return true }, {
      now: () => now,
      schedule: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t },
      cancel: (t) => { const i = timers.indexOf(t as never); if (i >= 0) timers.splice(i, 1) },
    })
    const advance = async (ms: number) => {
      now += ms
      for (const t of timers.splice(0).filter(t => t.at <= now)) t.fn()
      await Promise.resolve(); await Promise.resolve()
    }
    return { recovery, runs, advance }
  }

  it('a seek that never lands triggers «seek_stall» after seekStallMs and reopens exactly at the target', async () => {
    const { recovery, runs, advance } = controller()
    recovery.setExpectPlaying(true)
    recovery.noteProgress(600)
    recovery.noteSeeking(3000)
    expect(recovery.seeking).toBe(true)
    expect(recovery.position).toBe(3000)                       // the target is the resume point at once
    await advance(RECOVERY_DEFAULTS.seekStallMs - 1)
    expect(recovery.check()).toBe(false)
    recovery.noteProgress(3000)                                // timeupdate at the target never clears it
    await advance(1)
    expect(recovery.check()).toBe(true)
    expect(RECOVERY_DEFAULTS.seekStallMs).toBeLessThan(RECOVERY_DEFAULTS.stallMs)
    await advance(RECOVERY_DEFAULTS.backoffMs[0])
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ reason: 'seek_stall', position: 3000 })
    expect(resumeTarget(runs[0])).toBe(3000)                   // no rewind: the viewer chose that second
    expect(resumeTarget({ reason: 'stall', position: 3000 })).toBe(3000 - RESUME_REWIND_S)
    expect(recovery.seeking).toBe(false)
  })

  it('a seek that lands, a paused viewer or a new target never trigger it early', async () => {
    const { recovery, advance } = controller()
    recovery.setExpectPlaying(true)
    recovery.noteSeeking(100)
    await advance(10_000)
    recovery.noteSeeked(100)
    await advance(RECOVERY_DEFAULTS.seekStallMs)
    expect(recovery.check()).toBe(false)
    recovery.noteSeeking(200)
    await advance(15_000)
    recovery.noteSeeking(400)                                  // the viewer drags on: the clock restarts
    await advance(15_000)
    expect(recovery.check()).toBe(false)
    recovery.setExpectPlaying(false)                           // paused: nothing reopens behind the viewer
    await advance(RECOVERY_DEFAULTS.seekStallMs)
    expect(recovery.check()).toBe(false)
    recovery.reset(0)
    expect(recovery.seeking).toBe(false)
  })

  it('any other reopen during a pending seek takes the seek over: no second, late «seek_stall» reopen', async () => {
    for (const reason of ['error', 'lease_lost'] as const) {
      const { recovery, runs, advance } = controller()
      recovery.setExpectPlaying(true)
      recovery.noteProgress(600)
      recovery.noteSeeking(3000)
      await advance(3000)
      expect(recovery.trigger(reason)).toBe(true)              // the Range breaks while the seek is pending
      expect(recovery.seeking).toBe(false)
      await advance(RECOVERY_DEFAULTS.backoffMs[0])
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ reason, position: 3000 })  // reopened around the seek target
      for (let s = 1; s <= 30; s++) { await advance(1000); recovery.noteProgress(2997 + s) }  // and it plays on
      expect(recovery.check()).toBe(false)
      await advance(RECOVERY_DEFAULTS.backoffMs[0])
      expect(runs).toHaveLength(1)
    }
  })
})

const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } }
const ticket = (url: string, source_id = 's-1080') => ({ stream_url: url, expires_at: '2026-12-16T12:00:00Z', title: 'Film', source_id })
let clock = 0
beforeEach(() => {
  api.playbackTicket.mockReset()
  useNodeIntro()
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetIntroConfigForTests() })

async function playingFilm() {
  // The stall watchdog (setInterval) starts with the film: fake timers must be in place before it.
  vi.useFakeTimers({ shouldAdvanceTime: true })
  api.playbackTicket.mockResolvedValueOnce(ticket('https://media.example/stream/old.mp4'))
  const w = mount(Player, { ...options, props: { access: true, accessError: false, kind: 'movie', tmdbId: 77, ready: true } })
  await w.get('.browser-play').trigger('click'); await flushPromises()
  const el = w.get('video.torrent-video'), film = el.element as HTMLVideoElement
  const state = { paused: true, time: 0, width: 0, error: 0 }
  const play = vi.fn(() => Promise.resolve())
  const load = vi.fn()
  Object.defineProperties(film, {
    play: { configurable: true, value: play },
    load: { configurable: true, value: load },
    paused: { configurable: true, get: () => state.paused },
    duration: { configurable: true, get: () => 5400 },
    currentTime: { configurable: true, get: () => state.time, set: (v: number) => { state.time = v } },
    videoWidth: { configurable: true, get: () => state.width },
    videoHeight: { configurable: true, get: () => (state.width ? 1080 : 0) },
    error: { configurable: true, get: () => (state.error ? { code: state.error } : null) },
  })
  await el.trigger('loadedmetadata')
  state.paused = false; state.width = 1920; await el.trigger('playing')
  state.time = 0.05; await el.trigger('timeupdate')
  for (const c of w.findAll('.cinema-intro video')) await c.trigger('ended')
  state.time = 0.2; await el.trigger('timeupdate')
  await vi.advanceTimersByTimeAsync(0)
  expect(w.get('[data-testid="launch-overlay"]').classes()).toContain('is-hidden')
  state.time = 600; await el.trigger('timeupdate')
  return { w, el: () => w.get('video.torrent-video'), state, play, load }
}

describe('TorrentPlayer: a stuck seek reopens the stream at the target (0.4.10)', () => {
  it('seeking that never lands -> reconnect notice -> reopened exactly at the seek target', async () => {
    const { w, el, state, load } = await playingFilm()
    state.time = 3000; await el().trigger('seeking')            // the viewer jumps to 50:00, the torrent is cold
    await vi.advanceTimersByTimeAsync(RECOVERY_DEFAULTS.seekStallMs - 2000)
    expect(load).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4000)                    // the watchdog sees the seek clock run out
    expect(w.find('[data-testid="torrent-reconnecting"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(RECOVERY_DEFAULTS.backoffMs[0])
    expect(load).toHaveBeenCalledTimes(1)
    state.time = 0; await el().trigger('loadedmetadata')
    expect(state.time).toBe(3000)                              // the target second, not 3000 - rewind
    w.unmount()
  })

  it('a stream error in the middle of a seek reopens once and never rewinds the film again later', async () => {
    const { w, el, state, load } = await playingFilm()
    state.time = 3000; await el().trigger('seeking')            // the viewer jumps to 50:00
    await vi.advanceTimersByTimeAsync(3000)
    state.error = 2; await el().trigger('error')                // the Range breaks before the seek lands
    expect(w.find('[data-testid="torrent-reconnecting"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(RECOVERY_DEFAULTS.backoffMs[0])
    expect(load).toHaveBeenCalledTimes(1)
    state.error = 0; state.time = 0; await el().trigger('loadedmetadata')
    const resumed = state.time
    expect(resumed).toBeGreaterThan(2990)                       // reopened around the target
    await el().trigger('seeking'); await el().trigger('seeked') // the reopen's own seek (ignored: busy)
    state.paused = false; await el().trigger('playing')
    await vi.advanceTimersByTimeAsync(0)
    for (let s = 1; s <= 30; s++) {                             // and it plays on, well past seekStallMs
      await vi.advanceTimersByTimeAsync(1000)
      state.time = resumed + s; await el().trigger('timeupdate')
    }
    expect(load).toHaveBeenCalledTimes(1)                       // no late «seek_stall» reopen back to 50:00
    expect(w.find('[data-testid="torrent-reconnecting"]').exists()).toBe(false)
    expect(state.time).toBe(resumed + 30)
    w.unmount()
  })

  it('a seek that lands in time changes nothing', async () => {
    const { w, el, state, load } = await playingFilm()
    state.time = 3000; await el().trigger('seeking')
    await vi.advanceTimersByTimeAsync(5000)
    await el().trigger('seeked')
    state.time = 3001; await el().trigger('timeupdate')
    await vi.advanceTimersByTimeAsync(RECOVERY_DEFAULTS.seekStallMs + 4000)
    state.time = 3030; await el().trigger('timeupdate')
    expect(load).not.toHaveBeenCalled()
    expect(w.find('[data-testid="torrent-reconnecting"]').exists()).toBe(false)
    w.unmount()
  })
})
