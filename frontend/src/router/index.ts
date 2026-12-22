import { safeRedirect } from '@/lib/safeRedirect'
import { catalogViews } from './catalogViews'
import { createRouter, createWebHistory } from 'vue-router'
import MainCatalogView from '@/views/MainCatalogView.vue'
const HomeView = () => import('@/views/HomeView.vue')
const CatalogView = catalogViews['/movies']
const GenresView = catalogViews['/genres']
const MovieDetailsView = () => import('@/views/MovieDetailsView.vue')
const LoginView = () => import('@/views/LoginView.vue')
const RegisterView = () => import('@/views/RegisterView.vue')
const ProfileView = () => import('@/views/ProfileView.vue')
const NotFoundView = () => import('@/views/NotFoundView.vue')
import { createCatalogScrollBehavior } from './catalogNavigation'
import { handleChunkLoadError } from './chunkReload'
import { updateRouteSeo } from '@/utils/routeSeo'
import { buildIsStale, checkBuild } from '@/lib/buildFreshness'
import { mobileStageEnabled } from '@/lib/mobileStageLog'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  scrollBehavior: createCatalogScrollBehavior(),
  routes: [
    {path:'/torrents', name:'torrent-catalog', component:()=>import('@/views/TorrentCatalogView.vue')},
    {path:'/torrents/library',name:'torrent-library',component:()=>import('@/views/LibraryView.vue'),meta:{requiresAuth:true}},
    // 0.5.8 (Block 7): the KINOSOTA (Telegram catalogue) Kinoteka of the 🔖 button on TG film / series pages.
    {path:'/library',name:'library',component:()=>import('@/views/LibraryView.vue'),meta:{requiresAuth:true}},
    {path:'/torrents/:kind/:id', name:'torrent-detail', component:()=>import('@/views/TorrentCatalogView.vue')},
    {
      path: '/',
      name: 'home',
      component: MainCatalogView,
    },
    {
      path: '/discover',
      name: 'discover',
      component: HomeView,
    },
    {
      path: '/movies',
      name: 'catalog',
      component: CatalogView,
    },
    {
      path: '/series',
      name: 'series-catalog',
      component: catalogViews['/series'],
    },
    {
      path: '/series/:id/:slug?',
      name: 'series-details',
      component: () => import('@/views/SeriesDetailsView.vue'),
    },
    {
      path: '/genres',
      name: 'genres',
      component: GenresView
    },
    {
      path: '/movies/:id/:slug?',
      name: 'movie-details',
      component: MovieDetailsView
    },
    {
      path: '/login',
      name: 'login',
      component: LoginView
    },
    {
      path: '/register',
      name: 'register',
      component: RegisterView
    },
    { path: '/player', name: 'desktop-player', component: () => import('@/views/DesktopPlayerView.vue') },
    // The legacy /tv/lite portal is gone from the public edge: old bookmarks land on /tv
    // (TVs that cannot run /tv get the KINOSOTA Player TV-bridge notice from index.html).
    { path: '/tv/lite', redirect: '/tv' },
    { path: '/tv/lite/:pathMatch(.*)*', redirect: '/tv' },
    // KINOSOTA TV layer (Media Station X / Smart TV browsers): own lazy chunk, no site header/footer.
    { path: '/tv', name: 'tv-home', component: () => import('@/views/tv/TvHomeView.vue'), meta: { tvLayer: true } },
    // TV sign-in by QR code / short code (device flow): no typing with the remote.
    { path: '/tv/auth', name: 'tv-auth', component: () => import('@/views/tv/TvAuthView.vue'), meta: { tvLayer: true } },
    // Full-screen remote-controlled player of the TV layer (?src=torrent|catalog&kind=…&id=…).
    { path: '/tv/player', name: 'tv-player', component: () => import('@/views/tv/TvPlayerView.vue'), meta: { tvLayer: true } },
    // TV genres grid (?source=catalog|torrents) and the title card before playback: own lazy chunks.
    { path: '/tv/genres', name: 'tv-genres', component: () => import('@/views/tv/TvGenresView.vue'), meta: { tvLayer: true } },
    { path: '/tv/details', name: 'tv-details', component: () => import('@/views/tv/TvDetailsModal.vue'), meta: { tvLayer: true } },
    // Category showcases (hero + shelves): one lazy chunk, the showcase id in meta.
    { path: '/tv/movies', name: 'tv-movies', component: () => import('@/views/tv/TvShowcaseView.vue'), meta: { tvLayer: true, showcase: 'movies' } },
    { path: '/tv/series', name: 'tv-series', component: () => import('@/views/tv/TvShowcaseView.vue'), meta: { tvLayer: true, showcase: 'series' } },
    { path: '/tv/torrents', name: 'tv-torrents', component: () => import('@/views/tv/TvShowcaseView.vue'), meta: { tvLayer: true, showcase: 'torrents' } },
    { path: '/tv/torrents/movies', name: 'tv-torrent-movies', component: () => import('@/views/tv/TvShowcaseView.vue'), meta: { tvLayer: true, showcase: 'torrent-movies' } },
    { path: '/tv/torrents/series', name: 'tv-torrent-series', component: () => import('@/views/tv/TvShowcaseView.vue'), meta: { tvLayer: true, showcase: 'torrent-series' } },
    { path: '/tv/genres/:source(catalog|torrents)/:slug', name: 'tv-genre', component: () => import('@/views/tv/TvShowcaseView.vue'), meta: { tvLayer: true, showcase: 'genre' } },
    { path: '/tv/search', name: 'tv-search', component: () => import('@/views/tv/TvSearchView.vue'), meta: { tvLayer: true } },
    { path: '/tv/library', name: 'tv-library', component: () => import('@/views/tv/TvLibraryView.vue'), meta: { tvLayer: true } },
    // Any other /tv/* address stays inside the TV layer (TV 404 with «Вернуться на главную ТВ»), never the desktop 404.
    { path: '/tv/:pathMatch(.*)*', name: 'tv-not-found', component: () => import('@/views/tv/TvNotFoundView.vue'), meta: { tvLayer: true } },
    // KINOSOTA Player browser sign-in: one-click approval in the modal (DesktopAuthorizeModal), open to guests.
    { path: '/auth/desktop', name: 'desktop-auth', redirect: (to) => ({ path: '/', query: { player_code: String(to.query.code ?? '') } }) },
    {
      path: '/profile',
      name: 'profile',
      component: ProfileView,
      meta: { requiresAuth: true }
    },
    {
      path: '/404',
      name: 'not-found-direct',
      component: NotFoundView
    },
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: NotFoundView
    }
  ]
})

