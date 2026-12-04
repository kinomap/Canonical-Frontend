import { describe, expect, it } from 'vitest'
import { BACKGROUND_POLL_MS, POLL_MS, REBUILD_POLL_MS, RETRY_POLL_MS, nextPollDelay, wantsAutoDiscover } from '@/composables/useTorrentWatch'
import type { TorrentSource, TorrentSourcesView } from '@/api/torrents'

const source = (over: Partial<TorrentSource> = {}): TorrentSource => ({
  source_id: 's1', title: 'Бойцовский клуб 1080p', quality: '1080p', source_type: 'BDRip', languages: ['ru'],
  seeders: 40, size_bytes: 8e9, state: 'ready', progress: 100, start_ms: 900, default: true, episodes: [], file_count: 1,
  ...over,
} as TorrentSource)

const view = (over: Partial<TorrentSourcesView> = {}): TorrentSourcesView => ({
  allowed: true, status: { status: 'playable', progress: 100 } as TorrentSourcesView['status'], discovering: false,
  in_library: true, selected_source_id: 's1', sources: [source()], qualities: [], languages: [], episodes: [],
  rebuilding: false, activity: 'idle', background: false, ...over,
})

describe('0.4.5 quiet card after «Готово»', () => {
  it('stops polling once the title plays and nothing runs', () => {
    expect(nextPollDelay(view())).toBeNull()
  })

  it('later seasons loading behind «Готово» only refresh slowly', () => {
    const v = view({ background: true, sources: [source(), source({ source_id: 's2', state: 'loading', default: false })] })
    expect(nextPollDelay(v, { selected: v.sources[0] })).toBe(BACKGROUND_POLL_MS)
  })

  it('a release the viewer picked keeps the live poll while it loads', () => {
    const picked = source({ source_id: 's2', state: 'queued', default: false })
    expect(nextPollDelay(view({ background: true }), { selected: picked })).toBe(POLL_MS)
  })

  it('preparing / rebuilding keep the live poll', () => {
    expect(nextPollDelay(view({ activity: 'preparing', status: { status: 'searching' } as TorrentSourcesView['status'] }))).toBe(POLL_MS)
    expect(nextPollDelay(view({ activity: 'rebuilding', rebuilding: true }))).toBe(POLL_MS)
    expect(nextPollDelay(view(), { rebuildPending: true })).toBe(REBUILD_POLL_MS)
    expect(nextPollDelay(view({ discovering: true }))).toBe(RETRY_POLL_MS)
  })

  it('an older server without activity keeps the 0.4.4 behaviour', () => {
    const v = view({ activity: undefined, background: undefined, sources: [source(), source({ source_id: 's2', state: 'loading', default: false })] })
    expect(nextPollDelay(v)).toBe(POLL_MS)
  })

  it('never searches behind «Готово» when the release list is tracked', () => {
    expect(wantsAutoDiscover(view())).toBe(false)
    expect(wantsAutoDiscover(view({ sources: [source({ source_id: null as unknown as string })] }))).toBe(true)
    expect(wantsAutoDiscover(view({ sources: [source({ source_id: null as unknown as string })], in_library: false }))).toBe(false)
  })
})
