<script setup lang="ts">
/**
 * «Unavailable». Default (the Telegram catalogue film page): the film is gone from the site — back to the catalogue,
 * rendered exactly as before. 0.5.9 `overlay` + `retry` (phones, TorrentPlayer's stage): the failover funnel ran dry
 * (or no live alternative) — drawn over the stage, one honest text and «Повторить».
 */
withDefaults(defineProps<{ overlay?: boolean; retry?: boolean; heading?: string; message?: string }>(), { overlay: false, retry: false, heading: '', message: '' })
defineEmits<{ retry: [] }>()
</script>
<template>
  <section class="playback-unavailable" :class="{ 'is-overlay': overlay }" role="alert" aria-labelledby="unavailable-title" :data-testid="overlay ? 'playback-unavailable' : undefined">
    <h2 id="unavailable-title">{{ heading || 'Фильм больше недоступен на сайте' }}</h2>
    <p>{{ message || 'Попробуйте позднее — возможно, он появится снова.' }}</p>
    <button v-if="retry" type="button" class="playback-unavailable__retry" data-testid="playback-unavailable-retry" @click="$emit('retry')">Повторить</button>
    <router-link v-else to="/movies">Вернуться в каталог</router-link>
  </section>
</template>
<style scoped>
.playback-unavailable{padding:clamp(24px,5vw,64px);background:#10171d;border:1px solid #b88d27;border-radius:12px;color:#eef2f6;display:flex;flex-direction:column;align-items:flex-start;gap:16px;min-height:240px;justify-content:center}.playback-unavailable h2{font-size:clamp(22px,3vw,30px);line-height:1.25;margin:0}.playback-unavailable p{margin:0;color:#c2cbd3;line-height:1.6}.playback-unavailable a{display:inline-flex;align-items:center;min-height:44px;color:#ffce40}.playback-unavailable a:focus-visible{outline:2px solid white;outline-offset:4px}
.playback-unavailable.is-overlay{position:absolute;inset:0;z-index:40;box-sizing:border-box;min-height:0;padding:16px 20px;gap:10px;border:0;border-radius:0;background:#0b1015;overflow:auto}.playback-unavailable.is-overlay h2{font-size:18px}.playback-unavailable.is-overlay p{font-size:14px;line-height:1.45}
.playback-unavailable__retry{min-height:44px;padding:0 20px;border:0;border-radius:8px;background:#ffce40;color:#10171d;font-weight:600;font-size:15px;cursor:pointer}.playback-unavailable__retry:focus-visible{outline:2px solid white;outline-offset:4px}
</style>
