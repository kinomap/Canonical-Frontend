<script setup lang="ts">
/**
 * 0.5.8 (Block 7): «Поделиться». Phones: the system share sheet (navigator.share); elsewhere the link is copied with a
 * short «Ссылка скопирована» toast. The link is the page's own address (no domain in code).
 */
import { Link2 } from 'lucide-vue-next'
import { showToast } from '@/lib/toast'
const props = defineProps<{ title: string; url?: string }>()
async function copy(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true } catch { /* fall through */ }
  try {
    const area = document.createElement('textarea')
    area.value = text; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0'
    document.body.appendChild(area); area.select(); const ok = document.execCommand('copy'); area.remove(); return ok
  } catch { return false }
}
async function share() {
  const url = props.url || window.location.href.split('#')[0]
  const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void>; canShare?: (d: ShareData) => boolean }
  const data: ShareData = { title: props.title, url }
  if (typeof nav.share === 'function' && (!nav.canShare || nav.canShare(data))) {
    try { await nav.share(data); return } catch (e) { if ((e as DOMException)?.name === 'AbortError') return }
  }
  showToast((await copy(url)) ? 'Ссылка скопирована' : 'Не удалось скопировать ссылку', 2500)
}
</script>
<template>
  <button type="button" class="tg-round-btn" data-testid="share-button" aria-label="Поделиться" title="Поделиться" @click="share"><Link2 :size="20" :stroke-width="1.9" aria-hidden="true" /></button>
</template>
