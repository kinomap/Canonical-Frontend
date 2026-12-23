<script setup lang="ts">
/**
 * 0.5.7.14 mobile burger menu, 1:1 with implementation/mobile-ui-unification-20261221/burger-menu-ref.jpg:
 * a left panel over the dimmed page — KINOSOTA + ×, the search pill (searches the ACTIVE catalogue), «Каталоги» with
 * the yellow two-way switch KINOSOTA ↔ Торренты, one list (Главная, Фильмы, Сериалы, Жанры, ТВ) whose targets follow
 * the active catalogue, a divider, then the account block (Профиль, red Выйти).
 */
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { Film, Magnet, Home, Layers, Clapperboard, Tv, User, LogOut, LogIn, UserPlus, Bookmark, X } from 'lucide-vue-next'
import { useAuthStore } from '@/stores/auth'
import SearchBar from '@/components/SearchBar.vue'
import BrandLogo from '@/components/CinemaBrand.vue'
import { TORRENT_GENRES_URL } from '@/utils/torrentGenres'

const props = defineProps<{ torrentMode: boolean; query?: string }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'search', value: string): void; (e: 'tv'): void; (e: 'update:query', value: string): void }>()
const route = useRoute()
const auth = useAuthStore()
const search = ref<InstanceType<typeof SearchBar> | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const model = computed({ get: () => props.query ?? '', set: (value: string) => emit('update:query', value) })

type Row = { id: 'home' | 'movies' | 'series' | 'genres'; label: string; to: string; icon: unknown; active: boolean }
const q = computed(() => route.query)
const rows = computed<Row[]>(() => {
  if (props.torrentMode) {
    const path = route.path, kind = q.value.kind, view = q.value.view
    const list = path === '/torrents'
    const genres = list && (view === 'genres' || !!q.value.genre)
    return [
      { id: 'home', label: 'Главная', to: '/torrents', icon: Home, active: list && !kind && !view && !q.value.q && !q.value.genre && !q.value.year && !q.value.rating },
      { id: 'movies', label: 'Фильмы', to: '/torrents?kind=movie', icon: Film, active: (list && kind === 'movie' && !genres) || path.startsWith('/torrents/movie/') },
      { id: 'series', label: 'Сериалы', to: '/torrents?kind=tv', icon: Layers, active: (list && kind === 'tv' && !genres) || path.startsWith('/torrents/tv/') },
      { id: 'genres', label: 'Жанры', to: TORRENT_GENRES_URL, icon: Clapperboard, active: genres },
    ]
  }
  const path = route.path
  return [
    { id: 'home', label: 'Главная', to: '/', icon: Home, active: path === '/' },
    { id: 'movies', label: 'Фильмы', to: '/movies', icon: Film, active: path.startsWith('/movies') },
    { id: 'series', label: 'Сериалы', to: '/series', icon: Layers, active: path.startsWith('/series') },
    { id: 'genres', label: 'Жанры', to: '/genres', icon: Clapperboard, active: path.startsWith('/genres') },
  ]
})
const profileLabel = computed(() => {
  const name = auth.user.value?.username
  return name ? `Профиль (${name})` : 'Профиль'
})

function close() { emit('close') }
function logout() { void auth.logout(); close() }
function onKey(event: KeyboardEvent) { if (event.key === 'Escape') close() }

// The page under the panel does not scroll while the menu is open (iOS keeps the drawer still).
const saved = { html: '', body: '' }
onMounted(() => {
  saved.html = document.documentElement.style.overflow
  saved.body = document.body.style.overflow
  document.documentElement.style.overflow = 'hidden'
  document.body.style.overflow = 'hidden'
  window.addEventListener('keydown', onKey)
  void nextTick(() => closeButton.value?.focus({ preventScroll: true }))
})
onUnmounted(() => {
  document.documentElement.style.overflow = saved.html
  document.body.style.overflow = saved.body
  window.removeEventListener('keydown', onKey)
})

defineExpose({ focusSearch: () => search.value?.focus() })
</script>

