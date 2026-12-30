<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, nextTick, ref } from 'vue'
import axios from 'axios'
import ServiceVersion from './ServiceVersion.vue'
import IndexerProxyModal from './IndexerProxyModal.vue'

// Last real search through Jackett for one tracker (stored on the backend).
type Check = { checked_at: string; ok: boolean; result_count: number | null; error_code: string | null; duration_ms?: number | null; source?: string }
// search_use: whether viewer searches use it now; a failed check leaves it out for up to 24 h.
type Indexer = { id: string; name: string; type: string; language: string; configured: boolean; has_error: boolean; check?: Check | null; search_use?: 'used' | 'skipped' | null; mirrors?: string[]; site_link_scheme?: 'http' | 'https' | 'other'; https_supported?: boolean; active_job?: { kind: string; step?: string; elapsed_ms?: number | null; own?: boolean; job_id?: string } | null; proxy?: ProxyBinding }
// 0.6.8: per-indexer outbound proxy (torrent-egress-proxy); no credentials ever reach the page.
type ProxyView = { id: string; name: string | null; protocol: string; host: string; port: number; masked: string; has_auth: boolean; status: 'ok' | 'error' | 'unknown'; exit_ip: string | null; country_code: string | null; country_name: string | null; region: string | null; city: string | null; timezone: string | null; flag: string | null; latency_ms: number | null; error_code: string | null; checked_at: string | null; bound_indexers: number }
type ProxyBinding = { mode: 'direct' } | ({ mode: 'proxy' } & ProxyView)
type Field = { id: string; label: string; type: string; value: any; options?: Record<string, string>; mirrors?: string[]; secret?: boolean; saved?: boolean }
type Form = { fields: Field[]; revision: string; unsupported: string[]; warnings?: string[] }
// Per-row lock: a slow tracker never freezes the others. kind = what holds the row.
type RowKind = 'config' | 'save' | 'test' | 'delete'
type JobKind = 'config' | 'save' | 'test'
type ActiveJob = { indexerId: string; indexerName: string; kind: JobKind; jobId: string | null; step: string; startedAt: number; elapsedSec: number }
const base = '/api/v1/admin/torrent-search/instances'
const instances = ref<{ id: string; name: string }[]>([])
const selected = ref('')
const indexers = ref<Indexer[]>([])
const proxyRouting = ref<string | null>(null)
const proxyTarget = ref<Indexer | null>(null)
const proxyChecking = ref<Record<string, boolean>>({})
const query = ref('')
const filter = ref('configured')
const page = ref(1)
const busy = ref(false)
const loading = ref(true)
const error = ref('')
const notice = ref('')
const observed = ref('')
const editing = ref<Indexer | null>(null)
const form = ref<Form | null>(null)
const draft = ref<Record<string, any>>({})
// Values as loaded: ordinary fields are sent only when really edited.
const initial = ref<Record<string, any>>({})
const cleared = ref<Record<string, boolean>>({})
const confirming = ref<Indexer | null>(null)
const checking = ref<Record<string, boolean>>({})
const checkingAll = ref(false)
// Jackett/FlareSolverr updates of the selected instance, as reported by their version cards.
const updating = ref<Record<string, boolean>>({})
const serviceBusy = computed(() => !!updating.value.jackett || !!updating.value.flaresolverr)
const serviceBusyText = computed(() => `Идёт обновление ${[updating.value.jackett && 'Jackett', updating.value.flaresolverr && 'FlareSolverr'].filter(Boolean).join(' и ')}: операции с индексаторами временно недоступны и станут доступны сами после его завершения.`)
// Indexer work of this page: an update of the instance waits for it (and the backend enforces it).
const indexerBusy = computed(() => busy.value || checkingAll.value || Object.keys(checking.value).length > 0 || Object.keys(busyRows.value).length > 0)
const lockReason = (other: 'jackett' | 'flaresolverr') => updating.value[other]
  ? `Обновление недоступно, пока идёт обновление ${other === 'jackett' ? 'Jackett' : 'FlareSolverr'} этого экземпляра.`
  : 'Обновление недоступно, пока выполняется операция с индексаторами этого экземпляра (настройка или проверка).'
