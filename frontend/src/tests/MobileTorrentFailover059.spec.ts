/**
 * 0.5.9 (TZ-torrent-liveness-failover-and-hls-avsync.md + architect's amendments), phones only:
 * - the film's own controls appear only after its frames really move; until then a black cover hides the <video>
 *   (never the raw crossed-out Play);
 * - the frame-motion chain for iOS 15.0–15.3 / iPhone 8 Plus: requestVideoFrameCallback → webkitDecodedFrameCount →
 *   videoWidth > 0 && readyState >= 2 && !paused && currentTime grows;
 * - Pre-roll → Film hands over only with a frame, otherwise the black cover with a spinner + AFTER_AD_FILM_LIMIT_MS
 *   (the 120 s launch limit no longer applies once launching is off) → failover;
 * - a frozen picture (frames stand >= 3 s while currentTime runs) → ONE failover funnel (max 2, `failover_from`
 *   only in the mobile ticket branch), then the honest PlaybackUnavailable;
 * - untouched: desktop, the Telegram VideoPlayer, the Desktop Player and the 0.5.8 surfaces.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { pictureWatcher, decodedFrames } from '@/lib/mobileCompat'
import { AFTER_AD_FILM_LIMIT_MS, FAILOVER_ATTEMPTS, FROZEN_PICTURE_MS, createFailoverFunnel, createFrameMotion, frameSourceOf, watchFrameMotion } from '@/lib/mobileStageFlow'
import { ApiError } from '@/api/client'
import playerSource from '@/components/TorrentPlayer.vue?raw'
import apiSource from '@/api/torrents.ts?raw'
import telegramPlayerSource from '@/components/VideoPlayer.vue?raw'
import { nodeIntroAnswer, useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))

import Player from '@/components/TorrentPlayer.vue'
import PlaybackUnavailable from '@/components/PlaybackUnavailable.vue'
import { resetAudioCodecKnowledge } from '@/lib/browserCodecs'

const PLAYER = playerSource
const API = apiSource

const IPHONE_15 = 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: 5 })
const HLS_A = 'https://torrent-node-1.scenrix.com/hls/token-a/main.m3u8'
const HLS_B = 'https://torrent-node-1.scenrix.com/hls/token-b/main.m3u8'
const hlsPath = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 1 }
const noAds = defineComponent({
  setup(_props, { expose }) {
    expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {}, restart() {}, halt() {} })
    return () => h('div')
  },
})
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } } }
const wrappers: any[] = []
const keep = <T>(w: T) => { wrappers.push(w); return w }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let clock = 0

beforeEach(() => {
  api.playbackTicket.mockReset()
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => nodeIntroAnswer({ enabled: false, targets: allTargets(false) }) })))
  useNodeIntro({ enabled: false, targets: allTargets(false) })
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => {
  wrappers.splice(0).forEach((w) => w.unmount())
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); resetIntroConfigForTests(); resetAudioCodecKnowledge()
  document.body.innerHTML = ''
})

describe('0.5.9 frame motion: rVFC → webkitDecodedFrameCount → time fallback', () => {
  it('pins the architect limits: 15 s after the hand-over, 3 s frozen, at most 2 failovers', () => {
    expect(AFTER_AD_FILM_LIMIT_MS).toBe(15_000)
    expect(FROZEN_PICTURE_MS).toBe(3_000)
    expect(FAILOVER_ATTEMPTS).toBe(2)
  })

  it('picks the frame source in order: requestVideoFrameCallback, then the decoded counter, then the clock', () => {
    const plain = document.createElement('video')
    expect(frameSourceOf(plain)).toBe('time')
    const decoded = Object.assign(document.createElement('video'), { webkitDecodedFrameCount: 0 })
    expect(frameSourceOf(decoded)).toBe('decoded')
    const rvfc = Object.assign(document.createElement('video'), { webkitDecodedFrameCount: 0, requestVideoFrameCallback: () => 1 })
    expect(frameSourceOf(rvfc)).toBe('rvfc')
  })

  it('the clock fallback moves only with videoWidth > 0, readyState >= 2, not paused and a growing currentTime', () => {
    const m = createFrameMotion()
    const s = { frames: null, time: 0, paused: false, readyState: 4, width: 0 }
    expect(m.sample(s, 0)).toBe('idle')
    expect(m.sample({ ...s, time: 1 }, 250)).toBe('idle') // no size yet
    expect(m.sample({ ...s, width: 1920, time: 1, readyState: 1 }, 500)).toBe('idle') // no frame data
    expect(m.sample({ ...s, width: 1920, time: 1, paused: true }, 750)).toBe('idle')
    expect(m.sample({ ...s, width: 1920, time: 1 }, 1000)).toBe('idle') // base
    expect(m.sample({ ...s, width: 1920, time: 1 }, 1250)).toBe('idle') // the clock stands
    expect(m.sample({ ...s, width: 1920, time: 1.25 }, 1500)).toBe('moving')
    // Without a frame counter a frozen picture cannot be told: never «frozen».
    for (let i = 1; i <= 40; i++) expect(m.sample({ ...s, width: 1920, time: 1.25 + i * 0.25 }, 1500 + i * 250)).toBe('moving')
  })

  it('a counted source needs frames, and frames that stand >= 3 s while the clock runs are «frozen»', () => {
    const m = createFrameMotion()
    const s = { frames: 10, time: 5, paused: false, readyState: 4, width: 1920 }
    expect(m.sample(s, 0)).toBe('idle')
    expect(m.sample({ ...s, time: 5.25 }, 250)).toBe('idle') // the clock runs, the picture does not: no controls yet
    expect(m.sample({ ...s, frames: 16, time: 5.5 }, 500)).toBe('moving')
    let t = 5.5, now = 500, verdict = ''
    for (let i = 0; i < 20 && verdict !== 'frozen'; i++) { t += 0.25; now += 250; verdict = m.sample({ ...s, frames: 16, time: t }, now) }
    expect(verdict).toBe('frozen')
    expect(now - 500).toBeGreaterThanOrEqual(FROZEN_PICTURE_MS)
  })

  it('a stall (the clock stands), a hidden page or a paused film is never «frozen»', () => {
    const m = createFrameMotion()
    const s = { frames: 0, time: 0, paused: false, readyState: 4, width: 1280 }
    m.sample(s, 0); m.sample({ ...s, frames: 5, time: 0.25 }, 250)
    expect(m.moving).toBe(true)
    for (let i = 1; i <= 30; i++) expect(m.sample({ ...s, frames: 5, time: 0.25 }, 250 + i * 250)).toBe('moving')
    for (let i = 1; i <= 30; i++) expect(m.sample({ ...s, frames: 5, time: 0.25 + i * 0.25, hidden: true }, 8000 + i * 250)).toBe('moving')
    for (let i = 1; i <= 30; i++) expect(m.sample({ ...s, frames: 5, time: 8, paused: true }, 16000 + i * 250)).toBe('moving')
  })

  it('watchFrameMotion counts presented frames through requestVideoFrameCallback and reports moving / frozen', () => {
    vi.useFakeTimers()
    const callbacks: Array<() => void> = []
    const state = { time: 0 }
    const v = document.createElement('video') as any
    Object.defineProperties(v, {
      requestVideoFrameCallback: { configurable: true, value: (cb: () => void) => { callbacks.push(cb); return callbacks.length } },
      cancelVideoFrameCallback: { configurable: true, value: vi.fn() },
      currentTime: { configurable: true, get: () => state.time },
      paused: { configurable: true, get: () => false },
      readyState: { configurable: true, get: () => 4 },
      videoWidth: { configurable: true, get: () => 1920 },
    })
    const onMoving = vi.fn(), onFrozen = vi.fn()
    const stop = watchFrameMotion(v, { onMoving, onFrozen })
    const present = (n: number) => { for (let i = 0; i < n; i++) callbacks.shift()?.() }
    vi.advanceTimersByTime(250)
    state.time = 0.25; present(3); vi.advanceTimersByTime(250)
    expect(onMoving).toHaveBeenCalledWith('rvfc')
    for (let i = 0; i < 16 && !onFrozen.mock.calls.length; i++) { state.time += 0.25; vi.advanceTimersByTime(250) }
    expect(onFrozen).toHaveBeenCalledWith('rvfc')
    stop()
    expect(v.cancelVideoFrameCallback).toHaveBeenCalled()
  })

  it('pictureWatcher: a growing webkitDecodedFrameCount is a picture even while videoWidth reads 0 (iOS 15.0–15.3)', () => {
    const state = { time: 0, frames: 0 as number | undefined }
    const v = document.createElement('video')
    Object.defineProperties(v, {
      paused: { configurable: true, get: () => false }, ended: { configurable: true, get: () => false },
      seeking: { configurable: true, get: () => false }, readyState: { configurable: true, get: () => 4 },
      currentTime: { configurable: true, get: () => state.time },
      videoWidth: { configurable: true, get: () => 0 }, videoHeight: { configurable: true, get: () => 0 },
      webkitDecodedFrameCount: { configurable: true, get: () => state.frames },
    })
    const counted = pictureWatcher(2.5)
    expect(decodedFrames(v)).toBe(0)
    expect(counted.check(v)).toBe(false)
    state.time = 3; state.frames = 70
    expect(counted.check(v)).toBe(false)
    // No counter (and no size): the old verdict stays — no picture.
    state.time = 0; state.frames = undefined
    const plain = pictureWatcher(2.5)
    expect(decodedFrames(v)).toBeNull()
    expect(plain.check(v)).toBe(false)
    state.time = 3
    expect(plain.check(v)).toBe(true)
  })
})

describe('0.5.9 failover funnel', () => {
  it('collects at most 2 failed releases for failover_from, then says «no attempts left»; reset opens a new one', () => {
    const f = createFailoverFunnel()
    expect(f.next('a')).toEqual(['a'])
    expect(f.next('b')).toEqual(['a', 'b'])
    expect(f.used).toBe(2)
    expect(f.next('c')).toBeNull()
    f.reset()
    expect(f.used).toBe(0)
    expect(f.next('a')).toEqual(['a'])
    expect(f.next('a')).toEqual(['a'])
  })

  it('failover_from goes into the ticket ONLY through the mobile branch (phones), never desktop / TV / Telegram', () => {
    expect(API).toMatch(/export type MobilePlaybackTicketOptions = \{[^}]*failover_from\?: string\[\]/)
    expect(PLAYER).toMatch(/const failover = phoneUi && failoverFrom\?\.length \? \{ failover_from: failoverFrom\.slice\(0, 2\) \} : \{\}/)
    expect(telegramPlayerSource).not.toMatch(/failover_from|createFailoverFunnel/)
  })
})

describe('0.5.9 TorrentPlayer stage wiring', () => {
  it('controls only after moving frames; the cover hides the <video> otherwise', () => {
    expect(PLAYER).toContain(':controls="stage === \'film\' && (!phoneUi || framesMoving)"')
    expect(PLAYER).toMatch(/<div v-if="phoneUi && stage === 'film' && !framesMoving" class="film-cover"/)
    expect(PLAYER).toMatch(/\.film-cover\{position:absolute;inset:0;z-index:30;[^}]*background:#000\}/)
  })

  it('Pre-roll → Film arms its own 15 s limit (the 120 s launch limit stops with launching) and so does Intro → Film', () => {
    const afterAd = PLAYER.slice(PLAYER.indexOf('function startFilmAfterAd('), PLAYER.indexOf('function revealFilmVeiled('))
    expect(afterAd).toMatch(/launching\.value = false[\s\S]*armFilmStartLimit\(v\)/)
    const reveal = PLAYER.slice(PLAYER.indexOf('function revealFilm(v'), PLAYER.indexOf('function guardSound('))
    expect(reveal).toMatch(/if \(phoneUi\) armFilmStartLimit\(v\)/)
    expect(PLAYER).toMatch(/filmStartLimit = setTimeout\(\(\) => \{[\s\S]*?void failover\('no-frames'\)[\s\S]*?\}, AFTER_AD_FILM_LIMIT_MS\)/)
  })

  it('a frozen picture, a broken stream after the hand-over and a spent recovery all go through the one funnel', () => {
    expect(PLAYER).toMatch(/onFrozen: \(\) => \{[\s\S]*?void failover\('frozen'/)
    expect(PLAYER).toMatch(/function giveUpRecovery[\s\S]*?void failover\('recovery', attempt\.position\)/)
    expect(PLAYER).toMatch(/if \(phoneUi && !launching\.value && code !== 3 && code !== 4 && playingSourceId\) \{ void failover\('error'/)
    expect(PLAYER).toMatch(/if \(!from \|\| !failed\) \{ showUnavailable\(\); return \}/)
    expect(PLAYER).toMatch(/<PlaybackUnavailable v-else-if="unavailable" overlay retry/)
  })
})

describe('0.5.9 PlaybackUnavailable', () => {
  it('renders the Telegram catalogue page exactly as before by default', () => {
    const w = keep(mount(PlaybackUnavailable, { global: { stubs: { RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } }))
    expect(w.get('h2').text()).toBe('Фильм больше недоступен на сайте')
    expect(w.get('p').text()).toBe('Попробуйте позднее — возможно, он появится снова.')
    expect(w.get('a').attributes('href')).toBe('/movies')
    expect(w.find('button').exists()).toBe(false)
    expect(w.classes()).not.toContain('is-overlay')
  })

  it('overlay + retry: the honest text over the stage and «Повторить»', async () => {
    const w = keep(mount(PlaybackUnavailable, { props: { overlay: true, retry: true, heading: 'Фильм сейчас не запускается', message: 'Нет живых раздач.' } }))
    expect(w.classes()).toContain('is-overlay')
    expect(w.get('h2').text()).toBe('Фильм сейчас не запускается')
    await w.get('[data-testid="playback-unavailable-retry"]').trigger('click')
    expect(w.emitted('retry')).toHaveLength(1)
  })
})

/** The phone film element whose engine (and requestVideoFrameCallback) the test drives. */
function drive(el: HTMLVideoElement) {
  const state = { paused: true, time: 0, width: 0, ready: 0, seeking: false }
  const frames: Array<() => void> = []
  Object.defineProperties(el, {
    load: { configurable: true, value: vi.fn() },
    play: { configurable: true, value: vi.fn(() => { state.paused = false; return Promise.resolve() }) },
    pause: { configurable: true, value: vi.fn(() => { state.paused = true }) },
    paused: { configurable: true, get: () => state.paused },
    readyState: { configurable: true, get: () => state.ready },
    seeking: { configurable: true, get: () => state.seeking },
    duration: { configurable: true, get: () => 5400 },
    currentTime: { configurable: true, get: () => state.time, set: (v: number) => { state.time = v } },
    videoWidth: { configurable: true, get: () => state.width },
    videoHeight: { configurable: true, get: () => (state.width ? 1080 : 0) },
    requestVideoFrameCallback: { configurable: true, value: (cb: () => void) => { frames.push(cb); return frames.length } },
    cancelVideoFrameCallback: { configurable: true, value: () => {} },
  })
  const present = () => { const pending = frames.splice(0); pending.forEach((cb) => cb()) }
  return { state, present }
}
async function phoneStart(tickets: Array<unknown>) {
  device(IPHONE_15)
  for (const t of tickets) {
    if (t instanceof Error) api.playbackTicket.mockRejectedValueOnce(t)
    else api.playbackTicket.mockResolvedValueOnce(t)
  }
  const w = keep(mount(Player, { ...options, attachTo: document.body, props: { access: true, accessError: false, kind: 'movie', tmdbId: 87739, ready: true, choice: { source_id: 'src-a' }, audioOrdinal: null, mobilePlaybackPath: hlsPath } }))
  await flushPromises()
  const film = w.get('[data-testid="stage-film"]')
  const engine = drive(film.element as HTMLVideoElement)
  await w.get('[data-testid="stage-play"]').trigger('click')
  await flushPromises()
  return { w, film, engine }
}
/** The native HLS engine parsed the manifest and the first frames come (as on a real iPhone). */
async function engineStarts(film: any, engine: ReturnType<typeof drive>) {
  engine.state.ready = 1
  await film.trigger('loadedmetadata')
  Object.assign(engine.state, { ready: 4, width: 1920, paused: false })
  await film.trigger('playing')
  await flushPromises()
}
const stageOf = (w: any) => w.get('[data-testid="torrent-video-wrap"]').attributes('data-stage')
async function run(w: any, film: any, engine: ReturnType<typeof drive>, ms: number, withFrames: boolean, until?: () => boolean) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    engine.state.time += 0.1
    if (withFrames) engine.present()
    await film.trigger('timeupdate')
    await sleep(100)
    await flushPromises()
    if (until?.()) return
  }
}

