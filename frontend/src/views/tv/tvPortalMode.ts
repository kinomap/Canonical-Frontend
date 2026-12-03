/**
 * The TV portal is two isolated modes: `tg` (Telegram catalogue: Главная, Фильмы, Сериалы, Жанры, Кинотека,
 * Поиск) and `torrents` (the same screens over torrent titles). The mode is remembered for the session and
 * for direct links via `?source=catalog|torrents`; it never leaks across: a screen opened in one mode only
 * ever loads that mode's data and opens that mode's cards.
 */
import { ref, readonly } from 'vue'
import type { LocationQuery } from 'vue-router'

export type TvPortalMode = 'tg' | 'torrents'
const STORAGE_KEY = 'tv.portalMode'

function stored(): TvPortalMode {
  try { return sessionStorage.getItem(STORAGE_KEY) === 'torrents' ? 'torrents' : 'tg' } catch { return 'tg' }
}

const mode = ref<TvPortalMode>(stored())
export const portalMode = readonly(mode)

export function setPortalMode(value: TvPortalMode) {
  mode.value = value
  try { sessionStorage.setItem(STORAGE_KEY, value) } catch { /* private mode */ }
}

/** Mode implied by an address, or null when the address is mode-neutral (search, library without ?source). */
export function portalModeForRoute(path: string, query: LocationQuery = {}): TvPortalMode | null {
  const p = path.replace(/\/+$/, '') || '/'
  if (p === '/tv' || p === '/tv/movies' || p === '/tv/series') return 'tg'
  if (p === '/tv/torrents' || p.startsWith('/tv/torrents/')) return 'torrents'
  if (p.startsWith('/tv/genres/torrents')) return 'torrents'
  if (p.startsWith('/tv/genres/catalog')) return 'tg'
  if (p === '/tv/genres' || p === '/tv/library' || p === '/tv/search') {
    if (query.source === 'torrents') return 'torrents'
    if (query.source === 'catalog') return 'tg'
  }
  return null
}

/** Applies the route's mode (when it implies one) and returns the effective mode. */
export function syncPortalMode(path: string, query: LocationQuery = {}): TvPortalMode {
  const implied = portalModeForRoute(path, query)
  if (implied && implied !== mode.value) setPortalMode(implied)
  return mode.value
}

/** `?source=` value of the wire/route contract for a mode. */
export function sourceQuery(value: TvPortalMode): 'catalog' | 'torrents' {
  return value === 'torrents' ? 'torrents' : 'catalog'
}
