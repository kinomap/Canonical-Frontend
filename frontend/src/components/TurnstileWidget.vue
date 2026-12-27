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
let mountedKey: string | null = null
let mountedAction: string | null = null
let mounting = false
let disposed = false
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
function unmountWidget() {
  const w = window as unknown as { turnstile?: Turnstile }
  if (widgetId && w.turnstile) w.turnstile.remove(widgetId)
  widgetId = null
  mountedKey = null
  mountedAction = null
}
async function mount() {
  const action = props.action || 'register'
  if (disposed || !props.siteKey || !host.value || mounting) return
  if (widgetId && mountedKey === props.siteKey && mountedAction === action) return
  if (widgetId) { unmountWidget(); emit('token', '') }
  mounting = true
  const key = props.siteKey
  try {
    const api = await load()
    if (disposed || !api || !host.value || props.siteKey !== key || (props.action || 'register') !== action) return
    if (widgetId && mountedKey === key && mountedAction === action) return
    widgetId = api.render(host.value, {
      sitekey: key, action, theme: 'dark', appearance: 'interaction-only',
      callback: (t: string) => emit('token', t), 'expired-callback': () => emit('token', ''), 'error-callback': () => emit('token', ''),
    })
    mountedKey = key
    mountedAction = action
  } finally {
    mounting = false
  }
}
function reset() {
  const w = window as unknown as { turnstile?: Turnstile }
  if (widgetId && w.turnstile) w.turnstile.reset(widgetId)
  emit('token', '')
}
defineExpose({ reset })
onMounted(() => { void mount() })
watch(() => [props.siteKey, props.action, host.value] as const, ([key]) => {
  if (!key) { unmountWidget(); emit('token', ''); return }
  void mount()
}, { flush: 'post' })
onBeforeUnmount(() => { disposed = true; unmountWidget() })
</script>
<template><div v-if="siteKey" ref="host" class="turnstile" data-testid="turnstile"></div></template>
<style scoped>.turnstile{min-height:0;max-width:100%;overflow:hidden}</style>