describe('0.5.9 phone stage, behaviour', () => {
  it('the film is covered (no controls) until its frames move; then the cover goes and the controls come', async () => {
    const { w, film, engine } = await phoneStart([{ stream_url: 'x', expires_at: 'x', hls_url: HLS_A, hls_available: true, source_id: 'src-a' }])
    await engineStarts(film, engine)
    await run(w, film, engine, 4000, false, () => stageOf(w) === 'film')
    expect(stageOf(w)).toBe('film')
    expect(film.attributes('controls')).toBeUndefined()
    expect(w.find('[data-testid="film-cover"]').exists()).toBe(true)
    await run(w, film, engine, 3000, true, () => !w.find('[data-testid="film-cover"]').exists())
    expect(w.find('[data-testid="film-cover"]').exists()).toBe(false)
    expect(film.attributes('controls')).toBeDefined()
  }, 15_000)

  it('0.6.1: a frozen picture AFTER the first frame is recovered in place: no new ticket, no failover_from, same source', async () => {
    // TZ playback-recovery-061 sections 2/4: after the first frame the release is never switched on its own
    // (0.5.9 asked a failover ticket here); a picture that stays frozen ends in a network notice on the same source.
    const { w, film, engine } = await phoneStart([
      { stream_url: 'x', expires_at: 'x', hls_url: HLS_A, hls_available: true, source_id: 'src-a' },
      { stream_url: 'y', expires_at: 'y', hls_url: HLS_B, hls_available: true, source_id: 'src-b' },
    ])
    await engineStarts(film, engine)
    await run(w, film, engine, 6000, true, () => film.attributes('controls') !== undefined)
    expect(film.attributes('controls')).toBeDefined()
    await run(w, film, engine, 6000, false)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)
    expect(api.playbackTicket.mock.calls.every((call: any[]) => call[4]?.failover_from === undefined)).toBe(true)
    expect(film.attributes('src') ?? '').not.toContain('token-b')
    expect(w.find('[data-testid="playback-unavailable"]').exists()).toBe(false)
  }, 20_000)

  it('no live alternative (409) → the honest PlaybackUnavailable; «Повторить» runs a fresh start without failover_from', async () => {
    const noLive = new ApiError(409, 'no live', { code: 'NO_LIVE_ALTERNATIVE', message: 'Сейчас эта версия не запускается, а других живых версий нет.' })
    const { w, film, engine } = await phoneStart([
      { stream_url: 'x', expires_at: 'x', hls_url: HLS_A, hls_available: true, source_id: 'src-a' },
      noLive,
      { stream_url: 'x', expires_at: 'x', hls_url: HLS_A, hls_available: true, source_id: 'src-a' },
    ])
    await engineStarts(film, engine)
    // 0.6.1: the funnel runs BEFORE the first frame (no moving frames within the 15 s film start limit); after the
    // first frame a frozen picture is recovered in place and never reaches the failover funnel.
    await run(w, film, engine, 18_000, false, () => w.find('[data-testid="playback-unavailable"]').exists())
    const notice = w.get('[data-testid="playback-unavailable"]')
    expect(notice.text()).toContain('Фильм сейчас не запускается')
    expect(notice.text()).toContain('других живых версий нет')
    expect(stageOf(w)).toBe('notice')
    expect(w.find('[data-testid="stage-play"]').exists()).toBe(false)
    await w.get('[data-testid="playback-unavailable-retry"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="playback-unavailable"]').exists()).toBe(false)
    expect(api.playbackTicket).toHaveBeenCalledTimes(3)
    expect(api.playbackTicket.mock.calls[2][4]?.failover_from).toBeUndefined()
  }, 30_000)
})
