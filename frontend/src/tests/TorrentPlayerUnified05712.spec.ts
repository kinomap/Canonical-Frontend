/**
 * 0.5.7.12 TorrentPlayer on phones (TZ «mobile torrent unified behaviour» Блоки А / В п.4):
 *  - the Мюнхгаузен case (playlist 200, init 200, segment 0 → 502) stops the start at once: one honest screen, the
 *    stream leaves the element, the ad container is never allowed to prepare (0 idle ad_deliveries);
 *  - hls_available=false: busy only for capacity / transcode_busy, timeout otherwise, never «Режим для телефона занят»;
 *  - 0.5.7.13 (owner: no artificial pause): `/ads/prepare` is allowed in the ▶ tap (t = 0) and the fatal start halts the
 *    prepared ad at once; without an intro the iPhone's film element is never held (no INTRO_QUIET_MS any more).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref, watchEffect } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
vi.mock('@/api/torrents', async (original) => ({ ...(await original<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
vi.mock('hls.js', () => ({ default: class { static Events = { ERROR: 'e' }; static isSupported = () => true; loadSource() {}; attachMedia() {}; destroy() {}; on() {} } }))

import Player from '@/components/TorrentPlayer.vue'

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const HLS = 'https://torrent-node-1.scenrix.com/hls/token/main.m3u8'
const STREAM = 'https://torrent-node-1.scenrix.com/stream/token'
const path = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: false, audioOrdinal: 1 }
const prepareSeen: boolean[] = []
const halted = { count: 0 }
const ads = defineComponent({
  props: { prepareAllowed: { type: Boolean, default: true } },
  setup(props, { expose }) {
    watchEffect(() => { prepareSeen.push(props.prepareAllowed) })
    expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, restart() {}, halt() { halted.count++ }, tick() {}, async end() {} })
    return () => h('div')
  },
})
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: ads } } }
const PLAYLIST = '#EXTM3U\n#EXT-X-MAP:URI="a1c/init.mp4"\n#EXTINF:4.800,\na1c/0.m4s\n#EXTINF:4.800,\na1c/1.m4s\n#EXT-X-ENDLIST\n'
let clock = 0

async function start(ua: string, ticket: Record<string, unknown>, title = 'Tot samii Myunhgauzen-1.1979.1080p.mkv', alternative: 'ready' | 'candidate' | 'none' | null = 'ready') {
  vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: 5 })
  api.playbackTicket.mockResolvedValue({ stream_url: STREAM, expires_at: 'x', ...ticket })
  const w = mount(Player, { ...options, props: { access: true, accessError: false, kind: 'movie', tmdbId: 27937, ready: true, choice: { source_id: 'd4248379' }, audioOrdinal: null, mobilePlaybackPath: path, sourceTitle: title, phoneAlternative: alternative } })
  await w.get('.browser-play').trigger('click')
  await flushPromises()
  await flushPromises()
  return w
}

beforeEach(() => {
  prepareSeen.length = 0
  halted.count = 0
  api.playbackTicket.mockReset()
  useNodeIntro({ enabled: false, targets: allTargets(false) })
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetIntroConfigForTests() })

describe('TorrentPlayer 0.5.7.12 on phones', () => {
  it('Мюнхгаузен: playlist + init 200, segment 0 → 502 — the honest screen at once, no ad prepared', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/0.m4s')
      ? { ok: false, status: 502 }
      : { ok: true, status: 200, text: async () => PLAYLIST })))
    const w = await start(IPHONE, { hls_url: HLS, hls_available: true })
    expect(w.get('video.torrent-video').attributes('src')).toBeUndefined()
    const notice = w.get('[data-testid="codec-notice"]').text()
    expect(notice).toContain('Фильм не запустился')
    expect(notice).toContain('Раздача слишком медленно отвечает')
    expect(notice).not.toContain('занят')
    expect(w.find('[data-testid="codec-notice-retry"]').exists()).toBe(true)
    // 0.5.7.13: allowed in the tap (t = 0), then the fatal start stops it: halted, no longer allowed.
    expect(prepareSeen.some(Boolean)).toBe(true)
    expect(prepareSeen.at(-1)).toBe(false)
    expect(halted.count).toBeGreaterThan(0)
    w.unmount()
  })

  it('hls_available=false: capacity is «перегружен», a stale heartbeat is a timeout — both before any intro / ad', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => '' })))
    const busy = await start(IPHONE, { hls_url: null, hls_available: false, hls_reason: 'capacity' })
    expect(busy.get('[data-testid="codec-notice"]').text()).toContain('Сервер для телефона сейчас перегружен')
    expect(busy.get('video.torrent-video').attributes('src')).toBeUndefined()
    busy.unmount()
    const stale = await start(IPHONE, { hls_url: null, hls_available: false, hls_reason: 'stale_heartbeat' }, undefined, 'none')
    const text = stale.get('[data-testid="codec-notice"]').text()
    expect(text).toContain('Раздача слишком медленно отвечает')
    expect(text).toContain('Другого подходящего качества для телефона сейчас нет')
    expect(stale.text()).not.toContain('Режим для телефона сейчас занят')
    expect(prepareSeen.at(-1)).toBe(false)
    expect(halted.count).toBeGreaterThan(0)
    // «Повторить» runs the whole start again (a new ticket)
    await stale.get('[data-testid="codec-notice-retry"]').trigger('click')
    await flushPromises()
    expect(api.playbackTicket).toHaveBeenCalledTimes(3)
    stale.unmount()
  })

  it('0.5.7.13 iPhone without an intro: no pause, the film element is never held; Android unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    api.playbackTicket.mockImplementation(() => new Promise(() => {}))
    vi.stubGlobal('navigator', { userAgent: IPHONE, maxTouchPoints: 5 })
    const props: any = { access: true, accessError: false, kind: 'movie', tmdbId: 1, ready: true, choice: { source_id: 's' }, audioOrdinal: null, mobilePlaybackPath: path, sourceTitle: 'Film.mkv' }
    const ios = mount(Player, { ...options, props })
    await ios.get('.browser-play').trigger('click')
    await flushPromises()
    expect(ios.get('video.torrent-video').attributes('preload')).toBe('auto')
    ios.unmount()
    vi.stubGlobal('navigator', { userAgent: ANDROID, maxTouchPoints: 5 })
    const android = mount(Player, { ...options, props })
    await android.get('.browser-play').trigger('click')
    expect(android.get('video.torrent-video').attributes('preload')).toBe('auto')
    android.unmount()
  })
})