<template>
  <div class="mobile-menu-drawer" data-testid="mobile-menu" :data-catalog="torrentMode ? 'torrents' : 'kinosota'">
    <div class="menu-backdrop" aria-hidden="true" @click="close"></div>
    <aside class="menu-panel" role="dialog" aria-modal="true" aria-label="Меню">
      <div class="menu-head">
        <router-link to="/" class="menu-brand" aria-label="KINOSOTA — главная" @click="close"><BrandLogo /></router-link>
        <button ref="closeButton" type="button" class="menu-close" aria-label="Закрыть меню" data-testid="menu-close" @click="close"><X :size="26" :stroke-width="2.2" aria-hidden="true" /></button>
      </div>

      <div class="mobile-search-wrapper menu-search">
        <SearchBar ref="search" v-model="model" :torrent="torrentMode" placeholder="Поиск фильмов, сериалов..." @search="value => emit('search', value)" />
      </div>

      <p class="menu-caption" id="menu-catalogs">Каталоги</p>
      <nav class="catalog-switch" aria-labelledby="menu-catalogs" data-testid="catalog-switch">
        <router-link to="/" class="switch-seg" :class="{ active: !torrentMode }" :aria-current="!torrentMode ? 'page' : undefined" data-testid="switch-kinosota" @click="close">
          <Film class="seg-icon" :size="26" :stroke-width="2" aria-hidden="true" />
          <span class="seg-text"><b>KINOSOTA</b><small>Фильмы и сериалы</small></span>
        </router-link>
        <router-link to="/torrents" class="switch-seg" :class="{ active: torrentMode }" :aria-current="torrentMode ? 'page' : undefined" data-testid="switch-torrents" @click="close">
          <Magnet class="seg-icon" :size="26" :stroke-width="2.2" aria-hidden="true" />
          <span class="seg-text"><b>Торренты</b><small>Раздачи и magnet-ссылки</small></span>
        </router-link>
      </nav>

      <nav class="mobile-nav menu-list" :aria-label="torrentMode ? 'Мобильная торрент навигация' : 'Мобильная навигация'">
        <router-link v-for="row in rows" :key="row.id" :to="row.to" class="mobile-nav-link menu-row" :class="{ active: row.active }" :aria-current="row.active ? 'page' : undefined" :data-row="row.id" @click="close">
          <component :is="row.icon" class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />{{ row.label }}
        </router-link>
        <button type="button" class="mobile-nav-link menu-row tv-nav-entry" data-testid="header-tv-mobile" aria-haspopup="dialog" @click="emit('tv')"><Tv class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />ТВ</button>
      </nav>

      <div class="mobile-auth-divider menu-divider" role="separator"></div>

      <nav class="menu-list menu-account" aria-label="Аккаунт">
        <template v-if="auth.isAuthenticated.value">
          <router-link v-if="torrentMode" to="/torrents/library" class="mobile-nav-link menu-row" :class="{ active: route.path === '/torrents/library' }" @click="close"><Bookmark class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />Кинотека</router-link>
          <router-link v-else-if="auth.isAuthenticated.value" to="/library" class="mobile-nav-link menu-row" :class="{ active: route.path === '/library' }" data-testid="menu-library" @click="close"><Bookmark class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />Кинотека</router-link>
          <router-link to="/profile" class="mobile-nav-link menu-row" :class="{ active: route.path === '/profile' }" data-testid="menu-profile" @click="close"><User class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />{{ profileLabel }}</router-link>
          <button type="button" class="mobile-logout-btn menu-row logout" data-testid="menu-logout" @click="logout"><LogOut class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />Выйти</button>
        </template>
        <template v-else>
          <router-link to="/login" class="mobile-nav-link menu-row" @click="close"><LogIn class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />Войти</router-link>
          <router-link to="/register" class="mobile-nav-link menu-row register" @click="close"><UserPlus class="row-icon" :size="22" :stroke-width="1.8" aria-hidden="true" />Регистрация</router-link>
        </template>
      </nav>
    </aside>
  </div>
</template>

