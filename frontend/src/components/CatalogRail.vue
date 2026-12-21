<script setup lang="ts" generic="T">
/**
 * 0.5.7.14: the one horizontal swipe rail of both catalogues (was MovieRail's own markup). The Telegram rails
 * render MovieCard into it, the torrent rails TorrentCard: same header, «Смотреть все», `< >` buttons on desktop,
 * scroll-snap track, poster width (--poster-width) and gaps. The track is the scroll root of its cards' posters
 * (see provideScrollRoot: IntersectionObserver + geometric sweep).
 */
import { t } from '@/i18n'
import { ref } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { RAIL_MARGIN, provideScrollRoot, useNearViewport } from '@/composables/useNearViewport'
import { ChevronLeft, ChevronRight } from 'lucide-vue-next'

const props = withDefaults(defineProps<{
  title: string
  items: T[]
  itemKey: (item: T, index: number) => string | number
  viewAllLink?: RouteLocationRaw
  eager?: boolean
}>(), {
  eager: false
})

defineSlots<{ default(props: { item: T; index: number }): unknown }>()

const railContainer = ref<HTMLElement | null>(null)
const section = ref<HTMLElement | null>(null)
const ready = useNearViewport(section, props.eager, RAIL_MARGIN)
// Cards measure their distance to this rail's own scroll window (see TRACK_MARGIN).
provideScrollRoot(railContainer)

const smooth = () => (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth')
function scrollLeft() { railContainer.value?.scrollBy({ left: -400, behavior: smooth() }) }
function scrollRight() { railContainer.value?.scrollBy({ left: 400, behavior: smooth() }) }

function handleWheel(event: WheelEvent) {
  // Let native horizontal scroll work (e.g. trackpads)
  if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
  const track = railContainer.value
  if (!track) return
  // At either edge the page scrolls on.
  const atLeft = track.scrollLeft <= 0 && event.deltaY < 0
  const atRight = track.scrollWidth - track.clientWidth - track.scrollLeft <= 1 && event.deltaY > 0
  if (!atLeft && !atRight) {
    event.preventDefault()
    track.scrollBy({ left: event.deltaY, behavior: 'auto' })
  }
}
</script>

<template>
  <section v-if="items && items.length > 0" class="movie-rail catalog-rail" ref="section">
    <div class="rail-header">
      <h2 class="rail-title">{{ title }}</h2>
      <div class="rail-header-right">
        <div class="scroll-buttons">
          <button class="scroll-btn" :title="t('Scroll Left')" @click="scrollLeft">
            <ChevronLeft :size="20" />
          </button>
          <button class="scroll-btn" :title="t('Scroll Right')" @click="scrollRight">
            <ChevronRight :size="20" />
          </button>
        </div>
        <router-link v-if="viewAllLink" :to="viewAllLink" class="rail-view-all">Смотреть все</router-link>
      </div>
    </div>

    <div v-if="ready" ref="railContainer" class="rail-track" @wheel="handleWheel">
      <div v-for="(item, index) in items" :key="itemKey(item, index)" class="rail-item">
        <slot :item="item" :index="index" />
      </div>
    </div>
    <div v-else class="rail-placeholder" aria-hidden="true"></div>
  </section>
</template>

<style scoped>
.rail-placeholder { height: calc(var(--poster-width) * 1.5 + 86px); }
.movie-rail {
  margin-bottom: 36px;
}

.rail-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}

.rail-title {
  font-size: 1.3rem;
  font-weight: 800;
  color: var(--ui-text);
  margin: 0;
  letter-spacing: -0.3px;
  /* 0.5.7.14: a long genre name never pushes «Смотреть все» past the screen edge (no page-wide sideways scroll). */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Phones and tablets swipe the track: the `< >` buttons are for mouse users (desktop) only. */
@media (hover: none) and (pointer: coarse) {
  .scroll-buttons { display: none; }
}

.rail-header-right {
  display: flex;
  align-items: center;
  gap: 16px;
}

.scroll-buttons {
  display: flex;
  gap: 6px;
}

.scroll-btn {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--ui-raised);
  border: 1px solid var(--ui-border);
  color: var(--ui-text);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 0.15s ease;
}

.scroll-btn:hover {
  background: var(--ui-raised);
}

.rail-track {
  display: flex;
  gap: var(--poster-gap);
  overflow-x: auto;
  scroll-behavior: smooth;
  padding-bottom: 12px;
  scrollbar-width: none;
  scroll-snap-type: x mandatory;
  /* Vertical page scroll is never captured by a sideways swipe start (iOS). */
  touch-action: pan-x pan-y;
  overscroll-behavior-x: contain;
}

.rail-track::-webkit-scrollbar {
  display: none;
}

.rail-item {
  /* Rails and catalog grids use the same responsive poster geometry. */
  flex: 0 0 var(--poster-width);
  max-width: var(--poster-width);
  min-width: 0;
  scroll-snap-align: start;
}
</style>
