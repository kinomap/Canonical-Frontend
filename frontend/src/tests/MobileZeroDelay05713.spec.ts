/**
 * 0.5.7.13 (TZ-mobile-zero-delay-startup-ad-audio-and-session-slot.md, phones only):
 *  - `/ads/prepare` at t = 0 (the ▶ tap's own flow), never after the film's playlist / init / first segment (cold seg0 15 s);
 *  - a fatal start (404 / 415 / 422 / 502 / 503 / 504) stops the intro and the ad at once: one honest screen;
 *  - iPhone: during the whole intro the film's <video> only fetches metadata, has no autoplay and is never play()ed;
 *    without an ad the decoder starts at the 5.0 s exit at once (no wait for frames a held decoder cannot make);
 *  - Android keeps its warm-up; the shared gate leaves to a ready ad at 5.0 s without the film's bytes (torrent only);
 *  - stageNavGuard: a back fired by a stage gesture / seek is cancelled once, passive listeners, no preventDefault.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { createPhoneIntroGate } from '@/lib/mobileStageFlow'
import { clearStageLog, stageLogEntries } from '@/lib/mobileStageLog'
import { createStageNavGuard, STAGE_NAV_GESTURE_MS, STAGE_NAV_REPEAT_MS } from '@/lib/stageNavGuard'
import { useNodeIntro } from './nodeIntro'
import movieView from '@/views/MovieDetailsView.vue?raw'
import seriesView from '@/views/SeriesDetailsView.vue?raw'
import torrentView from '@/views/TorrentCatalogView.vue?raw'
import torrentPlayer from '@/components/TorrentPlayer.vue?raw'
import guardSource from '@/lib/stageNavGuard.ts?raw'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
const ads = vi.hoisted(() => ({ adRequest: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
vi.mock('@/api/client', async (orig) => ({ ...(await orig<typeof import('@/api/client')>()), adRequest: ads.adRequest }))
vi.mock('hls.js', () => ({ default: class { static Events = { ERROR: 'e' }; static isSupported = () => true; loadSource() {}; attachMedia() {}; destroy() {}; on() {} } }))
import Player from '@/components/TorrentPlayer.vue'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const HLS = 'https://torrent-node-1.scenrix.com/hls/token/main.m3u8'
const STREAM = 'https://torrent-node-1.scenrix.com/stream/token'
const PLAYLIST = '#EXTM3U\n#EXT-X-MAP:URI="a1c/init.mp4"\n#EXTINF:4.800,\na1c/0.m4s\n#EXTINF:4.800,\na1c/1.m4s\n#EXT-X-ENDLIST\n'
const path = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 1 }
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: 5 })
const wrappers: any[] = []
const keep = <T>(w: T) => { wrappers.push(w); return w }
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true } } }
const mountPlayer = (props: Record<string, unknown> = {}) => keep(mount(Player, { ...options, attachTo: document.body, props: { access: true, accessError: false, kind: 'movie', tmdbId: 27937, ready: true, choice: { source_id: 'd4248379' }, audioOrdinal: null, mobilePlaybackPath: path, sourceTitle: 'Tot samii Myunhgauzen-1.1979.1080p.mkv', ...props } }))
const calls = (part: string) => ads.adRequest.mock.calls.filter(([p]: any) => String(p).includes(part)).length
const events = () => stageLogEntries().map((e) => e.event)
/** The node: playlist / init answer at once; the first segment is whatever `seg0` gives. */
const node = (seg0: () => Promise<unknown>) => vi.fn(async (url: string) => (url.includes('/0.m4s') ? seg0() : { ok: true, status: 200, text: async () => PLAYLIST, arrayBuffer: async () => new ArrayBuffer(8) }))
const ticket = { stream_url: STREAM, expires_at: 'x', hls_url: HLS, hls_available: true }
let clock = 0

async function tap(w: any) {
  await flushPromises()
  await w.get('[data-testid="stage-play"]').trigger('click')
  await flushPromises()
  await flushPromises()
}

