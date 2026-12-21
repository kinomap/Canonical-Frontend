<script setup lang="ts">
// 0.5.7.14: the loading rails of both catalogue homes (was MainCatalogView's own skeleton).
withDefaults(defineProps<{ rails?: number; cards?: number }>(), { rails: 3, cards: 5 })
</script>

<template>
  <div class="home-loading" role="status" aria-label="Загрузка каталога" data-testid="rail-skeleton">
    <div v-for="j in rails" :key="j" class="skeleton-rail">
      <div class="rail-skeleton-title"></div>
      <div class="rail-skeleton-cards">
        <div v-for="i in cards" :key="i" class="skeleton-card">
          <div class="skeleton-poster"></div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.home-loading {
  display: flex;
  flex-direction: column;
  gap: 36px;
}

.rail-skeleton-title {
  height: 24px;
  width: 180px;
  border-radius: var(--ui-radius);
  background: var(--ui-raised);
  margin-bottom: 16px;
  animation: shimmer 1.6s infinite;
}

.rail-skeleton-cards {
  display: flex;
  gap: var(--poster-gap);
  overflow: hidden;
}

.skeleton-card {
  flex: 0 0 var(--poster-width);
  max-width: var(--poster-width);
  aspect-ratio: 2 / 3;
  border-radius: var(--ui-radius);
  background: var(--ui-raised);
  border: 1px solid var(--ui-border);
  overflow: hidden;
}

.skeleton-poster {
  width: 100%;
  height: 100%;
  background: linear-gradient(90deg, #1f2028 25%, #26293a 50%, #1f2028 75%);
  background-size: 200% 100%;
  animation: shimmer 1.6s infinite;
}

@keyframes shimmer {
  0%   { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
@media (prefers-reduced-motion: reduce) { .rail-skeleton-title, .skeleton-poster { animation: none; } }
</style>
