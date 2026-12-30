/**
 * 0.4.17: episode source unsticking on Web (`useTorrentWatch`).
 *
 * When a viewer checks an episode that exists only in a weaker fallback pack (e.g. S02E10 in 1080p
 * WEBRip Kerob, rank 4) and then returns to an episode covered by a higher-ranked release (S02E09 in
 * 1080p WEB-DL HDRezka, rank 2), the card must return to the higher-ranked release instead of staying
 * stuck on the fallback pack. Explicit quality and studio voice picks stay respected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { useTorrentWatch } from '@/composables/useTorrentWatch'
import { torrentPlaybackApi, type TorrentItem, type TorrentSource, type TorrentSourcesView } from '@/api/torrents'

const GB = 1024 ** 3

const eps = (season: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({ season, episode: i + 1 }))

const DEXTER: TorrentItem = {
  kind: 'tv',
  tmdb_id: 259909,
  title: 'Декстер: Воскрешение',
  original_title: 'Dexter: Resurrection',
  year: 2025,
  poster: null,
  backdrop: null,
  rating: 8.6,
  overview: '',
  playback_available: false,
  genres: [],
  season_list: [
    { season: 1, episodes: 10, name: 'Сезон 1' },
    { season: 2, episodes: 10, name: 'Сезон 2' },
  ],
}

function makeSource(over: Partial<TorrentSource>): TorrentSource {
  return {
    source_id: 's',
    title: 'Dexter',
    quality: '1080p',
    source_type: 'WEB-DL',
    languages: ['ru', 'en'],
    seeders: 50,
    size_bytes: 30 * GB,
    state: 'ready',
    progress: 100,
    start_ms: 1500,
    default: false,
    episodes: [],
    file_count: 10,
    rank: 0,
    audio_tracks: [{ index: 1, language: 'ru', title: 'HDRezka Studio', codec: 'aac' }],
    ...over,
  }
}

function dexterView(withNewWebDl = true): TorrentSourcesView {
  const sources: TorrentSource[] = [
    makeSource({
      source_id: '32718d0c',
      rank: 0,
      default: true,
      quality: '1080p',
      source_type: 'WEB-DL',
      seeders: 21,
      languages: ['ru', 'uk', 'en'],
      episodes: eps(1, 10),
      audio_tracks: [{ index: 1, language: 'ru', title: 'MVO [HDrezka Studio]', codec: 'eac3' }],
    }),
    makeSource({
      source_id: '5b7af491',
      rank: 1,
      quality: '1080p',
      source_type: 'WEB-DL',
      seeders: 115,
      episodes: eps(2, 8),
      audio_tracks: [
        { index: 1, language: 'ru', title: 'HDRezka Studio', codec: 'aac' },
        { index: 2, language: 'ru', title: 'HDRezka Studio 18', codec: 'aac' },
      ],
    }),
    ...(withNewWebDl
      ? [
          makeSource({
            source_id: '68e6d437',
            rank: 2,
            quality: '1080p',
            source_type: 'WEB-DL',
            seeders: 69,
            episodes: eps(2, 9),
            audio_tracks: [
              { index: 1, language: 'ru', title: 'HDRezka Studio', codec: 'aac' },
              { index: 2, language: 'ru', title: 'HDRezka Studio 18', codec: 'aac' },
            ],
          }),
        ]
      : []),
    makeSource({
      source_id: '3b136c2c',
      rank: 3,
      quality: '2160p',
      source_type: 'WEB-DL',
      seeders: 23,
      episodes: eps(2, 9),
      audio_tracks: [
        { index: 1, language: 'ru', title: 'Novamedia', codec: 'ac3' },
        { index: 2, language: 'ru', title: 'HDrezka 18', codec: 'aac' },
        { index: 3, language: 'ru', title: 'HDrezka', codec: 'aac' },
      ],
    }),
    makeSource({
      source_id: '7dd53210',
      rank: 4,
      quality: '1080p',
      source_type: 'WEBRip',
      seeders: 34,
      languages: ['ru'],
      episodes: eps(2, 10),
      audio_tracks: [{ index: 1, language: 'und', title: 'Аудио 1', codec: 'aac' }],
    }),
  ]
  return {
    allowed: true,
    in_library: true,
    discovering: false,
    rebuilding: false,
    activity: 'idle',
    background: false,
    selected_source_id: '32718d0c',
    status: { status: 'playable', progress: 100, start_ms: 1500, playable: true },
    sources,
    qualities: [
      { value: '2160p', available: true },
      { value: '1080p', available: true },
      { value: '720p', available: false },
      { value: '480p', available: false },
    ],
    languages: [
      { value: 'ru', available: true },
      { value: 'uk', available: true },
      { value: 'en', available: true },
    ],
    voices: [],
    episodes: [...eps(1, 10), ...eps(2, 10)],
    seasons: [
      { season: 1, episodes: eps(1, 10).map((e) => ({ episode: e.episode, source_id: '32718d0c', size_bytes: 4 * GB })) },
      {
        season: 2,
        episodes: eps(2, 10).map((e) => ({
          episode: e.episode,
          source_id: e.episode <= 8 ? '5b7af491' : e.episode === 9 && withNewWebDl ? '68e6d437' : '7dd53210',
          size_bytes: e.episode === 10 ? 2 * GB : 3.5 * GB,
        })),
      },
    ],
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('0.4.17 Web episode source unsticking', () => {
  it('returns from Kerob WEBRip (S02E10 fallback) to HDRezka WEB-DL on S02E09 and S02E01', async () => {
    vi.spyOn(torrentPlaybackApi, 'sources').mockResolvedValue(dexterView(true))
    const item = ref<TorrentItem | null>(DEXTER)
    const access = ref<boolean | null>(true)
    const w = useTorrentWatch(item, access)
    await flushPromises()

    expect(w.selected?.source_id).toBe('32718d0c')
    expect(w.selection).toBe('auto')

    w.pickSeason(2)
    await nextTick()
    expect(w.selected?.source_id).toBe('5b7af491')
    expect(w.selection).toBe('auto')

    // Peek at episode 10 -> forced fallback to Kerob WEBRip (only pack with E10).
    w.pickEpisode(10)
    await nextTick()
    expect(w.selected?.source_id).toBe('7dd53210')
    expect(w.selection).toBe('auto')

    // Return to episode 9 -> must NOT stay stuck on Kerob; upgrades back to 1080p WEB-DL (rank 2).
    w.pickEpisode(9)
    await nextTick()
    expect(w.selected?.source_id).toBe('68e6d437')
    expect(w.selected?.source_type).toBe('WEB-DL')
    expect(w.selection).toBe('auto')

    // Return to episode 1 -> upgrades back to the top-ranked S02 pack (rank 1, 115 seeders).
    w.pickEpisode(1)
    await nextTick()
    expect(w.selected?.source_id).toBe('5b7af491')
  })

  it('restores explicit 2160p quality pick after a forced S02E10 fallback to 1080p WEBRip', async () => {
    vi.spyOn(torrentPlaybackApi, 'sources').mockResolvedValue(dexterView(true))
    const w = useTorrentWatch(ref<TorrentItem | null>(DEXTER), ref<boolean | null>(true))
    await flushPromises()

    w.pickSeason(2)
    await nextTick()
    w.pickQuality('2160p')
    await nextTick()
    expect(w.selected?.source_id).toBe('3b136c2c')

    // E10 exists only in 1080p WEBRip.
    w.pickEpisode(10)
    await nextTick()
    expect(w.selected?.source_id).toBe('7dd53210')

    // Returning to E9 restores the viewer's 2160p WEB-DL choice.
    w.pickEpisode(9)
    await nextTick()
    expect(w.selected?.source_id).toBe('3b136c2c')
  })

  it('keeps an explicit studio voice pick across episodes covered by that release, then unsticks after E10 fallback', async () => {
    vi.spyOn(torrentPlaybackApi, 'sources').mockResolvedValue(dexterView(true))
    const w = useTorrentWatch(ref<TorrentItem | null>(DEXTER), ref<boolean | null>(true))
    await flushPromises()

    w.pickSeason(2)
    await nextTick()
    w.pickEpisode(9)
    await nextTick()
    expect(w.selected?.source_id).toBe('68e6d437')

    // Explicitly pick second track on 68e6d437.
    w.pickVoice('HDRezka Studio 18')
    await nextTick()
    expect(w.selectedVoice).toBe('HDRezka Studio 18')

    // Moving to E8 keeps 68e6d437 (does not hijack explicit voice pick to 5b7af491).
    w.pickEpisode(8)
    await nextTick()
    expect(w.selected?.source_id).toBe('68e6d437')

    // Moving to E10 forces fallback to Kerob (voice no longer exists) -> returning to E9 unsticks to 68e6d437.
    w.pickEpisode(10)
    await nextTick()
    expect(w.selected?.source_id).toBe('7dd53210')
    w.pickEpisode(9)
    await nextTick()
    expect(w.selected?.source_id).toBe('68e6d437')
  })

  it('auto-upgrades an open card on S02E09 from Kerob to WEB-DL once refresh delivers the upgraded source', async () => {
    const spy = vi.spyOn(torrentPlaybackApi, 'sources').mockResolvedValueOnce(dexterView(false))
    const w = useTorrentWatch(ref<TorrentItem | null>(DEXTER), ref<boolean | null>(true))
    await flushPromises()

    w.pickSeason(2)
    await nextTick()
    w.pickEpisode(9)
    await nextTick()
    // Before 68e6d437 existed, S02E09 fell back to Kerob 7dd53210.
    expect(w.selected?.source_id).toBe('7dd53210')

    // Server finishes preparing 68e6d437; card refreshes.
    spy.mockResolvedValueOnce(dexterView(true))
    await w.refresh()
    await nextTick()
    expect(w.selected?.source_id).toBe('68e6d437')
  })

  it('does not hijack a queued/loading release that the viewer explicitly asked to prepare', async () => {
    const viewWithLoading = dexterView(true)
    viewWithLoading.sources.push(
      makeSource({
        source_id: 'cand-720',
        rank: 6,
        quality: '720p',
        source_type: 'WEB-DL',
        state: 'loading',
        episodes: [],
      }),
    )
    viewWithLoading.qualities[2].available = true
    const spy = vi.spyOn(torrentPlaybackApi, 'sources').mockResolvedValue(viewWithLoading)
    const w = useTorrentWatch(ref<TorrentItem | null>(DEXTER), ref<boolean | null>(true))
    await flushPromises()

    w.pickSeason(2)
    await nextTick()
    w.pickQuality('720p')
    await nextTick()
    expect(w.selected?.source_id).toBe('cand-720')

    // A background refresh arrives while cand-720 is still loading -> must stay on cand-720.
    spy.mockResolvedValueOnce({ ...viewWithLoading, discovering: true })
    await w.refresh()
    await nextTick()
    expect(w.selected?.source_id).toBe('cand-720')
  })
})
