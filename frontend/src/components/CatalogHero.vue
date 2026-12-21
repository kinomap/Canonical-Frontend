<script setup lang="ts">
/**
 * 0.5.7.14: ONE hero for both catalogues (moved out of TorrentCatalogView's .torrent-hero, same geometry, gradient,
 * type, actions, gutters and the 4-hour schedule line). The Telegram home passes its slot title, the torrent home
 * the server spotlight. Without a 16:9 backdrop the poster is never stretched: a blurred poster fills the frame and
 * the sharp 2:3 poster sits beside the copy.
 */
import type { RouteLocationRaw } from 'vue-router'
import { ArrowRight, Play } from 'lucide-vue-next'

withDefaults(defineProps<{
  heroId: string | number
  title: string
  to: RouteLocationRaw
  year?: number | null
  rating?: number | null
  overview?: string | null
  backdrop?: string | null
  poster?: string | null
  kindLabel?: string
  showTmdb?: boolean
}>(), { kindLabel: 'Фильм', showTmdb: false })
</script>

<template>
  <section class="catalog-hero" :class="{ 'poster-art': !backdrop && !!poster }" :data-hero-id="heroId" data-testid="catalog-hero">
    <img v-if="backdrop" :key="backdrop" class="hero-art" :src="backdrop" alt="" fetchpriority="high" decoding="async" width="1280" height="720" />
    <template v-else-if="poster">
      <img :key="`blur-${poster}`" class="hero-art hero-art-blur" :src="poster" alt="" fetchpriority="high" decoding="async" width="342" height="513" />
      <img :key="`poster-${poster}`" class="hero-poster" :src="poster" alt="" decoding="async" width="342" height="513" />
    </template>
    <div class="hero-shade" />
    <div class="hero-copy">
      <span class="mode-label">СЕГОДНЯ В ФОКУСЕ · {{ kindLabel.toLocaleUpperCase('ru-RU') }}</span><img v-if="showTmdb" class="hero-tmdb" src="/tmdb-logo.svg" alt="TMDB" width="70" height="10" />
      <h2>{{ title }}</h2>
      <div class="hero-meta"><span v-if="year">{{ year }}</span><span v-if="rating" class="hero-rating">★ {{ rating.toFixed(1) }}</span><span>{{ kindLabel }}</span></div>
      <p>{{ overview || 'Откройте историю, к которой хочется вернуться.' }}</p>
      <div class="hero-actions"><router-link :to="to" class="hero-watch"><Play :size="18" fill="currentColor" /> Смотреть <ArrowRight :size="18" /></router-link><slot name="actions" /></div>
    </div>
    <span class="hero-schedule">Новая история каждые 4 часа</span>
  </section>
</template>

<style scoped>
.catalog-hero { --hero-gold: #f4d45e; --hero-accent: #9ce8d7; position: relative; overflow: hidden; min-height: 420px; display: flex; align-items: center; isolation: isolate; margin-bottom: 32px; background: #0a1012; color: var(--ui-text, #fff); }
.hero-art { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center 35%; z-index: -2; }
.hero-art-blur { filter: blur(28px) saturate(1.15); transform: scale(1.2); opacity: .72; }
.hero-poster { position: absolute; z-index: -1; right: max(var(--page-frame-gutter), calc((100% - var(--page-frame-max)) / 2 + var(--page-frame-gutter))); top: 50%; transform: translateY(-50%); height: 78%; width: auto; aspect-ratio: 2 / 3; object-fit: cover; border-radius: 12px; box-shadow: 0 24px 64px rgba(0, 0, 0, .7); }
.hero-shade { position: absolute; inset: 0; background: linear-gradient(90deg, rgba(7, 12, 14, .92), rgba(7, 12, 14, .62) 40%, rgba(7, 12, 14, .04) 80%), linear-gradient(0deg, rgba(7, 12, 14, .65), transparent 65%); z-index: -1; }
.poster-art .hero-shade { z-index: -1; }
.poster-art .hero-poster { z-index: 0; }
.hero-copy { position: relative; z-index: 1; width: 100%; max-width: var(--page-frame-max); margin: 0 auto; padding: 48px var(--page-frame-gutter); box-sizing: border-box; }
.mode-label { color: var(--hero-accent); font-size: 12px; line-height: 16px; font-weight: 600; letter-spacing: .08em; }
.hero-tmdb { display: inline-block; width: 70px; height: auto; margin-left: 14px; vertical-align: middle; }
.hero-copy h2 { font-size: 48px; line-height: 1; font-weight: 600; max-width: 680px; margin: 16px 0 24px; text-wrap: balance; overflow-wrap: anywhere; }
.hero-copy p { max-width: 640px; font-size: 16px; line-height: 24px; color: #d4d8d7; margin: 24px 0 32px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; text-wrap: pretty; }
.hero-meta { display: flex; flex-wrap: wrap; gap: 16px; font-size: 14px; line-height: 20px; color: #c4c8c7; }
.hero-meta .hero-rating { color: var(--hero-gold); }
.hero-actions { display: flex; align-items: center; gap: 20px; margin-top: 24px; }
.hero-actions > a { display: inline-flex; align-items: center; gap: 16px; background: var(--hero-gold); color: #141414; font-size: 16px; line-height: 24px; font-weight: 600; padding: 12px 16px; border-radius: 12px; text-decoration: none; transition: background 300ms cubic-bezier(.22, 1, .36, 1); }
.hero-actions > a:hover { background: var(--hero-accent); }
.hero-actions > a:focus-visible { outline: 2px solid var(--hero-accent); outline-offset: 4px; }
.hero-schedule { position: absolute; bottom: 24px; right: max(var(--page-frame-gutter), calc((100% - var(--page-frame-max)) / 2 + var(--page-frame-gutter))); font-size: 12px; line-height: 16px; color: #c9d0cc; }
@media (max-width: 1100px) { .hero-copy h2 { font-size: 36px; line-height: 40px; } }
@media (max-width: 767px) {
  .catalog-hero { min-height: 480px; align-items: flex-end; }
  .hero-art { object-position: 65% center; }
  .hero-shade { background: linear-gradient(0deg, rgba(7, 12, 14, .98), rgba(7, 12, 14, .75) 45%, rgba(7, 12, 14, .04) 95%); }
  .hero-poster { top: 24px; transform: none; height: 148px; right: var(--page-frame-gutter); }
  .hero-copy { padding-top: 160px; padding-bottom: 64px; }
  .hero-copy h2 { font-size: 30px; line-height: 36px; margin: 12px 0 16px; }
  .hero-copy p { font-size: 14px; line-height: 20px; -webkit-line-clamp: 3; margin: 16px 0 24px; }
  .hero-schedule { bottom: 24px; left: var(--page-frame-gutter); right: auto; }
  .hero-meta { font-size: 14px; gap: 12px; }
}
@media (prefers-reduced-motion: reduce) { .hero-actions > a { transition: none; } }
</style>
