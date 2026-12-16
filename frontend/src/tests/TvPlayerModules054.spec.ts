import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  endTvSession, formatTvCrumbs, formatUncleanSession, readTvCrumbs, resetTvCrashLogForTests, sanitizeCrumbText,
  startTvSession, tvCrumb, tvSessionAlive,
} from '@/views/tv/tvCrashLog'
import { StreamRecovery, isEarlyEnd, type RecoveryAttempt } from '@/views/tv/tvRecovery'
import { SeekHold, formatHudClock, fractionAt, timeAtFraction } from '@/views/tv/tvSeekBar'
import {
  audioMetaFromCatalog, audioMetaFromTorrent, audioParamOf, buildAudioOptions, metaInPlayOrder, supportsNodeAudio,
  switchableSources, withAudioParam,
} from '@/views/tv/tvAudioChoice'
import type { ContainerAudioTrack, TorrentSource } from '@/api/torrents'

describe('tvCrashLog (054): breadcrumbs that survive an MSX restart', () => {
  beforeEach(() => { localStorage.clear(); resetTvCrashLogForTests() })

  it('never stores a token, a query string or a UUID', () => {
    const text = sanitizeCrumbText('https://node.example/stream/0f8fad5b-d9cb-469f-a165-70867728950e?token=eyJhbGciOiJIUzI1NiJ9.payload.sig&a=2')
    expect(text).toBe('https://node.example/stream/<id>')
    expect(sanitizeCrumbText('Bearer abcdefghijklmnopqrstuvwxyz0123456789')).toBe('Bearer <redacted>')
    tvCrumb('media_error', { url: 'https://x.example/s?token=secret-secret-secret-secret', pos: 12.345 })
    const raw = localStorage.getItem('kinosota.tv.crashlog.v1') ?? ''
    expect(raw).not.toContain('secret')
    expect(readTvCrumbs()[0].d).toEqual({ url: 'https://x.example/s', pos: 12.3 })
  })

  it('keeps a bounded ring', () => {
    for (let i = 0; i < 400; i++) tvCrumb('tick', { i })
    const crumbs = readTvCrumbs()
    expect(crumbs.length).toBe(160)
    expect(crumbs[crumbs.length - 1].d).toEqual({ i: 399 })
  })

  it('a session that never ended is reported on the next start with its last breadcrumbs', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-11T20:00:00Z'))
    expect(startTvSession({ engine: 'html5' })).toBeNull()
    tvCrumb('seek', { to: 600 })
    vi.setSystemTime(new Date('2026-12-11T20:12:00Z'))
    tvSessionAlive({ pos: 720, engine: 'html5', buf: 14, heap: 180 })
    tvCrumb('stall', { pos: 721 })
    // The TV killed the page here (no endTvSession): a new page load starts.
    resetTvCrashLogForTests()
    vi.setSystemTime(new Date('2026-12-11T20:13:30Z'))
    const unclean = startTvSession({ engine: 'html5' })
    expect(unclean).not.toBeNull()
    expect(unclean!.silentForMs).toBe(90_000)
    expect(unclean!.lastCrumbs.map(c => c.e)).toEqual(['session_start', 'seek', 'stall'])
    const report = formatUncleanSession(unclean!)
    expect(report[0]).toContain('позиция 720')
    expect(report[0]).toContain('heap 180')
    expect(readTvCrumbs().some(c => c.e === 'previous_session_unclean')).toBe(true)
    // A clean exit is not reported again.
    endTvSession('exit')
    resetTvCrashLogForTests()
    expect(startTvSession()).toBeNull()
    expect(formatTvCrumbs(3).length).toBe(3)
    vi.useRealTimers()
  })

  it('works without storage (private mode / quota): nothing throws', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceeded') })
    expect(() => { startTvSession(); tvCrumb('x'); tvSessionAlive({ pos: 1 }); endTvSession('exit') }).not.toThrow()
    spy.mockRestore()
  })
})

