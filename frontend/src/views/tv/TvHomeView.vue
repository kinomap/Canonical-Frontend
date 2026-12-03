<script setup lang="ts">
/**
 * KINOSOTA TV home (/tv): spotlight hero + horizontal shelves + collapsible left menu,
 * driven by the remote (useTvNavigation). Lazy route chunk: desktop / mobile visitors never load it.
 * Only existing /api/v1 endpoints are used.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { apiClient } from '@/api/client'
import type { MovieSummary } from '@/types/movie'
import { mergeHomeGenreCollections } from '@/utils/homeGenres'
import { resolveTvKey, useTvNavigation, type TvRow, type TvSelectTarget } from '@/composables/useTvNavigation'
import TvSideMenu from './TvSideMenu.vue'
import TvSpotlightHero, { type TvHeroModel } from './TvSpotlightHero.vue'
import TvShelf from './TvShelf.vue'
import TvQuickCategories from './TvQuickCategories.vue'
import { TV_QUICK_CATEGORIES } from './tvQuickCategories'
import TvExitModal from './TvExitModal.vue'
import { TV_MENU_ITEMS } from './tvMenu'
import { useTvMenu } from './useTvMenu'
import { exitToLauncher } from './tvLauncher'
import { movieCard, type TvCard } from './tvCards'
import { setPortalMode } from './tvPortalMode'
import { genreItemCard } from './tvShowcases'
import { ensureLibraryMembership, isYellowKey, toggleCardFlagWithNotice } from './tvLibraryFlags'
import { tvDetailsLocation } from './tvPlayback'
import { posterUrl } from '@/utils/poster'

interface TvShelfModel { id: string; title: string; cards: TvCard[] }

const SHELF_LIMIT = 20

const router = useRouter()
const root = ref<HTMLElement | null>(null)
// Главная is the Telegram mode: the hero is a title of the Telegram catalogue and opens its TG card.
setPortalMode('tg')
const hero = ref<TvHeroModel | null>(null)
const heroCard = ref<TvCard | null>(null)
const heroLoading = ref(true)
const HERO_LABEL = 'ПОПУЛЯРНОЕ В КАТАЛОГЕ TELEGRAM'

// Same order as the site's MainCatalogView: «Новинки» first, then the merged genre shelves (by_genre).
const shelves = ref<TvShelfModel[]>([{ id: 'newest', title: 'Новинки', cards: [] }])
const shelvesLoading = ref(true)
const visibleShelves = computed(() => shelves.value.filter(shelf => shelf.cards.length > 0))

const rows = computed<TvRow[]>(() => [
  { id: 'hero', size: hero.value ? 1 : 0 },
  { id: 'quick', size: TV_QUICK_CATEGORIES.length },
  ...shelves.value.map(shelf => ({ id: shelf.id, size: shelf.cards.length })),
])

const notice = ref('')
let noticeTimer: ReturnType<typeof setTimeout> | undefined
function showNotice(text: string) {
  notice.value = text
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.value = '' }, 3500)
}

function openContent(rowId: string, index: number) {
  if (rowId === 'quick') {
    const category = TV_QUICK_CATEGORIES[index]
    if (category) void router.push(category.to)
    return
  }
  if (rowId === 'hero') {
    if (heroCard.value) void router.push(tvDetailsLocation(heroCard.value.play))
    return
  }
  const card = shelves.value.find(shelf => shelf.id === rowId)?.cards[index]
  if (card) void router.push(tvDetailsLocation(card.play))
}

const menu = useTvMenu(showNotice)

function openMenuItem(index: number) {
  const item = TV_MENU_ITEMS[index]
  if (!item) return
  if (item.id === 'home') { nav.focusRow(hero.value ? 'hero' : (nav.currentRow.value?.id ?? 'hero')); return }
  menu.open(index)
}

function onSelect(target: TvSelectTarget) {
  if (target.area === 'menu') openMenuItem(target.index)
  else openContent(target.rowId, target.index)
}

// ── Exit dialog: Back on the top level (banner) asks before leaving to the launcher ──
const exitOpen = ref(false)
const exitFocus = ref<'exit' | 'stay'>('stay')

function openExit() {
  exitFocus.value = 'stay'
  exitOpen.value = true
}

function stay() {
  exitOpen.value = false
  void nav.syncDom()
}

function leave() {
  exitOpen.value = false
  exitToLauncher()
}

/** Back on a shelf returns to the banner; on the banner it opens the exit dialog. */
function onBack(): boolean {
  if (nav.currentRow.value && nav.currentRow.value.id !== 'hero' && hero.value) {
    nav.focusRow('hero')
    return true
  }
  openExit()
  return true
}

