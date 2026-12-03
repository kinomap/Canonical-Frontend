<script setup lang="ts">
import { TV_QUICK_CATEGORIES, type TvQuickCategory } from './tvQuickCategories'

withDefaults(defineProps<{ focusedIndex: number; categories?: TvQuickCategory[] }>(), { categories: () => TV_QUICK_CATEGORIES })
const emit = defineEmits<{ (e: 'select', index: number): void }>()
</script>

<template>
  <nav class="tv-quick" data-testid="tv-quick" aria-label="Быстрые категории">
    <button
      v-for="(category, index) in categories"
      :key="category.id"
      type="button"
      class="tv-quick-chip"
      :class="{ 'tv-focused': focusedIndex === index }"
      :data-tv-key="`quick:${index}`"
      @click="emit('select', index)"
    >{{ category.name }}</button>
  </nav>
</template>

<style scoped>
/* First chip starts on the gutter line (same as titles and posters); the bleed keeps scale + glow unclipped. */
.tv-quick {
  --bleed-x: var(--tv-bleed-x, 24px);
  --bleed-top: var(--tv-bleed-top, 28px);
  --bleed-bottom: var(--tv-bleed-bottom, 32px);
  display: flex;
  gap: 1vw;
  box-sizing: border-box;
  padding: var(--bleed-top) var(--bleed-x) var(--bleed-bottom);
  margin: calc(1.4vh - var(--bleed-top)) calc(var(--tv-gutter, 4vw) - var(--bleed-x)) calc(1vh - var(--bleed-bottom));
  overflow-x: auto;
  overflow-y: hidden;
  scroll-padding-inline: var(--bleed-x);
  scrollbar-width: none;
}

.tv-quick::-webkit-scrollbar {
  display: none;
}

.tv-quick-chip {
  flex: 0 0 auto;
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
</style>
