<script setup lang="ts">
// 0.6.6 Domain Center hub: six external services, keys without restart, reversible pauses,
// migration checklists. Read-only GET /services-health (credential-free); writes go through
// the CAS endpoints (expected_revision). Secrets are only ever typed in, never displayed.
import axios from 'axios'
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { bannerLevel, boolBadge, countsText, domainStatusLabel, pauseText, statusMeta, stepIcon } from '../lib/servicesHub'

const props = defineProps<{ view: 'hub' | 'checklist' | 'domains' }>()
const emit = defineEmits<{ (e: 'go-domains'): void; (e: 'go-hub'): void }>()
const headers = () => ({ Authorization: `Bearer ${localStorage.getItem('admin_token') || ''}` })
const base = '/api/v1/admin/domains'
const hub = ref<any>(null)
const loading = ref(false)
const hubError = ref('')
let timer: ReturnType<typeof setInterval> | undefined
const card = (id: string) => hub.value?.services?.find((s: any) => s.id === id) || null
const sc = computed(() => card('showcase'))
const tsCard = computed(() => card('turnstile'))
const emCard = computed(() => card('email_resend'))
const level = computed(() => bannerLevel(hub.value?.overall))
const errText = (e: any, fallback: string) =>
  e?.response?.data?.detail?.message || e?.response?.data?.message || fallback

async function loadHub(refresh = false) {
  loading.value = true
  try {
    hub.value = (await axios.get(`${base}/services-health`, { headers: headers(), params: refresh ? { refresh: true } : {} })).data
    hubError.value = ''
  } catch (e: any) {
    hubError.value = errText(e, 'Не удалось получить состояние служб.')
  } finally { loading.value = false }
}

// ---------------------------------------------------------------- Turnstile
const ts = reactive({ revision: 0, source: '', siteKey: '', secretKey: '', reason: '', busy: false, message: '', error: '' })
async function loadTurnstile() {
  try { const { data } = await axios.get(`${base}/turnstile`, { headers: headers() }); ts.revision = data.revision; ts.source = data.source } catch { /* hub shows the error */ }
}
async function tsWrite(run: () => Promise<any>, ok: string) {
  ts.busy = true; ts.message = ''; ts.error = ''
  try { const { data } = await run(); ts.revision = data.revision; ts.source = data.source; ts.message = ok; ts.secretKey = ''; await loadHub(true) }
  catch (e: any) { ts.error = errText(e, 'Не удалось применить изменения Turnstile.'); await loadTurnstile() }
  finally { ts.busy = false }
}
const saveTurnstile = () => tsWrite(() => axios.put(`${base}/turnstile`, { expected_revision: ts.revision, site_key: ts.siteKey.trim(), secret_key: ts.secretKey.trim() }, { headers: headers() }), 'Ключи Turnstile сохранены и действуют сразу.')
const turnstileFromEnv = () => tsWrite(() => axios.put(`${base}/turnstile`, { expected_revision: ts.revision, use_environment: true }, { headers: headers() }), 'Используются ключи из backend.env.')
function pauseTurnstile(minutes: 60 | 360 | null) {
  const span = minutes === null ? 'до ручного включения' : minutes === 60 ? 'на 1 час' : 'на 6 часов'
  if (!window.confirm(`Отключить Turnstile ${span}? Формы регистрации и входа будут работать без проверки «я не робот». Остальные лимиты останутся.`)) return
  return tsWrite(() => axios.post(`${base}/turnstile/pause`, { expected_revision: ts.revision, paused: true, duration_minutes: minutes, reason: ts.reason }, { headers: headers() }), `Turnstile на паузе ${span}.`)
}
const resumeTurnstile = () => tsWrite(() => axios.post(`${base}/turnstile/pause`, { expected_revision: ts.revision, paused: false }, { headers: headers() }), 'Защита Turnstile снова включена.')

