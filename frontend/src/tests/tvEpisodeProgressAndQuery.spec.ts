import { describe, it, expect, beforeEach } from 'vitest'
import { parseTvPlayTarget, tvPlayerQuery } from '@/views/tv/tvPlayback'
import { episodeProgressKey, markEpisodeStarted, markEpisodeWatched, readEpisodeProgress, seriesProgressKey } from '@/views/tv/tvEpisodeProgress'

describe('TV player query: audio_lang / audio_track', () => {
  it('round-trips the audio pick of the title card', () => {
    const target = { src: 'torrent', kind: 'movie', id: '550', sourceId: 's1', audioLang: 'en', audioTrack: 0 } as const
    const query = tvPlayerQuery(target)
    expect(query).toEqual({ src: 'torrent', kind: 'movie', id: '550', source: 's1', audio_lang: 'en', audio_track: '0' })
    expect(parseTvPlayTarget(query)).toMatchObject({ audioLang: 'en', audioTrack: 0, sourceId: 's1' })
  })

  it('ignores a malformed audio query; a catalogue target carries a sane audio pick (0.4.2) and nothing else', () => {
    const parsed = parseTvPlayTarget({ src: 'torrent', kind: 'movie', id: '550', audio_lang: '<x>', audio_track: '-1' })
    expect(parsed).not.toHaveProperty('audioLang')
    expect(parsed).not.toHaveProperty('audioTrack')
    expect(tvPlayerQuery({ src: 'catalog', kind: 'movie', id: 'm1' })).toEqual({ src: 'catalog', kind: 'movie', id: 'm1' })
    expect(parseTvPlayTarget({ src: 'catalog', kind: 'movie', id: 'm1', audio_lang: 'en', audio_track: '1' })).toMatchObject({ audioLang: 'en', audioTrack: 1 })
    expect(parseTvPlayTarget({ src: 'catalog', kind: 'movie', id: 'm1', audio_lang: '<x>', audio_track: '-1' })).not.toHaveProperty('audioLang')
    expect(tvPlayerQuery({ src: 'catalog', kind: 'movie', id: 'm1', audioLang: 'ru', audioTrack: 2 })).toEqual({ src: 'catalog', kind: 'movie', id: 'm1', audio_lang: 'ru', audio_track: '2' })
  })
})

describe('tvEpisodeProgress (localStorage)', () => {
  beforeEach(() => localStorage.clear())

  it('stores the last started and the watched episodes per series', () => {
    const key = seriesProgressKey({ src: 'torrent', id: '1399' })
    expect(readEpisodeProgress(key)).toEqual({ watched: new Set(), last: null })
    markEpisodeStarted(key, episodeProgressKey(1, 2))
    markEpisodeWatched(key, episodeProgressKey(1, 2))
    markEpisodeWatched(key, episodeProgressKey(1, 2))
    const progress = readEpisodeProgress(key)
    expect([...progress.watched]).toEqual(['1-2'])
    expect(progress.last).toBe('1-2')
  })

  it('survives corrupt storage and a failing setItem', () => {
    localStorage.setItem('kinosota:tv-episodes:v1', '{not json')
    expect(readEpisodeProgress('x').last).toBeNull()
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = () => { throw new Error('quota') }
    try { expect(() => markEpisodeStarted('x', '1-1')).not.toThrow() } finally { Storage.prototype.setItem = original }
  })

  it('keeps at most 60 series, dropping the least recently touched', () => {
    for (let i = 0; i < 65; i++) markEpisodeStarted(`torrent:${i}`, '1-1')
    const store = JSON.parse(localStorage.getItem('kinosota:tv-episodes:v1') ?? '{}')
    expect(Object.keys(store).length).toBeLessThanOrEqual(60)
    expect(store['torrent:64']).toBeTruthy()
  })
})