describe('tvRecovery (054): reopen instead of the error screen', () => {
  function harness(results: boolean[] = []) {
    let now = 0
    const timers: Array<{ at: number; fn: () => void }> = []
    const runs: RecoveryAttempt[] = []
    const recovery = new StreamRecovery(async (attempt) => { runs.push(attempt); return results.shift() ?? true }, {
      now: () => now,
      schedule: (fn, ms) => { const timer = { at: now + ms, fn }; timers.push(timer); return timer },
      cancel: (handle) => { const i = timers.indexOf(handle as never); if (i >= 0) timers.splice(i, 1) },
    })
    const advance = async (ms: number) => {
      now += ms
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
        if (timer.at <= now) { timers.splice(timers.indexOf(timer), 1); timer.fn(); await Promise.resolve(); await Promise.resolve() }
      }
    }
    return { recovery, runs, advance, setNow: (value: number) => { now = value }, timers }
  }

  it('an error reopens at the last good second; from the 2nd attempt with a fresh URL', async () => {
    const { recovery, runs, advance } = harness([false, true])
    recovery.setExpectPlaying(true)
    recovery.noteProgress(600)
    expect(recovery.trigger('error')).toBe(true)
    expect(recovery.trigger('error')).toBe(true)          // already scheduled: no second attempt
    await advance(700)
    expect(runs).toEqual([{ attempt: 1, reason: 'error', position: 600, refresh: false }])
    await advance(2000)
    expect(runs[1]).toEqual({ attempt: 2, reason: 'error', position: 600, refresh: true })
  })

  it('gives up after the budget so the error screen can show', async () => {
    const { recovery, advance } = harness(Array(10).fill(false))
    const gaveUp = vi.fn()
    recovery.onGiveUp = gaveUp
    recovery.noteProgress(100)
    recovery.trigger('error')
    for (let i = 0; i < 8; i++) await advance(20_000)
    expect(gaveUp).toHaveBeenCalledTimes(1)
    expect(recovery.trigger('error')).toBe(false)
  })

  it('a frozen position while playing is a stall; paused / hidden is not', async () => {
    const { recovery, runs, advance, setNow } = harness()
    recovery.noteProgress(50)
    recovery.setExpectPlaying(false)
    setNow(60_000)
    expect(recovery.check()).toBe(false)
    recovery.setExpectPlaying(true)
    setNow(80_000)
    expect(recovery.check()).toBe(false)                    // < 30 s since playing resumed
    setNow(95_000)
    expect(recovery.check()).toBe(true)
    await advance(1000)
    expect(runs[0].reason).toBe('stall')
  })

  it('steady playback forgets earlier attempts; reset() starts a new film', async () => {
    const { recovery, advance, setNow } = harness()
    recovery.trigger('error')
    await advance(1000)
    expect(recovery.attemptsInWindow).toBe(1)
    setNow(200_000)
    recovery.noteProgress(300)
    expect(recovery.attemptsInWindow).toBe(0)
    recovery.trigger('stall')
    recovery.reset(0)
    expect(recovery.busy).toBe(false)
    expect(recovery.position).toBe(0)
  })

  it('an «ended» long before the duration is a cut stream', () => {
    expect(isEarlyEnd(700, 5400)).toBe(true)
    expect(isEarlyEnd(5380, 5400)).toBe(false)
    // 0.4.9: a stream cut before its duration is known (.ts, no metadata yet) is no pass to the credits
    expect(isEarlyEnd(700, 0)).toBe(true)
    expect(isEarlyEnd(700, Infinity)).toBe(true)
    expect(isEarlyEnd(0.2, 0)).toBe(false)
    expect(isEarlyEnd(700, 0, 1)).toBe(false)   // a reconnect of that spot brought nothing new: the end
  })
})

describe('tvSeekBar (054): pointer timeline', () => {
  it('maps the pointer to a fraction and a time, clamped', () => {
    const rect = { left: 100, width: 1000 }
    expect(fractionAt(600, rect)).toBe(0.5)
    expect(fractionAt(50, rect)).toBe(0)
    expect(fractionAt(5000, rect)).toBe(1)
    expect(timeAtFraction(0.5, 5400)).toBe(2700)
    expect(timeAtFraction(1, 5400)).toBe(5399)
    expect(timeAtFraction(0.5, 0)).toBe(0)
  })

  it('holds the target until the engine is there (no jump back while rebuffering)', () => {
    let now = 0
    const hold = new SeekHold({ now: () => now })
    hold.hold(1800)
    expect(hold.display(300)).toBe(1800)                   // AVPlay still reports the old second
    now = 5000
    expect(hold.display(301)).toBe(1800)
    expect(hold.display(1799)).toBe(1799)                  // arrived: engine time again
    expect(hold.active).toBe(false)
    hold.hold(100)
    now = 30_000
    expect(hold.display(2000)).toBe(2000)                  // timed out: the engine wins
  })

  it('formats the preview clock', () => {
    expect(formatHudClock(65)).toBe('1:05')
    expect(formatHudClock(3725)).toBe('1:02:05')
    expect(formatHudClock(NaN)).toBe('0:00')
  })
})