beforeEach(() => {
  api.playbackTicket.mockReset(); ads.adRequest.mockReset(); clearStageLog()
  ads.adRequest.mockImplementation((url: string) => Promise.resolve(url.includes('/plan/') ? { cue_points: [{ id: 'pre0', kind: 'pre', at_sec: 0 }], plan_token: 'p' } : url.includes('/prepare') ? { ad: null } : { ok: true }))
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  clock = 0
  vi.spyOn(introClock, 'now').mockImplementation(() => clock)
})
afterEach(() => { wrappers.splice(0).forEach((w) => w.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetIntroConfigForTests(); document.body.innerHTML = '' })

describe('0.5.7.13 one parallel start pipeline from t = 0', () => {
  it('cold seg0 (15 s): /ads/prepare runs at t = 0, before the first segment answered, and only once', async () => {
    device(IPHONE); useNodeIntro()
    let releaseSeg0!: (value: unknown) => void
    const seg0 = new Promise((resolve) => { releaseSeg0 = resolve })
    vi.stubGlobal('fetch', node(() => seg0))
    api.playbackTicket.mockResolvedValue(ticket)
    const w = mountPlayer()
    await tap(w)
    expect(calls('/ads/prepare')).toBe(1)
    const log = events()
    expect(log).toContain('ad:prepare')
    expect(log.indexOf('ad:prepare-allowed')).toBeLessThan(log.indexOf('ad:prepare'))
    expect(log).not.toContain('ad:prepare-held')
    expect(log).not.toContain('flow:first-bytes') // the first segment is still cold: the ad never waited for it
    releaseSeg0({ ok: true, status: 200 })
    await flushPromises()
    expect(events()).toContain('flow:first-bytes')
    expect(calls('/ads/prepare')).toBe(1)
  })

  it('/ads/prepare does not even wait for the ticket (props.source is still empty)', async () => {
    device(IPHONE); useNodeIntro()
    vi.stubGlobal('fetch', node(() => new Promise(() => {})))
    api.playbackTicket.mockImplementation(() => new Promise(() => {}))
    const w = mountPlayer()
    await tap(w)
    expect(w.findComponent({ name: 'AdPlaybackContainer' }).props('source')).toBe('')
    expect(calls('/ads/plan/')).toBe(1)
    expect(calls('/ads/prepare')).toBe(1)
  })

  it.each([
    [404, 'playlist'], [415, 'playlist'], [422, 'playlist'], [502, 'seg0'], [503, 'seg0'], [504, 'seg0'],
  ] as const)('%i (%s): the intro and the ad stop at once, one honest screen', async (status, where) => {
    device(IPHONE); useNodeIntro()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ((where === 'playlist' ? url.includes('main.m3u8') : url.includes('/0.m4s'))
      ? { ok: false, status }
      : { ok: true, status: 200, text: async () => PLAYLIST })))
    api.playbackTicket.mockResolvedValue(ticket)
    const w = mountPlayer()
    await tap(w)
    await flushPromises()
    expect(w.find('.compatibility').exists()).toBe(true)
    expect(w.get('video.torrent-video').attributes('src')).toBeUndefined()
    expect(w.findComponent({ name: 'CinemaIntro' }).exists()).toBe(false) // the intro layer is gone
    const container = w.findComponent({ name: 'AdPlaybackContainer' })
    expect(container.props('prepareAllowed')).toBe(false)
    expect((container.vm as any).active).toBe(false)
    expect(events()).toContain('flow:end')
  })
})

describe('0.5.7.13 iPhone: no decode under the intro (the crackle), the network is not held', () => {
  it('0 / 2 / 4 s: preload metadata, no autoplay, no play(); at 5.0 s without an ad the decoder starts at once', async () => {
    device(IPHONE); useNodeIntro()
    vi.stubGlobal('fetch', node(async () => ({ ok: true, status: 200 })))
    api.playbackTicket.mockResolvedValue(ticket)
    const play = HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>
    const w = mountPlayer()
    await tap(w)
    const film = () => w.get('video.torrent-video')
    const filmPlays = () => play.mock.contexts.filter((c: unknown) => c === film().element).length
    expect(film().attributes('src')).toContain('main.m3u8') // the stream is set at once (no INTRO_QUIET_MS)
    for (const t of [0, 2000, 4000]) {
      clock = t
      film().element.dispatchEvent(new Event('loadedmetadata')) // iOS reports the metadata under the intro
      await flushPromises()
      expect(film().attributes('preload')).toBe('metadata')
      expect(film().attributes('autoplay')).toBeUndefined()
      expect(filmPlays()).toBe(0)
    }
    expect(events()).toContain('flow:first-bytes')
    clock = MIN_INTRO_MS
    film().element.dispatchEvent(new Event('loadedmetadata'))
    await flushPromises()
    expect(filmPlays()).toBe(1)
    expect(film().attributes('preload')).toBe('auto')
    expect(events()).toContain('film:start')
    expect(events()).toContain('film:decoder')
  })

  it('the no-ad branch never waits for framesReady: a pre-roll that failed after the intro left starts the held film too', () => {
    expect(torrentPlayer).toContain('else if (decoderHoldStart) startHeldFilm(v)')
    expect(torrentPlayer).toContain('if (v && decoderHeld.value && !refusedReady) {')
    expect(torrentPlayer).toContain(':autoplay="!decoderHeld"')
    expect(torrentPlayer).not.toContain('INTRO_QUIET_MS =')
  })

  it('Android: unchanged warm-up (autoplay, preload auto) and /ads/prepare at t = 0 too', async () => {
    device(ANDROID); useNodeIntro()
    vi.stubGlobal('fetch', node(() => new Promise(() => {})))
    api.playbackTicket.mockResolvedValue(ticket)
    const w = mountPlayer()
    await tap(w)
    const film = w.get('video.torrent-video')
    expect(film.attributes('preload')).toBe('auto')
    expect(film.attributes('autoplay')).toBeDefined()
    expect(calls('/ads/prepare')).toBe(1)
  })
})

