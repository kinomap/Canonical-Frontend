<script setup lang="ts">
import { t } from '@/i18n'
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { apiClient } from '@/api/client'
import type { Comment } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { Check, X, Edit2, Trash2, Send, MessageCircle, UserRound, ChevronDown } from 'lucide-vue-next'
import { openAuthModal, showVerifyStep } from '@/composables/useAuthModal'
import UserAvatar from '@/components/UserAvatar.vue'

const props = defineProps<{
  targetId: string
  targetType: 'movie' | 'series'
}>()

const authStore = useAuthStore()
const { isAuthenticated, user: currentUser } = authStore

// Telegram-only accounts may intentionally have no public username.
function authorName(user?: { username?: string | null; display_name?: string | null } | null): string {
  const shown = user?.display_name?.trim()
  if (shown) return shown
  return user?.username ? `@${user.username}` : ''
}

const comments = ref<Comment[]>([])
const newComment = ref('')
const editingCommentId = ref<string | null>(null)
const editCommentText = ref('')
const commentError = ref<string | null>(null)
const isLoading = ref(true)
// 0.5.8 (Block 7): «Сначала новые» / «Сначала старые» (client-side order of the loaded list).
const sortOrder = ref<'new' | 'old'>('new')
const sortedComments = computed(() => [...comments.value].sort((a, b) => {
  const d = Date.parse(b.created_at) - Date.parse(a.created_at)
  return sortOrder.value === 'new' ? d : -d
}))
/** 0.5.8 (Block 6): the server's anti-spam answers, in plain Russian (never the raw text of the request). */
function commentProblem(err: unknown, fallback: string): string {
  // Duck-typed (an ApiError from the transport): status + structured detail.code.
  const e = (err && typeof err === 'object' ? err : {}) as { status?: number; detail?: { code?: string } }
  if (typeof e.status !== 'number') return fallback
  const code = String(e.detail?.code || '')
  const known: Record<string, string> = {
    COMMENT_EMPTY: 'Напишите текст комментария.',
    COMMENT_INVALID_CHARS: 'Комментарий содержит недопустимые символы.',
    COMMENT_TOO_LONG: 'Комментарий длиннее 1000 символов.',
    COMMENT_RATE_LIMIT: 'Слишком часто. Подождите немного и повторите.',
    COMMENT_DUPLICATE: 'Такой комментарий уже отправлен.',
    COMMENT_LINKS_FORBIDDEN: 'Ссылки в комментариях не допускаются.',
    EMAIL_UNVERIFIED: 'Подтвердите почту, чтобы оставлять комментарии.',
  }
  if (code === 'EMAIL_UNVERIFIED') showVerifyStep()
  if (known[code]) return known[code]
  if (e.status === 429) return known.COMMENT_RATE_LIMIT
  return fallback
}
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/
function askToSignIn() {
  openAuthModal({ reason: 'Войдите, чтобы оставить комментарий' })
}

// Anti-spam: one comment per COMMENT_COOLDOWN_MS from this block. The state is
// per instance, so the film and series blocks never hold each other up.
const COMMENT_COOLDOWN_MS = 4000
const isPosting = ref(false)
const cooldownLeft = ref(0)
let cooldownUntil = 0
let cooldownTimer: ReturnType<typeof setInterval> | undefined

function tickCooldown() {
  const left = cooldownUntil - Date.now()
  cooldownLeft.value = left > 0 ? Math.ceil(left / 1000) : 0
  if (left <= 0 && cooldownTimer !== undefined) {
    clearInterval(cooldownTimer)
    cooldownTimer = undefined
  }
}

function startCooldown() {
  cooldownUntil = Date.now() + COMMENT_COOLDOWN_MS
  if (cooldownTimer === undefined) cooldownTimer = setInterval(tickCooldown, 250)
  tickCooldown()
}

