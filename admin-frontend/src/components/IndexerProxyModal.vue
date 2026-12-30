<script setup lang="ts">
// 0.6.8: per-indexer proxy (Dolphin Anty style): «Без прокси» / «Новый прокси» / «Сохранённые».
// Only this tracker's kilobyte search requests go through the chosen proxy (torrent-egress-proxy
// on VPS 1); media never goes through a VPS. Passwords are never shown: COPY PROXY asks the
// backend (audited) and puts the string straight into the clipboard.
import { computed, onMounted, ref } from 'vue'
import axios from 'axios'

type ProxyView = { id: string; name: string | null; protocol: string; host: string; port: number; masked: string; has_auth: boolean; status: 'ok' | 'error' | 'unknown'; exit_ip: string | null; country_code: string | null; country_name: string | null; region: string | null; city: string | null; timezone: string | null; flag: string | null; latency_ms: number | null; error_code: string | null; checked_at: string | null; bound_indexers: number }
type Binding = { mode: 'direct' } | ({ mode: 'proxy' } & ProxyView)
type CheckView = { ok: boolean; status: string; exit_ip: string | null; country_code: string | null; country_name: string | null; region: string | null; city: string | null; flag: string | null; latency_ms: number | null; error_code: string | null }
type Tab = 'direct' | 'new' | 'saved'
// 0.6.9: end-to-end route probe (router health, scoped exit IP vs DIRECT, one tracker request). Never secrets.
type ProbeView = { mode: 'proxy' | 'direct'; exit_ip?: string | null; direct_exit_ip?: string | null; routed_via_proxy?: boolean; country_code?: string | null; flag?: string | null; proxy_routing?: string | null; solver_isolated?: boolean; route?: string | null; tracker_host?: string | null; tracker_http_status?: number | null; cf_challenge_detected?: boolean; proxy_error_code?: string | null; tracker_error_code?: string | null; latency_ms?: number | null }

const props = defineProps<{ instance: string; indexer: { id: string; name: string; configured?: boolean; proxy?: Binding | null }; routing?: string | null }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', binding: Binding): void }>()

