<script setup lang="ts">
/**
 * TV search (/tv/search): an on-screen keyboard driven by the remote (RU / EN / digits / space / ⌫ / clear),
 * plus physical keys when the TV has them. The request starts from the FIRST typed character (short debounce,
 * stale answers are dropped) and always stays inside the active portal mode:
 *  - «Главная» (tg): GET /search, results open as Telegram cards;
 *  - «Торренты»: GET /torrents/catalog for movies and series in parallel, results open as torrent cards.
 * The server fixes layout / transliteration mistakes and reports it as `interpreted_as` («Ищем …»).
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { apiClient } from '@/api/client'
import { torrentsApi, type TorrentItem } from '@/api/torrents'
import type { MovieSummary } from '@/types/movie'
import { useTvNavigation, type TvRow, type TvSelectTarget } from '@/composables/useTvNavigation'
import TvSideMenu from './TvSideMenu.vue'
import { TV_MENU_ITEMS } from './tvMenu'
import { useTvMenu } from './useTvMenu'
import { torrentCard, type TvCard } from './tvCards'
import { genreItemCard } from './tvShowcases'
import { tvDetailsLocation } from './tvPlayback'
import { portalMode, sourceQuery, syncPortalMode } from './tvPortalMode'
import { SEARCH_DEBOUNCE_MS, interleave } from './tvSearch'
import { cardLibraryKey, ensureLibraryMembership, isCardSaved, isYellowKey, toggleCardFlagWithNotice } from './tvLibraryFlags'

const GRID_COLUMNS = 6
const MAX_QUERY = 120
const LAYOUTS = {
  ru: ['йцукенгшщзхъ', 'фывапролджэ', 'ячсмитьбю', '1234567890'],
  en: ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890'],
} as const
type Layout = keyof typeof LAYOUTS
const CONTROLS = [
  { id: 'layout', label: '' },
  { id: 'space', label: 'Пробел' },
  { id: 'back', label: 'Удалить' },
  { id: 'clear', label: 'Очистить' },
] as const

const route = useRoute()
const router = useRouter()
const root = ref<HTMLElement | null>(null)
syncPortalMode(route.path, route.query)

const layout = ref<Layout>('ru')
const query = ref(typeof route.query.q === 'string' ? route.query.q.slice(0, MAX_QUERY) : '')
const cards = ref<TvCard[]>([])
const interpretedAs = ref('')
const status = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')

const keyRows = computed(() => LAYOUTS[layout.value].map(row => [...row]))
const controlLabels = computed(() => CONTROLS.map(item => (item.id === 'layout' ? (layout.value === 'ru' ? 'EN' : 'РУС') : item.label)))
const gridRows = computed(() => {
  const result: TvCard[][] = []
  for (let i = 0; i < cards.value.length; i += GRID_COLUMNS) result.push(cards.value.slice(i, i + GRID_COLUMNS))
  return result
})
const heading = computed(() => (portalMode.value === 'torrents' ? 'Поиск · Торренты' : 'Поиск · Каталог Telegram'))

const rows = computed<TvRow[]>(() => [
  ...keyRows.value.map((row, index) => ({ id: `k${index}`, size: row.length })),
  { id: 'ctl', size: CONTROLS.length },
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

// ---- search ---------------------------------------------------------------------------------------------
let generation = 0
let controller: AbortController | null = null
let debounceTimer: ReturnType<typeof setTimeout> | undefined

async function runSearch(text: string, version: number, signal: AbortSignal) {
  try {
    if (portalMode.value === 'torrents') {
      const [movies, series] = await Promise.all([
        torrentsApi.list({ kind: 'movie', q: text }, signal),
        torrentsApi.list({ kind: 'tv', q: text }, signal),
      ])
      if (version !== generation) return
      const items: TorrentItem[] = interleave(movies.items ?? [], series.items ?? [])
      cards.value = items.map(torrentCard)
      interpretedAs.value = (movies as { interpreted_as?: string }).interpreted_as || (series as { interpreted_as?: string }).interpreted_as || ''
    } else {
      const page = await apiClient.searchMovies(text, 1, 24, signal)
      if (version !== generation) return
      cards.value = ((page.items ?? []) as MovieSummary[]).map(genreItemCard)
      interpretedAs.value = (page as { interpreted_as?: string }).interpreted_as || ''
    }
    status.value = 'ready'
    void ensureLibraryMembership(cards.value)
  } catch {
    if (version !== generation || signal.aborted) return
    cards.value = []
    status.value = 'error'
  }
}

function schedule(immediate = false) {
  clearTimeout(debounceTimer)
  controller?.abort()
  const version = ++generation
  const text = query.value.trim()
  if (!text) { cards.value = []; interpretedAs.value = ''; status.value = 'idle'; return }
  status.value = 'loading'
  const start = () => { controller = new AbortController(); void runSearch(text, version, controller.signal) }
  if (immediate) start()
  else debounceTimer = setTimeout(start, SEARCH_DEBOUNCE_MS)
}

function setQuery(value: string) {
  query.value = value.slice(0, MAX_QUERY)
  const next: Record<string, string> = { source: sourceQuery(portalMode.value) }
  if (query.value) next.q = query.value
  void router.replace({ path: '/tv/search', query: next })
  schedule()
}

function pressControl(index: number) {
  const id = CONTROLS[index]?.id
  if (id === 'layout') layout.value = layout.value === 'ru' ? 'en' : 'ru'
  else if (id === 'space') { if (query.value && !query.value.endsWith(' ')) setQuery(query.value + ' ') }
  else if (id === 'back') setQuery(query.value.slice(0, -1))
  else if (id === 'clear') setQuery('')
}

function openGrid(rowId: string, index: number) {
  const card = gridRows.value[Number(rowId.slice(1))]?.[index]
  if (card) void router.push(tvDetailsLocation(card.play))
}

function onSelect(target: TvSelectTarget) {
  if (target.area === 'menu') { menu.open(target.index); return }
  const { rowId, index } = target
  if (/^k\d+$/.test(rowId)) { const ch = keyRows.value[Number(rowId.slice(1))]?.[index]; if (ch) setQuery(query.value + ch); return }
  if (rowId === 'ctl') { pressControl(index); return }
  openGrid(rowId, index)
}

function onBack(): boolean {
  const back = (router.options.history.state as { back?: unknown } | undefined)?.back
  if (typeof back === 'string' && back.startsWith('/tv') && !back.startsWith('/tv/player')) router.back()
  else void router.replace(portalMode.value === 'torrents' ? '/tv/torrents' : '/tv')
  return true
}

const nav = useTvNavigation({ rows, menuSize: TV_MENU_ITEMS.length, memoryKey: 'search', onSelect, onBack, root })
const menuFocusedIndex = computed(() => (nav.area.value === 'menu' ? nav.menuIndex.value : -1))
function onMenuClick(index: number) { nav.closeMenu(); menu.open(index) }

function focusedCard(): TvCard | undefined {
  const row = nav.currentRow.value
  if (nav.area.value !== 'content' || !row || !/^g\d+$/.test(row.id)) return undefined
  const key = nav.focusKey.value ?? ''
  return gridRows.value[Number(row.id.slice(1))]?.[Number(key.slice(key.lastIndexOf(':') + 1))]
}

/** Physical keyboard / TV text entry: printable characters go straight into the query. */
function onType(event: KeyboardEvent) {
  if (nav.menuOpen.value) return   // the open side menu owns the remote: no stray characters in the query
  if (isYellowKey(event)) {
    const card = focusedCard()
    if (card) { event.preventDefault(); void toggleCardFlagWithNotice(card, showNotice, router) }
    return
  }
  if (event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1 || event.key === ' ' && !query.value) return
  event.preventDefault()
  setQuery(query.value + event.key)
}