const nav = useTvNavigation({ rows, menuSize: TV_MENU_ITEMS.length, memoryKey: 'home', onSelect, onBack, root, listen: false })

function focusedCard(): TvCard | undefined {
  const row = nav.currentRow.value
  if (nav.area.value !== 'content' || !row) return undefined
  const index = focusedIndexOf(row.id)
  return shelves.value.find(shelf => shelf.id === row.id)?.cards[index]
}

function flagCard(card: TvCard | undefined) {
  void toggleCardFlagWithNotice(card, showNotice, router)
}

function onKeydown(event: KeyboardEvent) {
  if (!exitOpen.value && isYellowKey(event)) {
    const card = focusedCard()
    if (card) { event.preventDefault(); flagCard(card) }
    return
  }
  if (!exitOpen.value) { nav.onKeydown(event); return }
  const action = resolveTvKey(event)
  if (!action) return
  event.preventDefault()
  if (action === 'left') exitFocus.value = 'exit'
  else if (action === 'right') exitFocus.value = 'stay'
  else if (action === 'select') { if (exitFocus.value === 'exit') leave(); else stay() }
  else if (action === 'back') stay()
}

const menuFocusedIndex = computed(() => (nav.area.value === 'menu' ? nav.menuIndex.value : -1))
const activeMenuIndex = menu.activeIndex

function focusedIndexOf(rowId: string): number {
  const row = nav.currentRow.value
  if (nav.area.value !== 'content' || !row || row.id !== rowId) return -1
  const key = nav.focusKey.value ?? ''
  return Number(key.slice(key.lastIndexOf(':') + 1))
}

function onMenuClick(index: number) {
  nav.closeMenu()
  openMenuItem(index)
}

/** Hero = a Telegram-catalogue title (never a torrent); the wide picture comes from its detail record. */
async function pickHero(item: MovieSummary | null) {
  if (!item) { heroLoading.value = false; return }
  const card = genreItemCard(item)
  heroCard.value = card
  let detail: { backdrop?: string | null; backdrop_url?: string | null; overview?: string } = {}
  try {
    detail = (card.play.kind === 'series' ? await apiClient.getSeriesDetail(item.id) : await apiClient.getMovie(item.id)) as typeof detail
  } catch { /* hero still shows with the poster-less gradient */ }
  hero.value = {
    id: item.id,
    title: item.title,
    year: item.year,
    rating: item.rating,
    overview: detail.overview,
    backdrop: posterUrl(detail.backdrop ?? (detail as { backdrop_url?: string | null }).backdrop_url ?? null) ?? null,
    genres: item.genres ?? [],
  }
  heroLoading.value = false
}

