<script setup lang="ts">
import { NEW_RELEASES_URL } from '@/router/catalogSections'
import { t } from '@/i18n'
import { ref, onMounted, onUnmounted, computed, watch } from 'vue'
import { apiClient } from '@/api/client'
import type { HomeCollections, MovieDetail, MovieSummary } from '@/types/movie'
import { mergeHomeGenreCollections } from '@/utils/homeGenres'
import { heroSlot, msUntilNextSlot, pickForSlot } from '@/utils/heroRotation'
import { cleanTitle, contentPath } from '@/utils/contentPath'
import MovieRail from '@/components/MovieRail.vue'
import CatalogHero from '@/components/CatalogHero.vue'
import CatalogRailSkeleton from '@/components/CatalogRailSkeleton.vue'
import QuickCategories from '@/components/QuickCategories.vue'

// ── State ─────────────────────────────────────────────────────────────────────
const collections = ref<HomeCollections | null>(null)
const genreCollections = computed(() => mergeHomeGenreCollections(collections.value?.by_genre))
const loading = ref(true)
const error = ref<string | null>(null)

// Background catalog refresh: no notification or user confirmation.
const knownTotal = ref<number | null>(null)
const knownLatest = ref<string | null>(null)
let checking = false
let disposed = false
let initialReady = false

const hasAnyMovies = computed(() => {
  if (!collections.value) return false
  const c = collections.value
  return (
    (c.newest && c.newest.length > 0) ||
    (c.popular && c.popular.length > 0) ||
    (c.top_rated && c.top_rated.length > 0) ||
    (c.by_year && c.by_year.some(y => y.movies.length > 0)) ||
    (c.by_genre && c.by_genre.some(g => g.movies.length > 0)) ||
    !!c.hero
  )
})

// ── 4-hour hero (0.5.7.14: the same CatalogHero as the torrent home, with a Telegram title) ──────────
// One title of this home per 4-hour UTC slot, the same for every viewer; its backdrop / overview come from the
// existing /movies/{id} card (no backend change). A failed card keeps the poster-art hero, never a blank frame.
const heroPool = computed<MovieSummary[]>(() => {
  const c = collections.value
  if (!c) return []
  const all = [...(c.newest ?? []), ...(c.popular ?? []), ...(c.top_rated ?? []), ...(c.by_genre ?? []).flatMap(g => g.movies)]
  return all.filter(m => m && m.poster && m.type !== 'series' && (!m.status || m.status === 'available'))
})
const heroPick = ref<MovieSummary | null>(null)
const heroDetail = ref<MovieDetail | null>(null)
const heroTitle = computed(() => (heroPick.value ? cleanTitle(heroDetail.value?.title || heroPick.value.title) : ''))
let heroTimer: ReturnType<typeof setTimeout> | undefined
function refreshHero() {
  clearTimeout(heroTimer)
  if (disposed) return
  const pick = pickForSlot(heroPool.value, heroSlot())
  if (pick?.id !== heroPick.value?.id) {
    heroPick.value = pick
    heroDetail.value = null
    if (pick) apiClient.getMovie(pick.id).then(detail => { if (!disposed && heroPick.value?.id === pick.id) heroDetail.value = detail }).catch(() => {})
  }
  heroTimer = setTimeout(refreshHero, msUntilNextSlot())
}
watch(heroPool, refreshHero)

// ── Load movies ───────────────────────────────────────────────────────────────
async function loadHome(silent = false) {
  if (!silent && !collections.value) {
    loading.value = true
    error.value = null
  }
  try {
    const data = await apiClient.getHomeCollections(silent)
    if (disposed) return false
    collections.value = data
    return true
  } catch (err: any) {
    if (!disposed && !silent && !collections.value) {
      error.value = err?.message ?? 'Не удалось загрузить каталог'
    }
    return false
  } finally {
    if (!disposed) loading.value = false
  }
}

// ── Smart refresh (latest-check) ──────────────────────────────────────────────
async function checkForNewMovies(initOnly = false) {
  if (disposed || checking || (document.hidden && !initOnly)) return
  checking = true
  try {
    const check = await apiClient.checkLatest()
    if (disposed) return
    if (initOnly) {
      knownTotal.value = check.total
      knownLatest.value = check.latest_created_at
      return
    }
    if (document.hidden) return
    const changed = knownTotal.value === null || check.total !== knownTotal.value || check.latest_created_at !== knownLatest.value
    // Keep the current rails mounted, without a loader, scrolling or toasts.
    // Advance the baseline only after successful refresh, so failures retry.
    if (changed && !(await loadHome(true))) return
    if (!disposed) {
      knownTotal.value = check.total
      knownLatest.value = check.latest_created_at
    }
  } catch {
    // Background failures never interrupt the viewer or clear existing movies.
  } finally {
    checking = false
  }
}

let refreshInterval: ReturnType<typeof setInterval> | null = null

function startRefresh() {
  if (disposed || document.hidden || refreshInterval) return
  refreshInterval = setInterval(() => checkForNewMovies(), 60_000)
}