// ---------------------------------------------------------------- E-mail / Resend
const em = reactive({ revision: 0, provider: 'resend', apiKey: '', fromAddress: '', fromName: 'KINOSOTA', replyTo: '', requireVerification: true,
  testTo: '', busy: false, message: '', error: '', verify: null as any })
async function loadEmail() {
  try {
    const { data } = await axios.get(`${base}/email`, { headers: headers() })
    Object.assign(em, { revision: data.revision, provider: data.provider === 'resend' ? 'resend' : 'disabled', fromAddress: data.from_address || '',
      fromName: data.from_name || 'KINOSOTA', replyTo: data.reply_to || '', requireVerification: !!data.require_email_verification })
  } catch { /* hub shows the error */ }
}
async function emWrite(run: () => Promise<any>, ok: string) {
  em.busy = true; em.message = ''; em.error = ''
  try { const { data } = await run(); if (data?.revision !== undefined) em.revision = data.revision; em.message = ok; em.apiKey = ''; await loadHub(true) }
  catch (e: any) { em.error = errText(e, 'Не удалось применить настройки почты.'); await loadEmail() }
  finally { em.busy = false }
}
async function verifyEmail() {
  em.busy = true; em.message = ''; em.error = ''; em.verify = null
  try {
    const body: any = { from_address: em.fromAddress.trim() || null }
    if (em.apiKey.trim()) body.api_key = em.apiKey.trim()
    em.verify = (await axios.post(`${base}/email/verify`, body, { headers: headers() })).data
  } catch (e: any) { em.verify = e?.response?.data?.verified === false ? e.response.data : null; em.error = errText(e, 'Resend не принял ключ.') }
  finally { em.busy = false }
}
const saveEmail = () => emWrite(() => axios.put(`${base}/email`, {
  expected_revision: em.revision, provider: em.provider, from_address: em.fromAddress.trim(), from_name: em.fromName.trim(),
  reply_to: em.replyTo.trim(), require_email_verification: em.requireVerification, ...(em.apiKey.trim() ? { api_key: em.apiKey.trim() } : {}),
}, { headers: headers() }), 'Настройки почты сохранены и действуют сразу.')
function pauseVerification(minutes: 60 | 360 | null) {
  const span = minutes === null ? 'до ручного включения' : minutes === 60 ? 'на 1 час' : 'на 6 часов'
  if (!window.confirm(`Приостановить подтверждение почты ${span}? Новые аккаунты будут создаваться без кода из письма.`)) return
  return emWrite(() => axios.post(`${base}/email/verification-pause`, { expected_revision: em.revision, paused: true, duration_minutes: minutes }, { headers: headers() }), `Подтверждение почты на паузе ${span}.`)
}
const resumeVerification = () => emWrite(() => axios.post(`${base}/email/verification-pause`, { expected_revision: em.revision, paused: false }, { headers: headers() }), 'Подтверждение почты снова включено.')
const sendTest = () => emWrite(() => axios.post(`${base}/email/test`, { to: em.testTo.trim() }, { headers: headers() }), `Тестовое письмо отправлено на ${em.testTo.trim()}.`)

