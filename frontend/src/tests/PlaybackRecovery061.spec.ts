/**
 * playback-recovery-061 P0.0 -> P0.2 (WEB-1 / WEB-2): T03, T04, T05.
 *
 * AUDIT-REPORT 5.1, 10.1, 13.x; TZ section 2, 4, 5:
 * - T03: an explicit seek after the first frame keeps the source through transient
 *   segment errors (no new ticket, no restart, no -3 s), and a permanent failure is
 *   finite (65 s from the gesture) with a network reason, without refresh / failover /
 *   a false format verdict. hls.js gets an explicit fragLoadPolicy.
 * - T04: a seek while paused gets the target frame and stays paused (no sound, no
 *   jump to 57 / 69.5 / target-3).
 * - T05: reasons follow section 4: after the first frame a decoder / fallback code is
 *   not a format verdict; 422 no_index before the first frame is not "unsupported format".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { nodeIntroAnswer, useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))

const hlsMock = vi.hoisted(() => ({ configs: [] as any[] }))
vi.mock('hls.js', () => {
  class FakeHls {
    static isSupported() { return true }
    static Events = { ERROR: 'hlsError' }
    constructor(config: any) { hlsMock.configs.push(config) }
    on() {}
    loadSource() {}
    attachMedia() {}
    destroy() {}
    startLoad() {}
    stopLoad() {}
    recoverMediaError() {}
  }
  return { default: FakeHls }
})

import Player from '@/components/TorrentPlayer.vue'
import PlaybackCompatibility from '@/components/PlaybackCompatibility.vue'
import { resetAudioCodecKnowledge } from '@/lib/browserCodecs'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: 5 })
const HLS_A = 'https://torrent-node-1.scenrix.com/hls/token-a/main.m3u8'
const hlsPath = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 1 }
const FORMAT_KINDS = ['format', 'codec', 'container', 'hls-video']

const wrappers: any[] = []
const keep = <T>(w: T) => { wrappers.push(w); return w }
let clock = 0
let playlistStatus = 200

beforeEach(() => {
  api.playbackTicket.mockReset()
  hlsMock.configs.length = 0
  playlistStatus = 200
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes('.m3u8')) return { ok: playlistStatus < 400, status: playlistStatus, text: async () => '', json: async () => ({}) }
    return { ok: true, status: 200, text: async () => '', json: async () => nodeIntroAnswer({ enabled: true, targets: allTargets(true) }) }
  }))
  useNodeIntro({ enabled: true, targets: allTargets(true) })
  clock = 0
  vi.spyOn(introClock, 'now').mockImplementation(() => clock)
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})

afterEach(() => {
  while (wrappers.length) wrappers.pop().unmount()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetIntroConfigForTests()
  resetAudioCodecKnowledge()
})

const adRestarts = vi.fn()
const noAds = defineComponent({
  setup(_p, { expose }) {
    expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {}, restart: adRestarts, halt() {} })
    return () => h('div')
  },
})

function issues(w: any): string[] {
  return w.findAllComponents(PlaybackCompatibility).map((c: any) => String(c.props('issue') || '')).filter(Boolean)
}

/** Mounts the phone player, passes intro, presents the film at 10 -> 11 s. */
async function presentFilm(ua = IPHONE, opts: { ticket?: Record<string, unknown> } = {}) {
  vi.useFakeTimers()
  device(ua)
  adRestarts.mockReset()
  api.playbackTicket.mockResolvedValue({
    stream_url: 'https://torrent-node-1.scenrix.com/stream/tok-a',
    hls_url: HLS_A,
    hls_available: true,
    source_id: 'src-a',
    expires_at: '2026-12-24T00:00:00Z',
    ...(opts.ticket ?? {}),
  })
  const w = keep(mount(Player, {
    props: { access: true, accessError: false, kind: 'tv', tmdbId: 30877, ready: true, mobilePlaybackPath: hlsPath, sourceTitle: 'Brigada.S01E01.1080p.mkv' },
    global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } },
  }))
  await flushPromises()
  await w.get('[data-testid="stage-play"]').trigger('click')
  await flushPromises()
  clock = MIN_INTRO_MS + 500
  await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1500)
  await flushPromises()
  const el = w.get('video[data-testid="stage-film"]')
  const v = el.element as HTMLVideoElement
  const state = { cur: 10, ready: 4, paused: false, sets: [] as number[], error: null as null | { code: number } }
  Object.defineProperty(v, 'readyState', { get: () => state.ready, configurable: true })
  Object.defineProperty(v, 'videoWidth', { value: 1920, configurable: true })
  Object.defineProperty(v, 'duration', { value: 3000, configurable: true })
  Object.defineProperty(v, 'paused', { get: () => state.paused, configurable: true })
  Object.defineProperty(v, 'error', { get: () => state.error, configurable: true })
  Object.defineProperty(v, 'currentTime', { get: () => state.cur, set: (n) => { state.cur = n; state.sets.push(n) }, configurable: true })
  await el.trigger('playing')
  await vi.advanceTimersByTimeAsync(300)
  state.cur = 11
  await el.trigger('timeupdate')
  await vi.advanceTimersByTimeAsync(300)
  await flushPromises()
  expect(api.playbackTicket).toHaveBeenCalledTimes(1)
  state.sets.length = 0
  adRestarts.mockClear()                    // the start tap itself (re)plans the ads once; recoveries never may
  return { w, el, v, state }
}