function stopRefresh() {
  if (refreshInterval) {
    clearInterval(refreshInterval)
    refreshInterval = null
  }
}

function handleVisibilityChange() {
  if (!initialReady || disposed) return
  if (!document.hidden) {
    checkForNewMovies()
    startRefresh()
  } else {
    stopRefresh()
  }
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────
onMounted(async () => {
  document.addEventListener('visibilitychange', handleVisibilityChange)
  const baseline = checkForNewMovies(true)
  await loadHome()
  await baseline
  if (disposed) return
  initialReady = true
  startRefresh()
})

onUnmounted(() => {
  disposed = true
  clearTimeout(heroTimer)
  stopRefresh()
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})
</script>

<template>
  <div class="home-scene">
    <CatalogHero
      v-if="heroPick"
      :hero-id="heroPick.id"
      :title="heroTitle"
      :to="contentPath('movie', heroPick.id, heroTitle)"
      :year="heroPick.year"
      :rating="heroPick.rating"
      :overview="heroDetail?.overview"
      :backdrop="heroDetail?.backdrop"
      :poster="heroPick.poster"
    />
    <div v-else-if="loading" class="catalog-hero-pending" aria-hidden="true"></div>
    <div class="catalog-page">
    <QuickCategories />

    <!-- Loading skeleton -->
    <CatalogRailSkeleton v-if="loading" />

    <!-- Error state -->
    <div v-else-if="error" class="state-panel error-panel">
      <div class="state-icon">
        <svg xmlns="http://www.w3.org/2000/svg" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
      </div>
      <h2 class="state-title">{{ t("Не удалось загрузить каталог") }}</h2>
      <p class="state-desc">{{ error }}</p>
      <button class="retry-btn" @click="loadHome(false)">{{ t("Повторить") }}</button>
    </div>

    <!-- Empty state -->
    <div v-else-if="collections && !hasAnyMovies" class="state-panel empty-panel">
      <div class="state-icon">
        <svg xmlns="http://www.w3.org/2000/svg" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2" width="20" height="20" rx="2"/><path d="M12 8v8M8 12h8"/></svg>
      </div>
      <h2 class="state-title">{{ t("Каталог пуст") }}</h2>
      <p class="state-desc">{{ t("Контент ещё не добавлен. Запустите ingest pipeline.") }}</p>
    </div>

    <!-- Rails -->
    <div v-else-if="collections" class="home-content">
      <!-- 0.5.7.14: the order of BOTH catalogue homes: Новинки → Популярное → the genre rails. -->
      <MovieRail
        :title="t('Новинки')"
        :movies="collections.newest"
        :view-all-link="NEW_RELEASES_URL"
        eager
      />
      <MovieRail
        v-if="collections.popular?.length"
        :title="t('Популярное')"
        :movies="collections.popular"
        view-all-link="/movies?sort=popular"
      />

      <template v-if="genreCollections.length">
        <MovieRail
          v-for="genreItem in genreCollections"
          :key="genreItem.genre.id"
          :title="genreItem.genre.name"
          :movies="genreItem.movies"
          :view-all-link="`/genres?genre=${genreItem.genre.slug}`"
        />
      </template>
    </div>
    </div>
  </div>
</template>

<style scoped>
/* ── Page Layout ───────────────────────────────────────────────────────────── */
.catalog-page {
  width: 100%;
  min-height: 100vh;
  padding: var(--page-frame-top) var(--page-frame-gutter) 64px;
  max-width: var(--page-frame-max);
  margin: 0 auto;
  box-sizing: border-box;
}

/* ── Catalog header ────────────────────────────────────────────────────────── */
.catalog-header { margin-bottom: 28px; }

.catalog-title {
  font-size: 1.6rem;
  font-weight: 700;
  color: var(--ui-text);
  margin: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}

.title-icon { color: var(--ui-link); flex-shrink: 0; }

/* Hero slot while the home loads: the CatalogHero height, so the rails do not jump when it arrives. */
.catalog-hero-pending { min-height: 420px; margin-bottom: 32px; background: #0a1012; }
@media (max-width: 767px) { .catalog-hero-pending { min-height: 480px; } }

/* ── State panels ──────────────────────────────────────────────────────────── */
.state-panel {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 40vh;
  gap: 16px;
  text-align: center;
  padding: 40px 20px;
}

.state-icon { color: var(--ui-on-primary); }
.state-title { font-size: 1.4rem; font-weight: 600; color: var(--ui-text); margin: 0; }
.state-desc  { color: var(--ui-muted); font-size: 1rem; margin: 0; max-width: 400px; }

.retry-btn {
  background: var(--ui-primary);
  color: var(--ui-on-primary);
  border: none;
  padding: 10px 24px;
  border-radius: var(--ui-radius);
  font-size: 0.95rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
  margin-top: 8px;
}
.retry-btn:hover { background: var(--ui-primary); color: var(--ui-on-primary); }
</style>
