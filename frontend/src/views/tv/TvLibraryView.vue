<script setup lang="ts">
/**
 * TV Kinoteka (/tv/library): parity with the site's LibraryView and Orsay's #lite-library.
 * Filters «Все / Фильмы / Сериалы» with real counts, sort «Сначала новые / По рейтингу / По названию»
 * (both applied by the server), a poster grid, a guest screen and an empty screen. The list is reloaded
 * every time the screen opens, so a bookmark removed on the title card disappears on return.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ApiError } from '@/api/client'
import { libraryApi, type LibraryCounts, type LibrarySort } from '@/api/library'
import type { MovieSummary, SeriesSummary } from '@/types/movie'
import { useAuthStore } from '@/stores/auth'
import { useTvNavigation, type TvRow, type TvSelectTarget } from '@/composables/useTvNavigation'
import TvSideMenu from './TvSideMenu.vue'
import { TV_MENU_ITEMS } from './tvMenu'
import { useTvMenu } from './useTvMenu'
import { movieCard, seriesCard, torrentCard, type TvCard } from './tvCards'
import { portalMode, sourceQuery, syncPortalMode } from './tvPortalMode'
import { tvDetailsLocation } from './tvPlayback'
import { cardLibraryKey, isCardSaved, isYellowKey, setLibraryKeySaved, toggleCardFlagWithNotice } from './tvLibraryFlags'

const GRID_COLUMNS = 6
type LibKind = 'movie' | 'tv' | 'series'
/** Series are `series` in the Telegram Kinoteka (source=catalog) and `tv` in the torrent one (ТMDB). */
const seriesKind = (): LibKind => (portalMode.value === 'torrents' ? 'tv' : 'series')
const kindTabs = (): { kind?: LibKind; label: string }[] => [{ label: 'Все' }, { kind: 'movie', label: 'Фильмы' }, { kind: seriesKind(), label: 'Сериалы' }]
const SORTS: { value: LibrarySort; label: string }[] = [
  { value: 'added', label: 'Сначала новые' },
  { value: 'rating', label: 'По рейтингу' },
  { value: 'title', label: 'По названию' },
]

const route = useRoute()
const router = useRouter()
// The Kinoteka of the ACTIVE mode only: «Главная» = Telegram (source=catalog), «Торренты» = torrents (source=torrent).
syncPortalMode(route.path, route.query)
const KINDS = computed(() => kindTabs())
const librarySource = () => (portalMode.value === 'torrents' ? 'torrent' as const : 'catalog' as const)
const auth = useAuthStore()
const root = ref<HTMLElement | null>(null)

function initialKind(): LibKind | undefined {
  const raw = route.query.kind
  if (raw === 'movie') return 'movie'
  if (raw === 'tv' || raw === 'series') return seriesKind()
  return undefined
}
function initialSort(): LibrarySort {
  return SORTS.find(item => item.value === route.query.sort)?.value ?? 'added'
}

const kind = ref<LibKind | undefined>(initialKind())
const sort = ref<LibrarySort>(initialSort())
const cards = ref<TvCard[]>([])
const counts = ref<LibraryCounts | null>(null)
const status = ref<'loading' | 'ready' | 'guest' | 'error'>('loading')

function countOf(value?: LibKind): number | null {
  if (!counts.value) return null
  const series = counts.value.series ?? counts.value.tv ?? 0
  if (!value) return counts.value.movie + series
  return value === 'movie' ? counts.value.movie : series
}

const gridRows = computed(() => {
  const result: TvCard[][] = []
  for (let i = 0; i < cards.value.length; i += GRID_COLUMNS) result.push(cards.value.slice(i, i + GRID_COLUMNS))
  return result
})

const emptyTitle = computed(() => (kind.value === 'movie' ? 'Фильмов в Кинотеке пока нет' : kind.value ? 'Сериалов в Кинотеке пока нет' : 'Здесь будет ваша Кинотека'))
const hasAction = computed(() => status.value === 'guest' || status.value === 'error' || (status.value === 'ready' && !cards.value.length))

