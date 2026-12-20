/**
 * 0.5.7.12 (TZ «mobile torrent unified behaviour», Phase 1 facts on the prod) — phones only:
 *  Блок Б: a 480p pick stays 480p (its failed candidates are replaced by the next live 480p, .avi last, never a jump
 *          back to 1080p), a pick during a running prepare is not lost, a rebuild keeps the picked quality;
 *  Блок А: the honest notice (no «выберите ниже другое качество» without one), busy vs timeout, the HLS probe of the first
 *          segment (the Мюнхгаузен 502 is found before any ad);
 *  Блок В: MP4 + AAC first, ready vs candidate on the quality pills, «переключиться на готовое 720p» before a rebuild.
 * Desktop keeps every answer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import type { TorrentSource, TorrentSourcesView } from '@/api/torrents'

const api = vi.hoisted(() => ({ sources: vi.fn(), prepareSource: vi.fn(), discover: vi.fn(), rebuild: vi.fn() }))
vi.mock('@/api/torrents', async (original) => ({ ...(await original<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))

import { PHONE_QUALITY_ATTEMPTS, phoneLightRelease, phoneQualityCandidates, useTorrentWatch, type TorrentWatch } from '@/composables/useTorrentWatch'
import { hlsStartIssue, probeHlsStart } from '@/lib/mobileStageFlow'
import PlaybackCompatibility from '@/components/PlaybackCompatibility.vue'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const device = (ua: string) => vi.stubGlobal('navigator', { userAgent: ua, maxTouchPoints: ua === IPHONE ? 5 : 0, platform: ua === IPHONE ? 'iPhone' : 'Win32' })
const ac3: any[] = [{ index: 1, language: 'ru', title: 'Дубляж', codec: 'ac3', channels: 6 }]
const aac: any[] = [{ index: 1, language: 'ru', title: 'Дубляж', codec: 'aac', channels: 2 }]
const src = (over: Partial<TorrentSource>): TorrentSource => ({
  source_id: 'x', title: 'Тот самый Мюнхгаузен (1979)', quality: '1080p', source_type: 'WEB-DL', languages: ['ru'], seeders: 10,
  size_bytes: 6e9, state: 'ready', progress: 100, start_ms: 900, default: false, episodes: [], file_count: 1,
  audio_tracks: ac3, file_name: 'film.mkv', ...over,
} as TorrentSource)
// Phase 1, «Тот самый Мюнхгаузен» (tmdb 27937) as the owner saw it at 14:04Z
const hd = src({ source_id: 'd4248379', default: true, seeders: 16, file_name: 'Tot samii Myunhgauzen-1.1979.1080p.mkv' })
const avi = src({ source_id: 'c8febca9', quality: '480p', state: 'candidate', seeders: 14, source_type: 'DVDRip', file_name: 'Tot samyj Mjunhgauzen.avi' })
const ep1 = src({ source_id: '116516cd', quality: '480p', state: 'candidate', seeders: 8, source_type: 'DVDRip', file_name: 'Серия 01.mkv' })
const exk = src({ source_id: '57aae1e8', quality: '480p', state: 'candidate', seeders: 7, source_type: 'DVDRip', file_name: 'Мюнхгаузен-1.mkv' })
const view = (sources: TorrentSource[], over: Partial<TorrentSourcesView> = {}): TorrentSourcesView => ({
  allowed: true, status: { status: 'playable', progress: 100 } as TorrentSourcesView['status'], discovering: false, in_library: true,
  selected_source_id: 'd4248379', sources, qualities: [{ value: '1080p', available: true }, { value: '720p', available: true }, { value: '480p', available: true }],
  languages: [], episodes: [], rebuilding: false, activity: 'idle', background: false, ...over,
})

async function watchState(first: TorrentSourcesView): Promise<{ state: TorrentWatch }> {
  api.sources.mockResolvedValue(first)
  api.prepareSource.mockResolvedValue({})
  let state!: TorrentWatch
  mount(defineComponent({
    setup() {
      state = useTorrentWatch(ref({ kind: 'movie', tmdb_id: 27937, title: 'M' } as any), ref(true))
      return () => h('div')
    },
  }))
  await flushPromises()
  return { state }
}
const serve = async (state: TorrentWatch, v: TorrentSourcesView) => { api.sources.mockResolvedValue(v); await state.refresh(); await flushPromises() }

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.restoreAllMocks() })

describe('Блок Б: the picked quality stays and its live candidates are tried', () => {
  it('480p: .avi last, failed candidates replaced by the next 480p, never back to 1080p', async () => {
    device(IPHONE)
    const { state } = await watchState(view([hd, avi, ep1, exk]))
    expect(state.selected?.source_id).toBe('d4248379')
    state.pickQuality('480p')
    await flushPromises()
    // the .avi (14 seeders) is skipped: the phone can never open it while an MKV of 480p exists
    expect(api.prepareSource).toHaveBeenLastCalledWith('116516cd')
    expect(state.selected?.source_id).toBe('116516cd')
    // 116516cd failed (probe_ttfb) and left the list (showcase_viable) — the next 480p, not the 1080p default
    await serve(state, view([hd, avi, exk]))
    expect(state.selected?.quality).toBe('480p')
    expect(state.selected?.source_id).toBe('57aae1e8')
    expect(api.prepareSource).toHaveBeenLastCalledWith('57aae1e8')
    expect(state.message).toContain(`Пробуем другую раздачу 480p… (2/${PHONE_QUALITY_ATTEMPTS})`)
    // it becomes ready: the pick stays there
    await serve(state, view([hd, avi, { ...exk, state: 'ready' }]))
    expect(state.selected?.source_id).toBe('57aae1e8')
    expect(state.action).toBe('launch')
  })

  it('every 480p failed: the honest message, still 480p, no silent 1080p', async () => {
    device(IPHONE)
    const { state } = await watchState(view([hd, ep1, exk]))
    state.pickQuality('480p')
    await flushPromises()
    await serve(state, view([hd, exk]))
    await serve(state, view([hd]))
    expect(state.error).toBe('Не удалось подготовить 480p — выберите другое качество')
    expect(api.prepareSource).toHaveBeenCalledTimes(2)
  })

  it('a pick during a running prepare is not swallowed', async () => {
    device(IPHONE)
    const q720 = src({ source_id: 'q720', quality: '720p', state: 'candidate', seeders: 9 })
    const { state } = await watchState(view([hd, ep1, q720]))
    let release!: () => void
    api.prepareSource.mockImplementationOnce(() => new Promise<void>((r) => { release = r }))
    state.pickQuality('480p')
    await flushPromises()
    expect(state.busy).toBe('prepare')
    state.pickQuality('720p')                    // the viewer changes their mind while 480p is being queued
    expect(state.selected?.source_id).toBe('q720')
    release()
    await flushPromises()
    expect(api.prepareSource).toHaveBeenCalledWith('q720')
  })

  it('a rebuild keeps the picked quality when it has a ready release', async () => {
    device(IPHONE)
    const ready480 = { ...exk, state: 'ready' as const }
    const { state } = await watchState(view([hd, ready480]))
    state.pickQuality('480p')
    await flushPromises()
    api.rebuild.mockResolvedValue({ rebuild: 'rebuilt', ...view([hd, ready480], { selected_source_id: 'd4248379' }) })
    await state.rebuild()
    await flushPromises()
    expect(state.selected?.source_id).toBe('57aae1e8')
  })

  it('desktop: unchanged (the plain best of the quality, no automatic retries)', async () => {
    device(WINDOWS)
    const { state } = await watchState(view([hd, avi, ep1, exk]))
    state.pickQuality('480p')
    await flushPromises()
    expect(api.prepareSource).toHaveBeenLastCalledWith('c8febca9')
    await serve(state, view([hd, ep1, exk]))
    expect(state.selected?.source_id).toBe('d4248379')
    expect(state.phoneAlternative).toBeNull()
  })
})

describe('Блок В: light releases, pills, the free fix', () => {
  it('MP4 + AAC is light; candidates of a quality are ordered ready → voice → light → seeders', () => {
    expect(phoneLightRelease(src({ file_name: 'Film.mp4', audio_tracks: aac }))).toBe(true)
    expect(phoneLightRelease(src({ file_name: 'Film.mp4', audio_tracks: ac3 }))).toBe(false)
    expect(phoneLightRelease(src({ file_name: 'Film.mkv', audio_tracks: aac }))).toBe(false)
    const light = src({ source_id: 'mp4', quality: '480p', state: 'candidate', seeders: 2, file_name: 'Film.mp4', audio_tracks: aac })
    expect(phoneQualityCandidates([avi, ep1, exk, light], '480p', new Set()).map((s) => s.source_id)).toEqual(['mp4', '116516cd', '57aae1e8'])
    expect(phoneQualityCandidates([avi], '480p', new Set()).map((s) => s.source_id)).toEqual(['c8febca9'])   // nothing else left
    expect(phoneQualityCandidates([avi, ep1], '480p', new Set(['116516cd'])).map((s) => s.source_id)).toEqual(['c8febca9'])
  })

  it('pills say ready vs candidate; the stage knows whether an alternative exists', async () => {
    device(IPHONE)
    const { state } = await watchState(view([hd, ep1]))
    const pills = Object.fromEntries(state.qualityOptions.map((q) => [q.value, q.ready]))
    expect(pills).toEqual({ '1080p': true, '720p': undefined, '480p': false })
    expect(state.phoneAlternative).toBe('candidate')
    await serve(state, view([hd]))
    expect(state.phoneAlternative).toBe('none')
  })

  it('UFC 324: a lone 1080p .ts yields to the ready 720p the phone plays', async () => {
    device(IPHONE)
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type: string) => (type.includes('mpegurl') ? 'maybe' : ''))
    const ts = src({ source_id: 'bb5dbc9e', title: 'UFC 324', default: true, languages: ['en'], file_name: 'UFC 324 Main Card 1080p HDTV AAC H264 - Ali.ts', audio_tracks: [] })
    const hevc = src({ source_id: 'fef14b9a', title: 'UFC 324', quality: '720p', languages: ['en'], seeders: 1, health: 'degraded', file_name: 'Main Card.mkv', audio_tracks: aac })
    const { state } = await watchState(view([ts, hevc], { selected_source_id: 'bb5dbc9e' }))
    expect(state.selected?.source_id).toBe('fef14b9a')
  })

  it('a degraded pick offers the ready healthy 720p (free) before a rebuild', async () => {
    device(IPHONE)
    const sick = src({ source_id: 'ea9416a4', default: true, health: 'degraded', seeders: 350 })
    const ok720 = src({ source_id: 'b5295c4e', quality: '720p', health: 'healthy', seeders: 15 })
    const { state } = await watchState(view([sick, ok720], { selected_source_id: 'ea9416a4' }))
    expect(state.readyAlternative?.source_id).toBe('b5295c4e')
    state.switchToReady()
    expect(state.selected?.source_id).toBe('b5295c4e')
    expect(api.prepareSource).not.toHaveBeenCalled()
  })
})

describe('Блок А: one honest screen', () => {
  it('busy only for a really loaded node, everything else is a timeout', () => {
    expect(hlsStartIssue(503)).toBe('busy')
    expect(hlsStartIssue(429)).toBe('busy')
    expect(hlsStartIssue(504)).toBe('timeout')
    expect(hlsStartIssue(502)).toBe('timeout')
    expect(hlsStartIssue(0)).toBe('timeout')
    expect(hlsStartIssue(503, 'capacity')).toBe('busy')
    expect(hlsStartIssue(503, 'transcode_busy')).toBe('busy')
    expect(hlsStartIssue(503, 'stale_heartbeat')).toBe('timeout')
    expect(hlsStartIssue(503, 'disabled')).toBe('timeout')
  })

  it('the HLS probe asks the first segment: playlist 200 + init 200 + segment 502 is a failed start', async () => {
    const playlist = '#EXTM3U\n#EXT-X-MAP:URI="a1c/init.mp4"\n#EXTINF:4.800,\na1c/0.m4s\n#EXTINF:4.800,\na1c/1.m4s\n#EXT-X-ENDLIST\n'
    const asked: string[] = []
    const fetcher = vi.fn(async (url: string) => {
      asked.push(url.replace(/^.*\/hls\/t\//, ''))
      if (url.endsWith('/0.m4s')) return { ok: false, status: 502 } as Response
      return { ok: true, status: 200, text: async () => playlist } as unknown as Response
    })
    const result = await probeHlsStart('https://torrent-node-1.scenrix.com/hls/t/main.m3u8', new AbortController().signal, fetcher as any)
    expect(result).toEqual({ state: 'failed', status: 502 })
    expect(asked).toEqual(['main.m3u8', 'a1c/init.mp4', 'a1c/0.m4s'])
  })

  it('a resume point probes its own segment (EXT-X-START), never segment 0', async () => {
    const playlist = '#EXTM3U\n#EXT-X-START:TIME-OFFSET=9.600,PRECISE=YES\n#EXT-X-MAP:URI="a1c/init.mp4"\n#EXTINF:4.800,\na1c/0.m4s\n#EXTINF:4.800,\na1c/1.m4s\n#EXTINF:4.800,\na1c/2.m4s\n#EXT-X-ENDLIST\n'
    const asked: string[] = []
    const fetcher = vi.fn(async (url: string) => { asked.push(url.split('/').pop()!); return { ok: true, status: 200, text: async () => playlist } as unknown as Response })
    expect(await probeHlsStart('https://n/hls/t/main.m3u8', new AbortController().signal, fetcher as any)).toEqual({ state: 'ready', status: 200 })
    expect(asked).toEqual(['main.m3u8', 'init.mp4', '2.m4s'])
  })

  it('the notice never promises another quality that is not there; TG callers keep the old text', () => {
    device(IPHONE)
    const text = (props: Record<string, unknown>) => mount(PlaybackCompatibility, { props, global: { stubs: { RouterLink: true } } }).text()
    expect(text({ issue: 'format', codecs: 'формат файла TS', alternative: 'none' })).toContain('Другого подходящего качества для телефона сейчас нет')
    expect(text({ issue: 'format', codecs: 'формат файла TS', alternative: 'none' })).not.toContain('выберите ниже')
    expect(text({ issue: 'format', alternative: 'ready' })).toContain('просмотр запустится сразу')
    expect(text({ issue: 'format', alternative: 'candidate' })).toContain('подготовка займёт несколько минут')
    expect(text({ issue: 'format' })).toContain('Выберите ниже другое качество или озвучку — просмотр запустится сразу')  // alternative unknown
    const busy = mount(PlaybackCompatibility, { props: { issue: 'busy', retry: true, alternative: 'ready' }, global: { stubs: { RouterLink: true } } })
    expect(busy.text()).toContain('Сервер для телефона сейчас перегружен')
    expect(busy.find('[data-testid="codec-notice-retry"]').exists()).toBe(true)
    expect(text({ issue: 'timeout', retry: true })).toContain('Раздача слишком медленно отвечает')
    expect(text({ issue: 'timeout', retry: true })).not.toContain('занят')
  })
})