async function userSeek(ctx: Awaited<ReturnType<typeof presentFilm>>, target: number) {
  ctx.state.cur = target
  ctx.state.ready = 1
  await ctx.el.trigger('seeking')
  await flushPromises()
}

async function segmentError(ctx: Awaited<ReturnType<typeof presentFilm>>, code = 2) {
  ctx.state.error = { code }
  await ctx.el.trigger('error')
  await flushPromises()
}

describe('T03 / WEB-1: explicit seek after the first frame', () => {
  it('transient segment errors keep the source: no new ticket, no restart, no -3 s, lands at the target', async () => {
    const ctx = await presentFilm()
    await userSeek(ctx, 72.5)
    await segmentError(ctx)
    await vi.advanceTimersByTimeAsync(3_000)
    await flushPromises()
    await segmentError(ctx)
    await vi.advanceTimersByTimeAsync(6_000)
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(ctx.state.sets.filter((t) => Math.abs(t - 72.5) > 2)).toEqual([])
    expect(ctx.w.get('[data-testid="torrent-video-wrap"]').attributes('data-stage')).toBe('film')
    expect(adRestarts).not.toHaveBeenCalled()
    // the segment arrives: frame at the target, motion past target + 2
    ctx.state.error = null
    ctx.state.ready = 4
    ctx.state.cur = 72.6
    await ctx.el.trigger('seeked')
    await ctx.el.trigger('playing')
    ctx.state.cur = 74.6
    await ctx.el.trigger('timeupdate')
    await vi.advanceTimersByTimeAsync(2_000)
    await flushPromises()
    expect(issues(ctx.w)).toEqual([])
    expect(ctx.w.find('[data-testid="playback-unavailable"]').exists()).toBe(false)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
  })

  it('a permanent seek failure ends within 65 s of the gesture with a network reason, no refresh / failover / format', async () => {
    const ctx = await presentFilm()
    await userSeek(ctx, 72.5)
    for (let s = 0; s < 66; s += 3) {
      await segmentError(ctx)
      await vi.advanceTimersByTimeAsync(3_000)
      await flushPromises()
    }
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    const shown = issues(ctx.w)
    expect(shown.length).toBeGreaterThan(0)
    expect(shown.filter((k) => FORMAT_KINDS.includes(k))).toEqual([])
    expect(shown).toContain('network')
    expect(ctx.w.text()).toContain('Повторить')
    expect(ctx.state.sets.filter((t) => Math.abs(t - 72.5) > 2)).toEqual([])
  })

  it('Android hls.js gets an explicit fragLoadPolicy: TTFB 50 s, total 65 s, one bounded 504,504,504,200 cycle', async () => {
    await presentFilm(ANDROID).catch(() => undefined)
    expect(hlsMock.configs.length).toBeGreaterThan(0)
    const cfg = hlsMock.configs[hlsMock.configs.length - 1]
    expect(cfg.fragLoadingTimeOut).toBeUndefined()
    expect(cfg.fragLoadingMaxRetry).toBeUndefined()
    const policy = cfg.fragLoadPolicy?.default
    expect(policy?.maxTimeToFirstByteMs).toBe(50_000)
    expect(policy?.maxLoadTimeMs).toBe(65_000)
    expect(policy?.errorRetry?.maxNumRetry).toBe(3)
    expect(policy?.errorRetry?.retryDelayMs).toBe(1_000)
    expect(policy?.errorRetry?.maxRetryDelayMs).toBe(4_000)
    expect(policy?.errorRetry?.backoff).toBe('exponential')
    expect(cfg.manifestLoadPolicy?.default?.maxLoadTimeMs ?? 0).toBeLessThan(65_000)
  })
})