const base = '/api/v1/admin/torrent-search'
const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token')}` }, timeout: 30000 })
const protocols = [{ value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' }, { value: 'socks5', label: 'SOCKS5' }, { value: 'socks4', label: 'SOCKS4' }]
const current = computed<Binding>(() => props.indexer.proxy?.mode === 'proxy' ? props.indexer.proxy : { mode: 'direct' })
const tab = ref<Tab>(current.value.mode === 'proxy' ? 'saved' : 'new')
const protocol = ref('http')
const line = ref('')
const name = ref('')
const pool = ref<ProxyView[]>([])
const chosen = ref(current.value.mode === 'proxy' ? current.value.id : '')
const busy = ref(false)
const checking = ref<Record<string, boolean>>({})
const tested = ref<CheckView | null>(null)
const error = ref('')
const notice = ref('')
const needsReplace = ref(false)
const confirmDelete = ref<ProxyView | null>(null)
const geoip = ref(true)
const loaded = ref(false)
const probe = ref<ProbeView | null>(null)
const probing = ref(false)

const messages: Record<string, string> = {
  invalid_proxy: 'Не удалось разобрать прокси. Форматы: host:port, host:port:login:password, login:password@host:port или схема://login:password@host:port.',
  proxy_not_public: 'Адрес прокси должен быть публичным: локальные, внутренние и служебные адреса запрещены.',
  socks4_password_unsupported: 'SOCKS4 не поддерживает пароль: выберите SOCKS5 или HTTP.',
  invalid_name: 'Недопустимое название.',
  proxy_auth_failed: 'Прокси отклонил логин или пароль.',
  proxy_connect_failed: 'Прокси не принял подключение.',
  proxy_timeout: 'Прокси не ответил вовремя.',
  proxy_resolve_failed: 'Не удалось найти адрес прокси (DNS).',
  proxy_tls_failed: 'Не удалось установить TLS с HTTPS-прокси.',
  ip_echo_failed: 'Через прокси не удалось узнать внешний IP.',
  proxy_not_found: 'Прокси уже удалён. Обновите список.',
  indexer_not_found: 'Индексатор не найден в Jackett. Обновите список.',
  indexer_without_domains: 'Jackett не сообщил домены этого трекера: маршрут по прокси построить нельзя.',
  instance_has_own_proxy: 'У этого экземпляра Jackett уже задан собственный прокси. Его можно заменить маршрутизатором torrent-egress-proxy: трекеры без прокси пойдут напрямую.',
  egress_proxy_unavailable: 'Маршрутизатор torrent-egress-proxy не отвечает: Jackett не переключён, ничего не изменено.',
  check_in_progress: 'Проверка этого прокси уже идёт.',
  jackett_unavailable: 'Jackett не отвечает. Повторите позже.',
  instance_not_found: 'Поисковый сервис не найден.',
  invalid_proxy_binding: 'Некорректный запрос привязки.',
  proxy_error: 'Ошибка соединения с прокси (прокси недоступен или отклонил подключение) — это не Cloudflare.',
  proxy_unavailable: 'Прокси этого трекера сейчас непригоден (повреждён или не загружен): запросы трекера заблокированы, напрямую не уходят.',
  route_not_loaded: 'Маршрутизатор ещё не применил эту привязку. Повторите проверку через несколько секунд.',
  probe_in_progress: 'Проверка маршрута этого трекера уже идёт.',
  probe_timeout: 'Проверка маршрута не уложилась во время. Повторите позже.',
  tracker_unreachable: 'Трекер не ответил через этот маршрут.',
}
function failure(e: any) {
  if (e?.response?.status === 403) return 'Нужны права администратора.'
  return messages[e?.response?.data?.code] || 'Операция не выполнена. Повторите позже.'
}
function reasonText(code: string | null) { return (code && messages[code]) || 'Ошибка проверки' }
function statusText(p: { status: string; error_code: string | null }) { return p.status === 'ok' ? 'Работает' : p.status === 'error' ? reasonText(p.error_code) : 'Не проверен' }
function place(p: { city: string | null; country_name: string | null; country_code: string | null }) { return p.city || p.country_name || p.country_code || (geoip.value ? 'город неизвестен' : 'GeoIP недоступен') }
function latency(ms: number | null) { return typeof ms === 'number' ? `${ms} мс` : '' }
const currentText = computed(() => current.value.mode === 'proxy' ? `${current.value.flag || '🌐'} ${current.value.exit_ip || current.value.host} · ${place(current.value)}` : 'DIRECT — напрямую с VPS 1')
function reset() { error.value = ''; notice.value = ''; needsReplace.value = false }
function select(next: Tab) { tab.value = next; reset(); confirmDelete.value = null }

async function runProbe() {
  reset(); probing.value = true
  try {
    const { data } = await axios.post(`${base}/instances/${encodeURIComponent(props.instance)}/indexers/${encodeURIComponent(props.indexer.id)}/proxy/probe`, {}, { ...auth(), timeout: 60000 })
    probe.value = data?.probe || null
  } catch (e: any) { error.value = failure(e) } finally { probing.value = false }
}
const probeVerdict = computed(() => {
  const p = probe.value
  if (!p) return ''
  if (p.proxy_error_code) return reasonText(p.proxy_error_code)
  if (p.mode === 'proxy') return p.routed_via_proxy ? 'Маршрут подтверждён: трекер и FlareSolverr выходят через прокси' : 'Выход через прокси не подтверждён'
  return 'DIRECT: трекер идёт напрямую с VPS 1'
})
const probeOk = computed(() => !!probe.value && !probe.value.proxy_error_code && (probe.value.mode === 'direct' || !!probe.value.routed_via_proxy))

async function loadPool() {
  try {
    const { data } = await axios.get(`${base}/proxies`, auth())
    pool.value = Array.isArray(data?.proxies) ? data.proxies : []
    geoip.value = data?.geoip?.available !== false
  } catch (e) { error.value = failure(e) } finally { loaded.value = true }
}
function onError(e: any) { needsReplace.value = e?.response?.data?.code === 'instance_has_own_proxy'; error.value = failure(e) }
async function bind(proxyId: string | null, replace = false) {
  const body: Record<string, unknown> = { proxy_id: proxyId }
  if (replace) body.replace_instance_proxy = true
  const { data } = await axios.put(`${base}/instances/${encodeURIComponent(props.instance)}/indexers/${encodeURIComponent(props.indexer.id)}/proxy`, body, auth())
  const binding: Binding = data?.proxy?.mode === 'proxy' ? data.proxy : { mode: 'direct' }
  emit('saved', binding)
  return binding
}
async function applyDirect() {
  reset(); busy.value = true
  try { await bind(null); notice.value = 'Готово: трекер работает без прокси (DIRECT).' } catch (e) { onError(e) } finally { busy.value = false }
}
async function checkNew() {
  reset(); tested.value = null; busy.value = true
  try { const { data } = await axios.post(`${base}/proxies/check`, { line: line.value, protocol: protocol.value }, auth()); tested.value = data?.check || null }
  catch (e) { onError(e) } finally { busy.value = false }
}
async function saveNew() {
  reset(); busy.value = true
  try {
    const { data } = await axios.post(`${base}/proxies`, { line: line.value, protocol: protocol.value, name: name.value || null }, auth())
    const saved: ProxyView = data.proxy
    pool.value = [...pool.value.filter(p => p.id !== saved.id), saved]
    chosen.value = saved.id
    line.value = ''; name.value = ''; tested.value = data.check || null
    await bind(saved.id)
    notice.value = `Прокси сохранён и применён к ${props.indexer.name}.`
  } catch (e) { onError(e) } finally { busy.value = false }
}
async function applySaved(replace = false) {
  if (!chosen.value) return
  reset(); busy.value = true
  try { await bind(chosen.value, replace); notice.value = `Прокси применён к ${props.indexer.name}.`; void loadPool() }
  catch (e) { onError(e) } finally { busy.value = false }
}
async function replaceAndApply() { needsReplace.value = false; await applySaved(true) }
async function recheck(p: ProxyView) {
  reset(); checking.value = { ...checking.value, [p.id]: true }
  try {
    const { data } = await axios.post(`${base}/proxies/${encodeURIComponent(p.id)}/check`, {}, auth())
    pool.value = pool.value.map(x => x.id === p.id ? data.proxy : x)
    if (data?.proxy?.status !== 'ok') error.value = `${data?.proxy?.name || data?.proxy?.masked}: ${reasonText(data?.proxy?.error_code)}`
  } catch (e) { onError(e) } finally { const next = { ...checking.value }; delete next[p.id]; checking.value = next }
}
async function writeClipboard(text: string) {
  const nav: any = typeof navigator !== 'undefined' ? navigator : null
  if (nav?.clipboard?.writeText) { await nav.clipboard.writeText(text); return }
  const area = document.createElement('textarea')
  area.value = text; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0'
  document.body.appendChild(area); area.select(); document.execCommand('copy'); document.body.removeChild(area)
}
async function copy(p: ProxyView) {
  reset()
  try {
    const { data } = await axios.post(`${base}/proxies/${encodeURIComponent(p.id)}/reveal`, {}, auth())
    if (typeof data?.url !== 'string') throw new Error('bad shape')
    await writeClipboard(data.url)
    notice.value = 'Прокси скопирован в буфер обмена.'
  } catch (e) { error.value = (e as any)?.response ? failure(e) : 'Не удалось скопировать: браузер запретил доступ к буферу обмена.' }
}
async function remove(p: ProxyView) {
  reset(); busy.value = true
  try {
    const { data } = await axios.delete(`${base}/proxies/${encodeURIComponent(p.id)}`, auth())
    pool.value = pool.value.filter(x => x.id !== p.id)
    if (chosen.value === p.id) chosen.value = ''
    confirmDelete.value = null
    notice.value = `Прокси удалён. Переведено на DIRECT индексаторов: ${data?.unbound_indexers ?? 0}.`
    if (current.value.mode === 'proxy' && current.value.id === p.id) emit('saved', { mode: 'direct' })
  } catch (e) { onError(e) } finally { busy.value = false }
}
onMounted(loadPool)
defineExpose({ tab, pool, chosen, error, notice })
</script>

<template>
  <div class="ipx-backdrop" role="presentation" @click.self="emit('close')" @keydown.esc="emit('close')">
    <section class="ipx-modal" role="dialog" aria-modal="true" :aria-label="`Прокси для ${indexer.name}`">
      <header class="ipx-head">
        <div>
          <h3>Прокси · {{ indexer.name }}</h3>
          <p>Через прокси идут только поисковые запросы этого трекера (килобайты). Медиа никогда не идёт через VPS.</p>
          <p class="ipx-now">Сейчас: <strong>{{ currentText }}</strong></p>
        </div>
        <button type="button" class="ipx-x" aria-label="Закрыть" @click="emit('close')">×</button>
      </header>
      <nav class="ipx-tabs" role="tablist" aria-label="Режим прокси">
        <button type="button" role="tab" :aria-selected="tab === 'direct'" :class="{ active: tab === 'direct' }" @click="select('direct')">Без прокси</button>
        <button type="button" role="tab" :aria-selected="tab === 'new'" :class="{ active: tab === 'new' }" @click="select('new')">Новый прокси</button>
        <button type="button" role="tab" :aria-selected="tab === 'saved'" :class="{ active: tab === 'saved' }" @click="select('saved')">Сохранённые <span class="ipx-count">{{ pool.length }}</span></button>
      </nav>
      <p v-if="routing === 'other'" class="ipx-warn" role="note">У этого экземпляра Jackett задан собственный прокси. При первом применении его можно заменить маршрутизатором torrent-egress-proxy.</p>
      <p v-else-if="routing === 'egress_legacy'" class="ipx-warn" role="note">FlareSolverr этого экземпляра ещё не изолирован (split-IP): при первом применении прокси он будет переведён на шлюз маршрутизатора.</p>
      <div class="ipx-probe">
        <button type="button" :disabled="probing || busy" @click="runProbe">{{ probing ? 'Проверяем маршрут…' : 'Проверить маршрут' }}</button>
        <div v-if="probe" :class="['ipx-result', probeOk ? 'ok' : 'bad']" role="status" data-probe>
          <strong>{{ probeVerdict }}</strong>
          <span v-if="probe.exit_ip"><span class="ipx-flag">{{ probe.flag || '🌐' }}</span> выход {{ probe.exit_ip }}<template v-if="probe.country_code"> · {{ probe.country_code }}</template></span>
          <span v-if="probe.mode === 'proxy' && probe.direct_exit_ip" class="ipx-muted">VPS 1: {{ probe.direct_exit_ip }}</span>
          <span>FlareSolverr: {{ probe.solver_isolated ? 'изолирован (тот же маршрут)' : 'не изолирован' }}</span>
          <span v-if="probe.tracker_http_status">Трекер: HTTP {{ probe.tracker_http_status }}<template v-if="probe.cf_challenge_detected"> · проверка Cloudflare</template></span>
          <span v-else-if="probe.tracker_error_code" class="ipx-muted">{{ reasonText(probe.tracker_error_code) }}</span>
          <span class="ipx-muted">{{ latency(probe.latency_ms ?? null) }}</span>
        </div>
      </div>

      <div v-if="tab === 'direct'" class="ipx-body">
        <p>Трекер будет работать напрямую с IP-адреса VPS 1, как раньше. Сохранённые прокси останутся в списке.</p>
        <div class="ipx-actions"><button type="button" class="primary" :disabled="busy || current.mode === 'direct'" @click="applyDirect">Применить «Без прокси»</button></div>
      </div>

      <div v-else-if="tab === 'new'" class="ipx-body">
        <div class="ipx-field">
          <span class="ipx-label">Тип прокси</span>
          <div class="ipx-seg" role="radiogroup" aria-label="Тип прокси">
            <button v-for="p in protocols" :key="p.value" type="button" role="radio" :aria-checked="protocol === p.value" :class="{ active: protocol === p.value }" @click="protocol = p.value">{{ p.label }}</button>
          </div>
        </div>
        <div class="ipx-field">
          <label class="ipx-label" for="ipx-line">Прокси</label>
          <input id="ipx-line" v-model.trim="line" type="text" autocomplete="off" spellcheck="false" maxlength="1024" placeholder="host:port:login:password или socks5://login:password@host:port" />
          <small>Форматы: host:port · host:port:login:password · login:password@host:port · http/https/socks4/socks5://login:password@host:port. Тип из строки важнее переключателя.</small>
          <small>Для Cloudflare-трекеров (RuTracker, 1337x) нужен sticky residential-прокси: один IP на всю сессию. Ротация IP между запросами сбрасывает cf_clearance.</small>
        </div>
        <div class="ipx-field">
          <label class="ipx-label" for="ipx-name">Название (необязательно)</label>
          <input id="ipx-name" v-model="name" type="text" maxlength="120" autocomplete="off" placeholder="Например: DE residential" />
        </div>
        <div v-if="tested" :class="['ipx-result', tested.ok ? 'ok' : 'bad']" role="status">
          <span :class="['ipx-dot', tested.ok ? 'ok' : 'error']"></span>
          <template v-if="tested.ok"><span class="ipx-flag">{{ tested.flag || '🌐' }}</span><strong>{{ tested.exit_ip }}</strong><span>{{ place(tested) }}</span><span class="ipx-muted">{{ latency(tested.latency_ms) }}</span></template>
          <span v-else>{{ reasonText(tested.error_code) }}</span>
        </div>
        <div class="ipx-actions">
          <button type="button" :disabled="busy || !line" @click="checkNew">{{ busy ? 'Проверка…' : 'Проверить прокси' }}</button>
          <button type="button" class="primary" :disabled="busy || !line" @click="saveNew">Сохранить и применить</button>
        </div>
      </div>

      <div v-else class="ipx-body">
        <p v-if="loaded && !pool.length" class="ipx-muted">Сохранённых прокси пока нет. Добавьте прокси во вкладке «Новый прокси».</p>
        <ul v-else class="ipx-list" aria-label="Сохранённые прокси">
          <li v-for="p in pool" :key="p.id" :class="{ chosen: chosen === p.id }">
            <label class="ipx-pick">
              <input v-model="chosen" type="radio" name="ipx-proxy" :value="p.id" />
              <span :class="['ipx-dot', p.status]" :title="statusText(p)"></span>
              <span class="ipx-flag" :title="p.country_name || ''">{{ p.flag || '🌐' }}</span>
              <span class="ipx-main"><strong>{{ p.name || p.masked }}</strong><small>{{ p.masked }}</small></span>
              <span class="ipx-geo"><strong>{{ p.exit_ip || '—' }}</strong><small>{{ place(p) }}<template v-if="p.latency_ms !== null"> · {{ latency(p.latency_ms) }}</template></small></span>
              <span :class="['ipx-state', p.status]">{{ statusText(p) }}<small v-if="p.bound_indexers"> · индексаторов: {{ p.bound_indexers }}</small></span>
            </label>
            <div class="ipx-row-actions">
              <button type="button" class="ipx-icon" :disabled="!!checking[p.id]" title="Перепроверить" aria-label="Перепроверить прокси" @click="recheck(p)">{{ checking[p.id] ? '…' : '⇄' }}</button>
              <button type="button" class="ipx-copy" @click="copy(p)">COPY PROXY</button>
              <button type="button" class="danger" :disabled="busy" @click="confirmDelete = p">Удалить</button>
            </div>
            <div v-if="confirmDelete?.id === p.id" class="ipx-confirm" role="group" aria-label="Подтверждение удаления">
              <span>Удалить прокси? Индексаторов, которые перейдут на DIRECT: {{ p.bound_indexers }}.</span>
              <button type="button" class="danger" :disabled="busy" @click="remove(p)">Да, удалить</button>
              <button type="button" @click="confirmDelete = null">Отмена</button>
            </div>
          </li>
        </ul>
        <div class="ipx-actions"><button type="button" class="primary" :disabled="busy || !chosen || (current.mode === 'proxy' && current.id === chosen)" @click="applySaved()">Применить выбранный</button></div>
      </div>

      <p v-if="error" class="ipx-error" role="alert">{{ error }} <button v-if="needsReplace" type="button" class="primary" :disabled="busy" @click="replaceAndApply">Заменить прокси экземпляра и применить</button></p>
      <p v-if="notice" class="ipx-notice" role="status">{{ notice }}</p>
    </section>
  </div>
</template>

<style scoped>
.ipx-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:flex-start;justify-content:center;padding:6vh 16px;background:rgba(8,10,16,.72);backdrop-filter:blur(2px);overflow:auto}
.ipx-modal{width:min(760px,100%);border:1px solid var(--ui-border,#39404b);border-radius:14px;background:var(--ui-surface,#171d27);color:var(--ui-text,#f5f6f8);box-shadow:0 24px 64px rgba(0,0,0,.5);padding:22px 24px;font-size:15px;line-height:1.5}
.ipx-head{display:flex;justify-content:space-between;gap:16px}.ipx-head h3{margin:0 0 4px;font-size:20px}.ipx-head p{margin:0;color:var(--ui-text-muted,#b9c1cf);font-size:13px}.ipx-now{margin-top:6px!important}
.ipx-x{border:0;background:transparent;color:inherit;font-size:26px;line-height:1;cursor:pointer;padding:0 4px}
/* Compact square close button, never stretched to the header height (#app beats the global `#app button` sizing). */
.ipx-x,#app .ipx-x{align-self:flex-start;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;min-width:36px;min-height:36px;padding:0;font-size:24px;line-height:1}
.ipx-tabs{display:flex;gap:4px;margin:18px 0 14px;padding:4px;border-radius:10px;background:rgba(255,255,255,.05)}
.ipx-tabs button{flex:1;border:0;border-radius:8px;padding:9px 12px;background:transparent;color:var(--ui-text-muted,#b9c1cf);font-weight:600;cursor:pointer}
.ipx-tabs button.active{background:#6c5ce7;color:#fff;box-shadow:0 2px 10px rgba(108,92,231,.45)}
.ipx-count{display:inline-block;min-width:20px;margin-left:6px;padding:0 6px;border-radius:10px;background:rgba(255,255,255,.18);font-size:12px}
.ipx-body{display:flex;flex-direction:column;gap:12px}.ipx-field{display:flex;flex-direction:column;gap:6px}.ipx-label{font-weight:600;font-size:13px;color:var(--ui-text-muted,#b9c1cf)}
.ipx-field input{border:1px solid var(--ui-border,#39404b);border-radius:8px;background:rgba(0,0,0,.25);color:inherit;padding:10px 12px;font:inherit;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.ipx-field small,.ipx-muted{color:var(--ui-text-muted,#b9c1cf);font-size:12px}
.ipx-seg{display:flex;gap:6px;flex-wrap:wrap}.ipx-seg button{border:1px solid var(--ui-border,#39404b);border-radius:8px;padding:6px 14px;background:transparent;color:inherit;cursor:pointer}
.ipx-seg button.active{border-color:#6c5ce7;background:rgba(108,92,231,.22);color:#fff}
.ipx-actions{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:4px}
.ipx-probe{display:flex;flex-direction:column;gap:8px;margin:4px 0 8px}
.ipx-probe>button{align-self:flex-start;border:1px solid var(--ui-border,#39404b);border-radius:8px;padding:6px 12px;background:rgba(255,255,255,.04);color:inherit;cursor:pointer;font-weight:600}
.ipx-probe .ipx-result{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center}
.ipx-actions button,.ipx-row-actions button,.ipx-confirm button,.ipx-error button{border:1px solid var(--ui-border,#39404b);border-radius:8px;padding:8px 14px;background:rgba(255,255,255,.04);color:inherit;cursor:pointer;font-weight:600}
button.primary{background:#6c5ce7;border-color:#6c5ce7;color:#fff}button.danger{border-color:#c2474f;color:#ff9aa0}button:disabled{opacity:.5;cursor:not-allowed}
.ipx-result{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:8px;background:rgba(255,255,255,.04)}.ipx-result.ok{border-left:3px solid #2ecc71}.ipx-result.bad{border-left:3px solid #e74c3c}
.ipx-list{list-style:none;margin:0;padding:0 4px 0 0;display:flex;flex-direction:column;gap:8px;max-height:min(55vh,520px);overflow-y:auto;overscroll-behavior:contain}
.ipx-list li{border:1px solid var(--ui-border,#39404b);border-radius:10px;padding:10px 12px;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}.ipx-list li.chosen{border-color:#6c5ce7;background:rgba(108,92,231,.08)}
.ipx-pick{display:flex;align-items:center;gap:10px;flex:1 1 420px;min-width:0;cursor:pointer}
.ipx-main,.ipx-geo{display:flex;flex-direction:column;min-width:0}.ipx-main{flex:1 1 180px}.ipx-main small,.ipx-geo small{color:var(--ui-text-muted,#b9c1cf);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ipx-main strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ipx-geo{flex:0 0 150px}.ipx-state{font-size:12px;flex:0 0 120px}.ipx-state.ok{color:#7ee2a8}.ipx-state.error{color:#ff9aa0}.ipx-state.unknown{color:#b9c1cf}
.ipx-flag{font-size:20px;line-height:1}.ipx-dot{width:10px;height:10px;border-radius:50%;flex:0 0 10px;background:#7f8794}.ipx-dot.ok{background:#2ecc71;box-shadow:0 0 6px #2ecc71}.ipx-dot.error{background:#e74c3c}
.ipx-row-actions{display:flex;gap:6px}.ipx-icon{min-width:40px}.ipx-copy{letter-spacing:.04em}
.ipx-confirm{flex-basis:100%;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;background:rgba(194,71,79,.12)}
.ipx-warn{margin:0 0 12px;padding:8px 12px;border-left:3px solid #f1c40f;background:rgba(241,196,15,.08);font-size:13px}
.ipx-error{margin:12px 0 0;padding:8px 12px;border-left:3px solid #e74c3c;background:rgba(231,76,60,.1)}.ipx-notice{margin:12px 0 0;padding:8px 12px;border-left:3px solid #2ecc71;background:rgba(46,204,113,.1)}
@media (max-width:640px){.ipx-modal{padding:16px}.ipx-geo,.ipx-state{flex-basis:auto}}
</style>