router.beforeEach((to, _from, next) => {
  const token = localStorage.getItem('tg_stream_access_token')
  if (to.meta.requiresAuth && !token) {
    // A guest opening the player pairing link signs in inside the approval modal, no detour via /login.
    if (typeof to.query.player_code === 'string') next({ path: '/', query: { player_code: to.query.player_code } })
    // 0.5.8: never /login?redirect=/login (or /register): a sign-in page is not a place to come back to.
    else next({ path: '/login', query: { redirect: safeRedirect(to.fullPath) } })
  } else {
    next()
  }
})

// A lazy route chunk from a previous deploy cannot be loaded: reload the target URL
// once instead of silently aborting the navigation (see chunkReload.ts).
let pendingNavigation: string | null = null

/** Target of the navigation currently resolving lazy route components, if any. */
export function getPendingNavigation(): string | null {
  return pendingNavigation
}

router.beforeEach((to) => {
  pendingNavigation = to.fullPath
})
router.afterEach((to) => {
  pendingNavigation = null
  void updateRouteSeo(to.fullPath)
})
router.onError((err, to) => {
  const target = to?.fullPath ?? pendingNavigation ?? window.location.pathname + window.location.search
  pendingNavigation = null
  if (!handleChunkLoadError(err, target)) {
    console.error('Router navigation error:', err)
  }
})

// Phones only (0.5.7.9b): a tab opened before a deploy moves to the live build on its next in-site navigation (a full
// load of the target) instead of playing on with the old player bundle. Desktop and the Smart TV portal: not installed.
if (typeof window !== 'undefined' && mobileStageEnabled()) {
  router.beforeEach((to, from) => {
    if (!from.matched.length || to.fullPath === from.fullPath || !buildIsStale()) return
    window.location.assign(to.fullPath)
    return false
  })
  router.afterEach(() => { void checkBuild() })
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void checkBuild() })
}

export default router
