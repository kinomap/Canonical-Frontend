<script setup lang="ts">
import { ref, watch, onMounted } from 'vue'
import { apiClient } from '@/api/client'
import type { MovieReaction } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { openAuthModal, showVerifyStep } from '@/composables/useAuthModal'
import { compactCount } from '@/lib/compactCount'

const props = defineProps<{
  targetId: string
  targetType: 'movie' | 'series'
}>()

const emit = defineEmits<{
  (e: 'update:reactions', reactions: MovieReaction[]): void
}>()

const authStore = useAuthStore()
const { isAuthenticated } = authStore

const reactions = ref<MovieReaction[]>([])
const isLoading = ref(true)

async function fetchReactions() {
  try {
    const data = await apiClient.getReactions(props.targetId, props.targetType)
    // Sort reactions nicely
    const rData = [...data].sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count
      return a.reaction_type.localeCompare(b.reaction_type)
    })
    reactions.value = rData
    emit('update:reactions', rData)
  } catch (error) {
    console.error('Failed to fetch reactions:', error)
  } finally {
    isLoading.value = false
  }
}

// Server toggles run one after another in click order: with one reaction per
// viewer the result depends on that order.
let pendingToggle: Promise<void> = Promise.resolve()

/** 0.5.8: a guest's tap opens the sign-in window and the reaction is set right after; a new account confirms its e-mail first. */
function tap(reaction_type: string) {
  if (!isAuthenticated.value) { openAuthModal({ reason: 'Войдите, чтобы поставить реакцию', then: async () => { await fetchReactions(); const r = reactions.value.find(x => x.reaction_type === reaction_type); if (!r?.user_reacted) await toggleReaction(reaction_type) } }); return }
  if (authStore.needsEmailCode?.value) { showVerifyStep(); return }
  void toggleReaction(reaction_type)
}

async function toggleReaction(reaction_type: string) {
  if (!isAuthenticated.value) return

  // Optimistic update. One reaction per viewer: a new pick takes the previous
  // one back, the same pick again removes it.
  for (const other of reactions.value) {
    if (other.reaction_type !== reaction_type && other.user_reacted) {
      other.user_reacted = false
      other.count = Math.max(0, other.count - 1)
    }
  }
  const r = reactions.value.find(x => x.reaction_type === reaction_type)
  if (r) {
    if (r.user_reacted) {
      r.count = Math.max(0, r.count - 1)
      r.user_reacted = false
    } else {
      r.count++
      r.user_reacted = true
    }
  } else {
    reactions.value.push({
      reaction_type,
      count: 1,
      user_reacted: true
    })
  }

  const targetId = props.targetId
  const targetType = props.targetType
  const request = pendingToggle
    .then(() => apiClient.toggleReaction(targetId, targetType, reaction_type))
    .then(() => {}, async (err) => {
      console.error("Failed to toggle reaction", err)
      // Show the server's state again: it may differ from the optimistic one.
      if (targetId === props.targetId) await fetchReactions()
    })
  pendingToggle = request
  await request
}

onMounted(() => {
  fetchReactions()
})

watch(() => props.targetId, () => {
  isLoading.value = true
  fetchReactions()
})
</script>

<template>
  <div class="reactions-bar" role="group" aria-label="Реакции">
    <template v-if="isLoading">
      <div v-for="i in 5" :key="i" class="reaction-btn skeleton-btn">
        <div class="reactions-skeleton"></div>
      </div>
    </template>
    <template v-else>
      <button
        v-for="r in reactions"
        :key="r.reaction_type"
        type="button"
        class="reaction-btn"
        :class="{ 'active': r.user_reacted }"
        :aria-pressed="r.user_reacted"
        :aria-label="`${r.reaction_type} ${r.count}`"
        @click="tap(r.reaction_type)"
      >
        <span class="reaction-emoji" aria-hidden="true">{{ r.reaction_type }}</span>
        <span class="reaction-count">{{ compactCount(r.count) }}</span>
      </button>
    </template>
  </div>
</template>

<style scoped>
/* 0.5.8 (Block 7, tg-movie-ref.jpg): one compact row; 5 pills fit 390 px, at 320 px the row scrolls inside itself. */
.reactions-bar {
  display: flex;
  gap: 8px;
  flex-wrap: nowrap;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}
.reactions-bar::-webkit-scrollbar { display: none; }

.reaction-btn {
  flex: 1 1 0;
  min-width: 58px;
  max-width: 120px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 40px;
  padding: 0 10px;
  background: var(--ui-raised);
  background: #151a21;
  border: 1px solid #262d36;
  border-radius: 999px;
  cursor: pointer;
  transition: border-color .15s ease, background .15s ease;
  color: #d9dee3;
  font-size: 14px;
  font-weight: 600;
  white-space: nowrap;
}
.reaction-emoji { font-size: 17px; line-height: 1; }
.reaction-count { font-variant-numeric: tabular-nums; }
.reaction-btn:hover { border-color: #3a434e; }
.reaction-btn.active { border-color: #ffd23f; color: #ffd23f; background: #ffd23f12; }
.reaction-btn:focus-visible { outline: 2px solid #ffd23f; outline-offset: 2px; }

.skeleton-btn {
  border-color: transparent;
  background: transparent;
  padding: 0;
}
.reactions-skeleton {
  width: 100%;
  height: 40px;
  border-radius: 999px;
  background: var(--ui-surface);
  background-size: 200% 100%;
  animation: shimmer 1.6s infinite;
}
@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
@media (max-width: 359px) { .reaction-btn { min-width: 56px; padding: 0 8px; gap: 4px; font-size: 13px; } }
</style>