onMounted(() => {
  document.documentElement.classList.add('tv-mode')
  window.addEventListener('keydown', onType)
  if (query.value) schedule(true)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onType)
  generation++
  controller?.abort()
  clearTimeout(debounceTimer)
  clearTimeout(noticeTimer)
  document.documentElement.classList.remove('tv-mode')
})
</script>

<template>
  <div ref="root" class="tv-layer" data-testid="tv-search">
    <TvSideMenu :open="nav.menuOpen.value" :focused-index="menuFocusedIndex" :active-index="menu.activeIndex.value" @select="onMenuClick" />

    <div class="tv-content">
      <h1 class="tv-srch-title" data-testid="tv-search-heading">{{ heading }}</h1>
      <div class="tv-srch-input" data-testid="tv-search-input" role="textbox" aria-label="Запрос">
        <span v-if="query">{{ query }}</span>
        <span v-else class="tv-srch-hint">Введите название фильма или сериала</span>
      </div>

      <div class="tv-srch-kb" role="group" aria-label="Экранная клавиатура">
        <div v-for="(row, rowIndex) in keyRows" :key="`${layout}-${rowIndex}`" class="tv-srch-krow">
          <button
            v-for="(ch, index) in row"
            :key="ch"
            type="button"
            class="tv-srch-key"
            :class="{ 'tv-focused': nav.isFocused(`k${rowIndex}`, index) }"
            :data-tv-key="`k${rowIndex}:${index}`"
            data-testid="tv-search-key"
            @click="setQuery(query + ch)"
          >{{ ch }}</button>
        </div>
        <div class="tv-srch-krow">
          <button
            v-for="(item, index) in CONTROLS"
            :key="item.id"
            type="button"
            class="tv-srch-key tv-srch-ctl"
            :class="{ 'tv-focused': nav.isFocused('ctl', index) }"
            :data-tv-key="`ctl:${index}`"
            :data-testid="`tv-search-${item.id}`"
            @click="pressControl(index)"
          >{{ controlLabels[index] }}</button>
        </div>
      </div>

      <p v-if="interpretedAs" class="tv-status" data-testid="tv-search-interpreted">Ищем «{{ interpretedAs }}»</p>
      <p v-if="status === 'loading'" class="tv-status" data-testid="tv-search-loading">Ищем…</p>
      <p v-else-if="status === 'error'" class="tv-status" data-testid="tv-search-error">Не удалось выполнить поиск. Попробуйте ещё раз.</p>
      <p v-else-if="status === 'ready' && !cards.length" class="tv-status" data-testid="tv-search-empty">Ничего не найдено</p>

      <div v-if="cards.length" class="tv-srch-grid" role="list">
        <div v-for="(row, rowIndex) in gridRows" :key="rowIndex" class="tv-srch-row">
          <button
            v-for="(card, index) in row"
            :key="card.key"
            type="button"
            role="listitem"
            class="tv-srch-card"
            :class="{ 'tv-focused': nav.isFocused(`g${rowIndex}`, index) }"
            :data-tv-key="`g${rowIndex}:${index}`"
            data-testid="tv-search-card"
            :aria-label="card.title"
            @click="openGrid(`g${rowIndex}`, index)"
          >
            <span class="tv-srch-poster">
              <img v-if="card.poster" :src="card.poster" alt="" loading="lazy" />
              <span v-else class="tv-srch-fallback">{{ card.title }}</span>
              <span
                v-if="cardLibraryKey(card)"
                class="tv-card-flag"
                :class="{ 'is-on': isCardSaved(card) }"
                role="button"
                data-testid="tv-card-flag"
                :aria-pressed="isCardSaved(card)"
                :aria-label="isCardSaved(card) ? 'Убрать из Кинотеки' : 'В Кинотеку'"
                @click.stop="toggleCardFlagWithNotice(card, showNotice, router)"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z" /></svg>
              </span>
            </span>
            <span class="tv-srch-name">{{ card.title }}</span>
            <span class="tv-srch-meta">
              <span v-if="card.year">{{ card.year }}</span>
              <span v-if="card.rating"><span class="tv-srch-star" aria-hidden="true">★</span> {{ card.rating.toFixed(1) }}</span>
            </span>
          </button>
        </div>
      </div>
    </div>

    <p v-if="notice" class="tv-notice" role="status" aria-live="polite" data-testid="tv-notice">{{ notice }}</p>
  </div>