describe('0.5.7.13 shared intro gate', () => {
  it('torrent: a ready pre-roll leaves at 5.0 s without the film\'s bytes; Telegram keeps the 0.5.7.12 rule', () => {
    let t = 0
    const s = { bytesReady: false, framesReady: false, preroll: 'ready' as const, clipEnded: false, fatal: false, needFrames: false }
    const torrent = createPhoneIntroGate(0, () => t)
    t = 4999; expect(torrent.decide({ ...s, adWithoutBytes: true })).toBe('wait')
    t = 5000; expect(torrent.decide({ ...s, adWithoutBytes: true })).toBe('to-ad')
    expect(createPhoneIntroGate(0, () => t).decide(s)).toBe('wait') // Telegram: no bytes at the mark → the whole clip
    expect(createPhoneIntroGate(0, () => t).decide({ ...s, bytesReady: true })).toBe('to-ad')
    t = 10; expect(createPhoneIntroGate(0, () => t).decide({ ...s, adWithoutBytes: true, fatal: true })).toBe('abort')
  })
})

describe('0.5.7.13 stageNavGuard', () => {
  it('cancels one back right after a stage gesture / seeking while something is on the stage; the 2nd back passes; passive', () => {
    let t = 10_000
    let on = true
    const guard = createStageNavGuard(() => on, () => t, true)
    const stage = document.createElement('div')
    const video = document.createElement('video')
    stage.appendChild(video); document.body.appendChild(stage)
    const add = vi.spyOn(stage, 'addEventListener')
    guard.attach(stage)
    expect(add.mock.calls.length).toBe(3)
    expect(add.mock.calls.every(([, , o]) => (o as AddEventListenerOptions).passive === true && (o as AddEventListenerOptions).capture === true)).toBe(true)
    expect(guard.shouldBlock()).toBe(false) // no gesture yet: a plain back passes
    const touch = new Event('touchstart', { bubbles: true, cancelable: true })
    video.dispatchEvent(touch)
    expect(touch.defaultPrevented).toBe(false) // the native scrubber keeps the touch
    t += 300; expect(guard.shouldBlock()).toBe(true)
    t += 200; expect(guard.shouldBlock()).toBe(false) // the viewer's second back always passes
    t += STAGE_NAV_REPEAT_MS
    video.dispatchEvent(new Event('seeking')) // does not bubble: the capture listener still sees it
    t += 100; expect(guard.shouldBlock()).toBe(true)
    t += STAGE_NAV_REPEAT_MS + STAGE_NAV_GESTURE_MS; expect(guard.shouldBlock()).toBe(false) // an old gesture
    video.dispatchEvent(new Event('pointerdown', { bubbles: true })); on = false
    expect(guard.shouldBlock()).toBe(false) // nothing on the stage
    guard.detach()
    const off = createStageNavGuard(() => true, () => t, false) // desktop / Smart TV: never installed
    off.attach(stage); stage.dispatchEvent(new Event('touchstart'))
    expect(off.shouldBlock()).toBe(false)
  })

  it('TG film, TG episode and torrent pages cancel the leave in their guard; the torrent player exposes stageActive', () => {
    for (const src of [movieView, seriesView, torrentView]) {
      expect(src).toContain("import { createStageNavGuard } from '@/lib/stageNavGuard'")
      expect(src).toMatch(/onBeforeRouteLeave\(\(\)\s*=>\s*\{\s*(\/\/[^\n]*\n\s*)?if\s*\(navGuard\.shouldBlock\(\)\)\s*return false/)
    }
    expect(guardSource).not.toMatch(/\.preventDefault\(/) // passive listeners only: the iOS scrubber keeps every touch
    expect(movieView).toContain('ref="stageEl" class="mobile-stage tg-stage"')
    expect(seriesView).toContain('ref="stageEl" class="mobile-stage tg-stage"')
    expect(torrentPlayer).toContain('defineExpose({ startPlayback, playInBrowser, stageActive })')
  })
})