function goCard(id: string) {
  emit('go-hub')
  setTimeout(() => document.getElementById(`hub-card-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)
}

onMounted(async () => {
  await Promise.all([loadHub(), loadTurnstile(), loadEmail()])
  timer = setInterval(() => { if (!document.hidden) loadHub(false) }, 60000)
})
onBeforeUnmount(() => { if (timer) clearInterval(timer) })
defineExpose({ loadHub })
</script>

<template>
  <div class="services-hub" data-test="services-hub">
    <template v-if="props.view === 'hub'">
      <div class="hub-banner" :class="`hub-banner-${level}`" data-test="hub-banner">
        <div><b>{{ countsText(hub?.counts) }}</b><small v-if="hub?.checked_at"> · проверено {{ new Date(hub.checked_at).toLocaleTimeString('ru-RU') }}{{ hub.cached ? ' (кэш)' : '' }}</small></div>
        <button type="button" :disabled="loading" @click="loadHub(true)">{{ loading ? 'Проверяем…' : 'Проверить сейчас' }}</button>
      </div>
      <p v-if="hubError" class="error">{{ hubError }}</p>
      <div v-if="hub?.restart_required" class="hub-banner hub-banner-warning" data-test="restart-banner">
        <div><b>Нужен перезапуск backend с новым env.</b><div v-for="r in hub.restart_reasons" :key="r">{{ r }}</div><small>Автоматически ничего не меняется.</small></div>
      </div>
      <div v-if="tsCard?.paused" class="hub-banner hub-banner-paused" data-test="turnstile-pause-banner">
        <div><b>Turnstile на паузе</b> {{ pauseText(tsCard.paused_until) }}<span v-if="tsCard.pause_reason"> · {{ tsCard.pause_reason }}</span></div>
        <button type="button" :disabled="ts.busy" @click="resumeTurnstile">Включить защиту сейчас</button>
      </div>
      <div v-if="emCard?.verification_paused" class="hub-banner hub-banner-paused" data-test="email-pause-banner">
        <div><b>Подтверждение почты на паузе</b> {{ pauseText(emCard.verification_paused_until) }}</div>
        <button type="button" :disabled="em.busy" @click="resumeVerification">Включить подтверждение</button>
      </div>

      <div class="hub-grid">
        <article v-for="c in hub?.services || []" :id="`hub-card-${c.id}`" :key="c.id" class="hub-card" :class="statusMeta(c.status).cls" :data-test="`hub-card-${c.id}`">
          <header><span class="hub-dot" :class="statusMeta(c.status).cls">{{ statusMeta(c.status).icon }}</span><h3>{{ c.title }}</h3><span class="hub-status">{{ statusMeta(c.status).label }}</span></header>
          <p class="hub-summary">{{ c.summary }}</p>

          <template v-if="c.id === 'cloudflare_dns'">
            <dl><dt>Токен</dt><dd>{{ c.configured ? 'задан' : 'не задан' }} · источник: {{ c.source }} · ревизия {{ c.revision }}</dd>
              <dt>Зоны</dt><dd>{{ c.zones.map((z: any) => `${z.name} (${z.status})`).join(', ') || '—' }}</dd>
              <dt>Proxied</dt><dd :class="c.proxied_warnings.length ? 'hub-error' : ''">{{ c.proxied_warnings.length ? c.proxied_warnings.join(', ') : (c.records_checked ? 'нет, всё DNS Only' : 'нет данных') }}</dd></dl>
            <details><summary>Сменить Cloudflare API Token</summary><slot name="cloudflare-token" /></details>
          </template>

          <template v-else-if="c.id === 'showcase'">
            <dl><dt>Домен</dt><dd>{{ c.primary_domain || '—' }}<span v-if="c.mirrors.length"> · зеркала: {{ c.mirrors.join(', ') }}</span></dd>
              <dt>DNS</dt><dd>{{ c.dns_ips.join(', ') || 'нет ответа' }} → ожидается {{ c.expected_ip || '—' }} <span :class="boolBadge(c.dns_matches_ip).cls">{{ boolBadge(c.dns_matches_ip).text }}</span></dd>
              <dt>Облако</dt><dd>{{ c.dns_proxied === null ? 'нет данных' : (c.dns_proxied ? 'Proxied (оранжевое)' : 'DNS Only') }}</dd>
              <dt>AUTH_PUBLIC_URL</dt><dd>{{ c.auth_public_url || '—' }} <span :class="boolBadge(c.auth_url_matches_domain).cls">{{ boolBadge(c.auth_url_matches_domain).text }}</span></dd></dl>
            <button type="button" @click="emit('go-domains')">Сменить домен витрины</button>
          </template>

          <template v-else-if="c.id === 'media_nodes'">
            <dl><dt>Базовый домен</dt><dd>{{ c.base_domain || '—' }}</dd></dl>
            <table class="hub-table"><thead><tr><th>Нода</th><th>Хост</th><th>DNS</th><th>DNS Only</th><th>SSH pin</th></tr></thead>
              <tbody><tr v-for="n in c.nodes" :key="n.node_id"><td>{{ n.node_id }}</td><td>{{ n.hostname }}</td>
                <td :class="boolBadge(n.dns_ok).cls">{{ boolBadge(n.dns_ok).text }}</td><td :class="boolBadge(n.dns_only).cls">{{ boolBadge(n.dns_only).text }}</td>
                <td :class="boolBadge(n.pinned).cls">{{ boolBadge(n.pinned).text }}</td></tr></tbody></table>
            <button type="button" @click="emit('go-domains')">Сменить медиа-домен</button>
          </template>

          <template v-else-if="c.id === 'turnstile'">
            <dl><dt>Ключи</dt><dd>{{ c.configured ? 'заданы' : 'не заданы' }} · источник: {{ c.source }}<span v-if="c.site_key_preview"> · site key {{ c.site_key_preview }}</span></dd>
              <dt>Скрипт Cloudflare</dt><dd :class="boolBadge(c.server_reachable).cls">{{ c.server_reachable ? 'доступен' : 'недоступен' }}</dd>
              <dt>Пульс 15 мин</dt><dd>успешно {{ c.pulse.window_15m.verify_ok }} · отказ {{ c.pulse.window_15m.verify_failed }} · сбой проверки {{ c.pulse.window_15m.verify_unavailable }} · сбоев у зрителей {{ c.pulse.window_15m.client_errors }} ({{ c.pulse.window_15m.client_unique_ips }} IP)</dd>
              <dt>Пульс 60 мин</dt><dd>успешно {{ c.pulse.window_60m.verify_ok }} · отказ {{ c.pulse.window_60m.verify_failed }} · сбой {{ c.pulse.window_60m.verify_unavailable }} · у зрителей {{ c.pulse.window_60m.client_errors }}</dd></dl>
            <div class="hub-actions">
              <template v-if="!c.paused">
                <input v-model="ts.reason" maxlength="160" placeholder="Причина паузы (необязательно)" aria-label="Причина паузы Turnstile">
                <button type="button" :disabled="ts.busy" @click="pauseTurnstile(60)">Пауза 1 ч</button>
                <button type="button" :disabled="ts.busy" @click="pauseTurnstile(360)">Пауза 6 ч</button>
                <button type="button" :disabled="ts.busy" @click="pauseTurnstile(null)">Отключить вручную</button>
              </template>
              <button v-else type="button" :disabled="ts.busy" @click="resumeTurnstile">Включить защиту сейчас</button>
            </div>
            <details><summary>Сменить ключи Turnstile</summary>
              <form class="hub-form" @submit.prevent="saveTurnstile">
                <label>Site key<input v-model="ts.siteKey" autocomplete="off" spellcheck="false" required minlength="10"></label>
                <label>Secret key<input v-model="ts.secretKey" type="password" autocomplete="new-password" spellcheck="false" required minlength="10"></label>
                <button :disabled="ts.busy">Сохранить пару ключей</button>
                <button type="button" :disabled="ts.busy || ts.source !== 'database'" @click="turnstileFromEnv">Вернуть ключи из backend.env</button>
              </form>
              <p class="hint">Новый виджет: добавьте домен витрины <b>{{ sc?.primary_domain || 'витрины' }}</b> в Hostname Management виджета в Cloudflare, иначе проверка не загрузится у зрителей.</p>
            </details>
            <p v-if="ts.message" class="ok">{{ ts.message }}</p><p v-if="ts.error" class="error">{{ ts.error }}</p>
          </template>

          <template v-else-if="c.id === 'email_resend'">
            <dl><dt>Провайдер</dt><dd>{{ c.provider }} · {{ c.configured ? 'настроен' : 'не настроен' }} · источник: {{ c.source }}</dd>
              <dt>Отправитель</dt><dd>{{ c.from_name }} &lt;{{ c.from_address || '—' }}&gt;</dd>
              <dt>Resend API</dt><dd :class="boolBadge(c.resend_api_ok).cls">{{ c.resend_api_ok === null ? 'не проверялся' : (c.resend_api_ok ? 'ключ принят' : 'ключ отклонён / недоступен') }}</dd>
              <dt>Домен</dt><dd>{{ c.from_domain || '—' }} · {{ domainStatusLabel(c.resend_domain_status) }}</dd>
              <dt>DNS</dt><dd class="hub-badges"><span :class="boolBadge(c.dns_records.dkim.ok).cls">DKIM {{ boolBadge(c.dns_records.dkim.ok).text }}</span>
                <span :class="boolBadge(c.dns_records.spf_rsend.ok).cls">SPF rsend {{ boolBadge(c.dns_records.spf_rsend.ok).text }}</span>
                <span :class="boolBadge(c.dns_records.spf_send.ok).cls">SPF send {{ boolBadge(c.dns_records.spf_send.ok).text }}</span>
                <span :class="boolBadge(c.dns_records.dmarc.ok).cls">DMARC {{ boolBadge(c.dns_records.dmarc.ok).text }}</span></dd>
              <dt>Пульс 60 мин</dt><dd>отправлено {{ c.pulse.send_ok_60m }} · ошибок {{ c.pulse.send_failed_60m }}<span v-if="c.pulse.last_error_code"> · последняя: {{ c.pulse.last_error_code }}</span></dd>
              <dt>Код при регистрации</dt><dd>{{ c.verification_effective ? 'требуется' : 'не требуется' }}</dd></dl>
            <div class="hub-actions">
              <template v-if="!c.verification_paused">
                <button type="button" :disabled="em.busy" @click="pauseVerification(60)">Пауза подтверждения 1 ч</button>
                <button type="button" :disabled="em.busy" @click="pauseVerification(360)">6 ч</button>
                <button type="button" :disabled="em.busy" @click="pauseVerification(null)">Отключить вручную</button>
              </template>
              <button v-else type="button" :disabled="em.busy" @click="resumeVerification">Включить подтверждение</button>
            </div>
            <details><summary>Настройки почты и ключ Resend</summary>
              <form class="hub-form" @submit.prevent="saveEmail">
                <label>Провайдер<select v-model="em.provider"><option value="resend">Resend</option><option value="disabled">Выключено</option></select></label>
                <label>API-ключ Resend (пусто = оставить текущий)<input v-model="em.apiKey" type="password" autocomplete="new-password" spellcheck="false"></label>
                <label>Адрес отправителя<input v-model="em.fromAddress" type="email" required></label>
                <label>Имя отправителя<input v-model="em.fromName" maxlength="80" required></label>
                <label>Reply-To (необязательно)<input v-model="em.replyTo" type="email"></label>
                <label class="hub-check"><input v-model="em.requireVerification" type="checkbox"> Требовать код из письма при регистрации</label>
                <button type="button" :disabled="em.busy" @click="verifyEmail">Проверить ключ</button>
                <button :disabled="em.busy">Сохранить</button>
              </form>
              <p v-if="em.verify?.verified" class="ok">Ключ принят. Домен {{ em.verify.from_domain_match?.domain }}: {{ em.verify.from_domain_match?.found ? domainStatusLabel(em.verify.from_domain_match.status) : 'не найден в аккаунте' }}.</p>
              <form class="hub-form" @submit.prevent="sendTest">
                <label>Тестовое письмо на адрес<input v-model="em.testTo" type="email" required></label>
                <button :disabled="em.busy">Отправить тест</button>
              </form>
            </details>
            <p v-if="em.message" class="ok">{{ em.message }}</p><p v-if="em.error" class="error">{{ em.error }}</p>
          </template>

          <template v-else-if="c.id === 'telegram_bot'">
            <dl><dt>Бот</dt><dd>{{ c.bot_username ? '@' + c.bot_username : '—' }} · {{ c.configured ? 'токен задан' : 'токен не задан' }}</dd>
              <dt>Telegram API</dt><dd :class="boolBadge(c.api_ok).cls">{{ boolBadge(c.api_ok).text }}</dd>
              <dt>Webhook</dt><dd :class="boolBadge(c.webhook_clean).cls">{{ c.webhook_clean ? 'чист (long-polling)' : c.webhook_clean === false ? 'задан webhook' : 'нет данных' }}</dd></dl>
            <p class="hint">{{ c.domain_note }}</p>
          </template>
          <p v-if="c.migration_hint" class="hint">{{ c.migration_hint }}</p>
        </article>
      </div>
    </template>

    <template v-else-if="props.view === 'checklist'">
      <section v-for="list in hub?.checklists || []" :key="list.id" class="hub-checklist" :data-test="`checklist-${list.id}`">
        <h3>{{ list.title }}</h3>
        <ol><li v-for="s in list.steps" :key="s.id" :class="boolBadge(s.done).cls">
          <span class="hub-step">{{ stepIcon(s.done) }}</span> <b>{{ s.title }}</b> · {{ s.detail }}
          <button type="button" class="hub-link" @click="goCard(s.target_card)">К карточке</button></li></ol>
      </section>
      <p class="hint">✓ выполнено · ✗ требует действия · ? проверяется вручную или нет данных.</p>
    </template>
  </div>
</template>

<style scoped>
.services-hub { display: grid; gap: 16px; }
.hub-banner { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; padding: 12px 16px; border-radius: var(--ui-radius); background: var(--ui-surface); border: 1px solid var(--ui-control); }
.hub-banner-ok { border-color: var(--ui-success); }
.hub-banner-warning, .hub-banner-paused { border-color: var(--ui-warning); background: var(--ui-warning-bg); }
.hub-banner-error { border-color: var(--ui-danger); background: var(--ui-danger-bg); }
.hub-grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); }
.hub-card { display: grid; gap: 8px; align-content: start; padding: 16px; border-radius: var(--ui-radius); background: var(--ui-surface); border: 1px solid var(--ui-control); scroll-margin-top: 84px; }
.hub-card header { display: flex; gap: 8px; align-items: center; }
.hub-card h3 { margin: 0; font-size: 1rem; flex: 1; }
.hub-status { font-size: .85rem; color: var(--ui-muted); }
.hub-summary { margin: 0; }
.hub-card dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0; font-size: .9rem; }
.hub-card dt { color: var(--ui-muted); }
.hub-card dd { margin: 0; overflow-wrap: anywhere; }
.hub-ok { color: var(--ui-success); }
.hub-warning, .hub-paused { color: var(--ui-warning); }
.hub-error { color: var(--ui-danger); }
.hub-unknown { color: var(--ui-muted); }
.hub-card.hub-ok, .hub-card.hub-warning, .hub-card.hub-paused, .hub-card.hub-error { color: var(--ui-text); }
.hub-card.hub-warning, .hub-card.hub-paused { border-color: var(--ui-warning); }
.hub-card.hub-error { border-color: var(--ui-danger); }
.hub-actions, .hub-badges { display: flex; flex-wrap: wrap; gap: 8px; }
.hub-form { display: grid; gap: 8px; margin-top: 8px; }
.hub-form label { display: grid; gap: 4px; }
.hub-check { display: flex !important; gap: 8px; align-items: center; }
.hub-table { width: 100%; font-size: .85rem; border-collapse: collapse; }
.hub-table th, .hub-table td { text-align: left; padding: 2px 6px; }
.hub-checklist { padding: 16px; border-radius: var(--ui-radius); background: var(--ui-surface); border: 1px solid var(--ui-control); }
.hub-checklist ol { display: grid; gap: 6px; padding-left: 20px; }
.hub-checklist li b, .hub-checklist li { color: var(--ui-text); }
.hub-step { font-weight: 700; }
.hub-link { margin-left: 8px; }
.hint { color: var(--ui-muted); font-size: .85rem; margin: 0; }
.ok { color: var(--ui-success); }
.error { color: var(--ui-danger); }
</style>
