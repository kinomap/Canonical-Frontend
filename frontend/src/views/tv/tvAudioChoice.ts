/**
 * Dub / audio-track switching on the TV (TV player 054, task 3).
 *
 * Three ways, chosen per device and title, all keep the playback position:
 *  - engine: the engine itself switches (Tizen AVPlay setSelectTrack, HTML5 audioTracks where it exists);
 *  - node:   the TV browser has no audioTracks (MSX / webOS / most HTML5 Smart TV) but the file holds
 *            several tracks — the Media Node serves the same file with the chosen track first (`?a=N`,
 *            Media Node 2.2.0), the player reopens it at the current second;
 *  - source: another torrent release of the same title / episode with a different voice-over.
 * Media bytes always go Client → Media Node only (ZERO MEDIA ON VPS1/VPS2).
 */
import type { ContainerAudioTrack, TorrentSource } from '@/api/torrents'
import type { AudioTrack } from '@/types/movie'
import { cleanTrackTitle } from '@/lib/audioTrackLabel'

export interface AudioMeta {
  /** 1-based position among the file's audio tracks (the node's `a=` value) */
  ordinal: number
  label: string
  language?: string
}

export type AudioAction =
  | { kind: 'engine'; listIndex: number }
  | { kind: 'node'; ordinal: number }
  | { kind: 'source'; sourceId: string }
  | { kind: 'none' }

export interface AudioOption {
  label: string
  active: boolean
  action: AudioAction
  /** small grey line under the label */
  hint?: string
}

export interface EngineAudioTrack { index: number; label: string; active: boolean }

export function audioMetaFromTorrent(tracks: ContainerAudioTrack[] | undefined | null): AudioMeta[] {
  return (tracks ?? [])
    .filter(track => Number.isInteger(track.index) && track.index > 0)
    .map(track => ({
      ordinal: track.index,
      label: describeTrack(cleanTrackTitle(track.title, track.language, track.index), track.codec, track.channels),
      language: track.language,
    }))
}

export function audioMetaFromCatalog(tracks: AudioTrack[] | undefined | null): AudioMeta[] {
  return (tracks ?? [])
    .filter(track => Number.isInteger(track.track_index) && track.track_index >= 0)
    .map(track => ({
      ordinal: track.track_index + 1,
      label: describeTrack(cleanTrackTitle(track.title, track.language, track.track_index + 1), track.codec, track.channels),
      language: track.language,
    }))
}

function describeTrack(label: string, codec?: string | null, channels?: number | null): string {
  const extra = [codec ? codec.toUpperCase() : '', channels ? (channels >= 6 ? `${channels - 1}.1` : `${channels}.0`) : ''].filter(Boolean).join(' ')
  return extra ? `${label} · ${extra}` : label
}

/** The engine's own label is generic («Дорожка 2», «und», «eng»): the container title is better. */
function isGeneric(label: string): boolean {
  const text = label.trim().toLowerCase()
  return !text || /^(дорожка|track|audio|звук)\s*\d*$/.test(text) || /^[a-z]{2,3}$/.test(text) || text === 'und'
}

/** Set (ordinal ≥ 2) or drop (ordinal 1: the file as is) the node's `a=` parameter, keeping every other one. */
export function withAudioParam(url: string, ordinal: number): string {
  if (!url) return url
  const hashAt = url.indexOf('#')
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url
  const hash = hashAt >= 0 ? url.slice(hashAt) : ''
  const queryAt = base.indexOf('?')
  const path = queryAt >= 0 ? base.slice(0, queryAt) : base
  const params = (queryAt >= 0 ? base.slice(queryAt + 1) : '').split('&').filter(part => part && !/^a=/.test(part))
  if (ordinal > 1) params.push(`a=${ordinal}`)
  return `${path}${params.length ? `?${params.join('&')}` : ''}${hash}`
}

