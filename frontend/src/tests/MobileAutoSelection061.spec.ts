/**
 * 0.6.1 stage 3 (SEL-1a, T10 web): a phone start the viewer did not choose goes to the server as
 * `selection: 'auto'` with the page recommendation (no hidden weight re-sort passed off as a manual
 * source_id); the server's pick plays with the server's voice ordinal; a manual pick says 'manual';
 * re-tickets of the playing release, desktop and the progressive path never send the field.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { allTargets, introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { useNodeIntro } from './nodeIntro'
import type { TorrentSource } from '@/api/torrents'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
vi.mock('@/api/torrents', async (original) => ({ ...(await original<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
vi.mock('hls.js', () => {
  class MockHls {
    static Events = { ERROR: 'hlsError' }
    static isSupported = vi.fn(() => true)
    loadSource = vi.fn()
    attachMedia = vi.fn()
    destroy = vi.fn()
    on = vi.fn()
  }
  return { default: MockHls }
})

import Player from '@/components/TorrentPlayer.vue'
import { phoneAutoAnchor, phonePlayablePick } from '@/composables/useTorrentWatch'
import watchSource from '@/composables/useTorrentWatch.ts?raw'
import catalogSource from '@/views/TorrentCatalogView.vue?raw'

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const HLS = 'https://torrent-node-1.scenrix.com/hls/token/main.m3u8'
const STREAM = 'https://torrent-node-1.scenrix.com/stream/token'
const path = { mode: 'hls' as const, caps: 'ac3,eac3', needsTranscode: true, audioOrdinal: 2 }
const noAds = defineComponent({
  setup(_props, { expose }) {
    expose({ preroll: ref('none'), active: ref(false), busy: ref(false), playing: ref(false), blocked: ref(false), unlock() {}, tick() {}, async end() {} })
    return () => h('div')
  },
})
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true, AdPlaybackContainer: noAds } } }
let clock = 0
const ticket = (over: Record<string, unknown> = {}) => ({ stream_url: STREAM, expires_at: '2026-12-17T12:00:00Z', hls_url: HLS, hls_available: true, ...over })

async function player(selection: 'auto' | 'manual' | null, response = ticket(), playbackPath: typeof path | null = path, ua = ANDROID) {
  vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: 5 })
  api.playbackTicket.mockResolvedValue(response)
  const w = mount(Player, { ...options, props: { access: true, accessError: false, kind: 'movie', tmdbId: 1399, ready: true, choice: { source_id: 'remux' }, audioOrdinal: null, mobilePlaybackPath: playbackPath, selection } })
  await w.get('.browser-play').trigger('click')
  await flushPromises()
  return w
}

beforeEach(() => {
  api.playbackTicket.mockReset()
  useNodeIntro({ enabled: false, targets: allTargets(false) })
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetIntroConfigForTests()
})

describe('SEL-1a: the start ticket says how the release was chosen', () => {
  it("an automatic phone start sends selection 'auto' with the planned voice ordinal", async () => {
    const w = await player('auto')
    expect(api.playbackTicket).toHaveBeenCalledWith('movie', 1399, { source_id: 'remux' }, undefined,
      { mobile_hls: true, needs_transcode: true, selection: 'auto', audio_ordinal: 2 })
    w.unmount()
  })
  it("the server's pick plays with the server's voice ordinal (its own track order)", async () => {
    const w = await player('auto', ticket({ source_id: 'webdl', selection: 'auto', selection_reason: 'faster', audio_ordinal: 1 }), path, IPHONE)
    const url = new URL(w.get('video.torrent-video').attributes('src')!)
    expect(url.searchParams.get('a')).toBeNull()                  // ordinal 1 = the default track (no ?a=)
    expect(url.searchParams.get('caps')).toBe('ac3,eac3')
    w.unmount()
  })
  it("a kept reference keeps the page's ordinal", async () => {
    const w = await player('auto', ticket({ source_id: 'remux', selection: 'auto', selection_reason: 'reference_best', audio_ordinal: 2 }), path, IPHONE)
    expect(new URL(w.get('video.torrent-video').attributes('src')!).searchParams.get('a')).toBe('2')
    w.unmount()
  })
  it("a manual pick says 'manual' and never sends an ordinal for the server to re-plan", async () => {
    const w = await player('manual')
    expect(api.playbackTicket).toHaveBeenCalledWith('movie', 1399, { source_id: 'remux' }, undefined,
      { mobile_hls: true, needs_transcode: true, selection: 'manual' })
    w.unmount()
  })
  it('no selection prop (desktop, TV, old embedding) and the progressive path send exactly the old body', async () => {
    const legacy = await player(null)
    expect(api.playbackTicket).toHaveBeenCalledWith('movie', 1399, { source_id: 'remux' }, undefined, { mobile_hls: true, needs_transcode: true })
    legacy.unmount()
    api.playbackTicket.mockReset()
    const progressive = await player('auto', ticket(), null)
    expect(api.playbackTicket).toHaveBeenCalledWith('movie', 1399, { source_id: 'remux' })
    progressive.unmount()
  })
})

describe('SEL-1a: the page no longer repeats the server ranking', () => {
  const GB = 1024 ** 3
  const src = (over: Partial<TorrentSource>): TorrentSource => ({
    source_id: 's', title: '', quality: '1080p', source_type: null, languages: ['ru'], seeders: 50, size_bytes: 8 * GB,
    state: 'ready', progress: 100, start_ms: null, default: false, episodes: [], file_count: 1, rank: 1,
    audio_tracks: [{ index: 0, language: 'ru', title: 'Дубляж', codec: 'aac' }], ...over,
  })
  const remux = src({ source_id: 'remux', title: 'The Odyssey (2026) BDRemux 1080p', source_type: 'BDRemux', size_bytes: 48.45 * GB, rank: 1, seeders: 90,
    file_name: 'The.Odyssey.2026.BDRemux.1080p.mkv', audio_tracks: [{ index: 0, language: 'ru', title: 'Дубляж', codec: 'ac3' }] })
  const webdl = src({ source_id: 'webdl', title: 'The Odyssey (2026) WEB-DL 1080p H.264', source_type: 'WEB-DL', size_bytes: 8 * GB, rank: 2, file_name: 'The.Odyssey.2026.WEB-DL.1080p.H.264.mkv' })
  const ts = src({ source_id: 'ufc', title: 'UFC 324 1080p HDTV', source_type: 'HDTV', size_bytes: 6 * GB, rank: 1, file_name: 'UFC.324.1080p.HDTV.ts' })

  it('a heavy release the node serves over HLS stays the reference: the server decides the weight', () => {
    vi.stubGlobal('navigator', { userAgent: IPHONE, maxTouchPoints: 5 })
    expect(phoneAutoAnchor(remux, [remux, webdl], {}, true)?.source_id).toBe('remux')
  })
  it('where the node HLS does not serve the release (no MediaSource: progressive, no server pick) the old rule stays', () => {
    vi.stubGlobal('navigator', { userAgent: ANDROID, maxTouchPoints: 5 })
    expect(phoneAutoAnchor(remux, [remux, webdl], {}, true)?.source_id).toBe('webdl')
    expect(phonePlayablePick(remux, [remux, webdl], {}, true)?.source_id).toBe('webdl')   // identical to the old rule
  })
  it('a release the phone can never open (.ts) is still swapped by the page (device capability)', () => {
    vi.stubGlobal('navigator', { userAgent: ANDROID, maxTouchPoints: 5 })
    expect(phoneAutoAnchor(ts, [ts, webdl], {}, true)?.source_id).toBe('webdl')
  })
  it('desktop keeps the server pick untouched', () => {
    expect(phoneAutoAnchor(remux, [remux, webdl], {}, false)?.source_id).toBe('remux')
  })
  it('the page wires selection: manual only for the viewer\'s own pick, auto for its own episode re-pick', () => {
    expect(watchSource).toContain('phoneAutoAnchor(auto, list,')
    expect(watchSource).toMatch(/autoSelectedId\.value = alt\.source_id/)
    expect(watchSource).toMatch(/selectedId\.value = source\.source_id\n\s+autoSelectedId\.value = null/)
    expect(catalogSource).toContain(':selection="watchState.selection"')
    expect(catalogSource.match(/:selection="watchState\.selection"/g)?.length).toBe(1)   // the phone player only
  })
})