<style scoped>
/* Geometry measured on burger-menu-ref.jpg at a 390 px viewport (941 px shot / 2.413). */
.mobile-menu-drawer { position: fixed; inset: 0; z-index: 1200; display: block; }
.menu-backdrop { position: absolute; inset: 0; background: rgba(4, 6, 10, .62); animation: menu-fade .2s ease-out; }
.menu-panel {
  --menu-gold: #f8c12a; --menu-text: #eef0f4; --menu-muted: #8d929c; --menu-line: #ffffff17; --menu-red: #e5544b;
  position: absolute; top: 0; bottom: 0; left: 0; width: min(344px, 88vw); box-sizing: border-box;
  display: flex; flex-direction: column; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; -webkit-overflow-scrolling: touch;
  padding: calc(env(safe-area-inset-top, 0px) + 23px) 13px calc(env(safe-area-inset-bottom, 0px) + 28px);
  background: #070a10; border-right: 1px solid #ffffff0d; box-shadow: 18px 0 48px rgba(0, 0, 0, .55);
  color: var(--menu-text); animation: menu-slide .24s cubic-bezier(.22, 1, .36, 1);
}
.menu-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; padding-left: 2px; }
.menu-brand { display: flex; align-items: center; min-width: 0; color: inherit; text-decoration: none; }
.menu-brand :deep(.cinema-brand) { font-size: 22px; gap: 8px; }
.menu-brand :deep(.cinema-brand img) { width: 46px; height: auto; }
.menu-close { display: grid; place-items: center; flex: none; width: 44px; height: 44px; margin-right: -4px; padding: 0; border: 0; border-radius: 12px; background: transparent; color: #fff; cursor: pointer; }
.menu-close:hover { background: #ffffff0f; }

.menu-search { margin: 27px 0 0; }
/* The pill is the wrapper (the global .search-input is transparent / borderless !important, min-height 46px). */
/* Global mobile rules size the header search with !important (bar 46 px, input 44 px, 82 px right pad): the menu pill is 41 px. */
.menu-search :deep(.search-bar) { max-width: none; height: 41px; min-height: 41px !important; box-sizing: border-box; border-radius: 999px; border: 1px solid #262a34; background: #11141a; }
.menu-search :deep(.search-input) { height: 39px !important; min-height: 39px !important; box-sizing: border-box; padding: 0 40px 0 44px !important; color: var(--menu-text); font-size: 16px; }
/* Suggestions stay inside the panel on a 320 px phone (global min-width is 340 px). */
.menu-search :deep(.search-dropdown) { min-width: 0; max-width: none; left: 0 !important; right: 0; }
.menu-search :deep(.search-input::placeholder) { color: var(--menu-muted); opacity: 1; }
.menu-search :deep(.search-icon) { left: 16px; color: #a3a8b1; }
.menu-search :deep(.shortcut-key) { display: none; }

.menu-caption { margin: 22px 0 14px 4px; font-size: 15px; line-height: 20px; font-weight: 500; color: var(--menu-muted); }

.catalog-switch { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 3px; border-radius: 999px; border: 1px solid #2a2e38; background: #0b0f15; }
.switch-seg { display: flex; align-items: center; gap: 10px; min-width: 0; min-height: 50px; padding: 6px 10px 6px 16px; box-sizing: border-box; border-radius: 999px; color: #fff; text-decoration: none; transition: background .2s ease, color .2s ease; }
.switch-seg .seg-icon { flex: none; }
.seg-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.seg-text b { font-size: 15px; line-height: 18px; font-weight: 800; letter-spacing: .01em; }
.seg-text small { font-size: 10px; line-height: 12px; font-weight: 500; color: #b8bcc6; overflow-wrap: anywhere; }
.switch-seg.active { background: var(--menu-gold); color: #141107; box-shadow: 0 6px 18px rgba(248, 193, 42, .2); }
.switch-seg.active .seg-text small { color: #3b3110; }
.switch-seg:not(.active):hover { background: #ffffff0b; }

.menu-list { display: flex; flex-direction: column; gap: 0; }
.mobile-nav.menu-list { margin-top: 28px; }
.menu-row { display: flex; align-items: center; gap: 18px; width: 100%; min-height: 40px; padding: 8px 14px; box-sizing: border-box; border: 0; border-radius: 10px; background: transparent; color: var(--menu-text); font: inherit; font-size: 16px; line-height: 22px; font-weight: 500; text-align: left; text-decoration: none; cursor: pointer; }
.menu-row .row-icon { flex: none; color: #e6e8ec; }
.menu-row:hover { background: #ffffff0a; }
.menu-row.active { background: #1a1c24; color: var(--menu-gold); }
.menu-row.active .row-icon { color: var(--menu-gold); }
.menu-divider { height: 1px; margin: 12px 4px 14px; background: var(--menu-line); }
.menu-row.logout, .menu-row.logout .row-icon { color: var(--menu-red); }
.menu-row.logout:hover { background: #e5544b12; }
.menu-brand:focus-visible, .menu-close:focus-visible, .switch-seg:focus-visible, .menu-row:focus-visible { outline: 2px solid var(--menu-gold); outline-offset: 2px; }

@media (max-width: 359px) {
  .menu-panel { padding-left: 10px; padding-right: 10px; }
  .switch-seg { gap: 7px; padding: 6px 8px 6px 11px; }
  .switch-seg .seg-icon { width: 22px; height: 22px; }
  .seg-text b { font-size: 14px; }
  .seg-text small { font-size: 9.5px; line-height: 11px; }
}
@keyframes menu-slide { from { transform: translateX(-100%); } to { transform: none; } }
@keyframes menu-fade { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .menu-panel, .menu-backdrop { animation: none; } }
</style>
