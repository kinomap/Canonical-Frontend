<script setup lang="ts">
/**
 * 0.5.8 (Block 7): «🔖 Кинотека» for KINOSOTA (Telegram catalogue) films and series, on the EXISTING
 * /api/v1/account/library/catalog/(movie|series)/<uuid> API (source=catalog; the torrent Kinoteka is not touched).
 * A guest gets the sign-in window and the title is saved right after signing in.
 */
import { computed, ref, watch } from 'vue'
import { Bookmark } from 'lucide-vue-next'
import { libraryApi, type CatalogKind } from '@/api/library'
import { ApiError } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { openAuthModal } from '@/composables/useAuthModal'
import { showToast } from '@/lib/toast'
const props = defineProps<{ kind: CatalogKind; id: string }>()
const auth = useAuthStore()
const saved = ref(false), busy = ref(false), known = ref(false)
const label = computed(() => saved.value ? 'Удалить из кинотеки' : 'Добавить в кинотеку')
const key = computed(() => `${props.kind}:${props.id}`)
let version = 0
async function load() {
  const v = ++version; known.value = false; saved.value = false
  // A guest never asks the account API (no 401 noise): the bookmark simply offers sign-in.
  if (!auth.isAuthenticated.value || !props.id) return
  try { const r = await libraryApi.membership([key.value], 'catalog'); if (v === version) { saved.value = r.saved.includes(key.value); known.value = true } }
  catch { /* the button still works: a click sets the state explicitly */ }
}
watch(() => [props.kind, props.id, auth.token.value, auth.user.value?.id], load, { immediate: true })
async function set(value: boolean) {
  ++version  // an older membership answer must not overwrite this explicit change
  busy.value = true
  try { const r = await libraryApi.set(props.kind, props.id, value, 'catalog'); saved.value = r.saved; known.value = true; showToast(r.saved ? 'Добавлено в кинотеку' : 'Удалено из кинотеки', 2500) }
  catch (e) {
    if (e instanceof ApiError && e.status === 401) { ask(); return }
    showToast(e instanceof ApiError && e.status === 409 ? e.message : 'Не удалось сохранить. Попробуйте ещё раз.', 4000)
  } finally { busy.value = false }
}
function ask() { openAuthModal({ reason: 'Войдите, чтобы добавить в кинотеку', then: () => set(true) }) }
function toggle() {
  if (busy.value) return
  if (!auth.isAuthenticated.value) { ask(); return }
  void set(!saved.value)
}
</script>
<template>
  <button type="button" class="tg-round-btn" :class="{ 'is-saved': saved }" data-testid="catalog-library-button" :aria-pressed="saved" :aria-busy="busy" :disabled="busy" :aria-label="label" :title="label" @click="toggle"><Bookmark :size="20" :stroke-width="1.9" :fill="saved ? 'currentColor' : 'none'" aria-hidden="true" /></button>
</template>