// Explicit status of long Jackett requests (Cloudflare-protected trackers are solved via FlareSolverr).
const waiting = ref('')
const activeJob = ref<ActiveJob | null>(null)
const reloadTarget = ref<Indexer | null>(null)
const busyRows = ref<Record<string, RowKind>>({})
// Row that the current error/notice belongs to (shown inside that row, not only in the page header).
const noteRow = ref('')
const formStale = ref(false)
const offerConnected = ref(false)
const watching = new Set<string>()
const formBusy = computed(() => !!editing.value && !!busyRows.value[editing.value.id])
const holdsWrite = (row: Indexer) => ['save', 'test', 'delete'].includes(busyRows.value[row.id] || '')
function setRowBusy(id: string, kind: RowKind) { busyRows.value = { ...busyRows.value, [id]: kind } }
function clearRowBusy(id: string) { const next = { ...busyRows.value }; delete next[id]; busyRows.value = next }
const formErrorCode = ref('')
// Older results are refreshed in the background when the list is opened.
const STALE_MS = 30 * 60 * 1000
let alive = true
let generation = 0
let jobToken = 0
let pollAbort: AbortController | null = null
let pollWake: (() => void) | null = null
let elapsedTimer: ReturnType<typeof setInterval> | undefined
const auth = (signal?: AbortSignal) => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token')}` }, timeout: 140000, ...(signal ? { signal } : {}) })
const authShort = (signal?: AbortSignal) => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token')}` }, timeout: 15000, ...(signal ? { signal } : {}) })
const POLL_INTERVAL = 1500
const POLL_TIMEOUT = 180000
const path = (row: Indexer) => `${base}/${encodeURIComponent(selected.value)}/indexers/${encodeURIComponent(row.id)}`
const jobPath = (jobId: string) => `${base}/${encodeURIComponent(selected.value)}/indexers/jobs/${encodeURIComponent(jobId)}`
// Only when Jackett really needs a fresh form (stale revision / new captcha without a form in the reply).
// Wrong credentials or a failed action keep the open form: the admin decides when to pay another ~72 s.
const AUTO_RELOAD_CODES = new Set(['captcha_required', 'config_changed_reload'])
const messages: Record<string, string> = {
  jackett_registry_invalid: 'Служебное подключение Jackett настроено некорректно. Проверьте установку общего поискового сервиса.',
  jackett_auth_failed: 'Backend не смог авторизоваться в Jackett. Требуется проверить служебные настройки.',
  jackett_busy: 'Сейчас выполняется другая операция с Jackett. Дождитесь её завершения.',
  jackett_config_timeout: 'Jackett не успел открыть настройки трекера (защита Cloudflare решается через FlareSolverr). Ничего не изменено — повторите через минуту.',
  service_update_in_progress: 'Идёт обновление Jackett или FlareSolverr этого экземпляра. Операции с индексаторами станут доступны после его завершения.',
  jackett_timeout_outcome_unknown: 'Jackett не ответил вовремя. Результат операции неизвестен: обновите состояние перед повторной попыткой.',
  config_changed_reload: 'Настройки изменились. Форма обновлена; введите изменения заново.',
  interactive_challenge_required: 'Трекер требует интерактивной проверки, которая пока не поддерживается этой формой.',
  site_link_locked: 'Адрес трекера задаётся его проверенным определением в Jackett.',
  unsafe_tracker_site: 'Адрес трекера не прошёл проверку безопасности.',
  jackett_action_failed: 'Jackett не подтвердил операцию. Проверьте данные авторизации. Подключение не считается успешным.',
  invalid_jackett_response: 'Jackett вернул неожиданный ответ. Форма сохранена: повторите сохранение или обновите форму.',
  upstream_tracker_unreachable: 'Трекер сейчас не отвечает (Error 522 / источник недоступен). Проверьте доступность сайта трекера или рабочее зеркало.',
  cloudflare_challenge: 'Сайт закрыт проверкой Cloudflare / требуется FlareSolverr или прокси.',
  proxy_error: 'Ошибка соединения с прокси (прокси недоступен или отклонил подключение) — это не Cloudflare. Проверьте прокси трекера.',
  captcha_required: 'Введите символы с новой картинки и нажмите «Сохранить / продолжить настройку». Если вход снова не удастся, проверьте логин и пароль.',
  connection_field_locked: 'Адреса и прокси трекера задаются его проверенным определением в Jackett.',
  indexer_not_found: 'Индексатор не найден в Jackett. Обновите список.',
  tracker_auth_failed: 'Трекер отклонил вход: проверьте логин и пароль. Подключение не считается успешным.',
  check_in_progress: 'Проверка этого трекера уже выполняется.',
  tracker_timeout: 'Трекер не ответил вовремя. Подключение не подтверждено — повторите позже.',
  tracker_rate_limited: 'Трекер временно ограничил частоту запросов. Подключение не подтверждено — повторите позже.',
  job_poll_timeout: 'Jackett не ответил вовремя на фоне. Обновите состояние перед повторной попыткой.',
}
const checkMessages: Record<string, string> = {
  cloudflare_403: 'Cloudflare 403 — сайт закрыт проверкой Cloudflare',
  proxy_error: 'Ошибка соединения с прокси — не Cloudflare. Проверьте прокси трекера',
  auth_failed: 'Ошибка авторизации на трекере',
  captcha_required: 'Ошибка авторизации: трекер требует ввести капчу',
  timeout: 'Timeout — трекер не ответил вовремя',
  rate_limited: 'Трекер ограничил частоту запросов',
  not_configured: 'Индексатор не настроен в Jackett',
  upstream_unreachable: 'Трекер не отвечает (Error 522 / таймаут) — выберите другое зеркало или проверьте позже',
  indexer_error: 'Ошибка трекера при поиске',
  invalid_response: 'Некорректный ответ при поиске',
  jackett_auth_failed: 'Backend не авторизован в Jackett',
  jackett_unavailable: 'Jackett недоступен',
}
const stamp = (iso: string) => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
// Outcome of one real Torznab search through Jackett: never just "connected".
function verdict(c: Check) {
  if (c.ok) { const n = c.result_count ?? 0; return `✓ Работает (тест OK, раздач: ${n >= 100 ? '100+' : n})` }
  return `✕ Ошибка: ${checkMessages[c.error_code || ''] || 'Ошибка проверки'}`
}
function status(row: Indexer) {
  if (!row.configured) return 'Не подключён'
  const c = row.check
  let text = c ? `${verdict(c)} · проверено ${stamp(c.checked_at)}` : 'Ещё не проверялся'
  if (c && !c.ok && row.search_use === 'skipped') text += ' · исключён из поиска раздач до успешной проверки (не дольше 24 ч)'
  return checking.value[row.id] ? `${text} · проверяется…` : text
}
// Result of a save, confirmed by the real check (or its absence, said plainly).
function report(name: string, c: Check | null) {
  if (c && !c.ok) { notice.value = ''; error.value = `${name}: Jackett сохранил настройки, но проверочный поиск не прошёл — ${verdict(c)}. Поиск раздач не использует индексатор, пока проверка не пройдёт (не дольше 24 ч).`; return }
  // A real error of the list reload or of the check itself stays visible.
  notice.value = c ? `${name}: настройки сохранены и подтверждены проверочным поиском — ${verdict(c)}. Индексатор автоматически используется поиском раздач.` : `${name}: Jackett принял настройки, но проверочный поиск не завершился. Нажмите «Проверить»: без успешной проверки индексатор не считается рабочим.`
}
const statusKind = (row: Indexer) => (!row.configured || !row.check ? 'unknown' : row.check.ok ? 'ok' : 'bad')
const TEXT = ['inputstring', 'password', 'inputtags']
const sitelinkOptions = (field: Field) => field.id === 'sitelink' && Array.isArray(field.mirrors) && field.mirrors.length > 1 ? field.mirrors : null
// Mirrors the backend: tracker addresses/proxies stay locked unless Jackett provides official HTTPS mirrors.
const locked = (field: Field) => (field.id === 'sitelink' ? !sitelinkOptions(field) : /url|proxy|serveraddress/i.test(field.id))
// Jackett notes (displayinfo): plain text from the backend, shown as notes, never sent back.
const isNote = (field: Field) => field.type === 'displayinfo'
const isPassword = (field: Field) => TEXT.includes(field.type) && (field.type === 'password' || /password|^pass$|^pwd$/i.test(field.id))
const isLogin = (field: Field) => TEXT.includes(field.type) && /^(user(name)?|login|e-?mail)$/i.test(field.id)
const hasPassword = computed(() => (form.value?.fields || []).some(isPassword))
// Cookie trackers (e.g. NoNaMe ClubL) log in only with the browser session Cookie.
const cookieOnly = computed(() => {
  const fields = form.value?.fields || []
  return fields.some(f => TEXT.includes(f.type) && /cookie/i.test(f.id)) && !fields.some(f => isPassword(f) || isLogin(f))
})
// Jackett's «Show password» toggle means nothing on a form without a password field.
const passwordToggle = (field: Field) => field.type === 'inputbool' && (/^show_?password$/i.test(field.id) || /show\s*password|показать\s+пароль/i.test(field.label || ''))
const hiddenField = (field: Field) => passwordToggle(field) && !hasPassword.value
const siteWarning = computed(() => {
  const f = form.value
  if (!f) return ''
  const warnings = new Set(f.warnings || [])
  const notes = f.fields.filter(isNote).map(x => `${x.label || ''} ${x.value || ''}`).join(' ')
  if (formErrorCode.value === 'upstream_tracker_unreachable' || warnings.has('upstream_tracker_unreachable') || /\berror\s*52[0-4]\b|tracker seems to be down/i.test(notes)) {
    return 'Внимание: трекер отвечал ошибкой доступности (Error 522 / источник недоступен). Проверьте сайт трекера и указанное зеркало.'
  }
  if (formErrorCode.value === 'cloudflare_challenge' || warnings.has('cloudflare_protected') || /cloudflare|flaresolverr/i.test(notes)) {
    return 'Трекер защищён Cloudflare: запросы проходят через FlareSolverr и обычно занимают 45–75 секунд.'
  }
  return ''
})
function jobStepText(job: ActiveJob | null) {
  if (!job) return ''
  const sec = job.elapsedSec > 0 ? ` · ${job.elapsedSec} с` : ''
  if (job.step === 'queued') return `${job.indexerName}: ожидание очереди в Jackett…${sec}`
  if (job.step === 'requesting_jackett') {
    return job.elapsedSec >= 5
      ? `${job.indexerName}: обход защиты Cloudflare через FlareSolverr (обычно 45–75 с)…${sec}`
      : `${job.indexerName}: запрос настроек у Jackett…${sec}`
  }
  if (job.step === 'saving_jackett') {
    return job.elapsedSec >= 5
      ? `${job.indexerName}: сохранение и вход на трекер через FlareSolverr (может занять 1–2 мин)…${sec}`
      : `${job.indexerName}: сохранение настроек в Jackett…${sec}`
  }
  if (job.step === 'testing_jackett') return `${job.indexerName}: тестовый запрос через Jackett…${sec}`
  if (job.step === 'verifying_search') return `${job.indexerName}: настройки сохранены · проверочный поиск по трекеру…${sec}`
  return `${job.indexerName}: обращение к Jackett…${sec}`
}
function stopJobTimer() {
  if (typeof clearInterval === 'function' && elapsedTimer !== undefined) clearInterval(elapsedTimer)
  elapsedTimer = undefined
  if (pollAbort) { pollAbort.abort(); pollAbort = null }
  if (pollWake) { const w = pollWake; pollWake = null; w() }
  activeJob.value = null
  waiting.value = ''
}
function startJobTracking(row: Indexer, kind: JobKind) {
  stopJobTimer()
  const startedAt = Date.now()
  pollAbort = typeof AbortController !== 'undefined' ? new AbortController() : null
  activeJob.value = { indexerId: row.id, indexerName: row.name, kind, jobId: null, step: kind === 'save' ? 'saving_jackett' : (kind === 'test' ? 'testing_jackett' : 'requesting_jackett'), startedAt, elapsedSec: 0 }
  waiting.value = jobStepText(activeJob.value)
  if (typeof setInterval === 'function') {
    elapsedTimer = setInterval(() => {
      if (!alive || !activeJob.value) return
      activeJob.value = { ...activeJob.value, elapsedSec: Math.floor((Date.now() - startedAt) / 1000) }
      waiting.value = jobStepText(activeJob.value)
    }, 1000)
  }
  return ++jobToken
}
function cancelWait() {
  if (!activeJob.value) return
  const { indexerId, indexerName, jobId, kind } = activeJob.value
  ++jobToken
  stopJobTimer()
  error.value = ''
  if (kind === 'config') {
    clearRowBusy(indexerId)
    if (jobId) void axios.delete(jobPath(jobId), authShort()).catch(() => {})
    notice.value = `${indexerName}: ожидание ответа в интерфейсе остановлено. Можно сразу открыть другой индексатор.`
    return
  }
  // A save/test keeps running on the server: the row stays locked until it finishes.
  setRowBusy(indexerId, kind)
  noteRow.value = indexerId
  notice.value = `${indexerName}: ожидание остановлено. Операция завершается на сервере; кнопки этого трекера разблокируются сами.`
  if (jobId) void watchServerJob(indexerId, jobId, indexerName)
  else setTimeout(() => { void loadIndexers(false, true) }, 1000)
}
async function watchServerJob(id: string, jobId: string, name: string) {
  if (watching.has(id)) return
  watching.add(id)
  const instance = selected.value
  try {
    for (let i = 0; i < 120 && alive && instance === selected.value; i++) {
      await new Promise<void>(resolve => setTimeout(resolve, 3000))
      try { const { data } = await axios.get(jobPath(jobId), authShort()); if (data?.status !== 'pending') break } catch (e: any) { if (e?.response?.status === 404) break }
    }
  } finally { watching.delete(id) }
  if (!alive || instance !== selected.value) return
  clearRowBusy(id)
  await loadIndexers(true, true)
  if (alive) { noteRow.value = id; notice.value = `${name}: операция на сервере завершена, список обновлён.` }
}
// Rows the server reports as busy (page reload, another tab, a cancelled wait) lock themselves.
function syncServerJobs(rows: Indexer[]) {
  for (const row of rows) {
    const job = row.active_job
    if (job) {
      if (activeJob.value?.indexerId === row.id) continue
      setRowBusy(row.id, (['config', 'save', 'test'].includes(job.kind) ? job.kind : 'save') as RowKind)
      if (job.own && job.job_id) void watchServerJob(row.id, job.job_id, row.name)
    } else if (busyRows.value[row.id] && activeJob.value?.indexerId !== row.id && !watching.has(row.id) && busyRows.value[row.id] !== 'delete') clearRowBusy(row.id)
  }
}
const jobKindText: Record<string, string> = { config: 'открытие формы', save: 'сохранение', test: 'проверка' }
const serverJobText = (row: Indexer) => row.active_job && activeJob.value?.indexerId !== row.id
  ? `Идёт ${jobKindText[row.active_job.kind] || 'операция'} на сервере${row.active_job.elapsed_ms ? ` · ${Math.floor(row.active_job.elapsed_ms / 1000)} с` : ''}${row.active_job.own === false ? ' (другой администратор)' : ''}…`
  : ''
