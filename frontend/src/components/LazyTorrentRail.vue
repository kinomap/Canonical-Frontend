<script setup lang="ts">
/**
 * 0.5.7.14: one genre shelf of the torrent home (after «Новинки» and «Популярное»). The TMDB page of the genre is
 * requested only when the shelf comes within a screen of the viewport (RAIL_MARGIN) — never 18 requests at once —
 * and the API client caches it for 60 s. An empty or failed genre leaves no gap: the shelf disappears.
 */
import { onBeforeUnmount, ref, watch } from 'vue'
import { torrentsApi, type TorrentItem, type TorrentKind } from '@/api/torrents'
import { RAIL_MARGIN, useNearViewport } from '@/composables/useNearViewport'
import CatalogRail from '@/components/CatalogRail.vue'
import CatalogRailSkeleton from '@/components/CatalogRailSkeleton.vue'
import TorrentCard from '@/components/TorrentCard.vue'

const props = withDefaults(defineProps<{ title: string; genre: number; kind?: TorrentKind }>(), { kind: 'movie' })
const slotEl = ref<HTMLElement | null>(null)
const near = useNearViewport(slotEl, false, RAIL_MARGIN)
const state = ref<'idle' | 'loading' | 'ready' | 'gone'>('idle')
const items = ref<TorrentItem[]>([])
const controller = new AbortController()
const key = (item: TorrentItem) => `${item.kind}-${item.tmdb_id}`

watch(near, async visible => {
  if (!visible || state.value !== 'idle') return
  state.value = 'loading'
  try {
    const page = await torrentsApi.list({ kind: props.kind, genre: String(props.genre) }, controller.signal)
    items.value = page.items
    state.value = page.items.length ? 'ready' : 'gone'
  } catch {
    if (!controller.signal.aborted) state.value = 'gone'
  }
}, { immediate: true })
onBeforeUnmount(() => controller.abort())
</script>

<template>
  <CatalogRail v-if="state === 'ready'" class="torrent-rail" :data-genre="genre" :title="title" :items="items" :item-key="key" :view-all-link="{ path: '/torrents', query: { kind, genre: String(genre) } }" eager>
    <template #default="{ item }"><TorrentCard :item="item" /></template>
  </CatalogRail>
  <div v-else-if="state !== 'gone'" ref="slotEl" class="lazy-rail-slot" :data-genre="genre"><CatalogRailSkeleton :rails="1" /></div>
</template>

<style scoped>
.lazy-rail-slot { margin-bottom: 36px; }
</style>
