/**
 * Series progress of the TV layer, kept in localStorage: which episodes were watched (`w`) and the one
 * the viewer stopped on (`last`). It feeds the three episode colours of the title card (grey = watched,
 * yellow = new, highlighted = where to continue) and is written by the player. Every access is wrapped:
 * a disabled / full storage or a corrupt value never throws, the card simply shows no progress.
 */

const STORAGE_KEY = 'kinosota:tv-episodes:v1'
const MAX_SERIES = 60
const MAX_WATCHED = 600

interface StoredSeries { w: string[]; last?: string; t: number }
type Store = Record<string, StoredSeries>

export interface EpisodeProgress { watched: Set<string>; last: string | null }

/** Storage key of a title: `torrent:1399` / `catalog:<id>`. */
export function seriesProgressKey(target: { src: string; id: string }): string {
  return `${target.src}:${target.id}`
}

/** Key of one episode, shared by the card and the player. */
export function episodeProgressKey(season: number, episode: number): string {
  return `${season}-${episode}`
}

function readStore(): Store {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Store) : {}
  } catch {
    return {}
  }
}

function writeStore(store: Store) {
  try {
    const keys = Object.keys(store)
    if (keys.length > MAX_SERIES) {
      // Rotate: the least recently touched series go first.
      keys.sort((a, b) => (store[a]?.t ?? 0) - (store[b]?.t ?? 0))
      for (const key of keys.slice(0, keys.length - MAX_SERIES)) delete store[key]
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
  } catch { /* storage full or disabled */ }
}

export function readEpisodeProgress(seriesKey: string): EpisodeProgress {
  const entry = readStore()[seriesKey]
  const watched = new Set<string>(Array.isArray(entry?.w) ? entry.w.filter((item): item is string => typeof item === 'string') : [])
  return { watched, last: typeof entry?.last === 'string' ? entry.last : null }
}

function update(seriesKey: string, change: (entry: StoredSeries) => void) {
  const store = readStore()
  const entry: StoredSeries = store[seriesKey] && Array.isArray(store[seriesKey].w) ? store[seriesKey] : { w: [], t: 0 }
  change(entry)
  if (entry.w.length > MAX_WATCHED) entry.w = entry.w.slice(entry.w.length - MAX_WATCHED)
  entry.t = Date.now()
  store[seriesKey] = entry
  writeStore(store)
}

/** The episode started playing: it becomes the one to continue from. */
export function markEpisodeStarted(seriesKey: string, episodeKey: string) {
  update(seriesKey, (entry) => { entry.last = episodeKey })
}

/** The episode is finished (ended or >= 90 %): it turns grey, and it stays the «last» one. */
export function markEpisodeWatched(seriesKey: string, episodeKey: string) {
  update(seriesKey, (entry) => {
    if (!entry.w.includes(episodeKey)) entry.w.push(episodeKey)
    entry.last = episodeKey
  })
}