</template>

<style scoped>
.tv-layer { position: fixed; inset: 0; z-index: 200; overflow-x: hidden; overflow-y: auto; background: #07080b; color: #f5f5f7; scrollbar-width: none; }
.tv-layer::-webkit-scrollbar { display: none; }
.tv-content { margin-left: var(--tv-rail, 96px); padding: 4vh var(--tv-gutter, 4vw) 8vh; }
.tv-srch-title { margin: 0 0 2vh; font-size: clamp(30px, 2.4vw, 64px); font-weight: 800; }
.tv-srch-input { min-height: 7vh; padding: 1.4vh 1.6vw; margin-bottom: 2vh; border: 3px solid rgba(255, 255, 255, 0.2); border-radius: 14px; background: rgba(255, 255, 255, 0.06); font-size: clamp(22px, 1.8vw, 46px); font-weight: 700; word-break: break-word; }
.tv-srch-hint { color: #6b7280; font-weight: 500; }
.tv-srch-kb { display: flex; flex-direction: column; gap: 1vh; margin-bottom: 2vh; padding: 1.4vh 1.2vw; border-radius: 14px; background: rgba(255, 255, 255, 0.04); }
.tv-srch-krow { display: flex; gap: 0.6vw; justify-content: center; }
.tv-srch-key { min-width: 4.2vw; padding: 1vh 0.8vw; border: 3px solid rgba(255, 255, 255, 0.14); border-radius: 12px; background: rgba(255, 255, 255, 0.07); color: #f5f5f7; font: inherit; font-size: clamp(18px, 1.5vw, 38px); font-weight: 700; text-transform: uppercase; cursor: pointer; }
.tv-srch-ctl { min-width: 9vw; text-transform: none; }
.tv-srch-key.tv-focused { border-color: #ffc21a; box-shadow: 0 0 0 4px rgba(255, 194, 26, 0.35); }
.tv-status { padding: 1.4vh 0; color: #9ca3af; font-size: clamp(18px, 1.3vw, 32px); }
/* Same 6-column geometry as the shelves and the Kinoteka grid. */
.tv-srch-grid { display: flex; flex-direction: column; gap: 3vh; padding-top: 1vh; }
.tv-srch-row { display: grid; grid-template-columns: repeat(var(--tv-cols, 6), minmax(0, 1fr)); gap: var(--tv-gap, 1.4vw); }
.tv-srch-card { display: flex; flex-direction: column; gap: 0.6vh; padding: 0; border: 3px solid transparent; border-radius: 14px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.tv-srch-poster { position: relative; display: block; aspect-ratio: 2 / 3; overflow: hidden; border-radius: 11px; background: #16181e; }
.tv-srch-poster img { width: 100%; height: 100%; object-fit: cover; }
.tv-srch-fallback { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 12px; color: #9ca3af; font-weight: 700; text-align: center; }
.tv-srch-name { padding: 0 6px; font-size: clamp(15px, 0.95vw, 26px); font-weight: 700; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tv-srch-meta { display: flex; gap: 0.8em; padding: 0 6px 6px; color: #9ca3af; font-size: clamp(13px, 0.85vw, 22px); }
.tv-srch-star { color: #f4d45e; }
.tv-card-flag { position: absolute; top: 6px; right: 6px; display: flex; align-items: center; justify-content: center; width: clamp(26px, 2vw, 48px); height: clamp(26px, 2vw, 48px); border-radius: 8px; background: rgba(0, 0, 0, 0.55); }
.tv-card-flag svg { width: 62%; height: 62%; fill: none; stroke: #d1d5db; stroke-width: 2; }
.tv-card-flag.is-on svg { fill: #ffc21a; stroke: #f4d45e; }
.tv-notice { position: fixed; z-index: 30; left: 50%; bottom: 6vh; transform: translateX(-50%); margin: 0; padding: 18px 28px; border: 2px solid #00d2ff; border-radius: 14px; background: rgba(13, 14, 18, 0.96); font-size: clamp(18px, 1.2vw, 30px); font-weight: 700; }
</style>
