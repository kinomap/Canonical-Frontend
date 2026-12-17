import { beforeEach, describe, expect, it, vi } from 'vitest'

const isTv = vi.hoisted(() => ({ value: false }))
vi.mock('@/lib/tvClient', () => ({ isSmartTvClient: () => isTv.value }))
vi.mock('@/api/client', () => ({
  apiClient: { postTorrentAction: vi.fn().mockResolvedValue({ stream_url: 'https://torrent-node-1.scenrix.com/stream/token' }) },
  adRequest: vi.fn(),
}))

import { apiClient } from '@/api/client'
import { torrentPlaybackApi } from '@/api/torrents'

describe('torrent playback ticket body', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isTv.value = false
  })

  it('keeps the PC body and call signature unchanged', async () => {
    await torrentPlaybackApi.playbackTicket('movie', 42, { source_id: 'source', season: null })
    expect(apiClient.postTorrentAction).toHaveBeenCalledWith('playback-ticket', { kind: 'movie', tmdb_id: 42, source_id: 'source' }, undefined)
  })

  it('keeps the Smart TV body unchanged', async () => {
    isTv.value = true
    await torrentPlaybackApi.playbackTicket('tv', 42, { source_id: 'source', season: 2, episode: 4 })
    expect(apiClient.postTorrentAction).toHaveBeenCalledWith('playback-ticket', { kind: 'tv', tmdb_id: 42, source_id: 'source', season: 2, episode: 4, tv: true }, undefined)
  })

  it('adds only the requested HLS fields for a phone and sends a positive resume point', async () => {
    await torrentPlaybackApi.playbackTicket('movie', 42, { source_id: 'source' }, undefined, { mobile_hls: true, needs_transcode: true, start_seconds: 83 })
    expect(apiClient.postTorrentAction).toHaveBeenCalledWith('playback-ticket', {
      kind: 'movie', tmdb_id: 42, source_id: 'source', mobile_hls: true, needs_transcode: true, start_seconds: 83,
    }, undefined)
  })

  it('does not add HLS mode fields to a progressive phone resume', async () => {
    await torrentPlaybackApi.playbackTicket('movie', 42, { source_id: 'source' }, undefined, { start_seconds: 83 })
    expect(apiClient.postTorrentAction).toHaveBeenCalledWith('playback-ticket', {
      kind: 'movie', tmdb_id: 42, source_id: 'source', start_seconds: 83,
    }, undefined)
  })
})
