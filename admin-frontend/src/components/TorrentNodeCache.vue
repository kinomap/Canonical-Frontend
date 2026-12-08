<script setup lang="ts">
// 0.4.9 — resources and elastic NVMe/RAM cache of a torrent node (kinomap-node
// >= 2.0.0, embedded libtorrent). Contract: application/torrent_node_tuning.py
//   GET  /api/v1/admin/media/nodes/{id}/torrent-tuning   -> view (hardware, presets, limits, notes, status)
//   PUT  /api/v1/admin/media/nodes/{id}/torrent-tuning   {mode, params?} -> new view (applied by heartbeat <= 15 s, no SSH)
//   POST /api/v1/admin/media/nodes/{id}/torrent-cache/purge -> view with status.purge_pending
// All numbers come from the server for THIS node's hardware; the client only
// explains them, highlights the active mode and pre-checks Custom against limits.
import { computed, onMounted, onUnmounted, ref } from 'vue'
import axios from 'axios'
import { addToast } from '../toast'
import TorrentVpsGuide from './TorrentVpsGuide.vue'
import {
  MODE_META, PARAM_META, NUMERIC_KEYS, PRESET_MODES,
  activeMode, clampText, customErrors, diskLabel, fmtGb, fmtMb, fmtMs, fmtPercent, formatParam,
  noteInfo, presetRows, redeployReasons, serverErrors, stateInfo, unitText,
  type PresetMode, type TuningParams, type TuningView,
} from '../lib/torrentTuning'

const props = defineProps<{ nodeId: string; nodeVersion?: string | null }>()
const ALL_MODES = ['min', 'mid', 'max', 'custom'] as const
const emit = defineEmits<{ (e: 'redeploy'): void }>()

const view = ref<TuningView | null>(null)
const loading = ref(true)
const loadError = ref<string | null>(null)
const saving = ref<string | null>(null)
const purging = ref(false)
const confirmPurge = ref(false)
const customOpen = ref(false)
const draft = ref<TuningParams | null>(null)
const remoteErrors = ref<Record<string, string>>({})
const help = ref<string | null>(null)
const guideOpen = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false

