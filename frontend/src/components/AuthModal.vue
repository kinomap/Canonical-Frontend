<script setup lang="ts">
/**
 * 0.5.8 (Block 2): the single sign-in / sign-up window over the current page (useAuthModal). Tabs «Вход» ↔
 * «Регистрация», Telegram sign-in, an explicit × (plus Esc and a tap outside the card). Closing keeps the viewer on
 * the same page; a successful sign-in (confirmed by /auth/me) closes it and continues the interrupted action.
 */
import { computed, ref } from 'vue'
import { X } from 'lucide-vue-next'
import SignInForm from '@/components/SignInForm.vue'
import SignUpForm from '@/components/SignUpForm.vue'
import EmailVerifyPanel from '@/components/EmailVerifyPanel.vue'
import { useDialog } from '@/useDialog'
import { useAuthStore } from '@/stores/auth'
import { closeAuthModal, completeAuthModal, setAuthTab, showVerifyStep, useAuthModal } from '@/composables/useAuthModal'
const { state } = useAuthModal()
const auth = useAuthStore()
const card = ref<HTMLElement | null>(null)
useDialog(() => state.value.open, card, () => closeAuthModal())
const title = computed(() => state.value.verify ? 'Подтвердите почту'
  : state.value.expired ? 'Войдите, чтобы продолжить'
  : state.value.tab === 'register' ? 'Регистрация' : 'Вход в KINOSOTA')
const lead = computed(() => state.value.verify ? ''
  : state.value.reason || (state.value.expired ? 'Сессия завершилась. Войдите снова: вы останетесь на этой странице.' : ''))
async function signedIn() {
  // The account is confirmed by /auth/me (SignInForm / SocialLogin already fetched it).
  if (!auth.user.value) await auth.fetchCurrentUser()
  if (!auth.user.value) return
  if (auth.needsEmailCode.value) { showVerifyStep(); return }
  await completeAuthModal()
}
function overlayClick(event: MouseEvent) { if (event.target === event.currentTarget) closeAuthModal() }
</script>
<template>
  <Teleport to="body">
    <div v-if="state.open" class="auth-modal-overlay" data-testid="auth-modal" @click="overlayClick">
      <section ref="card" class="auth-modal-card" role="dialog" aria-modal="true" aria-labelledby="auth-modal-title" tabindex="-1">
        <header class="auth-modal-head">
          <h2 id="auth-modal-title">{{ title }}</h2>
          <button type="button" class="auth-modal-close" aria-label="Закрыть" data-testid="auth-modal-close" @click="closeAuthModal()"><X :size="22" aria-hidden="true" /></button>
        </header>
        <p v-if="lead" class="auth-modal-lead">{{ lead }}</p>
        <EmailVerifyPanel v-if="state.verify" @success="completeAuthModal()" />
        <template v-else>
          <div class="auth-modal-tabs" role="tablist" aria-label="Вход или регистрация">
            <button type="button" role="tab" data-testid="auth-tab-login" :aria-selected="state.tab === 'login'" :class="{ active: state.tab === 'login' }" @click="setAuthTab('login')">Вход</button>
            <button type="button" role="tab" data-testid="auth-tab-register" :aria-selected="state.tab === 'register'" :class="{ active: state.tab === 'register' }" @click="setAuthTab('register')">Регистрация</button>
          </div>
          <SignInForm v-if="state.tab === 'login'" @success="signedIn" />
          <SignUpForm v-else @success="signedIn" @verify="showVerifyStep()" />
        </template>
      </section>
    </div>
  </Teleport>
</template>
<style>
.auth-modal-overlay{position:fixed;inset:0;z-index:10001;display:flex;align-items:flex-start;justify-content:center;padding:max(16px,env(safe-area-inset-top)) 12px max(16px,env(safe-area-inset-bottom));background:#020609d1;backdrop-filter:blur(10px);overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;box-sizing:border-box}
@media (min-height:700px){.auth-modal-overlay{align-items:center}}
.auth-modal-card{position:relative;box-sizing:border-box;width:min(100%,440px);margin:auto 0;padding:20px 18px 22px;border:1px solid #3a3424;border-radius:20px;background:radial-gradient(at 100% 0,#55411a33,transparent 60%),#10161b;box-shadow:0 24px 96px #000a;color:#f5f6f7;outline:none}
.auth-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 6px}
.auth-modal-head h2{margin:0;font-size:21px;line-height:28px;min-width:0;overflow-wrap:anywhere}
.auth-modal-close{flex:none;display:grid;place-items:center;width:44px;height:44px;margin:-8px -8px -8px 0;border:0;border-radius:50%;background:transparent;color:#c9d0d6;cursor:pointer}
.auth-modal-close:hover,.auth-modal-close:focus-visible{background:#ffffff14;color:#fff;outline:none}
.auth-modal-lead{margin:0 0 14px;color:#bec6cf;font-size:14px;line-height:21px}
.auth-modal-tabs{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:4px;margin:8px 0 18px;border-radius:12px;background:#0b1116;border:1px solid #232b31}
.auth-modal-tabs button{min-height:40px;border:0;border-radius:9px;background:transparent;color:#aeb7bf;font:inherit;font-weight:600;cursor:pointer}
.auth-modal-tabs button.active{background:#1c242b;color:#ffd84d;box-shadow:inset 0 0 0 1px #ffd84d55}
.auth-modal-form{display:grid;gap:14px;text-align:left}
.auth-modal-form label{display:grid;gap:8px;font-size:14px;color:#c4cbd1;min-width:0}
.auth-modal-form input{box-sizing:border-box;width:100%;min-width:0;min-height:48px;padding:12px;background:#0b1116;border:1px solid #52606b;border-radius:10px;color:#fff;font-size:16px}
.auth-modal-form button{min-height:48px;padding:12px 16px;border:1px solid #ffe15c;border-radius:10px;background:linear-gradient(120deg,#ffe65c,#ffc400);color:#141414;font:inherit;font-weight:700;cursor:pointer}
.auth-modal-form button:disabled{opacity:.65;cursor:wait}
.auth-modal-form [role=alert]{color:#ffbaba;margin:0;font-size:14px}
.auth-notice{color:#9fe0b8;margin:0;font-size:14px}
.code-input{letter-spacing:.5em;font-size:22px!important;text-align:center;font-variant-numeric:tabular-nums}
.email-verify-lead{margin:0 0 14px;color:#c9d0d6;font-size:14px;line-height:21px;overflow-wrap:anywhere}
.email-verify-actions{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;margin-top:12px}
.auth-text-btn{min-height:40px;padding:8px 4px;border:0;background:none;color:#ffd84d;font:inherit;font-size:14px;text-decoration:underline;cursor:pointer}
.auth-text-btn:disabled{color:#7d858c;text-decoration:none;cursor:default}
</style>