async function loadShelves() {
  try {
    const home = await apiClient.getHomeCollections()
    const genreShelves = mergeHomeGenreCollections(home.by_genre ?? [])
      .filter(row => row.movies.length > 0)
      .map(row => ({ id: `genre-${row.genre.slug || row.genre.id}`, title: row.genre.name, cards: row.movies.slice(0, SHELF_LIMIT).map(genreItemCard) }))
    shelves.value = [
      { id: 'newest', title: 'Новинки', cards: (home.newest ?? []).slice(0, SHELF_LIMIT).map(movieCard) },
      ...genreShelves,
    ]
    void pickHero(home.hero ?? home.popular?.[0] ?? home.newest?.[0] ?? null)
  } catch {
    // keep the empty «Новинки» shelf: the screen shows the «unavailable» notice
    heroLoading.value = false
  }
  shelvesLoading.value = false
  void ensureLibraryMembership(shelves.value.flatMap(shelf => shelf.cards))
}

onMounted(() => {
  document.documentElement.classList.add('tv-mode')
  window.addEventListener('keydown', onKeydown)
  void loadShelves()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.documentElement.classList.remove('tv-mode')
  clearTimeout(noticeTimer)
})
</script>

<template>
  <div ref="root" class="tv-layer" data-testid="tv-home">
    <TvSideMenu
      :open="nav.menuOpen.value"
      :focused-index="menuFocusedIndex"
      :active-index="activeMenuIndex"
      @select="onMenuClick"
    />

    <div class="tv-content">
      <TvSpotlightHero
        :hero="hero"
        :loading="heroLoading"
        :label="HERO_LABEL"
        :focused="nav.isFocused('hero', 0)"
        @watch="openContent('hero', 0)"
      />

      <TvQuickCategories :focused-index="focusedIndexOf('quick')" @select="index => openContent('quick', index)" />

      <TvShelf
        v-for="shelf in visibleShelves"
        :id="shelf.id"
        :key="shelf.id"
        :title="shelf.title"
        :cards="shelf.cards"
        :focused-index="focusedIndexOf(shelf.id)"
        @select="index => openContent(shelf.id, index)"
        @flag="index => flagCard(shelf.cards[index])"
      />

      <p v-if="shelvesLoading" class="tv-status">Загружаем подборки…</p>
      <p v-else-if="!visibleShelves.length" class="tv-status" data-testid="tv-empty">Подборки сейчас недоступны. Попробуйте чуть позже.</p>
    </div>

    <p v-if="notice" class="tv-notice" role="status" aria-live="polite" data-testid="tv-notice">{{ notice }}</p>

    <TvExitModal :open="exitOpen" :focused="exitFocus" @exit="leave" @stay="stay" />
  </div>
</template>

<style scoped>
.tv-layer {
  position: fixed;
  inset: 0;
  z-index: 200;
  overflow-x: hidden;
  overflow-y: auto;
  background: #07080b;
  color: #f5f5f7;
  scrollbar-width: none;
}

.tv-layer::-webkit-scrollbar {
  display: none;
}

.tv-content {
  margin-left: var(--tv-rail, 96px);
  padding-bottom: 8vh;
}

.tv-status {
  padding: 3vh var(--tv-gutter, 4vw);
  color: #9ca3af;
  font-size: clamp(18px, 1.3vw, 32px);
}

.tv-notice {
  position: fixed;
  z-index: 30;
  left: 50%;
  bottom: 6vh;
  transform: translateX(-50%);
  margin: 0;
  padding: 18px 28px;
  border: 2px solid #00d2ff;
  border-radius: 14px;
  background: rgba(13, 14, 18, 0.96);
  font-size: clamp(18px, 1.2vw, 30px);
  font-weight: 700;
}
</style>

<style>
/* Remote focus of the TV layer: shared by the hero button, menu items and shelf cards. */
.tv-layer :focus {
  outline: none;
}

.tv-layer .tv-focused {
  position: relative;
  z-index: 2;
  transform: scale(1.05);
  border-color: #00d2ff !important;
  box-shadow: 0 0 0 3px #00d2ff, 0 0 28px rgba(0, 210, 255, 0.55), 0 18px 40px rgba(0, 0, 0, 0.7);
}

html.tv-mode,
html.tv-mode body {
  overflow: hidden;
  background: #07080b;
}
</style>