const httpOnly = (row: Indexer) => row.https_supported === false && row.site_link_scheme === 'http'
const rowMessage = (row: Indexer) => noteRow.value === row.id
function failure(e: any) { return messages[e?.response?.data?.code] || 'Не удалось связаться с Jackett. Обновите состояние и повторите проверку.' }
function showConnected() { filter.value = 'configured'; query.value = ''; page.value = 1; offerConnected.value = false }
function changeFilter() { if (filter.value === 'configured') query.value = ''; page.value = 1; offerConnected.value = false; close() }
function switchInstance() { indexers.value = []; observed.value = ''; busyRows.value = {}; void loadIndexers() }
function setPage(next: number) { page.value = next; close() }
function close() { editing.value = null; form.value = null; draft.value = {}; initial.value = {}; cleared.value = {}; confirming.value = null; reloadTarget.value = null; formErrorCode.value = ''; formStale.value = false }
function resetDraft() {
  draft.value = {}; initial.value = {}; cleared.value = {}
  for (const field of form.value?.fields || []) {
    if (field.type === 'displayimage' || isNote(field)) continue
    const value = field.secret ? '' : field.value
    draft.value[field.id] = Array.isArray(value) ? [...value] : value
    initial.value[field.id] = Array.isArray(value) ? [...value] : value
  }
}
// Non-secret edits (login, mirror, filters, switches) survive a form reload; secrets and used captcha answers never do.
const sameValue = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b)
function keptEdits(f: Form | null) {
  const kept: Record<string, any> = {}
  for (const field of f?.fields || []) {
    if (field.type === 'displayimage' || isNote(field) || field.secret || /captcha/i.test(field.id) || locked(field) || isPassword(field)) continue
    if (!sameValue(draft.value[field.id], initial.value[field.id])) kept[field.id] = Array.isArray(draft.value[field.id]) ? [...draft.value[field.id]] : draft.value[field.id]
  }
  return kept
}
function applyEdits(kept: Record<string, any>) {
  for (const field of form.value?.fields || []) {
    if (!(field.id in kept) || locked(field)) continue
    if (field.id === 'sitelink' && !sitelinkOptions(field)?.includes(kept[field.id])) continue
    draft.value[field.id] = kept[field.id]
  }
}
const matched = computed(() => indexers.value.filter(x => (filter.value !== 'configured' || x.configured) && `${x.name} ${x.id} ${x.language}`.toLowerCase().includes(query.value.toLowerCase())))
const pages = computed(() => Math.max(1, Math.ceil(matched.value.length / 20)))
const visible = computed(() => matched.value.slice((Math.min(page.value, pages.value) - 1) * 20, Math.min(page.value, pages.value) * 20))
const connected = computed(() => indexers.value.filter(x => x.configured).length)

