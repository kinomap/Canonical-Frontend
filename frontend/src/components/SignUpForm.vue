<script setup lang="ts">
/** 0.5.8 (Blocks 2, 5): registration inside the sign-in window (+ Turnstile when the server has keys). */
import { onMounted, ref } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { registrationErrorCode } from '@/utils/registrationError'
import { messageText } from '@/i18n'
import { ApiError } from '@/api/client'
import { signupConfig } from '@/lib/signupConfig'
import TurnstileWidget from '@/components/TurnstileWidget.vue'
const emit = defineEmits<{ success: []; verify: [] }>()
const auth = useAuthStore()
const username = ref(''), email = ref(''), password = ref(''), confirm = ref(''), busy = ref(false), error = ref('')
const siteKey = ref<string | null>(null), token = ref(''), widget = ref<InstanceType<typeof TurnstileWidget> | null>(null)
onMounted(async () => { siteKey.value = (await signupConfig()).turnstile_site_key })
async function submit() {
  if (busy.value) return
  error.value = ''
  if (password.value !== confirm.value) { error.value = 'Пароли не совпадают.'; return }
  if (siteKey.value && !token.value) { error.value = 'Подождите секунду: идёт проверка, что вы не робот.'; return }
  busy.value = true
  try {
    const resp = await auth.register(username.value.trim(), email.value.trim(), password.value, token.value)
    password.value = ''; confirm.value = ''
    if (resp.user?.email_verification_required && resp.user?.email_verified === false) emit('verify')
    else emit('success')
  } catch (e) {
    const code = e instanceof ApiError ? String(e.detail?.code || '') : ''
    error.value = code.startsWith('TURNSTILE') ? 'Проверка не пройдена. Попробуйте ещё раз.' : messageText(registrationErrorCode(e instanceof ApiError ? e.status : undefined))
    widget.value?.reset()
  } finally { busy.value = false }
}
</script>
<template>
  <form class="auth-modal-form" data-testid="signup-form" @submit.prevent="submit">
    <label>Имя пользователя<input v-model="username" name="username" autocomplete="username" required minlength="3" maxlength="50" pattern="[A-Za-z0-9_.\-]+" autocapitalize="off" /></label>
    <label>Электронная почта<input v-model="email" name="email" type="email" autocomplete="email" required maxlength="254" inputmode="email" autocapitalize="off" /></label>
    <label>Пароль (15–128 символов)<input v-model="password" name="new-password" type="password" autocomplete="new-password" required minlength="15" maxlength="128" /></label>
    <label>Повторите пароль<input v-model="confirm" name="confirm-password" type="password" autocomplete="new-password" required minlength="15" maxlength="128" /></label>
    <TurnstileWidget ref="widget" :site-key="siteKey" action="register" @token="token = $event" />
    <p v-if="error" role="alert">{{ error }}</p>
    <button :disabled="busy">{{ busy ? 'Создаём…' : 'Зарегистрироваться' }}</button>
  </form>
</template>