const rows = computed<TvRow[]>(() => [
  { id: 'kinds', size: KINDS.value.length },
  { id: 'sorts', size: SORTS.length },
  ...(hasAction.value ? [{ id: 'action', size: 1 }] : []),
  ...gridRows.value.map((row, index) => ({ id: `g${index}`, size: row.length })),
])

const notice = ref('')
let noticeTimer: ReturnType<typeof setTimeout> | undefined
function showNotice(text: string) {
  notice.value = text
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.value = '' }, 3500)
}
const menu = useTvMenu(showNotice)

let generation = 0
async function load() {
  const version = ++generation
  if (!auth.isAuthenticated.value) { status.value = 'guest'; cards.value = []; counts.value = null; return }
  status.value = 'loading'
  try {
    const source = librarySource()
    const page = await libraryApi.list(1, kind.value, sort.value, source)
    if (version !== generation) return
    cards.value = source === 'catalog'
      ? (page.items ?? []).map(item => ((item as unknown as { type?: string }).type === 'series'
        ? seriesCard(item as unknown as SeriesSummary)
        : movieCard(item as unknown as MovieSummary)))
      : (page.items ?? []).map(torrentCard)
    for (const card of cards.value) { const key = cardLibraryKey(card); if (key) setLibraryKeySaved(key, true) }
    counts.value = page.counts ?? null
    status.value = 'ready'
  } catch (error) {
    if (version !== generation) return
    cards.value = []
    status.value = error instanceof ApiError && error.status === 401 ? 'guest' : 'error'
  }
}

function syncQuery() {
  const query: Record<string, string> = {}
  if (kind.value) query.kind = kind.value
  if (sort.value !== 'added') query.sort = sort.value
  query.source = sourceQuery(portalMode.value)
  void router.replace({ path: '/tv/library', query })
}

function setKind(value?: LibKind) {
  if (value === kind.value) return
  kind.value = value
  syncQuery()
  void load()
}

function setSort(value: LibrarySort) {
  if (value === sort.value) return
  sort.value = value
  syncQuery()
  void load()
}

function onAction() {
  if (status.value === 'guest') void router.push('/tv/auth')
  else if (status.value === 'error') void load()
  else void router.push(portalMode.value === 'torrents' ? '/tv/torrents/movies' : '/tv/movies')
}

function onSelect(target: TvSelectTarget) {
  if (target.area === 'menu') { menu.open(target.index); return }
  if (target.rowId === 'kinds') { setKind(KINDS.value[target.index]?.kind); return }
  if (target.rowId === 'sorts') { const item = SORTS[target.index]; if (item) setSort(item.value); return }
  if (target.rowId === 'action') { onAction(); return }
  openGrid(target.rowId, target.index)
}

function openGrid(rowId: string, index: number) {
  const card = gridRows.value[Number(rowId.slice(1))]?.[index]
  if (card) void router.push(tvDetailsLocation(card.play))
}

/** Un-flag (or re-flag) a poster; removing drops the card from the grid and refreshes the counts. */
async function flagCard(card: TvCard | undefined) {
  if (!card) return
  const wasSaved = isCardSaved(card)
  await toggleCardFlagWithNotice(card, showNotice, router)
  if (wasSaved && !isCardSaved(card)) {
    cards.value = cards.value.filter(item => item.key !== card.key)
    if (counts.value && card.libraryKind) counts.value = { ...counts.value, [card.libraryKind]: Math.max(0, (counts.value[card.libraryKind as keyof LibraryCounts] ?? 0) - 1) }
  }
}

function onYellowKey(event: KeyboardEvent) {
  if (!isYellowKey(event) || nav.area.value !== 'content' || !nav.currentRow.value) return
  const rowId = nav.currentRow.value.id
  if (!/^g\d+$/.test(rowId)) return
  const key = nav.focusKey.value ?? ''
  const card = gridRows.value[Number(rowId.slice(1))]?.[Number(key.slice(key.lastIndexOf(':') + 1))]
  if (card) { event.preventDefault(); void flagCard(card) }
}

