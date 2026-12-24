/**
 * 0.6.0 (TZ-torrent-player-architecture-overhaul-060.md), phones only:
 * - introExitDecision caps `preroll: 'pending'` at MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS (7 s), never 15 s;
 *   Telegram (`adWithoutBytes` absent) keeps its exact 0.5.7.12 behaviour;
 * - handoff() on a phone torrent with `preroll: 'none'` and no `filmWarm` never silently freezes on the intro's
 *   last frame up to 120 s (always hands over to film_loading / film-cover);
 * - createSeekGuard isolates HLS seeking from frozen-frame failover (10 s seekGrace + readyState < 3) and from
 *   ticket-killing StreamRecovery refreshes (at most 1 gentle in-place retry, then non-destructive seek-toast);
 * - AdPlaybackContainer manual mobile path resets currentTime=0 on halt/restart and uses 10 s start watchdog;
 * - Android hls.js config uses maxBufferLength: 24 (0.6.1: explicit fragLoadPolicy instead of fragLoading* knobs).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import {
  INTRO_AD_PENDING_MAX_MS,
  MOBILE_MIN_INTRO_MS,
  SEEK_GRACE_MS,
  createPhoneIntroGate,
  createSeekGuard,
  introExitDecision,
} from '@/lib/mobileStageFlow'
import playerSource from '@/components/TorrentPlayer.vue?raw'
import adSource from '@/components/AdPlaybackContainer.vue?raw'
import { nodeIntroAnswer, useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))

import Player from '@/components/TorrentPlayer.vue'
import { resetAudioCodecKnowledge } from '@/lib/browserCodecs'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: 5 })
const HLS_A = 'https://torrent-node-1.scenrix.com/hls/token-a/main.m3u8'
const hlsPath = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 1 }

const wrappers: any[] = []
const keep = <T>(w: T) => { wrappers.push(w); return w }
let clock = 0

beforeEach(() => {
  api.playbackTicket.mockReset()
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => '', json: async () => nodeIntroAnswer({ enabled: true, targets: allTargets(true) }) })))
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

describe('0.6.0 mobileStageFlow: intro pending cap & createSeekGuard', () => {
  it('caps torrent preroll=pending at MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS while keeping Telegram untouched', () => {
    const base = { bytesReady: false, framesReady: false, preroll: 'pending' as const, clipEnded: false, fullClip: true, fatal: false }
    expect(introExitDecision({ ...base, elapsedMs: MOBILE_MIN_INTRO_MS, adWithoutBytes: true })).toBe('wait')
    expect(introExitDecision({ ...base, elapsedMs: MOBILE_MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS - 1, adWithoutBytes: true })).toBe('wait')
    expect(introExitDecision({ ...base, elapsedMs: MOBILE_MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS, adWithoutBytes: true })).toBe('to-film')
    // Ready pre-roll still leaves right at 5.0 s
    expect(introExitDecision({ ...base, preroll: 'ready', elapsedMs: MOBILE_MIN_INTRO_MS, adWithoutBytes: true })).toBe('to-ad')
    // Telegram (no adWithoutBytes) stays unchanged
    expect(introExitDecision({ ...base, elapsedMs: MOBILE_MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS })).toBe('wait')
  })

  it('createPhoneIntroGate exits pending torrent ad after 7.0 s instead of waiting for 15 s clip end', () => {
    let t = 0
    const gate = createPhoneIntroGate(0, () => t)
    const input = { bytesReady: false, framesReady: false, preroll: 'pending' as const, clipEnded: false, fatal: false, needFrames: false, adWithoutBytes: true }
    t = 5000; expect(gate.decide(input)).toBe('wait')
    t = 6999; expect(gate.decide(input)).toBe('wait')
    t = 7000; expect(gate.decide(input)).toBe('to-film')
  })

  it('createSeekGuard silences frozen detection during seeking, 10 s grace, and readyState < 3; allows 1 retry per target', () => {
    let now = 1000
    const g = createSeekGuard(SEEK_GRACE_MS, () => now)
    expect(g.active).toBe(false)
    expect(g.suppressFrozen({ seeking: false, readyState: 4 })).toBe(false)
    // Without a prior seek, readyState=2 still allows normal frozen-frame detection
    expect(g.suppressFrozen({ seeking: false, readyState: 2 })).toBe(false)

    g.start(120)
    expect(g.seeking).toBe(true)
    expect(g.suppressFrozen({ seeking: false, readyState: 2 })).toBe(true)
    expect(g.allowRetry(120)).toBe(true)
    expect(g.allowRetry(120.5)).toBe(false)        // second stall at same target -> toast, no retry
    expect(g.allowRetry(300)).toBe(true)           // new seek target gets its own 1 gentle retry

    g.landed()
    expect(g.seeking).toBe(false)
    now += SEEK_GRACE_MS - 1
    expect(g.suppressFrozen({ seeking: false, readyState: 2 })).toBe(true)
    now += 1
    // Still buffering after seek (readyState < 3) stays suppressed until readyState >= 3
    expect(g.suppressFrozen({ seeking: false, readyState: 2 })).toBe(true)
    expect(g.suppressFrozen({ seeking: false, readyState: 3 })).toBe(false)
    g.reset()
    expect(g.active).toBe(false)
  })
})

describe('0.6.0 TorrentPlayer mobile: no silent intro freeze & seek isolated from failover / session kill', () => {
  it('never freezes silently on intro when preroll=none and film has no frames after 5 s', async () => {
    vi.useFakeTimers()
    device(IPHONE)
    const noAds = defineComponent({
      setup(_p, { expose }) {
        expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {}, restart() {}, halt() {} })
        return () => h('div')
      },
    })
    api.playbackTicket.mockResolvedValue({
      stream_url: 'https://torrent-node-1.scenrix.com/stream/tok-a',
      hls_url: HLS_A,
      hls_available: true,
      source_id: 'src-a',
      expires_at: '2026-12-24T00:00:00Z',
    })
    const w = keep(mount(Player, {
      props: { access: true, accessError: false, kind: 'tv', tmdbId: 30877, ready: true, mobilePlaybackPath: hlsPath, sourceTitle: 'Brigada.S01E01.1080p.mkv' },
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } },
    }))
    await flushPromises()
    await w.get('[data-testid="stage-play"]').trigger('click')
    await flushPromises()
    // Advance past MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS + veil
    clock = MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS
    await vi.advanceTimersByTimeAsync(MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS + 1200)
    await flushPromises()
    // Must have left intro into film stage (covered by film-cover until frames move), never stuck in 'intro'
    expect(w.get('[data-testid="torrent-video-wrap"]').attributes('data-stage')).toBe('film')
  })

  it('slow HLS seek never calls requestPlaybackTicket (refresh/failover) and shows non-destructive seek-toast on repeat stall', async () => {
    vi.useFakeTimers()
    device(IPHONE)
    const noAds = defineComponent({
      setup(_p, { expose }) {
        expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {}, restart() {}, halt() {} })
        return () => h('div')
      },
    })
    api.playbackTicket.mockResolvedValue({
      stream_url: 'https://torrent-node-1.scenrix.com/stream/tok-a',
      hls_url: HLS_A,
      hls_available: true,
      source_id: 'src-a',
      expires_at: '2026-12-24T00:00:00Z',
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

    const v = w.get('video[data-testid="stage-film"]').element as HTMLVideoElement
    Object.defineProperty(v, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(v, 'videoWidth', { value: 1920, configurable: true })
    Object.defineProperty(v, 'paused', { value: false, configurable: true })
    let cur = 10
    Object.defineProperty(v, 'currentTime', { get: () => cur, set: (n) => { cur = n }, configurable: true })
    await w.get('video[data-testid="stage-film"]').trigger('playing')
    // Let watchFrameMotion observe real moving frames so filmStartLimit disarms before the user seeks
    await vi.advanceTimersByTimeAsync(300)
    cur = 11
    await w.get('video[data-testid="stage-film"]').trigger('timeupdate')
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)

    // User seeks to 600 s: 0.6.0 ran 1 gentle in-place retry then a seek-toast; 0.6.1 ends at 65 s with a network notice
    cur = 600
    Object.defineProperty(v, 'readyState', { value: 1, configurable: true })
    await w.get('video[data-testid="stage-film"]').trigger('seeking')
    await vi.advanceTimersByTimeAsync(47_000)
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(31_000)
    await flushPromises()

    // Critical 0.6.0 invariants: STILL only 1 playbackTicket call (0 refresh, 0 failover_from, 0 session kill!)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(w.find('[data-testid="playback-unavailable"]').exists()).toBe(false)
    // 0.6.1 (TZ sections 2/5): a seek that never lands is no longer left frozen behind a toast. One final limit of
    // 65 s from the gesture ends in an honest network notice with «Повторить» on the same source.
    expect(w.text()).toContain('Воспроизведение прервалось')
    expect(w.text()).toContain('Повторить')
  })

  it('Android hls.js timeouts and AdPlaybackContainer manual reset/watchdog are wired in source', () => {
    // 0.6.1 (TZ section 5): the legacy fragLoading* knobs gave way to an explicit fragLoadPolicy.
    expect(playerSource).not.toContain('fragLoadingTimeOut')
    expect(playerSource).toContain('maxTimeToFirstByteMs: 50_000')
    expect(playerSource).toContain('maxLoadTimeMs: 65_000')
    expect(playerSource).toContain('maxBufferLength: 24')
    expect(adSource).toContain('START_WATCHDOG_MS=10000')
    expect(adSource).toContain('media.value.currentTime=0')
  })
})