async function fetchComments() {
  try {
    const data = await apiClient.getComments(props.targetId, props.targetType)
    comments.value = data || []
  } catch (error) {
    console.error('Failed to fetch comments:', error)
  } finally {
    isLoading.value = false
  }
}

async function postComment() {
  if (!newComment.value.trim() || isPosting.value || cooldownLeft.value > 0) return
  if (authStore.needsEmailCode?.value) { showVerifyStep(); return }
  if (CONTROL.test(newComment.value)) { commentError.value = 'Комментарий содержит недопустимые символы.'; return }
  isPosting.value = true
  commentError.value = null
  try {
    const comment = await apiClient.postComment(props.targetId, props.targetType, newComment.value.trim())
    comments.value.unshift(comment)
    newComment.value = ''
    startCooldown()
  } catch (err: any) {
    console.error('Failed to post comment:', err)
    commentError.value = commentProblem(err, 'Не удалось отправить комментарий. Повторите попытку.')
  } finally {
    isPosting.value = false
  }
}

async function deleteComment(id: string) {
  if (!confirm('Удалить комментарий?')) return
  try {
    await apiClient.deleteComment(id) // Assuming delete works the same for both since ID is generic
    comments.value = comments.value.filter(c => c.id !== id)
  } catch (err: any) {
    console.error('Failed to delete comment:', err)
    commentError.value = commentProblem(err, 'Не удалось удалить комментарий.')
  }
}

function startEditComment(comment: Comment) {
  editingCommentId.value = comment.id
  editCommentText.value = comment.text
}

function cancelEditComment() {
  editingCommentId.value = null
  editCommentText.value = ''
}

async function saveEditComment(id: string) {
  if (!editCommentText.value.trim()) return
  try {
    const updated = await apiClient.updateComment(id, editCommentText.value) // Assuming update works the same
    const idx = comments.value.findIndex(c => c.id === id)
    if (idx !== -1) {
      comments.value[idx] = updated
    }
    editingCommentId.value = null
  } catch (err: any) {
    console.error('Failed to update comment:', err)
    commentError.value = commentProblem(err, 'Не удалось сохранить комментарий.')
  }
}

onMounted(() => {
  fetchComments()
})

watch(() => props.targetId, () => {
  isLoading.value = true
  fetchComments()
})

onBeforeUnmount(() => {
  if (cooldownTimer !== undefined) clearInterval(cooldownTimer)
})
</script>

