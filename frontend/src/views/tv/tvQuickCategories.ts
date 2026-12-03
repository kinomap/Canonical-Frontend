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
