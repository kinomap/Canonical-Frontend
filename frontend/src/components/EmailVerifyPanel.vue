<script setup lang="ts">
/**
 * 0.5.8 (Block 5): the 6-digit code of a new e-mail account. Resend no sooner than every 60 s, a different address,
 * or × (the viewer stays signed in and can still watch KINOSOTA; comments, reactions, torrents wait for the code).
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { apiClient, ApiError } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { signupConfig } from '@/lib/signupConfig'
import TurnstileWidget from '@/components/TurnstileWidget.vue'
const emit = defineEmits<{ success: [] }>()
const auth = useAuthStore()
const code = ref(''), busy = ref(false), error = ref(''), notice = ref(''), wait = ref(60)
const changing = ref(false), newEmail = ref(''), siteKey = ref<string | null>(null), token = ref(''), widget = ref<InstanceType<typeof TurnstileWidget> | null>(null)
const address = computed(() => auth.user.value?.email || '')
let timer: ReturnType<typeof setInterval> | undefined
function countdown(seconds: number) {
  wait.value = Math.max(0, Math.round(seconds))
  clearInterval(timer)
  timer = setInterval(() => { if (wait.value > 0) wait.value--; else clearInterval(timer) }, 1000)
}
onMounted(async () => { countdown(60); siteKey.value = (await signupConfig()).turnstile_site_key })
onBeforeUnmount(() => clearInterval(timer))
function explain(e: unknown, fallback: string) {
  if (!(e instanceof ApiError)) return fallback
  const c = String(e.detail?.code || '')
  if (c === 'EMAIL_CODE_INVALID') return 'Неверный код.' + (typeof (e.detail as any)?.attempts_left === 'number' ? ` Осталось попыток: ${(e.detail as any).attempts_left}.` : '')
  if (c === 'EMAIL_CODE_EXPIRED') return 'Код истёк. Отправьте новый.'
  if (c === 'EMAIL_RESEND_WAIT') { countdown(Number((e.detail as any)?.retry_after) || 60); return 'Новый код можно запросить чуть позже.' }
  if (c === 'EMAIL_UNAVAILABLE') return 'Этот адрес нельзя использовать. Укажите другой.'
  if (c.startsWith('TURNSTILE')) return 'Проверка не пройдена. Попробуйте ещё раз.'
  if (e.status === 429) return 'Слишком много попыток. Повторите позже.'
  return fallback
}
async function verify() {
  if (busy.value || !/^\d{6}$/.test(code.value)) { error.value = 'Введите 6 цифр из письма.'; return }
  busy.value = true; error.value = ''
  try { await apiClient.verifyEmail(code.value); await auth.fetchCurrentUser(); emit('success') }
  catch (e) { error.value = explain(e, 'Не удалось проверить код. Повторите попытку.') }
  finally { busy.value = false }
}
async function resend() {
  if (busy.value || wait.value > 0) return
  busy.value = true; error.value = ''; notice.value = ''
  try { const r = await apiClient.resendEmailCode(token.value); countdown(r.resend_after || 60); notice.value = 'Новый код отправлен.' }
  catch (e) { error.value = explain(e, 'Не удалось отправить код.') }
  finally { busy.value = false; widget.value?.reset() }
}
async function change() {
  if (busy.value || !newEmail.value.trim()) return
  busy.value = true; error.value = ''; notice.value = ''
  try { const r = await apiClient.changeEmail(newEmail.value.trim(), token.value); await auth.fetchCurrentUser(); countdown(r.resend_after || 60); changing.value = false; code.value = ''; notice.value = 'Код отправлен на новый адрес.' }
  catch (e) { error.value = explain(e, 'Не удалось сменить адрес.') }
  finally { busy.value = false; widget.value?.reset() }
}
</script>
<template>
  <div class="email-verify" data-testid="email-verify">
    <p class="email-verify-lead">Мы отправили 6-значный код на <b>{{ address }}</b>. Код действует 10 минут.</p>
    <form v-if="!changing" class="auth-modal-form" @submit.prevent="verify">
      <label>Код из письма<input v-model="code" name="email-code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required class="code-input" @input="code = code.replace(/\D/g, '').slice(0, 6)" /></label>
      <p v-if="error" role="alert">{{ error }}</p><p v-else-if="notice" class="auth-notice" role="status">{{ notice }}</p>
      <button :disabled="busy">{{ busy ? 'Проверяем…' : 'Подтвердить' }}</button>
    </form>
    <form v-else class="auth-modal-form" @submit.prevent="change">
      <label>Новый адрес почты<input v-model="newEmail" type="email" inputmode="email" autocomplete="email" required maxlength="254" autocapitalize="off" /></label>
      <p v-if="error" role="alert">{{ error }}</p>
      <button :disabled="busy">Отправить код на этот адрес</button>
    </form>
    <TurnstileWidget ref="widget" :site-key="siteKey" :action="changing ? 'email-change' : 'email-resend'" @token="token = $event" />
    <div class="email-verify-actions">
      <button type="button" class="auth-text-btn" :disabled="busy || wait > 0" data-testid="email-resend" @click="resend">{{ wait > 0 ? `Отправить снова через ${wait} с` : 'Отправить код снова' }}</button>
      <button type="button" class="auth-text-btn" @click="changing = !changing; error = ''">{{ changing ? 'Ввести код' : 'Изменить адрес' }}</button>
    </div>
  </div>
</template>