function onBack(): boolean {
  const back = (router.options.history.state as { back?: unknown } | undefined)?.back
  if (typeof back === 'string' && back.startsWith('/tv') && !back.startsWith('/tv/player')) router.back()
  else void router.replace('/tv')
  return true
}

const nav = useTvNavigation({ rows, menuSize: TV_MENU_ITEMS.length, memoryKey: 'library', onSelect, onBack, root })
const menuFocusedIndex = computed(() => (nav.area.value === 'menu' ? nav.menuIndex.value : -1))

function onMenuClick(index: number) {
  nav.closeMenu()
  menu.open(index)
}

onMounted(() => {
  document.documentElement.classList.add('tv-mode')
  void load()
  window.addEventListener('keydown', onYellowKey)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onYellowKey)
  generation++
  clearTimeout(noticeTimer)
  document.documentElement.classList.remove('tv-mode')
})
</script>

<template>
  <div ref="root" class="tv-layer" data-testid="tv-library">
    <TvSideMenu :open="nav.menuOpen.value" :focused-index="menuFocusedIndex" :active-index="menu.activeIndex.value" @select="onMenuClick" />

    <div class="tv-content">
      <h1 class="tv-lib-title" data-testid="tv-lib-heading">Кинотека · {{ portalMode === 'torrents' ? 'Торренты' : 'Telegram' }}</h1>

      <div class="tv-lib-bar" role="group" aria-label="Тип записей">
        <button
          v-for="(tab, index) in KINDS"
          :key="tab.label"
          type="button"
          class="tv-lib-chip"
          :class="{ 'is-on': tab.kind === kind, 'tv-focused': nav.isFocused('kinds', index) }"
          :data-tv-key="`kinds:${index}`"
          data-testid="tv-lib-kind"
          :aria-pressed="tab.kind === kind"
          @click="setKind(tab.kind)"
        >{{ tab.label }}<em v-if="countOf(tab.kind) !== null">{{ countOf(tab.kind) }}</em></button>
      </div>

      <div class="tv-lib-bar" role="group" aria-label="Сортировка">
        <button
          v-for="(item, index) in SORTS"
          :key="item.value"
          type="button"
          class="tv-lib-chip"
          :class="{ 'is-on': item.value === sort, 'tv-focused': nav.isFocused('sorts', index) }"
          :data-tv-key="`sorts:${index}`"
          data-testid="tv-lib-sort"
          :aria-pressed="item.value === sort"
          @click="setSort(item.value)"
        >{{ item.label }}</button>
      </div>

      <p v-if="status === 'loading'" class="tv-status" data-testid="tv-lib-loading">Загружаем Кинотеку…</p>

      <section v-else-if="hasAction" class="tv-lib-empty" :data-testid="`tv-lib-${status === 'ready' ? 'empty' : status}`">
        <h2 v-if="status === 'guest'">Войдите, чтобы открыть Кинотеку</h2>
        <h2 v-else-if="status === 'error'">Не удалось загрузить Кинотеку</h2>
        <h2 v-else>{{ emptyTitle }}</h2>
        <p v-if="status === 'ready'">Нажмите на флажок у фильма или сериала, чтобы сохранить его.</p>
        <button
          type="button"
          class="tv-lib-chip is-on"
          :class="{ 'tv-focused': nav.isFocused('action', 0) }"
          data-tv-key="action:0"
          data-testid="tv-lib-action"
          @click="onAction"
        >{{ status === 'guest' ? 'Войти' : status === 'error' ? 'Повторить' : 'Выбрать фильм' }}</button>
      </section>

      <div v-if="status === 'ready' && cards.length" class="tv-lib-grid" role="list">
        <div v-for="(row, rowIndex) in gridRows" :key="rowIndex" class="tv-lib-row">
          <button
            v-for="(card, index) in row"
            :key="card.key"
            type="button"
            role="listitem"
            class="tv-lib-card"
            :class="{ 'tv-focused': nav.isFocused(`g${rowIndex}`, index) }"
            :data-tv-key="`g${rowIndex}:${index}`"
            :aria-label="card.title"
            @click="openGrid(`g${rowIndex}`, index)"
          >
            <span class="tv-lib-poster">
              <img v-if="card.poster" :src="card.poster" alt="" loading="lazy" />
              <span v-else class="tv-lib-fallback">{{ card.title }}</span>
              <span
                v-if="cardLibraryKey(card)"
                class="tv-card-flag"
                :class="{ 'is-on': isCardSaved(card) }"
                role="button"
                data-testid="tv-card-flag"
                :aria-pressed="isCardSaved(card)"
                :aria-label="isCardSaved(card) ? 'Убрать из Кинотеки' : 'В Кинотеку'"
                @click.stop="flagCard(card)"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z" /></svg>
              </span>
            </span>
            <span class="tv-lib-name">{{ card.title }}</span>
            <span class="tv-lib-meta">
              <span v-if="card.year">{{ card.year }}</span>
              <span v-if="card.rating"><span class="tv-lib-star" aria-hidden="true">★</span> {{ card.rating.toFixed(1) }}</span>
            </span>
          </button>
        </div>
      </div>
    </div>

    <p v-if="notice" class="tv-notice" role="status" aria-live="polite" data-testid="tv-notice">{{ notice }}</p>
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