describe('T04 / WEB-1: seek while paused', () => {
  it('a paused seek during a busy recovery gets the target frame and stays paused (no sound, no 57 / 69.5 / 9)', async () => {
    const ctx = await presentFilm()
    ctx.state.cur = 72.5
    await ctx.el.trigger('timeupdate')
    ctx.state.paused = true
    await ctx.el.trigger('pause')
    await flushPromises()
    await segmentError(ctx)                 // a segment error at 72.5: recovery is busy
    await vi.advanceTimersByTimeAsync(500)
    const play = HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>
    play.mockClear()
    ctx.state.sets.length = 0
    await userSeek(ctx, 12)                 // the viewer's own seek while busy wins
    await segmentError(ctx)
    // the element reopens (same ticket): media events of the reattach arrive
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(2_000)
      ctx.state.error = null
      ctx.state.ready = 4
      for (const ev of ['loadedmetadata', 'loadeddata', 'canplay', 'seeked']) await ctx.el.trigger(ev)
      await flushPromises()
    }
    expect(play).not.toHaveBeenCalled()
    expect(ctx.state.sets.filter((t) => Math.abs(t - 12) > 2)).toEqual([])
    expect(ctx.state.sets.some((t) => Math.abs(t - 12) <= 2) || Math.abs(ctx.state.cur - 12) <= 2).toBe(true)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(issues(ctx.w).filter((k) => FORMAT_KINDS.includes(k))).toEqual([])
  })
})

describe('T05 / WEB-1, WEB-2: reasons follow section 4', () => {
  it.each([3, 4])('after the first frame a persisting MediaError %i is not a format verdict', async (code) => {
    const ctx = await presentFilm()
    for (let s = 0; s < 70; s += 5) {
      await segmentError(ctx, code)
      await vi.advanceTimersByTimeAsync(5_000)
      await flushPromises()
    }
    expect(issues(ctx.w).filter((k) => FORMAT_KINDS.includes(k))).toEqual([])
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
  })

  it('before the first frame 422 hls_no_index is not "unsupported format"', async () => {
    vi.useFakeTimers()
    device(IPHONE)
    playlistStatus = 422
    api.playbackTicket.mockResolvedValue({
      stream_url: 'https://torrent-node-1.scenrix.com/stream/tok-a', hls_url: HLS_A, hls_available: true,
      source_id: 'src-a', expires_at: '2026-12-24T00:00:00Z',
    })
    const w = keep(mount(Player, {
      props: { access: true, accessError: false, kind: 'tv', tmdbId: 30877, ready: true, mobilePlaybackPath: hlsPath, sourceTitle: 'Brigada.S01E01.1080p.mkv' },
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } },
    }))
    await flushPromises()
    await w.get('[data-testid="stage-play"]').trigger('click')
    await flushPromises()
    clock = MIN_INTRO_MS + 500
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + 1500)
    await flushPromises()
    const el = w.get('video[data-testid="stage-film"]')
    Object.defineProperty(el.element, 'error', { value: { code: 4 }, configurable: true })
    await el.trigger('error')
    await vi.advanceTimersByTimeAsync(2_000)
    await flushPromises()
    const shown = issues(w)
    expect(shown.length).toBeGreaterThan(0)
    expect(shown.filter((k) => FORMAT_KINDS.includes(k))).toEqual([])
  })
})


// ── Architect review gaps of 50de7bb (STAGE-1-CONTINUE-TZ section 2.2): WEB-1d, WEB-1g, WEB-1f ──────────────────────
const stage = (ctx: { w: any }) => ctx.w.get('[data-testid="torrent-video-wrap"]').attributes('data-stage')
async function frameAt(ctx: Awaited<ReturnType<typeof presentFilm>>, at: number, events = ['seeked', 'playing', 'timeupdate']) {
  ctx.state.error = null
  ctx.state.ready = 4
  ctx.state.cur = at
  for (const ev of events) await ctx.el.trigger(ev)
  await flushPromises()
}

describe('T05 / WEB-1d: the startup probe never stops a film that already played', () => {
  // A mid-film fresh HLS ticket (voice switch of a launch that started progressive) cannot be presented as a played
  // film in jsdom (the progressive intro hand-over needs real media), so the guard is pinned on the source: the
  // startup probe neither starts after the first frame nor acts on an answer that arrives after it.
  it('the startup probe is guarded by the first frame at the call site and in its answer', async () => {
    const player = (await import('@/components/TorrentPlayer.vue?raw')).default as string
    expect(player).toMatch(/if \(mobile && !filmPlayed\) startHlsProbe\(url, id\)/)
    const probe = player.slice(player.indexOf('function startHlsProbe('), player.indexOf('function startHlsProbe(') + 900)
    expect(probe).toMatch(/if \(id !== launchId \|\| controller\.signal\.aborted \|\| filmPlayed\) return/)
  })
})

