<script setup lang="ts">
import { TV_QUICK_CATEGORIES } from './tvQuickCategories'

defineProps<{ focusedIndex: number }>()
const emit = defineEmits<{ (e: 'select', index: number): void }>()
</script>

<template>
  <nav class="tv-quick" data-testid="tv-quick" aria-label="Быстрые категории">
    <button
      v-for="(category, index) in TV_QUICK_CATEGORIES"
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
.tv-quick {
  display: flex;
  gap: 1vw;
  padding: 2vh 4vw 1.4vh;
  overflow-x: auto;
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
