<script setup lang="ts">
/**
 * 0.5.8 (Block 7): everything BELOW the player of a KINOSOTA (TG) film / series page, 1:1 with tg-movie-ref.jpg:
 * title, one compact row of 5 reactions, the dark info card (★ rating | year | duration | size | quality pill,
 * yellow genre pills, a 4-line description with «Показать полность», 🔖 Кинотека and 🔗 Поделиться) and the comments.
 * The player itself (VideoPlayer and its stage) is not part of this component and is never touched by it.
 * Only real data is shown: a value the catalogue does not have is simply left out.
 */
import { computed, ref } from 'vue'
import { Star, CalendarDays, Clock3, HardDrive, ChevronDown, ChevronUp } from 'lucide-vue-next'
import ReactionsBlock from '@/components/ReactionsBlock.vue'
import CommentsBlock from '@/components/CommentsBlock.vue'
import CatalogLibraryButton from '@/components/CatalogLibraryButton.vue'
import ShareButton from '@/components/ShareButton.vue'
import type { Genre } from '@/types/movie'
const props = defineProps<{
  kind: 'movie' | 'series'
  id: string
  title: string
  rating?: number | null
  year?: number | null
  runtime?: string | null
  size?: string | null
  quality?: string | null
  genres?: Genre[]
  overview?: string | null
}>()
const expanded = ref(false)
const ratingText = computed(() => typeof props.rating === 'number' && props.rating > 0 ? props.rating.toFixed(1) : '')
const qualityText = computed(() => {
  const q = String(props.quality || '').trim().toUpperCase()
  return q === 'UHD' ? '4K' : q
})
const hasMeta = computed(() => !!(ratingText.value || props.year || props.runtime || props.size || qualityText.value))
</script>
<template>
  <section class="tg-details" data-testid="tg-details">
    <h1 class="tg-title">{{ title }}</h1>
    <ReactionsBlock class="tg-reactions" :target-id="id" :target-type="kind" />
    <article class="tg-card" data-testid="tg-card">
      <div v-if="hasMeta" class="tg-meta">
        <div v-if="ratingText" class="tg-rating" data-testid="tg-rating"><Star :size="20" fill="currentColor" :stroke-width="0" aria-hidden="true" /><b>{{ ratingText }}</b></div>
        <span v-if="ratingText && (year || runtime || size)" class="tg-divider" aria-hidden="true"></span>
        <span v-if="year" class="tg-meta-item"><CalendarDays :size="16" aria-hidden="true" />{{ year }}</span>
        <span v-if="runtime" class="tg-meta-item"><Clock3 :size="16" aria-hidden="true" />{{ runtime }}</span>
        <span v-if="size" class="tg-meta-item"><HardDrive :size="16" aria-hidden="true" />{{ size }}</span>
        <span v-if="qualityText" class="tg-quality" data-testid="tg-quality">{{ qualityText }}</span>
      </div>
      <nav v-if="genres?.length" class="tg-genres" aria-label="Жанры">
        <router-link v-for="g in genres" :key="g.id" class="tg-genre" :to="{ path: '/genres', query: { genre: g.slug } }">{{ g.name || g.slug }}</router-link>
      </nav>
      <p v-if="overview" class="tg-overview" :class="{ expanded }" data-testid="tg-overview">{{ overview }}</p>
      <slot v-if="expanded" name="details" />
      <footer class="tg-card-foot">
        <button v-if="overview || $slots.details" type="button" class="tg-more expand-btn" :aria-expanded="expanded" data-testid="tg-more" @click="expanded = !expanded">
          <template v-if="expanded">Свернуть <ChevronUp :size="16" aria-hidden="true" /></template>
          <template v-else>Показать полностью <ChevronDown :size="16" aria-hidden="true" /></template>
        </button>
        <span v-else></span>
        <div class="tg-actions">
          <CatalogLibraryButton :kind="kind" :id="id" />
          <ShareButton :title="title" />
        </div>
      </footer>
    </article>
    <slot />
    <CommentsBlock class="tg-comments" :target-id="id" :target-type="kind" />
  </section>