<template>
  <section class="comments-section" data-testid="comments">
    <header class="comments-head">
      <h3 class="comments-title"><span class="comments-bar" aria-hidden="true"></span>Комментарии<span class="comments-count" data-testid="comments-count">{{ comments?.length || 0 }}</span></h3>
      <label class="comments-sort"><span class="visually-hidden">Порядок комментариев</span>
        <select v-model="sortOrder" data-testid="comments-sort"><option value="new">Сначала новые</option><option value="old">Сначала старые</option></select>
        <ChevronDown :size="16" aria-hidden="true" />
      </label>
    </header>

    <!-- Add Comment Box -->
    <div class="comment-input-area" v-if="isAuthenticated">
      <UserAvatar class="comment-avatar me" :user="currentUser" :size="36" />
      <div class="comment-form">
        <input
          type="text"
          v-model="newComment"
          placeholder="Оставьте комментарий"
          aria-label="Оставьте комментарий"
          class="comment-input"
          maxlength="1000"
          enterkeyhint="send"
          autocomplete="off"
          @keyup.enter="postComment"
        />
        <button v-if="newComment.trim()" type="button" class="post-btn" :disabled="isPosting || cooldownLeft > 0" :aria-busy="isPosting" aria-label="Отправить" @click="postComment"><Send :size="18" aria-hidden="true" /><span v-if="cooldownLeft > 0" class="post-cooldown" aria-hidden="true">· {{ cooldownLeft }}</span></button>
      </div>
    </div>
    <!-- 0.5.8: a guest sees the same row; a tap opens the sign-in window (no 401 requests in the background). -->
    <button v-else type="button" class="comment-input-area comment-guest" data-testid="comment-guest" @click="askToSignIn">
      <span class="comment-avatar guest" aria-hidden="true"><UserRound :size="20" /></span>
      <span class="comment-guest-input">Оставьте комментарий</span>
    </button>

    <!-- Inline comment error (non-auth failures only) -->
    <div v-if="commentError" class="inline-error" role="alert">
      <span>{{ commentError }}</span>
      <button class="close-error-btn" @click="commentError = null" :aria-label="t('Close error')">×</button>
    </div>

    <!-- Comments List -->
    <div class="comments-list">
      <template v-if="isLoading">
        <div v-for="i in 3" :key="i" class="comment-item skeleton-layout">
          <div class="comment-avatar player-skeleton"></div>
          <div class="comment-body">
            <div class="title-skeleton" style="width: 100px; height: 16px; margin-bottom: 8px;"></div>
            <div class="title-skeleton" style="width: 100%; height: 14px;"></div>
          </div>
        </div>
      </template>
      <template v-else>
        <div v-for="comment in sortedComments" :key="comment.id" class="comment-item">
          <UserAvatar class="comment-avatar" :user="comment.user" :size="36" />
          <div class="comment-body" v-if="editingCommentId !== comment.id">
            <div class="comment-header">
              <span v-if="authorName(comment.user)" class="comment-author">{{ authorName(comment.user) }}</span>
              <span class="comment-date">{{ new Date(comment.created_at).toLocaleDateString() }}</span>
            </div>
            <div class="comment-text">{{ comment.text }}</div>
          </div>
          <div class="comment-body edit-mode" v-else>
            <input type="text" v-model="editCommentText" class="comment-input edit-input" maxlength="1000" @keyup.enter="saveEditComment(comment.id)" />
            <div class="edit-actions">
              <button class="edit-save-btn" @click="saveEditComment(comment.id)"><Check :size="14" /> {{ t("Save") }}</button>
              <button class="edit-cancel-btn" @click="cancelEditComment"><X :size="14" /> {{ t("Cancel") }}</button>
            </div>
          </div>
          <div class="comment-admin" v-if="currentUser?.role === 'admin' || currentUser?.id === comment.user.id">
            <button v-if="editingCommentId !== comment.id" class="edit-btn" @click="startEditComment(comment)" :title="t('Edit comment')" :aria-label="t('Edit comment')"><Edit2 :size="16" /></button>
            <button class="delete-btn" @click="deleteComment(comment.id)" :title="t('Delete comment')" :aria-label="t('Delete comment')"><Trash2 :size="16" /></button>
          </div>
        </div>
        <div v-if="!comments?.length" class="no-comments" data-testid="no-comments"><MessageCircle :size="40" :stroke-width="1.2" aria-hidden="true" /><p>Комментариев пока нет. Будьте первым, кто поделится мнением!</p></div>
      </template>
    </div>
  </section>
</template>