// silent: refresh in place (no collapse, no scroll jump, open forms stay); otherwise a full reload.
async function loadIndexers(runAuto = true, silent = false) {
  const token = silent ? generation : ++generation
  if (!silent) { busy.value = true; error.value = ''; noteRow.value = ''; close() }
  try {
    const { data } = await axios.get(`${base}/${encodeURIComponent(selected.value)}/indexers`, auth())
    if (!alive || token !== generation) return
    // The list is replaced atomically: it never goes through an empty state.
    indexers.value = data.indexers; observed.value = new Date(data.observed_at).toLocaleString()
    proxyRouting.value = typeof data.proxy_routing === 'string' ? data.proxy_routing : null
    if (!silent) page.value = 1
    syncServerJobs(data.indexers)
    if (runAuto) void autoCheck()
  } catch (e) { if (alive && token === generation && !silent) error.value = failure(e) }
  finally { if (alive && token === generation && !silent) busy.value = false }
}
// Resolves when the check already running for a tracker (e.g. the automatic one) ends.
const waiters: Record<string, (() => void)[]> = {}
const settled = (id: string) => checking.value[id] ? new Promise<void>(resolve => { (waiters[id] ||= []).push(resolve) }) : Promise.resolve()
// One real search per tracker; the result is stored and shown with its time.
async function check(row: Indexer, source: 'manual' | 'auto' = 'manual', quiet = false) {
  if (!row.configured || checking.value[row.id] || serviceBusy.value || holdsWrite(row)) return
  const key = selected.value, id = row.id
  checking.value = { ...checking.value, [id]: true }
  if (source === 'manual' && !quiet) { error.value = ''; notice.value = ''; noteRow.value = id }
  try {
    const { data } = await axios.post(`${path(row)}/check`, { source }, auth())
    if (!alive || key !== selected.value) return
    const target = indexers.value.find(x => x.id === id)
    if (target && data?.check) target.check = data.check
  } catch (e: any) {
    if (!alive || key !== selected.value || source !== 'manual' || (quiet && (activeJob.value || editing.value))) return
    if (e?.response?.data?.code === 'check_in_progress') notice.value = `${row.name}: проверка уже выполняется, дождитесь результата.`
    else error.value = failure(e)
  } finally {
    if (alive) { const next = { ...checking.value }; delete next[id]; checking.value = next }
    const done = waiters[id] || []; delete waiters[id]; for (const resolve of done) resolve()
  }
}
async function checkAll() {
  if (checkingAll.value || serviceBusy.value) return
  checkingAll.value = true; error.value = ''; notice.value = ''
  try { for (const row of indexers.value.filter(x => x.configured)) { if (!alive) return; await check(row, 'manual', true) } }
  finally { if (alive) checkingAll.value = false }
}
const fresh = (row: Indexer) => !!row.check && Date.now() - Date.parse(row.check.checked_at) < STALE_MS
async function autoCheck(skip = '') {
  const token = generation
  const stale = indexers.value.filter(x => x.configured && x.id !== skip && !fresh(x))
  // Sequential: never a burst of tracker searches; a reloaded list starts its own pass.
  // Never start or continue background checks while editing or running an indexer job.
  for (const row of stale) {
    if (!alive || token !== generation) return
    if (editing.value || activeJob.value) return
    if (!fresh(row)) await check(row, 'auto')
  }
}
async function load() {
  loading.value = true; busy.value = true; error.value = ''; ++generation; ++jobToken; stopJobTimer(); close(); busyRows.value = {}; noteRow.value = ''; instances.value = []; selected.value = ''; indexers.value = []; observed.value = ''
  try {
    const { data } = await axios.get(base, auth())
    if (!alive) return
    instances.value = data.instances
    selected.value = data.instances[0]?.id || ''
    if (selected.value) await loadIndexers()
  } catch (e) { if (alive) error.value = failure(e) }
  finally { if (alive) { loading.value = false; busy.value = false } }
}
function waitPollTick(ms: number) {
  return new Promise<void>(resolve => {
    let settledTick = false
    const done = () => {
      if (settledTick) return
      settledTick = true
      if (pollWake === done) pollWake = null
      resolve()
    }
    pollWake = done
    setTimeout(done, ms)
  })
}
async function pollJob(jobId: string, deadline: number, op: number): Promise<any> {
  const start = Date.now()
  if (activeJob.value && op === jobToken) {
    activeJob.value = { ...activeJob.value, jobId }
  }
  while (alive && op === jobToken && Date.now() - start < deadline) {
    await waitPollTick(POLL_INTERVAL)
    if (!alive || op !== jobToken) throw new Error('JOB_WAIT_CANCELLED')
    const { data } = await axios.get(jobPath(jobId), authShort(pollAbort?.signal))
    if (!alive || op !== jobToken) throw new Error('JOB_WAIT_CANCELLED')
    if (activeJob.value) {
      const elapsedSec = typeof data?.elapsed_ms === 'number'
        ? Math.floor(data.elapsed_ms / 1000)
        : Math.floor((Date.now() - activeJob.value.startedAt) / 1000)
      activeJob.value = { ...activeJob.value, step: data?.step || activeJob.value.step, elapsedSec }
      waiting.value = jobStepText(activeJob.value)
    }
    if (data.status === 'ok') return data.result
    if (data.status === 'error') throw { response: { status: 502, data: { code: 'jackett_action_failed' } } }
  }
  if (!alive || op !== jobToken) throw new Error('JOB_WAIT_CANCELLED')
  throw { response: { status: 504, data: { code: 'job_poll_timeout' } } }
}
async function fetchConfigForm(row: Indexer, op: number): Promise<Form> {
  let data: any
  try {
    const job = await axios.post(`${path(row)}/config-jobs`, null, authShort(pollAbort?.signal))
    if (job.data?.job_id) {
      const result = await pollJob(job.data.job_id, POLL_TIMEOUT, op)
      if (result.step === 'failed') {
        throw { response: { status: result.status || 502, data: { code: result.code } } }
      }
      data = result
    } else {
      data = job.data
    }
  } catch (jobErr: any) {
    if (jobErr?.response?.status === 404 || jobErr?.response?.status === 405) {
      const resp = await axios.get(`${path(row)}/config`, auth(pollAbort?.signal))
      data = resp.data
    } else {
      throw jobErr
    }
  }
  return data as Form
}
async function focusFormHeading() {
  await nextTick()
  const el = document.querySelector<HTMLElement>('.jackett-form h3')
  // Never scroll: the form may finish loading 50-75 s later, while the admin is reading another section.
  el?.focus({ preventScroll: true })
}
async function open(row: Indexer) {
  if (busy.value || serviceBusy.value || busyRows.value[row.id]) return
  // Opening another tracker releases the wait of the previous one (a save keeps running on the server).
  if (activeJob.value && activeJob.value.indexerId !== row.id) cancelWait()
  close(); notice.value = ''; error.value = ''; noteRow.value = row.id; offerConnected.value = false
  setRowBusy(row.id, 'config')
  const op = startJobTracking(row, 'config')
  try {
    const data = await fetchConfigForm(row, op)
    if (!alive || op !== jobToken) return
    editing.value = row; form.value = data; resetDraft()
    await focusFormHeading()
  } catch (e: any) {
    if (!alive || op !== jobToken || e?.message === 'JOB_WAIT_CANCELLED') return
    reloadTarget.value = row
    error.value = failure(e)
  } finally {
    if (alive && op === jobToken) { clearRowBusy(row.id); stopJobTimer() }
  }
}
async function submitSaveForm(row: Indexer, revision: string, changes: Record<string, any>, op: number) {
  try {
    const job = await axios.post(`${path(row)}/save-jobs`, { revision, changes }, authShort(pollAbort?.signal))
    if (!job.data?.job_id) return job.data
    const result = await pollJob(job.data.job_id, POLL_TIMEOUT, op)
    if (result.step === 'failed') {
      throw { response: { status: result.result_status || 502, data: result } }
    }
    return result
  } catch (jobErr: any) {
    if (jobErr?.response?.status === 404 || jobErr?.response?.status === 405) {
      const resp = await axios.post(`${path(row)}/config`, { revision, changes }, auth(pollAbort?.signal))
      return resp.data
    }
    throw jobErr
  }
}
// Fetches a fresh form for the open tracker and re-applies the admin's non-secret edits.
// The open form is never torn down: on failure it stays (stale) with the error shown inside it.
async function doReload(row: Indexer, op: number, kept: Record<string, any>) {
  if (activeJob.value) activeJob.value = { ...activeJob.value, kind: 'config', step: 'requesting_jackett' }
  try {
    const freshForm = await fetchConfigForm(row, op)
    if (!alive || op !== jobToken) return
    form.value = freshForm; formStale.value = false; resetDraft(); applyEdits(kept)
    await focusFormHeading()
  } catch (reload: any) {
    if (alive && op === jobToken && reload?.message !== 'JOB_WAIT_CANCELLED') { notice.value = ''; error.value = failure(reload); formStale.value = true }
  }
}
async function reloadForm() {
  const row = editing.value
  if (!row || !form.value || busyRows.value[row.id] || serviceBusy.value) return
  const kept = keptEdits(form.value)
  error.value = ''; notice.value = ''; noteRow.value = row.id; formErrorCode.value = ''
  setRowBusy(row.id, 'config')
  const op = startJobTracking(row, 'config')
  try { await doReload(row, op, kept) } finally { if (alive && op === jobToken) { clearRowBusy(row.id); stopJobTimer() } }
}
async function save() {
  if (!editing.value || !form.value || busy.value || serviceBusy.value || formStale.value || busyRows.value[editing.value.id]) return
  const row = editing.value
  const currentForm = form.value
  const changes: Record<string, any> = {}
  for (const field of currentForm.fields) {
    if (field.type === 'displayimage' || isNote(field) || hiddenField(field) || locked(field)) continue
    const value = draft.value[field.id]
    if (field.secret) {
      // Saved secrets are never sent to the browser: an empty box means "keep".
      if (cleared.value[field.id] && field.saved) changes[field.id] = { mode: 'clear' }
      else if (value) changes[field.id] = { mode: 'replace', value }
    } else if (TEXT.includes(field.type)) {
      // Ordinary values are shown as saved: only real edits are sent, '' empties the field.
      if (typeof value === 'string' && value !== initial.value[field.id]) changes[field.id] = { mode: 'replace', value }
    } else changes[field.id] = { mode: 'replace', value }
  }
  error.value = ''; notice.value = ''; formErrorCode.value = ''; noteRow.value = row.id; offerConnected.value = false
  setRowBusy(row.id, 'save')
  const op = startJobTracking(row, 'save')
  try {
    const data = await submitSaveForm(row, currentForm.revision, changes, op)
    if (!alive || op !== jobToken) return
    // The backend returns once Jackett saved; the Torznab check may still be pending.
    const verified: Check | null = data?.check || null
    // No forced jump to "connected": the list the admin is looking at stays where it is.
    close(); await loadIndexers(!!verified, true)
    if (!alive || op !== jobToken) return
    noteRow.value = row.id
    offerConnected.value = filter.value !== 'configured' || !!query.value.trim()
    const target = indexers.value.find(x => x.id === row.id)
    if (target && verified && !target.check) target.check = verified
    if (!verified && target) {
      notice.value = `${row.name}: Jackett принял настройки. Выполняется фоновая проверка поиска…`
      clearRowBusy(row.id)
      stopJobTimer()
      // Strictly sequential: the manual post-save check first, the stale-list pass after it.
      void (checking.value[target.id] ? settled(target.id) : check(target, 'manual', true))
        .then(() => { if (alive && !activeJob.value && !editing.value) report(row.name, target.check || null) })
        .catch(() => {})
        .then(() => autoCheck(row.id))
      return
    }
    report(row.name, verified)
  } catch (e: any) {
    if (!alive || op !== jobToken || e?.message === 'JOB_WAIT_CANCELLED') return
    const data = e?.response?.data || {}
    const code = data.code || ''
    formErrorCode.value = code
    const failed: Check | null = data.check || null
    const target = indexers.value.find(x => x.id === row.id)
    if (target && failed) { target.check = failed; if (!failed.ok) target.search_use = 'skipped' }
    // The open form is never destroyed: typed fields, chosen mirror and switches stay in place.
    const kept = code === 'config_changed_reload' ? {} : keptEdits(currentForm)
    const fresh = data.fresh_config
    if (fresh && Array.isArray(fresh.fields) && fresh.revision) {
      // Jackett returned the new captcha form with the rejection: no second slow config fetch.
      form.value = fresh; formStale.value = false; resetDraft(); applyEdits(kept)
      notice.value = messages.captcha_required; error.value = ''
      await focusFormHeading()
      return
    }
    if (code === 'captcha_required') notice.value = messages.captcha_required
    else error.value = failed ? `${failure(e)} Статус: ${verdict(failed)}.` : failure(e)
    // reload_required=false: the one-time form token is still valid, so the save can simply be retried.
    formStale.value = data.reload_required === true || code === 'config_changed_reload'
    // A consumed form means the typed secrets were already spent: they are dropped, ordinary fields stay.
    if (formStale.value) for (const field of currentForm.fields) if (field.secret || isPassword(field)) { draft.value[field.id] = ''; cleared.value[field.id] = false }
    if (formStale.value && AUTO_RELOAD_CODES.has(code)) await doReload(row, op, kept)
  } finally {
    for (const key of Object.keys(changes)) delete changes[key]
    if (alive && op === jobToken) { clearRowBusy(row.id); stopJobTimer() }
  }
}
async function action(row: Indexer, kind: 'delete') {
  if (serviceBusy.value || kind !== 'delete' || holdsWrite(row)) return
  // A read-only config fetch of this tracker is cancelled, never an obstacle for removing it.
  if (activeJob.value?.indexerId === row.id && activeJob.value.kind === 'config') cancelWait()
  if (editing.value?.id === row.id) close()
  setRowBusy(row.id, 'delete'); error.value = ''; notice.value = ''; noteRow.value = row.id; confirming.value = null; offerConnected.value = false
  try {
    await axios.delete(path(row), { ...auth(), data: { confirm: row.id } })
    if (!alive) return
    notice.value = `${row.name}: подключение удалено из Jackett.`
    await loadIndexers(true, true)
  } catch (e: any) {
    if (!alive) return
    const job = e?.response?.data?.active_job
    error.value = job ? `${failure(e)} Сейчас идёт: ${jobKindText[job.kind] || 'операция'}${job.elapsed_ms ? ` · ${Math.floor(job.elapsed_ms / 1000)} с` : ''}.` : failure(e)
    if (job) void loadIndexers(false, true)
  } finally { if (alive) clearRowBusy(row.id) }
}
// After an Admin add/remove of an instance: refresh the list and keep the
// selection (and an open form) while that instance still exists.
async function reloadInstances() {
  try {
    const { data } = await axios.get(base, auth())
    if (!alive || !Array.isArray(data?.instances)) return
    instances.value = data.instances
    if (!data.instances.some((x: { id: string }) => x.id === selected.value)) {
      ++generation; close(); indexers.value = []; observed.value = ''
      selected.value = data.instances[0]?.id || ''
      if (selected.value) await loadIndexers()
    }
  } catch (e) { if (alive) error.value = failure(e) }
}
function cancelConfigKeepalive() {
  const job = activeJob.value
  if (!job?.jobId || job.kind !== 'config' || !selected.value || typeof fetch !== 'function') return
  void fetch(jobPath(job.jobId), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${localStorage.getItem('admin_token')}` },
    keepalive: true,
  }).catch(() => {})
}
function onPageHide() { cancelConfigKeepalive() }
onMounted(() => {
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide)
  return load()
})
onBeforeUnmount(() => {
  alive = false; ++generation; ++jobToken
  if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide)
  cancelConfigKeepalive(); stopJobTimer(); close()
})
function setUpdating(service: 'jackett' | 'flaresolverr', value: boolean) { updating.value = { ...updating.value, [service]: value } }
// After an update of Jackett/FlareSolverr the indexers are read again from the restarted service.
async function afterUpdate() { if (alive && selected.value) await loadIndexers() }
// 0.6.8: proxy block of a row (status, exit IP, flag, city), ⇄ re-check and ✏️ modal.
const proxyOf = (row: Indexer) => row.proxy?.mode === 'proxy' ? row.proxy : null
function proxyStatus(p: ProxyView) { return p.status === 'ok' ? 'Прокси работает' : p.status === 'error' ? 'Прокси не прошёл проверку' : 'Прокси ещё не проверен' }
function proxyPlace(p: ProxyView) { return p.city || p.country_name || p.country_code || '' }
async function recheckProxy(row: Indexer) {
  const p = proxyOf(row)
  if (!p || proxyChecking.value[p.id]) return
  proxyChecking.value = { ...proxyChecking.value, [p.id]: true }
  try {
    const { data } = await axios.post(`/api/v1/admin/torrent-search/proxies/${encodeURIComponent(p.id)}/check`, {}, { ...authShort(), timeout: 30000 })
    if (data?.proxy?.id === p.id) for (const item of indexers.value) if (proxyOf(item)?.id === p.id) item.proxy = { mode: 'proxy', ...data.proxy }
  } catch (e) { error.value = failure(e); noteRow.value = row.id }
  finally { const next = { ...proxyChecking.value }; delete next[p.id]; proxyChecking.value = next }
}
function proxySaved(binding: ProxyBinding) {
  const target = proxyTarget.value
  if (target) { const item = indexers.value.find(x => x.id === target.id); if (item) item.proxy = binding }
  void loadIndexers(false, true)
}
defineExpose({ reloadInstances })
</script>

<template>
  <section class="jackett-panel" aria-labelledby="jackett-title" :aria-busy="busy || loading">
    <header class="jackett-heading">
      <div><h2 id="jackett-title">Jackett · индексаторы</h2><p>Общий поиск для torrent-нод. Управление здесь, без отдельного публичного порта Jackett.</p></div>
      <button type="button" :disabled="busy || loading" @click="load">Обновить</button>
    </header>
    <p v-if="loading" role="status">Загрузка поискового сервиса…</p>
    <p v-if="error && !noteRow" class="jackett-error" role="alert">{{ error }}</p>
    <p v-if="notice && !noteRow" class="jackett-notice" role="status">{{ notice }}</p>
    <p v-if="!loading && !error && !instances.length">Jackett ещё не подключён к Backend. Сначала установите общий поисковый сервис; открывать его порт в Интернет не нужно.</p>
    <template v-if="instances.length">
      <ServiceVersion v-if="selected" service="jackett" :target="selected" :locked="indexerBusy || !!updating.flaresolverr" :locked-reason="lockReason('flaresolverr')" @busy-change="setUpdating('jackett', $event)" @updated="afterUpdate" />
      <ServiceVersion v-if="selected" service="flaresolverr" :target="selected" :locked="indexerBusy || !!updating.jackett" :locked-reason="lockReason('jackett')" @busy-change="setUpdating('flaresolverr', $event)" @updated="afterUpdate" />
      <p v-if="serviceBusy" class="jackett-wait" role="status">{{ serviceBusyText }}</p>
      <div class="jackett-toolbar">
        <label v-if="instances.length > 1">Поисковый сервис<select v-model="selected" :disabled="busy" @change="switchInstance"><option v-for="item in instances" :key="item.id" :value="item.id">{{ item.name }}</option></select></label>
        <label>Трекеры<select v-model="filter" :disabled="busy" @change="changeFilter"><option value="configured">Подключённые ({{ connected }})</option><option value="all">Все доступные ({{ indexers.length }})</option></select></label>
        <label>Найти индексатор<input v-model="query" type="search" placeholder="Название или язык" :disabled="busy" @input="page = 1" /></label>
      </div>
      <p v-if="observed" class="jackett-count" role="status">Подключено индексаторов: <strong>{{ connected }}</strong><span v-if="query.trim()"> · Найдено по фильтру: {{ matched.length }} <button type="button" :disabled="busy" @click="query = ''; page = 1">Сбросить поиск</button></span><button v-if="connected" type="button" class="jackett-check-all" :disabled="busy || checkingAll || serviceBusy" @click="checkAll">{{ checkingAll ? 'Проверка…' : 'Проверить все' }}</button></p>
      <p v-if="observed" class="jackett-meta">Состояние Jackett: {{ observed }}. Статус — результат реального поиска через Jackett по каждому трекеру (сохранение настроек тоже подтверждается таким поиском); результаты старше 30 минут перепроверяются автоматически. Рабочие трекеры сами используются поиском раздач; трекер с ошибкой проверки исключается из него до успешной проверки (не дольше 24 ч). Это не проверка воспроизведения.</p>
      <p v-if="proxyRouting === 'egress'" class="jackett-meta" role="status" data-proxy-routing="egress">Прокси-контур: Jackett и FlareSolverr изолированы через маршрутизатор (без split-IP).</p>
      <p v-else-if="proxyRouting === 'egress_legacy'" class="jackett-warning" role="note" data-proxy-routing="egress_legacy">Прокси-контур: FlareSolverr ещё не изолирован (split-IP). Обновите список или примените прокси любого трекера — он будет переведён на шлюз маршрутизатора.</p>
      <ul class="jackett-list" aria-label="Индексаторы">
        <li v-for="row in visible" :key="row.id">
          <div class="jackett-row-main">
            <div class="jackett-name"><strong>{{ row.name }}</strong><span>{{ row.type }} · {{ row.language }} · <span :class="['jackett-status', statusKind(row)]">{{ status(row) }}</span></span></div>
            <div class="jackett-proxy" :class="proxyOf(row)?.status || 'direct'" role="group" :aria-label="`Прокси ${row.name}`">
              <span class="jackett-proxy-label">Proxy</span>
              <template v-if="proxyOf(row)">
                <span :class="['jackett-proxy-dot', proxyOf(row)!.status]" :title="proxyStatus(proxyOf(row)!)"></span>
                <span class="jackett-proxy-flag" :title="proxyOf(row)!.country_name || ''">{{ proxyOf(row)!.flag || '🌐' }}</span>
                <span class="jackett-proxy-ip">{{ proxyOf(row)!.exit_ip || proxyOf(row)!.host }}</span>
                <span v-if="proxyPlace(proxyOf(row)!)" class="jackett-proxy-city">{{ proxyPlace(proxyOf(row)!) }}</span>
                <button type="button" class="jackett-icon" :disabled="!!proxyChecking[proxyOf(row)!.id]" title="Перепроверить прокси" aria-label="Перепроверить прокси" @click="recheckProxy(row)">{{ proxyChecking[proxyOf(row)!.id] ? '…' : '⇄' }}</button>
              </template>
              <span v-else class="jackett-proxy-direct">DIRECT · без прокси</span>
              <button type="button" class="jackett-icon" title="Настроить прокси" aria-label="Настроить прокси" @click="proxyTarget = row">✏️</button>
            </div>
            <div class="jackett-actions">
              <button type="button" :disabled="busy || serviceBusy || !!busyRows[row.id]" @click="open(row)">{{ activeJob?.indexerId === row.id ? (activeJob.kind === 'config' ? `Открытие… ${activeJob.elapsedSec} с` : `Сохранение… ${activeJob.elapsedSec} с`) : (row.configured ? 'Настроить' : 'Подключить') }}</button>
              <button v-if="row.configured" type="button" :disabled="serviceBusy || !!checking[row.id] || holdsWrite(row)" @click="check(row, 'manual')">{{ checking[row.id] ? 'Проверка…' : 'Проверить' }}</button>
              <button v-if="row.configured" type="button" class="danger" :disabled="serviceBusy || holdsWrite(row)" :title="holdsWrite(row) ? 'Идёт сохранение или проверка этого трекера: дождитесь завершения' : ''" @click="confirming = confirming?.id === row.id ? null : row; error = ''">Удалить</button>
            </div>
          </div>
          <p v-if="httpOnly(row)" class="jackett-warning" role="note">Этот трекер не поддерживает HTTPS, а подключения по незащищённому каналу блокируются защитой: сохранение не пройдёт. <span v-if="row.id.startsWith('rutracker')">Воспользуйтесь RuTracker.org с официальным HTTPS-зеркалом.</span></p>
          <p v-if="row.mirrors?.length" class="jackett-hint">Официальные HTTPS-зеркала: {{ row.mirrors.join(', ') }}</p>
          <p v-if="serverJobText(row)" class="jackett-inline-wait" role="status">{{ serverJobText(row) }}</p>
          <p v-if="reloadTarget?.id === row.id && !form" class="jackett-reload" role="status"><span>Форма не загрузилась. Автоматического повтора нет, чтобы не повторять долгое ожидание.</span><button type="button" :disabled="busy || serviceBusy || !!busyRows[row.id]" @click="open(reloadTarget!)">Загрузить форму заново</button></p>
          <template v-if="rowMessage(row) && !(editing?.id === row.id && form)">
            <p v-if="error" class="jackett-error" role="alert">{{ error }}</p>
            <p v-if="notice" class="jackett-notice" role="status">{{ notice }} <button v-if="offerConnected" type="button" class="jackett-cancel" @click="showConnected">Перейти к подключённым</button></p>
          </template>
          <div v-if="confirming?.id === row.id" class="jackett-confirm" role="group" aria-label="Подтверждение удаления">
            <p>Удалить настройки {{ confirming.name }} из Jackett? Сохранённая авторизация этого трекера будет удалена.</p>
            <div class="jackett-actions">
              <button type="button" class="danger" :disabled="serviceBusy || holdsWrite(confirming)" @click="action(confirming!, 'delete')">Да, удалить</button>
              <button type="button" @click="confirming = null">Отмена</button>
            </div>
          </div>
          <div v-if="activeJob?.indexerId === row.id" class="jackett-inline-wait" role="status"><span>{{ jobStepText(activeJob) }}</span><button type="button" class="jackett-cancel" @click="cancelWait">Отменить ожидание</button></div>
          <form v-if="editing?.id === row.id && form" class="jackett-form" autocomplete="off" @submit.prevent="save">
            <header class="jackett-heading"><h3 tabindex="-1">{{ editing.name }} · настройки</h3><button type="button" :disabled="formBusy" @click="close">Закрыть</button></header>
            <p>Сохранённые пароли, cookie и ключи скрыты: пустое поле оставляет прежнее значение, удаление — отдельным переключателем. Обычные поля (логин, фильтры) показаны с сохранёнными значениями.</p>
            <p v-if="cookieOnly" class="jackett-cookie" role="note">Этот трекер использует авторизацию через Cookie (без логина и пароля). Войдите на сайт трекера в браузере, скопируйте Cookie из инструментов разработчика (F12) и вставьте в поле Cookie.</p>
            <p v-if="siteWarning" class="jackett-warning" role="note">{{ siteWarning }}</p>
            <p v-if="form.unsupported.length" class="jackett-error" role="alert">Для этого трекера требуется дополнительная проверка, пока не поддерживаемая здесь: {{ form.unsupported.join(', ') }}. Подключение не подтверждено.</p>
            <p v-if="httpOnly(row)" class="jackett-warning" role="note">Трекер работает только по HTTP: сохранение будет отклонено политикой безопасности (нужно HTTPS).</p>
            <fieldset :disabled="formBusy || serviceBusy"><legend class="sr-only">Параметры индексатора</legend>
              <template v-for="(field, i) in form.fields" :key="field.id">
              <div v-if="isNote(field)" class="jackett-info" role="note"><strong v-if="field.label">{{ field.label }}</strong><p>{{ field.value }}</p></div>
              <div v-else-if="!hiddenField(field)" class="jackett-field">
                <label :for="`jackett-field-${i}`">{{ field.label }}</label>
                <img v-if="field.type === 'displayimage' && typeof field.value === 'string' && field.value.startsWith('data:image/')" :id="`jackett-field-${i}`" class="jackett-captcha" :src="field.value" alt="Код проверки (CAPTCHA)" referrerpolicy="no-referrer" />
                <input v-else-if="field.type === 'inputbool'" :id="`jackett-field-${i}`" v-model="draft[field.id]" type="checkbox" />
                <select v-else-if="field.type === 'inputselect'" :id="`jackett-field-${i}`" v-model="draft[field.id]"><option v-for="(label, value) in field.options" :key="value" :value="value">{{ label }}</option></select>
                <select v-else-if="field.type === 'inputcheckbox'" :id="`jackett-field-${i}`" v-model="draft[field.id]" multiple><option v-for="(label, value) in field.options" :key="value" :value="value">{{ label }}</option></select>
                <select v-else-if="sitelinkOptions(field)" :id="`jackett-field-${i}`" v-model="draft[field.id]"><option v-for="mirror in sitelinkOptions(field)" :key="mirror" :value="mirror">{{ mirror }}</option></select>
                <input v-else :id="`jackett-field-${i}`" v-model="draft[field.id]" :type="field.secret ? 'password' : 'text'" :readonly="locked(field)" :disabled="field.secret && cleared[field.id]" :placeholder="field.saved && field.secret ? 'Сохранено · оставить без изменений' : ''" :autocomplete="field.secret ? 'new-password' : 'off'" maxlength="16384" />
                <small v-if="sitelinkOptions(field)" class="jackett-hint">Если основной домен даёт Error 522 или долго открывается, переключите на официальное зеркало.</small>
                <label v-if="field.secret && field.saved" class="jackett-clear"><input v-model="cleared[field.id]" type="checkbox" />Удалить сохранённое значение</label>
              </div>
              </template>
            </fieldset>
            <p v-if="rowMessage(row) && error" class="jackett-error" role="alert">{{ error }}</p>
            <p v-if="rowMessage(row) && notice" class="jackett-notice" role="status">{{ notice }}</p>
            <p v-if="formStale" class="jackett-warning" role="note">Одноразовая форма уже использована: обновите её из Jackett (это может занять до минуты). Введённые несекретные поля и зеркало сохранятся.</p>
            <div class="jackett-actions"><button class="primary" type="submit" :disabled="formBusy || serviceBusy || formStale || !!form.unsupported.length">{{ formBusy ? `Выполняется…${activeJob ? ` ${activeJob.elapsedSec} с` : ''}` : (formErrorCode ? 'Повторить сохранение' : 'Сохранить / продолжить настройку') }}</button><button type="button" :disabled="formBusy || serviceBusy" @click="reloadForm">Перезагрузить форму из Jackett</button><button v-if="activeJob?.indexerId === row.id" type="button" class="jackett-cancel" @click="cancelWait">Отменить ожидание</button></div>
          </form>
        </li>
      </ul>
      <p v-if="!busy && !visible.length">{{ filter === 'configured' && !connected ? 'Подключённых трекеров пока нет. Выберите «Все доступные», чтобы добавить индексатор.' : 'Индексаторы не найдены.' }}</p>
      <IndexerProxyModal v-if="proxyTarget" :instance="selected" :indexer="proxyTarget" :routing="proxyRouting" @close="proxyTarget = null" @saved="proxySaved" />
      <nav v-if="pages > 1" class="jackett-actions" aria-label="Страницы индексаторов"><button :disabled="busy || page <= 1" @click="setPage(page - 1)">Назад</button><span>{{ Math.min(page, pages) }} / {{ pages }}</span><button :disabled="busy || page >= pages" @click="setPage(page + 1)">Далее</button></nav>
    </template>
  </section>
</template>

<style scoped>
/* One-line capsule: a long city («Frankfurt am Main») is ellipsized instead of pushing ✏️ / row actions to a second line. */
.jackett-proxy{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;flex:0 1 auto;padding:4px 10px;border:1px solid var(--ui-border,#39404b);border-radius:999px;font-size:13px;background:rgba(255,255,255,.03);min-width:0;max-width:100%;white-space:nowrap}
.jackett-proxy>*{flex-shrink:0}.jackett-proxy .jackett-icon,#app .jackett-proxy .jackett-icon{flex-shrink:0;white-space:nowrap}
.jackett-proxy-label{font-weight:700;letter-spacing:.04em;color:var(--ui-text-muted,#b9c1cf);text-transform:uppercase;font-size:11px}
.jackett-proxy-dot{width:9px;height:9px;border-radius:50%;background:#7f8794;flex:0 0 9px}.jackett-proxy-dot.ok{background:#2ecc71;box-shadow:0 0 6px #2ecc71}.jackett-proxy-dot.error{background:#e74c3c}
.jackett-proxy-flag{font-size:17px;line-height:1}.jackett-proxy-ip{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.jackett-proxy-city,.jackett-proxy-direct{color:var(--ui-text-muted,#b9c1cf)}
.jackett-proxy .jackett-proxy-ip{flex:0 1 auto;min-width:0;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jackett-proxy .jackett-proxy-city{flex:0 3 auto;min-width:0;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jackett-row-main>.jackett-name{flex:1 1 220px}.jackett-row-main>.jackett-actions{flex:0 0 auto;flex-wrap:nowrap}.jackett-row-main>.jackett-actions button,#app .jackett-row-main>.jackett-actions button{flex-shrink:0;white-space:nowrap}
.jackett-proxy.error{border-color:#c2474f}.jackett-proxy.ok{border-color:rgba(46,204,113,.55)}
.jackett-icon{border:1px solid var(--ui-border,#39404b);border-radius:8px;background:transparent;color:inherit;min-width:34px;padding:2px 8px;cursor:pointer;line-height:1.6}.jackett-icon:disabled{opacity:.5;cursor:not-allowed}
.jackett-status.ok{color:#7ee2a8}.jackett-hint{font-size:13px;color:var(--ui-text-muted,#b9c1cf)}.jackett-wait,.jackett-inline-wait{color:#8fc3ff;border-left:3px solid #8fc3ff;padding:8px 12px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;background:rgba(143,195,255,.06);border-radius:0 8px 8px 0}.jackett-status.bad{color:#ff9b9b}.jackett-check-all{margin-left:12px}
.jackett-panel{margin:0 0 24px;padding:24px;border:1px solid var(--ui-border,#39404b);border-radius:12px;background:var(--ui-surface,#171d27);color:var(--ui-text,#f5f6f8);font-size:16px;line-height:1.5;min-width:0}.jackett-panel *{box-sizing:border-box}.jackett-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.jackett-heading h2{margin:0;font-size:20px}.jackett-heading h3{margin:0;font-size:18px}.jackett-panel p{margin:8px 0 16px;color:var(--ui-text-muted,#b9c1cf)}.jackett-panel button,.jackett-panel input:not([type=checkbox]),.jackett-panel select{font:inherit;border:1px solid var(--ui-border,#4e5869);border-radius:8px;background:var(--ui-surface,#171d27);color:var(--ui-text,#f5f6f8);min-height:44px;padding:8px 12px;max-width:100%}.jackett-panel button{cursor:pointer;white-space:normal}.jackett-panel button:disabled{opacity:.55;cursor:wait}.jackett-panel :focus-visible{outline:2px solid #f6cf4b;outline-offset:3px}.jackett-panel input[type=checkbox]{width:20px;height:20px;accent-color:#f6cf4b}.jackett-toolbar{display:flex;flex-wrap:wrap;gap:16px;margin:20px 0 8px}.jackett-toolbar label{display:grid;gap:8px;flex:1;min-width:180px}.jackett-meta{font-size:14px}.jackett-list{list-style:none;margin:16px 0;padding:0}.jackett-list li{display:flex;flex-direction:column;gap:12px;padding:16px 0;border-bottom:1px solid var(--ui-border,#39404b)}.jackett-row-main{display:flex;align-items:center;justify-content:space-between;gap:16px;width:100%}.jackett-name{min-width:0;overflow-wrap:anywhere}.jackett-name span{display:block;font-size:14px;color:var(--ui-text-muted,#b9c1cf)}.jackett-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.jackett-panel .danger{color:#ffaaa5}.jackett-panel .jackett-error{color:#ffb6af;border-left:3px solid #ff8a80;padding-left:12px}.jackett-panel .jackett-notice{color:#a8e8bc;border-left:3px solid #71ce90;padding-left:12px}.jackett-reload{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border-left:3px solid #f6cf4b;background:rgba(246,207,75,.08);border-radius:0 8px 8px 0}.jackett-panel .jackett-warning{color:#ffe08a;padding:10px 12px;border-left:3px solid #f6cf4b;border-radius:0 8px 8px 0;background:rgba(246,207,75,.1)}.jackett-cancel{min-height:36px;padding:6px 12px;font-size:14px}.jackett-form,.jackett-confirm{margin-top:8px;padding-top:16px;border-top:1px dashed var(--ui-border,#39404b)}.jackett-form fieldset{border:0;padding:0;margin:16px 0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.jackett-field{min-width:0;display:flex;flex-direction:column;gap:8px}.jackett-field>label{overflow-wrap:anywhere}.jackett-captcha{max-width:100%;height:auto;align-self:flex-start;background:#fff;border-radius:6px;padding:4px}.jackett-clear{display:flex;align-items:center;gap:8px;font-size:14px;min-height:44px}.jackett-panel .primary{background:#f6cf4b;border-color:#f6cf4b;color:#171717}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.jackett-info{grid-column:1/-1;min-width:0;padding:10px 12px;border-left:3px solid #8fc3ff;border-radius:0 8px 8px 0;background:rgba(143,195,255,.08);overflow-wrap:anywhere}.jackett-info strong{display:block;font-size:14px}.jackett-panel .jackett-info p{margin:4px 0 0;white-space:pre-line;font-size:14px}.jackett-panel .jackett-cookie{color:var(--ui-text,#f5f6f8);padding:10px 12px;border-left:3px solid #f6cf4b;border-radius:0 8px 8px 0;background:rgba(246,207,75,.08)}@media(max-width:640px){.jackett-panel{padding:16px}.jackett-heading{flex-wrap:wrap}.jackett-row-main{align-items:flex-start;flex-direction:column}.jackett-row-main>.jackett-name{flex:0 0 auto;width:100%}.jackett-row-main>.jackett-actions{flex-wrap:wrap}.jackett-form fieldset{grid-template-columns:1fr}.jackett-toolbar label{min-width:100%;width:100%}.jackett-actions{width:100%}.jackett-actions button{flex:1}.jackett-form .primary{width:100%}}
</style>