describe('tvAudioChoice (054): dub switching', () => {
  // Same shape as the backend's ContainerAudioTrack (language already normalised to TorrentLanguage | 'und').
  const torrentTracks: ContainerAudioTrack[] = [
    { index: 1, language: 'ru', title: 'Дубляж', codec: 'ac3', channels: 6 },
    { index: 2, language: 'ru', title: 'Многоголосый', codec: 'aac', channels: 2 },
    { index: 3, language: 'en', title: 'Original', codec: 'dts', channels: 6 },
  ]

  it('builds node URLs with a=N and keeps every other parameter', () => {
    const url = 'https://media.example/stream/src-1?token=abc'
    expect(withAudioParam(url, 3)).toBe('https://media.example/stream/src-1?token=abc&a=3')
    expect(withAudioParam(withAudioParam(url, 3), 2)).toBe('https://media.example/stream/src-1?token=abc&a=2')
    expect(withAudioParam(withAudioParam(url, 3), 1)).toBe(url)
    expect(withAudioParam('https://t.example/stream/0f8fad5b-d9cb-469f-a165-70867728950e', 2)).toBe('https://t.example/stream/0f8fad5b-d9cb-469f-a165-70867728950e?a=2')
    expect(audioParamOf('https://t.example/stream/x?a=3')).toBe(3)
    expect(audioParamOf('https://t.example/stream/x?token=a=3')).toBe(1)
    expect(supportsNodeAudio('https://media.example/stream/src-1?token=abc')).toBe(true)
    expect(supportsNodeAudio('https://stream.example/550.mp4')).toBe(false)
  })

  it('maps torrent (1-based) and catalogue (0-based) track numbering to node ordinals', () => {
    expect(audioMetaFromTorrent(torrentTracks).map(m => m.ordinal)).toEqual([1, 2, 3])
    expect(audioMetaFromTorrent(torrentTracks)[0].label).toContain('5.1')
    const catalog = audioMetaFromCatalog([
      { id: 'a', movie_id: 'm', track_index: 0, language: 'ru', title: 'Русский', is_default: true },
      { id: 'b', movie_id: 'm', track_index: 1, language: 'en', title: 'English', is_default: false },
    ] as never)
    expect(catalog.map(m => m.ordinal)).toEqual([1, 2])
  })

  it('engine mode uses the engine list; node mode offers the container tracks with a=N', () => {
    const meta = audioMetaFromTorrent(torrentTracks)
    const engine = buildAudioOptions({
      engineTracks: [{ index: 1, label: 'Дорожка 1', active: true }, { index: 2, label: 'Дорожка 2', active: false }, { index: 3, label: 'eng', active: false }],
      engineCanSwitch: true, meta, nodeCapable: false, nodeOrdinal: 1,
    })
    expect(engine.map(o => o.action)).toEqual([{ kind: 'engine', listIndex: 0 }, { kind: 'engine', listIndex: 1 }, { kind: 'engine', listIndex: 2 }])
    expect(engine[1].label).toContain('Многоголосый')        // generic engine label replaced by the container title
    const node = buildAudioOptions({ engineTracks: [], engineCanSwitch: false, meta, nodeCapable: true, nodeOrdinal: 3 })
    expect(node.map(o => [o.active, o.action])).toEqual([
      [false, { kind: 'node', ordinal: 1 }], [false, { kind: 'node', ordinal: 2 }], [true, { kind: 'node', ordinal: 3 }],
    ])
    expect(metaInPlayOrder(meta, 3).map(m => m.ordinal)).toEqual([3, 1, 2])
  })

  it('other releases of the same episode are offered as voice-overs', () => {
    const source = (id: string, voices: string[], episodes: Array<{ season: number; episode: number }> = []) =>
      ({ source_id: id, title: id, voices, quality: '1080p', health: 'good', episodes, audio_tracks: [] }) as unknown as TorrentSource
    const sources = [source('a', ['LostFilm']), source('b', ['HDRezka'], [{ season: 1, episode: 2 }]), source('c', ['Кубик'], [{ season: 2, episode: 1 }])]
    const usable = switchableSources(sources, { season: 1, episode: 2 })
    expect(usable.map(s => s.source_id)).toEqual(['a', 'b'])
    const options = buildAudioOptions({ engineTracks: [], engineCanSwitch: false, meta: [], nodeCapable: true, nodeOrdinal: 1, sources: usable, activeSourceId: 'a' })
    expect(options.map(o => [o.label, o.active, o.action])).toEqual([
      ['LostFilm · 1080p', true, { kind: 'none' }],
      ['HDRezka · 1080p', false, { kind: 'source', sourceId: 'b' }],
    ])
  })
})
