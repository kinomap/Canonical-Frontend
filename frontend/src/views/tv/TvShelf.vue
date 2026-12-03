<script setup lang="ts">
import type { TvCard } from './tvCards'
import { cardLibraryKey, isCardSaved } from './tvLibraryFlags'

defineProps<{ id: string; title: string; cards: TvCard[]; focusedIndex: number }>()
const emit = defineEmits<{ (e: 'select', index: number): void; (e: 'flag', index: number): void }>()
</script>

<template>
  <section class="tv-shelf" :data-testid="`tv-shelf-${id}`" :aria-label="title">
    <h2 class="tv-shelf-title">{{ title }}</h2>
    <div class="tv-shelf-track" role="list">
      <button
        v-for="(card, index) in cards"
        :key="card.key"
        type="button"
        role="listitem"
        class="tv-card"
        :class="{ 'tv-focused': focusedIndex === index }"
        :data-tv-key="`${id}:${index}`"
        :aria-label="card.title"
        @click="emit('select', index)"
      >
        <span class="tv-card-poster">
          <img v-if="card.poster" :src="card.poster" alt="" loading="lazy" />
          <span v-else class="tv-card-fallback">{{ card.title }}</span>
          <span
            v-if="cardLibraryKey(card)"
            class="tv-card-flag"
            :class="{ 'is-on': isCardSaved(card) }"
            role="button"
            data-testid="tv-card-flag"
            :aria-pressed="isCardSaved(card)"
            :aria-label="isCardSaved(card) ? 'Убрать из Кинотеки' : 'В Кинотеку'"
            @click.stop="emit('flag', index)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z" /></svg>
          </span>
        </span>
        <span class="tv-card-title">{{ card.title }}</span>
        <span class="tv-card-meta">
          <span v-if="card.year">{{ card.year }}</span>
          <span v-if="card.rating"><span class="tv-star" aria-hidden="true">★</span> {{ card.rating.toFixed(1) }}</span>
        </span>
      </button>
    </div>
  </section>
</template>

<style scoped>
.tv-shelf {
  padding: 2.4vh var(--tv-gutter, 4vw) 1vh;
}

.tv-shelf-title {
  margin: 0 0 1.4vh;
  padding: 0;
  font-size: clamp(22px, 1.6vw, 44px);
  font-weight: 800;
}

/* The window = the content box (6 whole posters + 5 gaps); the bleed lives OUTSIDE it (negative margin). */
.tv-shelf-track {
  --bleed-x: var(--tv-bleed-x, 24px);
  --bleed-top: var(--tv-bleed-top, 28px);
  --bleed-bottom: var(--tv-bleed-bottom, 32px);
  display: flex;
  gap: var(--tv-gap, 1.4vw);
  box-sizing: border-box;
  padding: var(--bleed-top) var(--bleed-x) var(--bleed-bottom);
  margin: calc(2.2vh - var(--bleed-top)) calc(-1 * var(--bleed-x)) calc(3vh - var(--bleed-bottom));
  overflow-x: auto;
  overflow-y: hidden;
  scroll-padding-inline: var(--bleed-x);
  scrollbar-width: none;
}

.tv-shelf-track::-webkit-scrollbar {
  display: none;
}

.tv-card {
  /* (window - 5 gaps) / 6: the 6th poster ends exactly on the right edge of the window */
  flex: 0 0 calc((100% - (var(--tv-cols, 6) - 1) * var(--tv-gap, 1.4vw)) / var(--tv-cols, 6));
  box-sizing: border-box;
  min-width: 0;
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

.tv-card-poster {
  position: relative;
  display: block;
  aspect-ratio: 2 / 3;
  overflow: hidden;
  border-radius: 11px;
  background: #16181e;
}

.tv-card-poster img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.tv-card-flag {
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: clamp(26px, 2vw, 48px);
  height: clamp(26px, 2vw, 48px);
  border-radius: 8px;
  background: rgba(7, 8, 11, 0.62);
}

.tv-card-flag svg {
  width: 62%;
  height: 62%;
  fill: none;
  stroke: #d1d5db;
  stroke-width: 2;
}

.tv-card-flag.is-on svg {
  fill: #ffc21a;
  stroke: #f4d45e;
}

.tv-card-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  color: #9ca3af;
  font-weight: 700;
  text-align: center;
}

.tv-card-title {
  padding: 0 6px;
  font-size: clamp(15px, 0.95vw, 26px);
  font-weight: 700;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.tv-card-meta {
  display: flex;
  gap: 0.8em;
  padding: 0 6px 6px;
  color: #9ca3af;
  font-size: clamp(13px, 0.85vw, 22px);
}

.tv-star {
  color: #f4d45e;
}
</style>