</template>
<style>
.tg-details{--tg-yellow:#ffd23f;--tg-card:#10141a;--tg-line:#232a33;--tg-muted:#9aa4ae;box-sizing:border-box;width:100%;max-width:100%;min-width:0;display:grid;gap:14px;padding:16px 0 28px;color:#f5f6f7}
.tg-details *{box-sizing:border-box}
.tg-details .tg-title{margin:0;font-size:24px;line-height:30px;font-weight:800;letter-spacing:-.01em;color:#fff;overflow-wrap:anywhere}
.tg-card{min-width:0;padding:16px;border:1px solid var(--tg-line);border-radius:16px;background:var(--tg-card)}
.tg-meta{display:flex;align-items:center;flex-wrap:wrap;gap:8px 10px;min-width:0}
.tg-rating{display:inline-flex;align-items:center;gap:4px;color:var(--tg-yellow)}
.tg-rating svg{width:18px;height:18px;flex:none}
.tg-rating b{font-size:20px;line-height:24px;font-weight:800}
.tg-divider{width:1px;height:20px;background:#333b44;flex:none}
.tg-meta-item{display:inline-flex;align-items:center;gap:4px;color:#d7dce1;font-size:13px;line-height:18px;white-space:nowrap}
.tg-meta-item svg{width:14px;height:14px;color:var(--tg-muted);flex:none}
.tg-quality{margin-left:auto;padding:2px 8px;border:1.5px solid var(--tg-yellow);border-radius:999px;color:var(--tg-yellow);font-size:11px;font-weight:800;letter-spacing:.04em;line-height:16px;white-space:nowrap}
.tg-genres{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
.tg-genre{display:inline-flex;align-items:center;min-height:28px;padding:3px 11px;border:1.5px solid color-mix(in srgb,var(--tg-yellow) 75%,transparent);border-radius:999px;color:var(--tg-yellow);font-size:12.5px;font-weight:600;text-decoration:none;white-space:nowrap}
.tg-genre:hover,.tg-genre:focus-visible{background:#ffd23f14;outline:none}
.tg-overview{margin:14px 0 0;color:#c9d0d6;font-size:14px;line-height:22px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;line-clamp:4;overflow:hidden;overflow-wrap:anywhere}
.tg-overview.expanded{display:block;-webkit-line-clamp:unset;line-clamp:unset}
.tg-card-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;min-width:0}
.tg-more{display:inline-flex;align-items:center;gap:4px;min-height:44px;padding:0;border:0;background:none;color:var(--tg-yellow);font:inherit;font-size:14px;font-weight:600;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.tg-actions{display:flex;gap:10px;flex:none}
.tg-round-btn{display:grid;place-items:center;width:44px;height:44px;padding:0;border:1.5px solid #3a424c;border-radius:50%;background:transparent;color:#e8ecef;cursor:pointer;transition:border-color .15s,color .15s}
.tg-round-btn:hover,.tg-round-btn:focus-visible{border-color:var(--tg-yellow,#ffd23f);color:var(--tg-yellow,#ffd23f);outline:none}
.tg-round-btn.is-saved{border-color:var(--tg-yellow,#ffd23f);color:var(--tg-yellow,#ffd23f)}
.tg-round-btn:disabled{opacity:.6;cursor:wait}
@media (min-width:900px){.tg-details{padding:20px 0 32px}.tg-details .tg-title{font-size:28px;line-height:36px}.tg-meta{gap:10px 14px}.tg-rating b{font-size:22px;line-height:26px}.tg-meta-item{font-size:14px;gap:6px}.tg-meta-item svg{width:16px;height:16px}.tg-genres{gap:8px;margin-top:14px}.tg-genre{padding:4px 14px;font-size:13px}}
@media (max-width:359px){.tg-details{padding:14px 0 24px}.tg-card{padding:14px 12px}.tg-meta{gap:6px 8px}.tg-meta-item{font-size:12.5px}.tg-genre{padding:3px 10px;font-size:12px}}
</style>