<style scoped>
/* 0.5.8 (Block 7, tg-movie-ref.jpg): never wider than the screen (320–430 px); every row has min-width:0. */
.comments-section { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; }
.comments-section * { box-sizing: border-box; }
.comments-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 6px 0 16px; min-width: 0; }
.comments-title { display: inline-flex; align-items: center; gap: 10px; margin: 0; min-width: 0; font-size: 18px; line-height: 24px; font-weight: 800; color: #fff; }
.comments-bar { width: 4px; height: 20px; border-radius: 2px; background: #ffd23f; flex: none; }
.comments-count { display: inline-grid; place-items: center; min-width: 26px; height: 24px; padding: 0 8px; border-radius: 999px; background: #1c222a; color: #c9d0d6; font-size: 12px; font-weight: 700; }
.comments-sort { position: relative; display: inline-flex; align-items: center; flex: none; color: #c9d0d6; }
.comments-sort select { appearance: none; -webkit-appearance: none; min-height: 36px; padding: 0 24px 0 4px; border: 0; background: transparent; color: #d7dce1; font: inherit; font-size: 14px; cursor: pointer; }
.comments-sort svg { position: absolute; right: 2px; pointer-events: none; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

.comment-input-area { display: flex; align-items: center; gap: 12px; width: 100%; max-width: 100%; min-width: 0; margin: 0 0 20px; }
.comment-guest { padding: 0; border: 0; background: none; text-align: left; cursor: pointer; font: inherit; }
/* Layout box only: <UserAvatar> draws the picture or the initial itself. */
.comment-avatar { width: 36px; height: 36px; flex: none; border-radius: 50%; }
.comment-avatar.guest { display: grid; place-items: center; background: #1c222a; color: #8f99a3; }
.comment-form { position: relative; display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
.comment-input, .comment-guest-input { flex: 1 1 auto; width: 100%; min-width: 0; min-height: 40px; padding: 8px 2px; border: 0; border-bottom: 1px solid #39414b; border-radius: 0; background: transparent; color: #f5f6f7; font: inherit; font-size: 16px; outline: none; }
.comment-guest-input { display: flex; align-items: center; color: #7f8993; font-size: 15px; }
.comment-input::placeholder { color: #7f8993; }
.comment-input:focus { border-bottom-color: #ffd23f; }
.post-btn { position: relative; flex: none; display: grid; place-items: center; width: 40px; height: 40px; padding: 0; border: 0; border-radius: 50%; background: #ffd23f; color: #121212; cursor: pointer; }
.post-btn:disabled { opacity: .6; cursor: wait; }
.post-cooldown { position: absolute; top: -6px; right: -10px; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 9px; background: #1c222a; color: #ffd23f; font-size: 11px; line-height: 18px; text-align: center; white-space: nowrap; }
/* Phones (320–430 px): every field stays inside the screen. */
@media (max-width: 640px) { textarea,input{max-width:100%;min-width:0;box-sizing:border-box} }

.comments-list { display: grid; gap: 18px; min-width: 0; }
.comment-item { display: flex; gap: 12px; min-width: 0; }
.comment-body { flex: 1 1 auto; min-width: 0; }
.comment-header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin-bottom: 4px; min-width: 0; }
.comment-author { font-weight: 700; font-size: 14px; color: #f5f6f7; overflow-wrap: anywhere; }
.comment-date { font-size: 12px; color: #8f99a3; }
.comment-text { font-size: 14px; line-height: 21px; color: #d7dce1; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
.no-comments { display: grid; justify-items: center; gap: 10px; padding: 18px 8px 6px; color: #8f99a3; text-align: center; }
.no-comments p { margin: 0; max-width: 280px; font-size: 14px; line-height: 21px; }
.comment-admin { display: flex; gap: 2px; flex: none; }
.edit-btn, .delete-btn { display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: #8f99a3; cursor: pointer; }
.edit-btn:hover, .delete-btn:hover { background: #ffffff10; color: #fff; }
.edit-mode { display: grid; gap: 8px; }
.edit-input { width: 100%; }
.edit-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.edit-save-btn, .edit-cancel-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 6px 12px; border-radius: 999px; font: inherit; font-size: 13px; cursor: pointer; }
.edit-save-btn { border: 0; background: #ffd23f; color: #121212; font-weight: 700; }
.edit-cancel-btn { border: 1px solid #39414b; background: transparent; color: #d7dce1; }
.inline-error { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin: -8px 0 16px; padding: 10px 12px; border: 1px solid #713b4b; border-radius: 10px; background: #2b1720; color: #ffb8c5; font-size: 14px; overflow-wrap: anywhere; }
.close-error-btn { flex: none; width: 28px; height: 28px; border: 0; background: none; color: inherit; font-size: 18px; cursor: pointer; }
.player-skeleton { background: var(--ui-surface); }
.title-skeleton { border-radius: 6px; background: var(--ui-surface); }
</style>