const base = computed(() => `/api/v1/admin/media/nodes/${props.nodeId}`)
// Admin cookie session (httpClient drops the marker); never 'Bearer null'.
const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('admin_token') || 'cookie-session'}` } })

const hw = computed(() => view.value?.hardware ?? null)
const cache = computed(() => view.value?.cache ?? null)
const streams = computed(() => view.value?.streams ?? null)
const active = computed(() => activeMode(view.value))
const state = computed(() => stateInfo(view.value?.status?.state))
const purgePending = computed(() => !!view.value?.status?.purge_pending)
const reasons = computed(() => redeployReasons(view.value, props.nodeVersion))
const errors = computed(() => ({ ...customErrors(draft.value || {}, view.value?.limits || null), ...remoteErrors.value }))
const canEdit = computed(() => !!view.value?.supported && !!view.value?.presets && !!view.value?.limits)
const clamped = computed(() => Object.entries(view.value?.reported?.clamped || {}))
const cachedTitles = computed(() => {
  const c = cache.value
  if (!c) return null
  return typeof c.titles === 'number' ? c.titles : typeof c.saved === 'number' ? c.saved : null
})
const cacheUsedGb = computed(() => {
  const c = cache.value
  if (c && typeof c.used_bytes === 'number') return c.used_bytes / 1024 ** 3
  return hw.value?.cache_used_gb ?? null
})
const quotaGb = computed(() => {
  const c = cache.value
  return c && typeof c.quota_bytes === 'number' ? c.quota_bytes / 1024 ** 3 : null
})

function schedule() {
  if (disposed) return
  if (timer) clearTimeout(timer)
  // While the node has not confirmed a change, poll at heartbeat pace.
  const busy = ['pending', 'partial'].includes(view.value?.status?.state || '') || purgePending.value
  timer = setTimeout(load, busy ? 5000 : 15000)
}

async function load() {
  try {
    const resp = await axios.get(`${base.value}/torrent-tuning`, auth())
    view.value = resp.data
    loadError.value = null
    if (!customOpen.value) resetDraft()
  } catch (err: any) {
    loadError.value = err?.response?.status === 404 ? 'Нода не найдена или не является торрент-нодой.' : 'Не удалось получить данные о ресурсах ноды.'
  } finally {
    loading.value = false
    schedule()
  }
}

function resetDraft() {
  const source = view.value?.desired?.params || view.value?.presets?.min?.params
  draft.value = source ? { ...source } : null
  remoteErrors.value = {}
}

async function applyMode(mode: PresetMode | 'custom') {
  if (!view.value || saving.value) return
  saving.value = mode
  remoteErrors.value = {}
  try {
    const body: Record<string, unknown> = { mode }
    if (mode === 'custom') {
      if (Object.keys(customErrors(draft.value || {}, view.value.limits)).length) return
      body.params = { ...draft.value }
    }
    const resp = await axios.put(`${base.value}/torrent-tuning`, body, auth())
    view.value = resp.data
    addToast(`Режим ${MODE_META[mode].title} сохранён. Нода применит его в ближайшем heartbeat (до 15 с) без SSH и перезапуска.`, 'success')
    if (mode !== 'custom') customOpen.value = false
    resetDraft()
  } catch (err: any) {
    const detail = err?.response?.data?.detail
    if (err?.response?.status === 422 && detail?.code === 'invalid_profile') {
      remoteErrors.value = serverErrors(detail)
      addToast('Сервер отклонил значения: они вне безопасных пределов этой ноды.', 'error')
    } else if (err?.response?.status === 409) {
      addToast(typeof detail?.message === 'string' ? detail.message
        : typeof detail === 'string' ? detail
        : 'Нода ещё не прислала данные о железе (нужна kinomap-node ≥ 2.0.0) — сначала Redeploy.', 'error')
    } else {
      addToast('Не удалось сохранить режим кэша', 'error')
    }
  } finally {
    saving.value = null
    schedule()
  }
}

async function purge() {
  if (purging.value) return
  purging.value = true
  try {
    const resp = await axios.post(`${base.value}/torrent-cache/purge`, {}, auth())
    view.value = resp.data
    confirmPurge.value = false
    addToast('Очистка кэша запрошена. Нода удалит кэш в ближайшем heartbeat; идущие просмотры не прерываются.', 'success')
  } catch {
    addToast('Не удалось запросить очистку кэша', 'error')
  } finally {
    purging.value = false
    schedule()
  }
}

function toggleHelp(key: string) { help.value = help.value === key ? null : key }
function openCustom() { customOpen.value = true; resetDraft() }
function limitHint(key: string) {
  const rule = view.value?.limits?.[key as keyof NonNullable<TuningView['limits']>]
  return rule ? `${rule.min}–${rule.max} ${unitText(rule.unit)}`.trim() : ''
}

onMounted(load)
onUnmounted(() => { disposed = true; if (timer) clearTimeout(timer) })
</script>

<template>
  <section class="tnc" aria-label="Ресурсы и кэш торрент-ноды" data-test="torrent-node-cache">
    <header class="tnc-head">
      <div>
        <h2>Ресурсы и кэш ноды</h2>
        <p class="tnc-sub">Встроенный libtorrent · NVMe-кэш · профиль применяется через heartbeat (≤ 15 с), без SSH</p>
      </div>
      <div class="tnc-head-actions">
        <span v-if="view" :class="['tnc-state', 'tnc-' + state.tone]" data-test="tuning-state">{{ state.label }}</span>
        <button type="button" class="tnc-q" :aria-expanded="help === 'state'" aria-label="Что значит статус" @click="toggleHelp('state')">?</button>
        <button type="button" class="tnc-link" data-test="open-torrent-guide" @click="guideOpen = true">Памятка по VPS</button>
      </div>
    </header>
    <p v-if="help === 'state'" class="tnc-pop" role="note">
      <strong>{{ state.label }}.</strong> {{ state.hint }}
      Статусы: «Применено» — нода подтвердила профиль; «Ожидает ноду» — сохранено, ждём heartbeat; «Применено частично» — нода ограничила
      часть значений; «Нода офлайн» — нет heartbeat > 90 с; «Не поддерживается» — версия до 2.0.0.
    </p>

    <div v-if="loading" class="tnc-muted" role="status">Загрузка данных о ресурсах…</div>
    <p v-else-if="loadError && !view" class="tnc-error" role="alert">{{ loadError }}</p>

    <template v-else-if="view">
      <!-- Redeploy hints: version < 2.0.0, RAM grew, restart-only params -->
      <div v-if="reasons.length" class="tnc-callout tnc-callout-warn" data-test="redeploy-hint" role="status">
        <strong>Рекомендуется Redeploy</strong>
        <ul><li v-for="(r, i) in reasons" :key="i">{{ r }}</li></ul>
        <button type="button" class="tnc-btn" @click="emit('redeploy')">Redeploy ноды</button>
      </div>

      <p v-if="!view.supported" class="tnc-muted" data-test="tuning-unsupported">
        Панель ресурсов, подсказки Min / Mid / Max и очистка кэша работают с kinomap-node {{ view.min_node_version }}
        (встроенный libtorrent). Сейчас на ноде: {{ view.node_version || 'версия неизвестна' }}.
      </p>
      <p v-else-if="!hw" class="tnc-muted" data-test="tuning-waiting">
        Нода на {{ view.node_version }}, ждём первый замер железа в heartbeat. Профиль Min будет создан автоматически.
      </p>

      <!-- 1. Resources and cache work -->
      <div v-if="hw" class="tnc-grid" data-test="node-resources">
        <article>
          <h3>CPU</h3>
          <strong>{{ hw.cpu_cores }} ядер</strong>
        </article>
        <article>
          <h3>RAM <button type="button" class="tnc-q" :aria-expanded="help === 'ram'" aria-label="Как делится RAM" @click="toggleHelp('ram')">?</button></h3>
          <span>Всего: <b>{{ fmtMb(hw.ram_total_mb) }}</b></span>
          <span>Доступно: <b>{{ fmtMb(hw.ram_available_mb) }}</b></span>
          <span>Лимит контейнера движка: <b>{{ fmtMb(hw.worker_limit_mb) }}</b></span>
          <span>Резерв ОС и сервисов: <b>{{ fmtMb(hw.os_reserve_mb) }} + {{ fmtMb(hw.services_reserve_mb) }}</b></span>
          <p v-if="help === 'ram'" class="tnc-pop" role="note">
            Резерв ОС — max(1 ГиБ, 15 % RAM), сервисы ноды (nginx, реклама) — {{ fmtMb(hw.services_reserve_mb) }}; они вне контейнера движка и
            никогда не отдаются кэшу. Из лимита контейнера {{ fmtMb(hw.worker_runtime_mb) }} занимает сам worker, остальное
            ({{ fmtMb(hw.ceiling_mb) }}) — потолок libtorrent. Рекомендуемый лимит под текущую RAM: {{ fmtMb(hw.recommended_worker_limit_mb) }}.
          </p>
        </article>
        <article>
          <h3>Том кэша <button type="button" class="tnc-q" :aria-expanded="help === 'disk'" aria-label="Как считается место под кэш" @click="toggleHelp('disk')">?</button></h3>
          <span>Всего: <b>{{ fmtGb(hw.disk_total_gb) }}</b> · свободно: <b>{{ fmtGb(hw.disk_free_gb) }}</b></span>
          <span>Занято кэшем: <b>{{ fmtGb(cacheUsedGb) }}</b><template v-if="quotaGb !== null"> из квоты {{ fmtGb(quotaGb) }}</template></span>
          <span>Класс диска: <b :class="{ 'tnc-bad': hw.disk_kind === 'hdd' }">{{ diskLabel(hw.disk_kind) }}</b> · read IOPS: <b>{{ hw.read_iops ?? '—' }}</b></span>
          <span v-if="!hw.cache_ok" class="tnc-bad">Каталог кэша недоступен — долгий кэш выключен.</span>
          <p v-if="help === 'disk'" class="tnc-pop" role="note">
            Под кэш доступно: свободно + уже в кэше − резерв ФС max(5 ГиБ, 10 % тома) = {{ fmtGb(hw.cache_room_gb) }}.
            Режимы берут 25 / 50 / 80 % этого места. При превышении квоты удаляются давно не просмотренные релизы (LRU), идущие просмотры не трогаются.
          </p>
        </article>
        <article>
          <h3>Работа кэша <button type="button" class="tnc-q" :aria-expanded="help === 'cache'" aria-label="Что значат метрики кэша" @click="toggleHelp('cache')">?</button></h3>
          <span>Релизов в кэше: <b>{{ cachedTitles ?? '—' }}</b><template v-if="typeof cache?.loaded === 'number'"> · загружено: {{ cache.loaded }}</template></span>
          <span>Hit ratio: <b>{{ fmtPercent(cache?.hit_ratio) }}</b></span>
          <span>TTFF p50: <b>{{ fmtMs(streams?.ttff_p50_ms) }}</b> · из кэша: <b>{{ fmtMs(streams?.ttff_cache_p50_ms) }}</b></span>
          <span v-if="cache?.disk_pressure" class="tnc-bad">Мало места на диске: новые загрузки ограничены до освобождения резерва.</span>
          <p v-if="help === 'cache'" class="tnc-pop" role="note">
            Hit ratio — доля байт, отданных плееру с NVMe без скачивания. TTFF p50 — медианное время до первого байта видео по всем стартам;
            «из кэша» — только для стартов с уже скачанного начала (обычно доли секунды).
          </p>
        </article>
      </div>

      <!-- Notes from the server, explained -->
      <ul v-if="view.notes.length" class="tnc-notes" data-test="tuning-notes">
        <li v-for="code in view.notes" :key="code" :class="'tnc-note-' + noteInfo(code).level">
          <strong>{{ noteInfo(code).title }}</strong> <code>{{ code }}</code>
          <span>{{ noteInfo(code).text }}</span>
        </li>
      </ul>

      <!-- 2. Min / Mid / Max for THIS hardware -->
      <template v-if="canEdit && view.presets">
        <h3 class="tnc-h3">
          Режим кэша под это железо
          <button type="button" class="tnc-q" :aria-expanded="help === 'modes'" aria-label="Чем отличаются режимы" @click="toggleHelp('modes')">?</button>
        </h3>
        <div v-if="help === 'modes'" class="tnc-pop" role="note">
          <p v-for="m in ALL_MODES" :key="m"><strong>{{ MODE_META[m].title }} — {{ MODE_META[m].subtitle }}.</strong> {{ MODE_META[m].help }}</p>
        </div>
        <p v-if="view.recommendations_changed" class="tnc-muted" data-test="recommendations-changed">
          Железо ноды изменилось: цифры режимов пересчитаны. Нажмите «Применить», чтобы взять новые значения.
        </p>
        <div class="tnc-presets" data-test="tuning-presets">
          <article v-for="mode in PRESET_MODES" :key="mode" :class="['tnc-preset', { 'tnc-active': active === mode }]" :data-test="'preset-' + mode">
            <header>
              <h4>{{ MODE_META[mode].title }} <small>{{ MODE_META[mode].subtitle }}</small></h4>
              <span v-if="active === mode" class="tnc-badge">Активен</span>
            </header>
            <dl>
              <div v-for="row in presetRows(view.presets[mode].params, view.presets[mode].readahead_mb)" :key="row.key">
                <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
              </div>
            </dl>
            <button type="button" class="tnc-btn" :disabled="!!saving || (active === mode && view.status.state === 'applied')" @click="applyMode(mode)">
              {{ saving === mode ? 'Сохранение…' : active === mode ? (view.status.state === 'applied' ? 'Применён' : 'Применить снова') : 'Применить' }}
            </button>
          </article>
        </div>

        <!-- 3. Custom within server limits -->
        <div :class="['tnc-custom', { 'tnc-active': active === 'custom' }]" data-test="tuning-custom">
          <header>
            <h4>Custom <small>свои значения в пределах этой ноды</small></h4>
            <span v-if="active === 'custom'" class="tnc-badge">Активен</span>
            <button v-if="!customOpen" type="button" class="tnc-link" @click="openCustom">Настроить вручную</button>
          </header>
          <form v-if="customOpen && draft" class="tnc-form" @submit.prevent="applyMode('custom')">
            <div v-for="key in NUMERIC_KEYS" :key="key" class="tnc-field">
              <label :for="'tn-' + key">
                {{ PARAM_META[key].label }}
                <button type="button" class="tnc-q" :aria-expanded="help === key" :aria-label="'Подробнее: ' + PARAM_META[key].label" @click="toggleHelp(key)">?</button>
              </label>
              <div class="tnc-input">
                <input :id="'tn-' + key" v-model.number="draft[key]" type="number"
                       :min="view.limits?.[key]?.min" :max="view.limits?.[key]?.max" :step="view.limits?.[key]?.step"
                       :aria-invalid="!!errors[key]" :disabled="key === 'warm_next_mb' && !draft.warm_next_episode" />
                <span class="tnc-unit">{{ unitText(view.limits?.[key]?.unit || '') }}</span>
              </div>
              <small class="tnc-range">Допустимо: {{ limitHint(key) }} · сейчас: {{ formatParam(key, draft[key], draft) }}</small>
              <small v-if="errors[key]" class="tnc-bad" role="alert">{{ errors[key] }}</small>
              <p v-if="help === key" class="tnc-pop" role="note">{{ PARAM_META[key].help }}</p>
            </div>
            <div class="tnc-field">
              <label class="tnc-check">
                <input v-model="draft.warm_next_episode" type="checkbox" :disabled="draft.cache_quota_gb <= 0" />
                {{ PARAM_META.warm_next_episode.label }}
                <button type="button" class="tnc-q" :aria-expanded="help === 'warm_next_episode'" aria-label="Подробнее: префетч следующей серии" @click="toggleHelp('warm_next_episode')">?</button>
              </label>
              <p v-if="help === 'warm_next_episode'" class="tnc-pop" role="note">{{ PARAM_META.warm_next_episode.help }}</p>
            </div>
            <div class="tnc-form-actions">
              <button type="submit" class="tnc-btn" :disabled="!!saving || Object.keys(errors).length > 0">{{ saving === 'custom' ? 'Сохранение…' : 'Применить Custom' }}</button>
              <button type="button" class="tnc-link" @click="customOpen = false; resetDraft()">Отмена</button>
            </div>
          </form>
        </div>

        <!-- What the node really applied -->
        <div v-if="clamped.length || view.reported?.error" class="tnc-callout" data-test="tuning-clamped">
          <strong>Нода применила с ограничениями</strong>
          <ul>
            <li v-for="[key, c] in clamped" :key="key">
              {{ PARAM_META[key as keyof TuningParams]?.label || key }}: запрошено {{ c.requested ?? '—' }}, применено {{ c.applied ?? '—' }} — {{ clampText(c.reason) }}
            </li>
            <li v-if="view.reported?.error">Ошибка ноды: {{ view.reported.error }}</li>
          </ul>
        </div>
      </template>

      <!-- Purge -->
      <div v-if="view.supported" class="tnc-purge">
        <div>
          <h4>Очистка кэша <button type="button" class="tnc-q" :aria-expanded="help === 'purge'" aria-label="Что делает очистка" @click="toggleHelp('purge')">?</button></h4>
          <p v-if="purgePending" class="tnc-warn" role="status" data-test="purge-pending">Очистка запрошена — ждём ноду (heartbeat ≤ 15 с)…</p>
          <p v-if="help === 'purge'" class="tnc-pop" role="note">
            Удаляет все скачанные релизы и fast-resume с тома кэша. Торренты, которые смотрят прямо сейчас, не прерываются: их файлы удалятся
            после окончания просмотра. Профиль и настройки сохраняются; следующий старт каждого релиза будет «холодным» — из сети.
          </p>
        </div>
        <button v-if="!confirmPurge" type="button" class="tnc-btn tnc-danger" :disabled="purgePending || purging" data-test="purge-cache" @click="confirmPurge = true">Очистить кэш</button>
        <div v-else class="tnc-confirm" role="alertdialog" aria-label="Подтверждение очистки кэша">
          <span>Удалить весь кэш ноды{{ cachedTitles ? ` (${cachedTitles} релизов, ${fmtGb(cacheUsedGb)})` : '' }}?</span>
          <button type="button" class="tnc-btn tnc-danger" :disabled="purging" data-test="purge-confirm" @click="purge">{{ purging ? 'Запрос…' : 'Да, очистить' }}</button>
          <button type="button" class="tnc-link" @click="confirmPurge = false">Отмена</button>
        </div>
      </div>
    </template>

    <div v-if="guideOpen" class="tnc-modal" role="dialog" aria-modal="true" aria-label="Памятка по VPS для торрент-ноды" @click.self="guideOpen = false">
      <div class="tnc-modal-body">
        <button type="button" class="tnc-close" aria-label="Закрыть" @click="guideOpen = false">×</button>
        <TorrentVpsGuide :notes="view?.notes || []" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.tnc { border: 1px solid var(--ui-border, #454545); border-radius: 12px; padding: 24px; margin: 24px 0; color: var(--ui-text, #eee); }
.tnc-head { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; flex-wrap: wrap; }
.tnc-head h2 { font-size: 20px; line-height: 28px; margin: 0; }
.tnc-sub, .tnc-muted { font-size: 14px; line-height: 22px; color: var(--ui-text-muted, #bdbdbd); margin: 4px 0 12px; }
.tnc-head-actions { display: flex; gap: 8px; align-items: center; }
.tnc-state { font-size: 13px; font-weight: 600; padding: 4px 10px; border-radius: 999px; border: 1px solid currentColor; }
.tnc-ok { color: #3fb950; } .tnc-warn { color: #d4a72c; } .tnc-crit { color: #e5534b; } .tnc-muted.tnc-state, .tnc-state.tnc-muted { color: #9e9e9e; }
.tnc-q { width: 22px; height: 22px; border-radius: 50%; border: 1px solid var(--ui-border, #666); background: transparent; color: inherit; font-size: 12px; cursor: pointer; padding: 0; line-height: 20px; vertical-align: middle; }
.tnc-link { background: none; border: none; color: var(--ui-accent, #58a6ff); cursor: pointer; font-size: 14px; padding: 4px; }
.tnc-pop { font-size: 13px; line-height: 20px; color: var(--ui-text-muted, #bdbdbd); background: var(--ui-surface-2, #2a2a2a); border: 1px solid var(--ui-border, #454545); border-radius: 8px; padding: 10px 12px; margin: 8px 0; }
.tnc-pop p { margin: 4px 0; }
.tnc-error, .tnc-bad { color: #e5534b; }
.tnc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin: 12px 0; }
.tnc-grid article, .tnc-preset, .tnc-custom, .tnc-purge { background: var(--ui-surface, #202020); border: 1px solid var(--ui-border, #454545); border-radius: 8px; padding: 16px; font-size: 14px; line-height: 22px; display: flex; flex-direction: column; gap: 6px; }
.tnc-grid h3 { font-size: 15px; margin: 0 0 4px; display: flex; align-items: center; gap: 8px; }
.tnc-h3 { font-size: 16px; margin: 24px 0 8px; display: flex; align-items: center; gap: 8px; }
.tnc-notes { list-style: none; padding: 0; margin: 12px 0; display: flex; flex-direction: column; gap: 8px; }
.tnc-notes li { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--ui-border, #454545); font-size: 14px; line-height: 21px; display: flex; flex-direction: column; gap: 2px; }
.tnc-note-warn { border-color: #d4a72c !important; } .tnc-note-crit { border-color: #e5534b !important; }
.tnc-notes code { font-size: 12px; color: var(--ui-text-muted, #bdbdbd); }
.tnc-callout { border: 1px solid var(--ui-border, #454545); border-radius: 8px; padding: 12px 16px; margin: 12px 0; font-size: 14px; line-height: 21px; }
.tnc-callout-warn { border-color: #d4a72c; background: rgba(212, 167, 44, .08); }
.tnc-callout ul { margin: 6px 0 10px; padding-left: 20px; }
.tnc-presets { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.tnc-preset header, .tnc-custom header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.tnc-preset h4, .tnc-custom h4, .tnc-purge h4 { margin: 0; font-size: 16px; display: flex; gap: 8px; align-items: center; }
.tnc-preset small, .tnc-custom small { font-weight: 400; color: var(--ui-text-muted, #bdbdbd); font-size: 13px; }
.tnc-preset dl { margin: 4px 0 8px; }
.tnc-preset dl div { display: flex; justify-content: space-between; gap: 8px; padding: 3px 0; border-bottom: 1px dashed var(--ui-border, #3a3a3a); }
.tnc-preset dt { color: var(--ui-text-muted, #bdbdbd); } .tnc-preset dd { margin: 0; font-weight: 600; text-align: right; }
.tnc-active { border-color: var(--ui-accent, #58a6ff) !important; box-shadow: 0 0 0 1px var(--ui-accent, #58a6ff) inset; }
.tnc-badge { font-size: 12px; font-weight: 600; color: var(--ui-accent, #58a6ff); border: 1px solid currentColor; border-radius: 999px; padding: 1px 8px; }
.tnc-btn { align-self: flex-start; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--ui-accent, #58a6ff); background: transparent; color: var(--ui-accent, #58a6ff); font-weight: 600; cursor: pointer; }
.tnc-btn:disabled { opacity: .5; cursor: default; }
.tnc-danger { border-color: #e5534b; color: #e5534b; }
.tnc-custom { margin-top: 16px; }
.tnc-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; margin-top: 8px; }
.tnc-field { display: flex; flex-direction: column; gap: 4px; }
.tnc-field label { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.tnc-input { display: flex; align-items: center; gap: 8px; }
.tnc-input input { width: 140px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--ui-border, #555); background: transparent; color: inherit; }
.tnc-input input[aria-invalid="true"] { border-color: #e5534b; }
.tnc-range, .tnc-unit { color: var(--ui-text-muted, #bdbdbd); font-size: 12px; }
.tnc-check { font-weight: 600; }
.tnc-form-actions { grid-column: 1 / -1; display: flex; gap: 12px; align-items: center; }
.tnc-purge { margin-top: 16px; flex-direction: row; justify-content: space-between; align-items: center; flex-wrap: wrap; }
.tnc-purge p { margin: 4px 0 0; }
.tnc-confirm { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.tnc-modal { position: fixed; inset: 0; background: rgba(0, 0, 0, .6); display: flex; align-items: flex-start; justify-content: center; padding: 40px 16px; overflow-y: auto; z-index: 1000; }
.tnc-modal-body { position: relative; max-width: 760px; width: 100%; }
.tnc-close { position: absolute; top: 8px; right: 12px; background: none; border: none; color: inherit; font-size: 24px; cursor: pointer; }
@media (max-width: 900px) { .tnc-presets { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 600px) { .tnc { padding: 16px; } }
</style>
