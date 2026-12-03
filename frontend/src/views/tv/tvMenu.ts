/**
 * Left menu of the KINOSOTA TV layer (Leanback sidebar): one flat list for the D-pad engine
 * (`menu:<index>`), rendered in sections. The TV portal has two isolated modes (tvPortalMode.ts):
 * `Главная` = Telegram catalogue, `Торренты` = torrents. Поиск, Фильмы, Сериалы, Жанры and Кинотека always work
 * inside the active mode (`tvMenuTarget`), they never throw the user into the other one.
 */
import type { LocationQuery } from 'vue-router'
import type { TvIconName } from './tvIcons'
import { sourceQuery, type TvPortalMode } from './tvPortalMode'

export type TvMenuSection = 'top' | 'portals' | 'browse' | 'mine' | 'system'
export type TvMenuId = 'search' | 'home' | 'torrents' | 'movies' | 'series' | 'genres' | 'library' | 'profile' | 'exit'

/** `icon` is a vector icon of the TV set (tvIcons.ts), never an emoji. */
export interface TvMenuItem { id: TvMenuId; section: TvMenuSection; icon: TvIconName; label: string; to?: string }

export const TV_MENU_SECTIONS: { id: TvMenuSection; title: string }[] = [
  { id: 'top', title: '' },
  { id: 'portals', title: 'Разделы' },
  { id: 'browse', title: '' },   // title = the active mode, see tvMenuModeTitle()
  { id: 'mine', title: 'Моё и профиль' },
  { id: 'system', title: 'Система' },
]

export const TV_MENU_ITEMS: TvMenuItem[] = [
  { id: 'search', section: 'top', icon: 'search', label: 'Поиск' },
  { id: 'home', section: 'portals', icon: 'home', label: 'Главная', to: '/tv' },
  { id: 'torrents', section: 'portals', icon: 'torrents', label: 'Торренты', to: '/tv/torrents' },
  { id: 'movies', section: 'browse', icon: 'movies', label: 'Фильмы' },
  { id: 'series', section: 'browse', icon: 'series', label: 'Сериалы' },
  { id: 'genres', section: 'browse', icon: 'genres', label: 'Жанры' },
  { id: 'library', section: 'mine', icon: 'library', label: 'Кинотека' },
  { id: 'profile', section: 'mine', icon: 'profile', label: 'Профиль', to: '/tv/auth' },
  { id: 'exit', section: 'system', icon: 'exit', label: 'Выход в Launcher' },
]

export function tvMenuIndex(id: TvMenuId): number {
  return TV_MENU_ITEMS.findIndex(item => item.id === id)
}

/** Heading of the mode-dependent section and the badge of the active mode. */
export function tvMenuModeTitle(mode: TvPortalMode): string {
  return mode === 'torrents' ? 'Торренты' : 'Telegram каталог'
}

/** Where an entry leads in the given mode (null for the exit entry). */
export function tvMenuTarget(id: TvMenuId, mode: TvPortalMode): string | null {
  const source = sourceQuery(mode)
  switch (id) {
    case 'home': return '/tv'
    case 'torrents': return '/tv/torrents'
    case 'movies': return mode === 'torrents' ? '/tv/torrents/movies' : '/tv/movies'
    case 'series': return mode === 'torrents' ? '/tv/torrents/series' : '/tv/series'
    case 'genres': return `/tv/genres?source=${source}`
    case 'library': return `/tv/library?source=${source}`
    case 'search': return `/tv/search?source=${source}`
    case 'profile': return '/tv/auth'
    default: return null
  }
}

/** Menu entry highlighted as «active» for a TV route (null when none, e.g. a title page). */
export function tvMenuIdForRoute(path: string, _query: LocationQuery = {}): TvMenuId | null {
  const p = path.replace(/\/+$/, '') || '/'
  if (p === '/tv') return 'home'
  if (p === '/tv/torrents') return 'torrents'
  if (p === '/tv/movies' || p === '/tv/torrents/movies') return 'movies'
  if (p === '/tv/series' || p === '/tv/torrents/series') return 'series'
  if (p === '/tv/library') return 'library'
  if (p === '/tv/search') return 'search'
  if (p === '/tv/auth') return 'profile'
  if (p.startsWith('/tv/genres')) return 'genres'
  return null
}