.tv-layer::-webkit-scrollbar { display: none; }

.tv-content { margin-left: var(--tv-rail, 96px); padding: 4vh var(--tv-gutter, 4vw) 8vh; }

.tv-lib-title { margin: 0 0 2vh; font-size: clamp(30px, 2.4vw, 64px); font-weight: 800; }

.tv-lib-bar { display: flex; gap: 1vw; margin-bottom: 2vh; }

.tv-lib-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.6em;
  padding: 1vh 1.6vw;
  border: 3px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.07);
  color: #f5f5f7;
  font: inherit;
  font-size: clamp(16px, 1.15vw, 28px);
  font-weight: 700;
  cursor: pointer;
}

.tv-lib-chip.is-on { background: #ffc21a; border-color: #ffc21a; color: #1a1405; }
.tv-lib-chip em { font-style: normal; font-size: 0.85em; opacity: 0.8; }

.tv-status { padding: 3vh 0; color: #9ca3af; font-size: clamp(18px, 1.3vw, 32px); }

.tv-lib-empty { padding: 4vh 0; }
.tv-lib-empty h2 { margin: 0 0 1vh; font-size: clamp(24px, 1.8vw, 48px); }
.tv-lib-empty p { margin: 0 0 2vh; color: #9ca3af; font-size: clamp(16px, 1.15vw, 28px); }

.tv-lib-grid { display: flex; flex-direction: column; gap: 3vh; padding-top: 1vh; }
.tv-lib-row { display: grid; grid-template-columns: repeat(var(--tv-cols, 6), minmax(0, 1fr)); gap: var(--tv-gap, 1.4vw); }

.tv-lib-card {
  display: flex;
  flex-direction: column;
  gap: 0.6vh;
  padding: 0;
  border: 3px solid transparent;
  border-radius: 14px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
}

.tv-lib-poster { position: relative; display: block; aspect-ratio: 2 / 3; overflow: hidden; border-radius: 11px; background: #16181e; }
.tv-lib-poster img { width: 100%; height: 100%; object-fit: cover; }
.tv-lib-fallback { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 12px; color: #9ca3af; font-weight: 700; text-align: center; }
.tv-lib-name { padding: 0 6px; font-size: clamp(15px, 0.95vw, 26px); font-weight: 700; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tv-lib-meta { display: flex; gap: 0.8em; padding: 0 6px 6px; color: #9ca3af; font-size: clamp(13px, 0.85vw, 22px); }
.tv-card-flag { position: absolute; top: 6px; right: 6px; display: flex; align-items: center; justify-content: center; width: clamp(26px, 2vw, 48px); height: clamp(26px, 2vw, 48px); border-radius: 8px; background: rgba(7, 8, 11, 0.62); }
.tv-card-flag svg { width: 62%; height: 62%; fill: none; stroke: #d1d5db; stroke-width: 2; }
.tv-card-flag.is-on svg { fill: #ffc21a; stroke: #f4d45e; }
.tv-lib-star { color: #f4d45e; }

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