/** Current `a=` of a stream URL (1 when absent). */
export function audioParamOf(url: string): number {
  const match = /[?&]a=(\d{1,2})(?:&|#|$)/.exec(url)
  return match ? Math.max(1, Number(match[1])) : 1
}

/** Only Media Node stream URLs understand `a=` (catalogue /stream/<source>?token=…, torrent /stream/<uuid>). */
export function supportsNodeAudio(url: string): boolean {
  return /\/stream\/[^/?#]+(?:[?#]|$)/.test(url)
}

/** Voice-over label of a release for the «Другие озвучки» list. */
export function sourceVoiceLabel(source: TorrentSource): string {
  const voices = (source.voices ?? []).filter(Boolean)
  const head = voices.length ? voices.slice(0, 3).join(', ') : (source.audio_tracks?.[0] ? cleanTrackTitle(source.audio_tracks[0].title, source.audio_tracks[0].language, 1) : source.title)
  const quality = source.quality ? ` · ${source.quality}` : ''
  return `${head}${quality}`
}

/** Releases that can replace the current one on this episode (alive, with an id, the same episode). */
export function switchableSources(sources: TorrentSource[], episode?: { season: number; episode: number } | null): TorrentSource[] {
  return sources.filter((source) => {
    if (!source.source_id || source.health === 'dead') return false
    if (!episode) return true
    return !source.episodes?.length || source.episodes.some(item => item.season === episode.season && item.episode === episode.episode)
  })
}

export interface AudioOptionsInput {
  engineTracks: EngineAudioTrack[]
  /** the engine can really switch (AVPlay, or <video>.audioTracks with ≥ 2 entries) */
  engineCanSwitch: boolean
  meta: AudioMeta[]
  /** the stream URL is a Media Node URL that accepts `a=` */
  nodeCapable: boolean
  /** current `a=` value (1 = the file as is) */
  nodeOrdinal: number
  sources?: TorrentSource[]
  activeSourceId?: string | null
}

/** Container order as the engine sees it: with `a=N` the N-th track was moved to the front by the node. */
export function metaInPlayOrder(meta: AudioMeta[], nodeOrdinal: number): AudioMeta[] {
  const chosen = meta.findIndex(item => item.ordinal === nodeOrdinal)
  if (nodeOrdinal <= 1 || chosen < 0) return meta
  return [meta[chosen], ...meta.filter((_item, index) => index !== chosen)]
}

export function buildAudioOptions(input: AudioOptionsInput): AudioOption[] {
  const options: AudioOption[] = []
  const ordered = metaInPlayOrder(input.meta, input.nodeOrdinal)
  if (input.engineCanSwitch && input.engineTracks.length >= 2) {
    input.engineTracks.forEach((track, position) => {
      const meta = ordered[position]
      const label = meta && isGeneric(track.label) ? meta.label : track.label
      options.push({ label, active: track.active, action: { kind: 'engine', listIndex: position } })
    })
  } else if (input.nodeCapable && input.meta.length >= 2) {
    // With `a=N` the N-th track is played first; without the parameter the file plays its own default.
    for (const meta of input.meta) {
      options.push({ label: meta.label, active: meta.ordinal === input.nodeOrdinal, action: { kind: 'node', ordinal: meta.ordinal } })
    }
  } else if (input.engineTracks.length) {
    input.engineTracks.forEach((track, position) => {
      const meta = ordered[position]
      options.push({ label: meta && isGeneric(track.label) ? meta.label : track.label, active: track.active, action: { kind: 'none' } })
    })
  } else if (input.meta.length === 1) {
    options.push({ label: input.meta[0].label, active: true, action: { kind: 'none' } })
  }
  const releases = input.sources ?? []
  if (releases.length >= 2) {
    for (const source of releases) {
      if (!source.source_id) continue
      const active = source.source_id === input.activeSourceId
      options.push({
        label: sourceVoiceLabel(source),
        active,
        hint: active ? 'Текущая раздача' : 'Другая раздача',
        action: active ? { kind: 'none' } : { kind: 'source', sourceId: source.source_id },
      })
    }
  }
  return options
}
