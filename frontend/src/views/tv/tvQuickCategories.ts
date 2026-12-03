/** D-pad chips under the TV hero: the same set as the site's QuickCategories.vue, routed inside /tv. */
export interface TvQuickCategory { id: string; name: string; to: string }

export const TV_QUICK_CATEGORIES: TvQuickCategory[] = [
  { id: 'new', name: 'Новинки', to: '/tv/movies' },
  { id: 'popular', name: 'Популярное', to: '/tv/movies' },
  { id: 'movies', name: 'Фильмы', to: '/tv/movies' },
  { id: 'series', name: 'Сериалы', to: '/tv/series' },
  { id: 'boevik', name: 'Боевик', to: '/tv/genres/catalog/boevik' },
  { id: 'komedija', name: 'Комедия', to: '/tv/genres/catalog/komedija' },
  { id: 'fantastika', name: 'Фантастика', to: '/tv/genres/catalog/fantastika' },
  { id: 'uzhasy', name: 'Ужасы', to: '/tv/genres/catalog/uzhasy' },
  { id: 'triller', name: 'Триллер', to: '/tv/genres/catalog/triller' },
  { id: 'genres', name: 'Все жанры', to: '/tv/genres?source=catalog' },
]

/** Torrent portal chips: every target stays inside the torrent mode (TMDB genre ids, `kinds` = what the chip lists). */
const torrentGenre = (id: string, name: string, tmdb: number, kinds: string) => ({ id, name, to: `/tv/genres/torrents/${tmdb}?name=${encodeURIComponent(name)}&kinds=${kinds}` })

export const TV_TORRENT_QUICK_CATEGORIES: TvQuickCategory[] = [
  { id: 'popular', name: 'Популярное', to: '/tv/torrents' },
  { id: 'new', name: 'Новинки', to: '/tv/torrents/movies' },
  { id: 'movies', name: 'Фильмы', to: '/tv/torrents/movies' },
  { id: 'series', name: 'Сериалы', to: '/tv/torrents/series' },
  torrentGenre('boevik', 'Боевик', 28, 'movie'),
  torrentGenre('komedija', 'Комедия', 35, 'movie,tv'),
  torrentGenre('fantastika', 'Фантастика', 878, 'movie'),
  torrentGenre('uzhasy', 'Ужасы', 27, 'movie'),
  torrentGenre('triller', 'Триллер', 53, 'movie'),
  { id: 'genres', name: 'Все жанры', to: '/tv/genres?source=torrents' },
]
