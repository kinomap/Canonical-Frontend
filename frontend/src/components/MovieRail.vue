<script setup lang="ts">
// Telegram catalogue rail: MovieCard in the shared swipe rail (CatalogRail.vue, also used by the torrent home).
import type { MovieSummary } from '@/types/movie'
import CatalogRail from '@/components/CatalogRail.vue'
import MovieCard from '@/components/MovieCard.vue'

withDefaults(defineProps<{
  title: string
  movies: MovieSummary[]
  viewAllLink?: string
  eager?: boolean
}>(), {
  eager: false
})
const movieKey = (movie: MovieSummary) => movie.id
</script>

<template>
  <CatalogRail :title="title" :items="movies" :item-key="movieKey" :view-all-link="viewAllLink" :eager="eager">
    <template #default="{ item, index }">
      <MovieCard :movie="item" :eager="eager && index < 2" />
    </template>
  </CatalogRail>
</template>
