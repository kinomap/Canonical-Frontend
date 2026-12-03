<script setup lang="ts">
/** Language flag as inline SVG (never an emoji flag: old TV fonts draw those as empty boxes). `und` has no flag. */
defineProps<{ code: string }>()
</script>

<template>
  <svg v-if="code === 'ru'" class="tv-flag flag-ru" width="27" height="18" viewBox="0 0 9 6" aria-hidden="true" data-testid="tv-flag-ru"><rect width="9" height="2" fill="#fff" /><rect y="2" width="9" height="2" fill="#0039a6" /><rect y="4" width="9" height="2" fill="#d52b1e" /></svg>
  <svg v-else-if="code === 'uk'" class="tv-flag flag-uk" width="27" height="18" viewBox="0 0 9 6" aria-hidden="true" data-testid="tv-flag-uk"><rect width="9" height="3" fill="#0057b7" /><rect y="3" width="9" height="3" fill="#ffd700" /></svg>
  <svg v-else-if="code === 'en'" class="tv-flag flag-en" width="27" height="18" viewBox="0 0 60 30" preserveAspectRatio="xMidYMid slice" aria-hidden="true" data-testid="tv-flag-en"><rect width="60" height="30" fill="#012169" /><path d="M0 0L60 30M60 0L0 30" stroke="#fff" stroke-width="6" /><path d="M0 0L60 30M60 0L0 30" stroke="#c8102e" stroke-width="2" /><path d="M30 0V30M0 15H60" stroke="#fff" stroke-width="10" /><path d="M30 0V30M0 15H60" stroke="#c8102e" stroke-width="6" /></svg>
</template>

<style scoped>
.tv-flag { display: inline-block; flex: none; width: 1.5em; height: 1em; margin-right: 0.35em; border-radius: 2px; vertical-align: -0.12em; }
</style>
