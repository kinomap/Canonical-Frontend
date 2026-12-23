<script setup lang="ts">
/**
 * 0.5.8 (Block 5): Cloudflare Turnstile (invisible / managed bot check, no pictures). The site key comes from
 * GET /auth/signup-config; the token is single-use and verified server-to-server. No key = nothing rendered.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
const props = defineProps<{ siteKey: string | null; action?: string }>()
const emit = defineEmits<{ token: [value: string] }>()
const host = ref<HTMLElement | null>(null)
let widgetId: string | null = null
type Turnstile = { render: (el: HTMLElement, o: Record<string, unknown>) => string; reset: (id: string) => void; remove: (id: string) => void }
const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
let loading: Promise<Turnstile | null> | null = null
function load(): Promise<Turnstile | null> {
  const w = window as unknown as { turnstile?: Turnstile }
  if (w.turnstile) return Promise.resolve(w.turnstile)
  if (!loading) loading = new Promise(resolve => {
    const s = document.createElement('script')
    s.src = SCRIPT; s.async = true; s.defer = true
    s.onload = () => resolve(w.turnstile || null)
    s.onerror = () => { loading = null; resolve(null) }
    document.head.appendChild(s)
  })
  return loading
}
async function mount() {
  if (!props.siteKey || !host.value) return
  const api = await load()
  if (!api || !host.value) return
  widgetId = api.render(host.value, {
    sitekey: props.siteKey, action: props.action || 'signup', theme: 'dark', appearance: 'interaction-only',
    callback: (t: string) => emit('token', t), 'expired-callback': () => emit('token', ''), 'error-callback': () => emit('token', ''),
  })
}
function reset() {
  const w = window as unknown as { turnstile?: Turnstile }
  if (widgetId && w.turnstile) w.turnstile.reset(widgetId)
  emit('token', '')
}
defineExpose({ reset })
onMounted(mount)
watch(() => props.siteKey, () => { void mount() })
onBeforeUnmount(() => { const w = window as unknown as { turnstile?: Turnstile }; if (widgetId && w.turnstile) w.turnstile.remove(widgetId) })
</script>
<template><div v-if="siteKey" ref="host" class="turnstile" data-testid="turnstile"></div></template>
<style scoped>.turnstile{min-height:0;max-width:100%;overflow:hidden}</style>