describe('T04 / WEB-1g: a backward seek is never thrown forward again', () => {
  it('600 -> 120 and a stale timeupdate / early ended: recovery at 120, never 597 / 600', async () => {
    const ctx = await presentFilm()
    ctx.state.cur = 600
    await ctx.el.trigger('timeupdate')
    await userSeek(ctx, 120)
    // WebKit reports the old position once more before the new segment is there: that is not a landing at 120
    ctx.state.cur = 600
    ctx.state.ready = 4
    await ctx.el.trigger('timeupdate')
    await ctx.el.trigger('ended')
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(2_000)
      await ctx.el.trigger('loadedmetadata')
      await flushPromises()
    }
    expect(ctx.state.sets.filter((t) => Math.abs(t - 120) > 2)).toEqual([])
    expect(stage(ctx)).toBe('film')
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
  })

  it('a backward seek from the last minute plus an early ended is recovered at the target, not taken as the end', async () => {
    const ctx = await presentFilm()
    await ctx.el.trigger('loadedmetadata')        // duration 3000 known
    ctx.state.cur = 2990
    await ctx.el.trigger('timeupdate')
    await userSeek(ctx, 120)
    ctx.state.cur = 2990                         // the cut stream reports its old end
    await ctx.el.trigger('ended')
    await vi.advanceTimersByTimeAsync(2_000)
    await flushPromises()
    expect(stage(ctx)).toBe('film')
    expect(ctx.w.find('video[data-testid="stage-film"]').exists()).toBe(true)
    expect(ctx.state.sets.filter((t) => Math.abs(t - 120) > 2)).toEqual([])
  })
})

describe('WEB-1f: one owner of the recovery after the first frame', () => {
  it('a seek into the last 2 s lands on the last frame: no network notice 65 s later (target + 2 capped by duration)', async () => {
    const ctx = await presentFilm()
    await userSeek(ctx, 2999)
    await frameAt(ctx, 2999)
    ctx.state.cur = 2999.6
    await ctx.el.trigger('timeupdate')
    ctx.state.paused = true
    await ctx.el.trigger('pause')
    await vi.advanceTimersByTimeAsync(70_000)
    await flushPromises()
    expect(issues(ctx.w)).toEqual([])
    expect(ctx.state.sets).toEqual([])
  })

  it('the player own currentTime set never swallows the viewer seek in the same second (no blind 1000 ms window)', async () => {
    const ctx = await presentFilm()
    await segmentError(ctx)                     // a drop at 11 s: reopen in place
    await vi.advanceTimersByTimeAsync(1_000)
    await flushPromises()
    ctx.state.error = null
    await ctx.el.trigger('loadedmetadata')      // the player sets currentTime back to its resume point itself
    await flushPromises()
    ctx.state.sets.length = 0
    await vi.advanceTimersByTimeAsync(300)
    await userSeek(ctx, 300)                    // the viewer, 300 ms later
    await frameAt(ctx, 300, ['timeupdate', 'playing', 'timeupdate'])
    await vi.advanceTimersByTimeAsync(1_000)
    await ctx.el.trigger('timeupdate')
    await flushPromises()
    expect(ctx.state.sets.filter((t) => Math.abs(t - 300) > 2)).toEqual([])
  })

  it('the competing seek mechanisms are gone (simplification, not layering)', async () => {
    const player = (await import('@/components/TorrentPlayer.vue?raw')).default as string
    const tg = (await import('@/components/VideoPlayer.vue?raw')).default as string
    const flow = (await import('@/lib/mobileStageFlow.ts?raw')).default as string
    for (const gone of ['allowRetry', 'showSeekToast', 'seek-toast', 'softHlsRecovery', 'OWN_SEEK_MS', 'ownSeekAt', 'seekGuard.isSeeking']) {
      expect(player.includes(gone), `TorrentPlayer.vue still has ${gone}`).toBe(false)
    }
    expect(tg.includes('ownSeekUntil'), 'VideoPlayer.vue still has the blind own-seek window').toBe(false)
    expect(flow.includes('allowRetry'), 'createSeekGuard still has its own retry budget').toBe(false)
  })
})
