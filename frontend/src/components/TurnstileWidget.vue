<script setup lang="ts">
/**
 * 0.5.8 (Block 5): Cloudflare Turnstile (invisible / managed bot check, no pictures). The site key comes from
 * GET /auth/signup-config; the token is single-use and verified server-to-server. No key = nothing rendered.
 * 0.6.6: if the Cloudflare script fails to load (onerror / 10 s timeout) or the widget reports an error, send ONE
 * anonymous beacon per component life (reason + action only) and show a quiet hint; the form itself keeps working.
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
let beaconSent = false
const loadFailed = ref(false)
const LOAD_TIMEOUT_MS = 10000
type BeaconReason = 'script_error' | 'load_timeout' | 'widget_error'
function beacon(reason: BeaconReason) {
  if (beaconSent) return
  beaconSent = true
  try {
    fetch('/api/v1/auth/turnstile-beacon', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason, action: props.action || 'register' }), keepalive: true,
    }).catch(() => {})
  } catch { /* the beacon must never break the form */ }
}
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
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), LOAD_TIMEOUT_MS) })
    const api = await Promise.race([load(), timeout])
    if (timer) clearTimeout(timer)
    if (api === 'timeout' || !api) {
      if (!disposed && props.siteKey === key) { loadFailed.value = true; beacon(api === 'timeout' ? 'load_timeout' : 'script_error') }
      return
    }
    loadFailed.value = false
    if (disposed || !host.value || props.siteKey !== key || (props.action || 'register') !== action) return
    if (widgetId && mountedKey === key && mountedAction === action) return
    widgetId = api.render(host.value, {
      sitekey: key, action, theme: 'dark', appearance: 'interaction-only',
      callback: (t: string) => emit('token', t), 'expired-callback': () => emit('token', ''), 'error-callback': () => { emit('token', ''); beacon('widget_error') },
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
<template>
  <div v-if="siteKey" ref="host" class="turnstile" data-testid="turnstile"></div>
  <p v-if="siteKey && loadFailed" class="turnstile-hint" role="status" data-testid="turnstile-hint">Проверка безопасности не загрузилась. Попробуйте обновить страницу.</p>
</template>
<style scoped>.turnstile{min-height:0;max-width:100%;overflow:hidden}.turnstile-hint{margin:6px 0 0;font-size:.85rem;opacity:.75}</style>
