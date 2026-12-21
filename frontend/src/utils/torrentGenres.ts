import type { Component } from 'vue'
import {
  Swords, Compass, Sparkles, Smile, Footprints, Video,
  Theater, Users, Wand2, Landmark, Ghost, Music,
  Search, Heart, Rocket, Zap, Shield, Sun, Tv
} from 'lucide-vue-next'
import { NEW_RELEASE_YEAR } from '@/router/catalogSections'

/** TMDB genres of the torrent catalogue (ids are what /torrents?genre= takes); `slug` picks the /genres/v2 artwork. */
export interface TorrentGenreItem {
  id: number
  name: string
  slug: string
  icon: Component
}

export const TORRENT_MOVIE_GENRES: TorrentGenreItem[] = [
  { id: 28, name: 'Боевик', slug: 'boevik', icon: Swords },
  { id: 12, name: 'Приключения', slug: 'prikljuchenija', icon: Compass },
  { id: 16, name: 'Мультфильм', slug: 'multfilm', icon: Sparkles },
  { id: 35, name: 'Комедия', slug: 'komedija', icon: Smile },
  { id: 80, name: 'Криминал', slug: 'kriminal', icon: Footprints },
  { id: 99, name: 'Документальный', slug: 'dokumentalnyj', icon: Video },
  { id: 18, name: 'Драма', slug: 'drama', icon: Theater },
  { id: 10751, name: 'Семейный', slug: 'semejnyj', icon: Users },
  { id: 14, name: 'Фэнтези', slug: 'fentezi', icon: Wand2 },
  { id: 36, name: 'История', slug: 'istorija', icon: Landmark },
  { id: 27, name: 'Ужасы', slug: 'uzhasy', icon: Ghost },
  { id: 10402, name: 'Музыка', slug: 'muzyka', icon: Music },
  { id: 9648, name: 'Детектив', slug: 'detektiv', icon: Search },
  { id: 10749, name: 'Мелодрама', slug: 'melodrama', icon: Heart },
  { id: 878, name: 'Фантастика', slug: 'fantastika', icon: Rocket },
  { id: 10770, name: 'Телефильм', slug: 'televizionnyj-fil-m', icon: Tv },
  { id: 53, name: 'Триллер', slug: 'triller', icon: Zap },
  { id: 10752, name: 'Военный', slug: 'voennyj', icon: Shield },
  { id: 37, name: 'Вестерн', slug: 'vestern', icon: Sun },
]

export const TORRENT_TV_GENRES: TorrentGenreItem[] = [
  { id: 10759, name: 'Боевик и приключения', slug: 'boevik', icon: Swords },
  { id: 16, name: 'Мультфильм', slug: 'multfilm', icon: Sparkles },
  { id: 35, name: 'Комедия', slug: 'komedija', icon: Smile },
  { id: 80, name: 'Криминал', slug: 'kriminal', icon: Footprints },
  { id: 99, name: 'Документальный', slug: 'dokumentalnyj', icon: Video },
  { id: 18, name: 'Драма', slug: 'drama', icon: Theater },
  { id: 10751, name: 'Семейный', slug: 'semejnyj', icon: Users },
  { id: 10762, name: 'Детский', slug: 'semejnyj', icon: Sparkles },
  { id: 9648, name: 'Детектив', slug: 'detektiv', icon: Search },
  { id: 10763, name: 'Новости', slug: 'dokumentalnyj', icon: Video },
  { id: 10764, name: 'Реалити-шоу', slug: 'televizionnyj-fil-m', icon: Tv },
  { id: 10765, name: 'НФ и Фэнтези', slug: 'fantastika', icon: Rocket },
  { id: 10766, name: 'Мыльная опера', slug: 'melodrama', icon: Heart },
  { id: 10767, name: 'Ток-шоу', slug: 'komedija', icon: Smile },
  { id: 10768, name: 'Война и политика', slug: 'voennyj', icon: Shield },
  { id: 37, name: 'Вестерн', slug: 'vestern', icon: Sun },
]

/**
 * Genre shelves of the torrent home, after «Новинки» and «Популярное»: film genres in the same alphabetical order
 * as the Telegram home's genre rails (ru collation). «Телефильм» has no counterpart there and is left out.
 */
export const TORRENT_HOME_GENRES: TorrentGenreItem[] = TORRENT_MOVIE_GENRES
  .filter(g => g.id !== 10770)
  .slice()
  .sort((a, b) => a.name.localeCompare(b.name, 'ru'))

/** «Все жанры» of the torrent mode (quick chips and the burger menu): the genre index inside /torrents. */
export const TORRENT_GENRES_URL = '/torrents?view=genres'
export const TORRENT_NEW_RELEASES_URL = `/torrents?kind=movie&year=${NEW_RELEASE_YEAR}`

export function torrentGenreName(kind: 'movie' | 'tv', id: string | number): string {
  const list = kind === 'tv' ? TORRENT_TV_GENRES : TORRENT_MOVIE_GENRES
  return list.find(g => String(g.id) === String(id))?.name ?? ''
}
