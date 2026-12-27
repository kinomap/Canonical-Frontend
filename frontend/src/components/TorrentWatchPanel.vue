<script setup lang="ts">
import { openAuthModal } from '@/composables/useAuthModal'
/**
 * Title page action block of the reference layout in KINOSOTA honey: «Смотреть» + bookmark,
 * «✓ Выбрано: 1080p WEB-DL · ▲ 173 сида · 71,4 ГБ», then the Quality / Language pickers, Audio modal and season + episode selects.
 * Voice-overs can also be chosen in the player (mpv); the preparation status lives under the poster (TorrentPosterStatus).
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { AlertTriangle, Check, Globe, Monitor, Play, RefreshCw, RotateCw, Volume2 } from 'lucide-vue-next'
import LibraryButton from './LibraryButton.vue'
import TorrentProgress from './TorrentProgress.vue'
import DesktopPlayerModal from './DesktopPlayerModal.vue'
import KSelect from './KSelect.vue'
import type { TorrentItem } from '@/api/torrents'
import { LANGUAGE_NAMES, REBUILD_PROGRESS, type LanguagePill, type TorrentWatch } from '@/composables/useTorrentWatch'
import { useAuthStore } from '@/stores/auth'
import { formatSize, plural } from '@/utils/ruFormat'

const props = defineProps<{ item: TorrentItem; state: TorrentWatch; accessReason?: 'ok' | 'sign_in' | 'pro' }>()
const emit = defineEmits<{ browser: []; 'retry-access': [] }>()
/** 0.6.6.1: show PRO upgrade only when the server actually said PRO is required, never on sign_in/guest mismatch. */
const proGate = computed(() =>
  props.accessReason === 'pro' || (props.accessReason === undefined && auth.isAuthenticated.value),
)
const auth = useAuthStore(), route = useRoute(), router = useRouter()
const showAudioModal = ref(false)
/** The Globe legend under the voice list, only when some voice plays in the browser. */
const browserVoices = computed(() => props.state.voiceOptions.some((v) => v.browserCompatible))
/**
 * The chosen voice is a later track and no ready release of this quality leads with it: the modal
 * says which track the browser really plays and hands the chosen voice to KINOSOTA Player.
 */
const voiceMismatch = computed(() => {
  const plan = props.state.browserPlan
  if (plan.voiceMatches || !plan.wanted || !plan.playing) return null
  // The chosen voice leads a ready build of this quality (its 🌐): picking it in the list switches the browser there.
  const switchable = props.state.voiceOptions.some((v) => v.value === plan.wanted && v.browserCompatible)
  return { wanted: plan.wanted, playing: plan.playing, browser: plan.compatible, switchable }
})
/**
 * No track of the file has a codec this browser decodes (all AC-3 / DTS…): known before play, the
 * browser would play the film without sound — named with the codecs, never hidden.
 */
const silentTrack = computed(() => {
  const plan = props.state.browserPlan
  if (!plan.audioRisk || !props.state.selected?.audio_tracks?.length) return null
  return { codec: plan.audioRisk }
})
function chooseVoice(value: string) {
  props.state.pickVoice(value)
  // Stays open when the browser cannot sound the pick: the viewer reads why and where it plays.
  if (!voiceMismatch.value && !silentTrack.value) showAudioModal.value = false
}
function continueInPlayer() {
  showAudioModal.value = false
  void props.state.launch()
}

/** Flag + code like the reference («RU», «UA», «EN»); the tooltip says what kind of track it is. */
const LANGUAGE_TEXT: Record<LanguagePill, string> = { ru: 'RU', uk: 'UA', en: 'EN', und: 'Не указан' }
type SelectOption = { value: number; label: string; hint?: string; disabled?: boolean }

const episodeText = computed(() => {
  const e = props.state.currentEpisode
  if (!e) return ''
  if (e.season === 0) return e.episode === 0 ? 'Спецвыпуск' : `Спецвыпуск, ${e.episode} серия`
  return `${e.season} сезон, ${e.episode} серия`
})
const label = computed(() => {
  if (props.state.busy === 'launch') return 'Открываем…'
  switch (props.state.action) {
    case 'retry': return 'Повторить'
    case 'discover': return 'Искать раздачи'
    case 'missing': return 'Найти раздачи'
    case 'stalled': return 'Запустить заново'
    case 'subscribe': return proGate.value ? 'Оформить PRO' : 'Смотреть'
    case 'prepare': return 'Подготовить раздачу'
    default: return 'Смотреть'
  }
})
const again = computed(() => props.state.busy !== 'launch' && ['retry', 'discover', 'missing', 'stalled'].includes(props.state.action))
/** Only short, self-resolving states lock the button; each shows a spinner hint and times out into a clickable action. */
const waiting = computed(() => ['checking', 'loading', 'wait'].includes(props.state.action))
/** A release ready in the browser is always playable: only the click that is already running locks it. */
const disabled = computed(() => props.state.action === 'launch' ? props.state.busy === 'launch' : waiting.value || !!props.state.busy)
/** The server refused the torrent stream (PRO only): open the PRO checkout instead of an error. */
watch(() => props.state.proRequired, (needed) => { if (needed && auth.isAuthenticated.value) void router.push('/profile?tab=billing') })
const hint = computed(() => {
  const state = props.state
  if (state.busy === 'rebuild' || state.rebuildPending) return REBUILD_PROGRESS
  switch (state.action) {
    case 'library': return 'Добавим в кинотеку и сразу начнём поиск раздач'
    case 'checking': return 'Проверяем доступ к просмотру…'
    case 'loading': return 'Загружаем раздачи…'
    case 'wait': return 'Готовим раздачу — кнопка станет активной автоматически'
    case 'stalled': return 'Подготовка давно не продвигается — можно запустить её заново'
    case 'missing': return 'Этой серии пока нет в найденных раздачах — поищем ещё'
    case 'subscribe': return proGate.value ? 'Торренты доступны по подписке PRO' : 'Войдите, чтобы смотреть'
    // The list or the access check did not arrive (network / server): never a dead end.
    case 'retry': return state.view || state.loadError ? 'Связь с сервером прервалась — повторяем автоматически' : 'Не удалось проверить доступ — нажмите «Повторить»'
    case 'discover':
      if (state.stage === 'not_found') return 'Надёжный источник не найден — можно поискать ещё раз'
      if (state.stage === 'failed') return `${state.view?.status.reason_label || 'Подготовка временно не удалась'} — можно повторить поиск`
      return ''
    default: return state.view?.rebuilding ? REBUILD_PROGRESS : ''
  }
})
/** The rebuild spinner: our own click, or the rebuild the server is still assembling. */
const rebuilding = computed(() => props.state.busy === 'rebuild' || props.state.rebuildPending)
/** The live bar right under the buttons while a rebuild / preparation moves (the poster shows the same one). */
const actionProgress = computed(() => {
  const p = props.state.progress
  if (!p || p.stage === 'ready' || p.stage === 'idle' || p.stage === 'locked') return null
  return p.stage === 'queued' || p.stage === 'searching' || p.stage === 'checking' ? p : null
})
/** «Подобран новый источник: …» stays a few seconds, then leaves by itself. */
const TOAST_MS = 8000
let toastTimer: ReturnType<typeof setTimeout> | undefined
watch(() => props.state.toast, (text) => {
  clearTimeout(toastTimer)
  if (text) toastTimer = setTimeout(() => props.state.clearToast(), TOAST_MS)
})
onBeforeUnmount(() => clearTimeout(toastTimer))
const hintSpinning = computed(() => waiting.value || rebuilding.value || (!!props.state.view?.rebuilding && !props.state.busy))
/** «🔄» next to «Смотреть»: a PRO viewer with releases to choose from can ask for a working one. */
const canRebuild = computed(() => !!props.state.view?.allowed && props.state.sources.length > 0)
/** Health of what a click on «Смотреть» plays: the selected release, else the server's pick. */
const health = computed(() => props.state.selected?.health ?? props.state.view?.health ?? null)
const atRisk = computed(() => canRebuild.value && (health.value === 'degraded' || health.value === 'dead'))
const riskTitle = computed(() => props.state.selected?.warning || props.state.view?.warning || '')
/**
 * 0.5.7.12 phones (Блок В п.3): a prepared healthy release of another quality is the free fix — offered first; the 🔄
 * rebuild (a new tracker search and preparation) stays the last resort. Desktop keeps its sentence.
 */
const readyFix = computed(() => (props.state.phone ? props.state.readyAlternative : null))
const readyFixLabel = computed(() => readyFix.value ? [readyFix.value.quality, readyFix.value.source_type].filter(Boolean).join(' ') || 'другую раздачу' : '')
/** 0.5.7.12 phones: the pill says whether a click plays at once or prepares a release first. */
function pillTitle(q: { label: string; available: boolean; ready?: boolean }): string {
  if (!q.available) return 'Нет раздачи в этом качестве'
  if (!props.state.phone || q.ready === undefined) return `Качество ${q.label}`
  return q.ready ? `Качество ${q.label}: готово, запустится сразу` : `Качество ${q.label}: потребуется подготовка (несколько минут)`
}
async function primary() {
  const state = props.state
  switch (state.action) {
    case 'subscribe':
      // 0.5.8 (Block 3, variant A) + 0.6.6.1: guest / expired session opens AuthModal and re-checks access.
      if (!proGate.value) openAuthModal({ reason: 'Войдите, чтобы смотреть торренты', then: () => { emit('retry-access'); void state.refresh() } })
      else await router.push('/profile?tab=billing')
      return
    case 'retry': return state.refresh()
    case 'library': return state.addToLibrary()
    case 'discover': return state.discover()
    case 'prepare': return state.prepare()
    case 'missing': return state.discover('episodes')
    case 'stalled': return state.restart()
    // Phone: «Смотреть» starts the player on this page (no desktop player exists there).
    case 'launch': return state.mobile ? browser() : state.launch()
  }
}

/** «1080p WEB-DL · ▲ 173 сида · 71,4 ГБ»: what a click on «Смотреть» will play; few seeders or a degraded swarm are amber. */
const statusFacts = computed(() => {
  const source = props.state.selected
  if (!source) return []
  const risky = source.seeders < 5 || source.health === 'degraded' || source.health === 'dead'
  return [
    { text: [source.quality || 'Качество не указано', source.source_type].filter(Boolean).join(' '), cls: '' },
    { text: source.seeders > 0 ? `▲ ${source.seeders} ${plural(source.seeders, 'сид', 'сида', 'сидов')}` : '', cls: risky ? 'watch-seeders warn' : 'watch-seeders' },
    { text: formatSize(source.size_bytes), cls: '' },
  ].filter((fact) => fact.text)
})
const statusShown = computed(() => !!props.state.view?.allowed && statusFacts.value.length > 0)

const seasonItems = computed<SelectOption[]>(() => props.state.seasonOptions.map((s) => ({
  value: s.value, label: s.label, hint: s.available ? undefined : 'нет раздач',
})))
const episodeItems = computed<SelectOption[]>(() => props.state.episodeOptions.map((e) => ({
  value: e.value, label: e.value === 0 ? 'Спецвыпуск' : `${e.value} серия`, disabled: !e.available,
  hint: !e.available ? 'нет раздачи' : e.sizeMb ? formatSize(e.sizeMb * 1048576) : undefined,
})))
function browser() {
  props.state.closeInstall()
  emit('browser')
}
/** Phones: the top 16:9 player runs the same action as the panel's main button when the release is not ready yet. */
async function primaryFromPlayer() { if (!disabled.value) await primary() }
/**
 * Phones (TZ Block А «один плеер, без дублирующих кнопок»): with a ready release the top 16:9 stage has the
 * one Play control, so the panel shows no second «Смотреть»; every other action (PRO, prepare, retry…) stays.
 * TZ «unified mobile player» Блок А п.2: neither while the page still checks the access / loads the sources
 * (`checking` → `loading` → `launch`): the big yellow desktop «▶ Смотреть» never flashes on a phone.
 */
const MOBILE_HIDDEN_ACTIONS: ReadonlySet<string> = new Set(['checking', 'loading', 'launch'])
const primaryShown = computed(() => !(props.state.mobile && MOBILE_HIDDEN_ACTIONS.has(props.state.action)))
defineExpose({ primary: primaryFromPlayer })
</script>

<template>
  <div class="watch-panel" data-testid="watch-panel">
    <div class="watch-card" data-testid="watch-card">
      <div class="watch-actions">
        <button v-if="primaryShown" type="button" class="watch-button" data-testid="watch-button" :disabled="disabled" :aria-busy="waiting || !!state.busy" @click="primary">
          <RotateCw v-if="again" class="watch-icon" :size="20" aria-hidden="true" />
          <Play v-else class="watch-icon" :size="20" fill="currentColor" :stroke-width="0" aria-hidden="true" />
          <span>{{ label }}</span>
        </button>
        <LibraryButton :item="item" />
        <button v-if="canRebuild" type="button" class="watch-rebuild" data-testid="rebuild-button" title="Пересобрать источник (подобрать рабочую раздачу)" aria-label="Пересобрать источник (подобрать рабочую раздачу)" :disabled="!!state.busy || state.rebuildPending" :aria-busy="rebuilding" @click="state.rebuild()"><RefreshCw :size="20" :class="{ spinning: rebuilding }" aria-hidden="true" /><span class="watch-rebuild-tooltip" role="tooltip">Пересобрать источник (подобрать рабочую раздачу)</span></button>
      </div>
      <TorrentProgress v-if="actionProgress" class="watch-action-progress" data-testid="watch-action-progress" :status="actionProgress.status" :stage="actionProgress.stage" :progress="actionProgress.progress" :start-ms="actionProgress.startMs" :label="actionProgress.label" />
      <div v-if="atRisk && !rebuilding && readyFix" class="source-warning-badge text-amber" data-testid="source-warning" role="status" :title="riskTitle"><AlertTriangle :size="16" aria-hidden="true" /><span>Раздача может работать нестабильно. Готовое {{ readyFixLabel }} запустится сразу</span><button type="button" class="source-warning-switch" data-testid="source-warning-switch" @click="state.switchToReady()">Переключиться</button></div>
      <div v-else-if="atRisk && !rebuilding" class="source-warning-badge" :class="health === 'dead' ? 'text-red' : 'text-amber'" data-testid="source-warning" role="status" :title="riskTitle"><AlertTriangle :size="16" aria-hidden="true" /><span>Раздача может не запуститься. Нажмите 🔄 рядом со «Смотреть», чтобы пересобрать</span></div>
      <p v-if="statusShown" class="watch-status" data-testid="watch-status"><span class="watch-check" aria-hidden="true">✓</span> Выбрано: <span class="watch-facts"><template v-for="(fact, i) in statusFacts" :key="i">{{ i ? ' · ' : '' }}<span :class="fact.cls || undefined" :data-testid="fact.cls ? 'watch-seeders' : undefined">{{ fact.text }}</span></template></span></p>
      <p v-if="hint" class="watch-hint" data-testid="watch-hint"><RefreshCw v-if="hintSpinning" class="watch-hint-spinner spinning" data-testid="watch-hint-spinner" :size="14" aria-hidden="true" />{{ hint }}</p>
      <div v-if="state.view?.allowed && state.sources.length" class="watch-options" data-testid="watch-options">
        <div class="watch-section">
          <span id="watch-quality-label" class="watch-label">Качество</span>
          <div class="watch-chips" role="group" aria-labelledby="watch-quality-label">
            <button v-for="q in state.qualityOptions" :key="q.value" type="button" class="watch-pill" :class="{ active: q.active, missing: !q.available, 'is-ready': state.phone && q.available && q.ready === true, 'is-candidate': state.phone && q.available && q.ready === false }" :disabled="!q.available" :aria-pressed="q.active" :title="pillTitle(q)" :data-ready="state.phone && q.available && q.ready !== undefined ? String(q.ready) : undefined" @click="state.pickQuality(q.value)"><s v-if="!q.available">{{ q.value }}</s><template v-else>{{ q.label }}<span v-if="state.phone && q.ready === false" class="pill-prep" aria-hidden="true">⏳</span><span v-else-if="state.phone && q.ready === true" class="pill-ready" aria-hidden="true">✓</span></template></button>
          </div>
        </div>
        <div v-if="state.languageOptions.length" class="watch-section">
          <span id="watch-language-label" class="watch-label">Язык</span>
          <div class="watch-chips" role="group" aria-labelledby="watch-language-label">
            <button v-for="l in state.languageOptions" :key="l" type="button" class="watch-pill" :class="{ active: state.activeLanguage === l }" :aria-pressed="state.activeLanguage === l" :title="LANGUAGE_NAMES[l]" @click="state.pickLanguage(l)">
              <svg v-if="l === 'ru'" class="watch-flag flag-ru" viewBox="0 0 9 6" aria-hidden="true"><rect width="9" height="2" fill="#fff" /><rect y="2" width="9" height="2" fill="#0039a6" /><rect y="4" width="9" height="2" fill="#d52b1e" /></svg>
              <svg v-else-if="l === 'uk'" class="watch-flag flag-uk" viewBox="0 0 9 6" aria-hidden="true"><rect width="9" height="3" fill="#0057b7" /><rect y="3" width="9" height="3" fill="#ffd700" /></svg>
              <svg v-else-if="l === 'en'" class="watch-flag flag-en" viewBox="0 0 60 30" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><rect width="60" height="30" fill="#012169" /><path d="M0 0L60 30M60 0L0 30" stroke="#fff" stroke-width="6" /><path d="M0 0L60 30M60 0L0 30" stroke="#c8102e" stroke-width="2" /><path d="M30 0V30M0 15H60" stroke="#fff" stroke-width="10" /><path d="M30 0V30M0 15H60" stroke="#c8102e" stroke-width="6" /></svg>{{ LANGUAGE_TEXT[l] }}
            </button>
            <button v-if="state.voiceOptions.length > 0" type="button" class="watch-pill audio-pill" data-testid="audio-track-button" @click="showAudioModal = true">
              <Volume2 class="audio-icon" :size="15" aria-hidden="true" />
              <span>Аудио</span>
            </button>
          </div>
        </div>
        <div v-if="state.showEpisodes" class="watch-section">
          <span id="watch-series-label" class="watch-label">Серия</span>
          <div class="watch-series" data-testid="watch-series" role="group" aria-labelledby="watch-series-label">
            <KSelect class="watch-season" data-testid="season-select" :model-value="state.season" :options="seasonItems" label="Сезон" placeholder="Сезон" @update:model-value="(value) => state.pickSeason(Number(value))" />
            <KSelect class="watch-episode" data-testid="episode-select" :model-value="state.episode" :options="episodeItems" label="Серия" placeholder="Серия" @update:model-value="(value) => state.pickEpisode(Number(value))" />
            <button type="button" class="watch-refresh" data-testid="episodes-refresh" title="Проверить новые серии" aria-label="Проверить новые серии" :disabled="!!state.busy" :aria-busy="state.busy === 'discover'" @click="state.discover('episodes')"><RefreshCw :size="18" :class="{ spinning: state.busy === 'discover' }" aria-hidden="true" /></button>
          </div>
        </div>
      </div>
    </div>
    <p v-if="state.error" class="watch-error" role="alert">{{ state.error }}</p>
    <p v-else-if="state.message" class="watch-message" role="status">{{ state.message }}</p>
    <Transition name="watch-toast">
      <div v-if="state.toast" class="watch-toast" data-testid="rebuild-toast" role="status" aria-live="polite"><Check :size="18" aria-hidden="true" /><span>{{ state.toast }}</span><button type="button" class="watch-toast-close" aria-label="Закрыть уведомление" @click="state.clearToast()">✕</button></div>
    </Transition>
    <DesktopPlayerModal v-if="!state.mobile" :show="state.installPrompt || state.playerSilent" :variant="state.playerSilent ? 'silent' : 'missing'" :can-browse="state.action === 'launch'" @close="state.closeInstall()" @browser="browser" @retry="state.retryLaunch()" />
  </div>

  <Teleport to="body">
    <div v-if="showAudioModal" class="audio-modal-backdrop" @click.self="showAudioModal = false">
      <div class="audio-modal" role="dialog" aria-modal="true" aria-labelledby="audio-modal-title">
        <div class="audio-modal-header">
          <h3 id="audio-modal-title">Выбор аудиодорожки</h3>
          <button type="button" class="audio-modal-close" aria-label="Закрыть" @click="showAudioModal = false">✕</button>
        </div>
        <ul class="audio-modal-list" role="listbox">
          <li v-for="v in state.voiceOptions" :key="`${v.language}:${v.value}`" role="option" :aria-selected="v.active"
              class="audio-modal-item" :class="{ active: v.active, 'desktop-only': v.desktopOnly }"
              @click="chooseVoice(v.value)">
            <span class="audio-modal-check" aria-hidden="true">{{ v.active ? "✓" : "" }}</span>
            <span class="audio-modal-flag" aria-hidden="true">
              <svg v-if="v.language === 'ru'" class="watch-flag flag-ru" viewBox="0 0 9 6"><rect width="9" height="2" fill="#fff" /><rect y="2" width="9" height="2" fill="#0039a6" /><rect y="4" width="9" height="2" fill="#d52b1e" /></svg>
              <svg v-else-if="v.language === 'uk'" class="watch-flag flag-uk" viewBox="0 0 9 6"><rect width="9" height="3" fill="#0057b7" /><rect y="3" width="9" height="3" fill="#ffd700" /></svg>
              <svg v-else-if="v.language === 'en'" class="watch-flag flag-en" viewBox="0 0 60 30" preserveAspectRatio="xMidYMid slice"><rect width="60" height="30" fill="#012169" /><path d="M0 0L60 30M60 0L0 30" stroke="#fff" stroke-width="6" /><path d="M0 0L60 30M60 0L0 30" stroke="#c8102e" stroke-width="2" /><path d="M30 0V30M0 15H60" stroke="#fff" stroke-width="10" /><path d="M30 0V30M0 15H60" stroke="#c8102e" stroke-width="6" /></svg>
            </span>
            <span class="audio-modal-name">{{ v.value }}</span>
            <span v-if="v.browserCompatible" class="audio-modal-browser-badge" data-testid="audio-browser-badge" title="Доступно для просмотра в браузере"><Globe :size="14" aria-hidden="true" /><span class="audio-modal-sr">Доступно для просмотра в браузере</span></span>
            <span v-if="v.desktopOnly && !state.mobile" class="audio-modal-desktop-badge" data-testid="audio-desktop-badge" title="Эта озвучка звучит только в KINOSOTA Player"><Monitor :size="13" aria-hidden="true" />Player</span>
            <span class="audio-modal-badge" :class="`badge-${v.language}`" :title="LANGUAGE_NAMES[v.language]">{{ v.languageLabel }}</span>
          </li>
        </ul>
        <div v-if="voiceMismatch || silentTrack" class="audio-modal-mismatch" data-testid="audio-browser-mismatch" role="status">
          <p v-if="voiceMismatch?.browser">В браузере звучит: <b>«{{ voiceMismatch.playing }}»</b><span class="audio-modal-browser-badge" aria-hidden="true"><Globe :size="14" /></span>. Чтобы слушать выбранную озвучку <b>«{{ voiceMismatch.wanted }}»</b>, {{ state.mobile ? 'выберите другое качество: в этой раздаче она на телефоне не звучит' : 'откройте в KINOSOTA Player' }}</p>
          <p v-else-if="silentTrack" data-testid="audio-browser-silent">Аудиокодеки этой раздачи ({{ silentTrack.codec }}) не поддерживаются браузером: в браузере фильм пойдёт без звука. {{ state.mobile ? 'Выберите другое качество или смотрите без звука' : 'Продолжите в KINOSOTA Player или смотрите без звука' }}</p>
          <p v-else-if="voiceMismatch">В браузере звучит только дорожка <b>«{{ voiceMismatch.playing }}»</b>. Чтобы слушать выбранную озвучку <b>«{{ voiceMismatch.wanted }}»</b>, {{ state.mobile ? 'выберите другое качество: в этой раздаче она на телефоне не звучит' : 'откройте в KINOSOTA Player' }}</p>
          <p v-if="voiceMismatch?.switchable" class="audio-modal-switch" data-testid="audio-browser-switch">Или выберите <b>«{{ voiceMismatch.wanted }}»</b><span class="audio-modal-browser-badge" aria-hidden="true"><Globe :size="14" /></span> в списке — браузер переключится на раздачу этого качества, где она звучит первой</p>
          <button v-if="!state.mobile" type="button" class="audio-modal-desktop" data-testid="audio-modal-desktop" :disabled="state.busy === 'launch'" @click="continueInPlayer">Продолжить в KINOSOTA Player</button>
        </div>
        <p v-if="browserVoices" class="audio-modal-legend" data-testid="audio-browser-legend"><span class="audio-modal-browser-badge" aria-hidden="true"><Globe :size="14" /></span>{{ state.mobile ? 'Звучит на телефоне' : 'Можно смотреть в браузере, остальные озвучки — в KINOSOTA Player' }}</p>
        <p class="audio-modal-tip">💡 Аудиодорожку также можно мгновенно сменить прямо в плеере во время просмотра</p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.watch-panel{--ease:cubic-bezier(.22,1,.36,1);--honey-grad:linear-gradient(135deg,#ffe36e 0%,#ffc21a 46%,#ff9e1b 100%);display:flex;flex-direction:column;margin:20px 0 0;min-width:0}
.watch-card{background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:20px 24px;display:flex;flex-direction:column;gap:0}
.watch-actions{display:flex;align-items:center;gap:12px;min-height:56px;flex-wrap:nowrap}
.watch-action-progress{margin-top:10px;min-height:40px}
.watch-actions :deep(.library-tooltip){left:auto;right:0;transform:none}
.watch-actions :deep(.library-button){width:56px;height:56px;border:1px solid rgba(255,255,255,.12);border-radius:10px;background:rgba(255,255,255,.07);color:rgba(255,255,255,.75);transition:background-color .2s,border-color .2s,color .2s}
.watch-actions :deep(.library-button:hover){background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.25);color:#f5f5f5}
.watch-actions :deep(.library-button.is-saved){color:#ffd24d;background:rgba(255,194,26,.12);border-color:rgba(255,194,26,.4)}
.watch-actions :deep(.library-button.is-saved:hover){background:rgba(255,194,26,.18);border-color:rgba(255,194,26,.55)}
.watch-button{display:inline-flex;align-items:center;justify-content:center;gap:10px;flex-shrink:0;height:56px;min-width:160px;padding:0 36px;box-sizing:border-box;border:0;border-radius:10px;background:var(--honey-grad);color:#1a1405;font:inherit;font-size:17px;line-height:24px;font-weight:700;white-space:nowrap;box-shadow:0 4px 20px rgba(0,0,0,.4),0 8px 24px rgba(255,170,20,.18),inset 0 1px 0 rgba(255,255,255,.45);cursor:pointer;transition:transform .18s var(--ease),filter .2s,box-shadow .2s}
.watch-button:hover:not(:disabled){filter:brightness(1.05);transform:translateY(-1px);box-shadow:0 8px 28px rgba(0,0,0,.5),0 10px 28px rgba(255,170,20,.26),inset 0 1px 0 rgba(255,255,255,.45)}
.watch-button:active:not(:disabled){transform:scale(.98)}
.watch-button:focus-visible{outline:2px solid #ffd24d;outline-offset:3px}
.watch-button:disabled{cursor:default;opacity:.6;filter:saturate(.55);box-shadow:none}
.watch-icon{flex:none}
.watch-status{margin:8px 0 0;color:#ffd24d;font-size:13px;line-height:18px;text-shadow:0 1px 4px rgba(0,0,0,.7);overflow-wrap:anywhere}
.watch-check{font-weight:700}
.watch-seeders{color:#7ee2a0}
.watch-seeders.warn{color:#ffb020}
.watch-rebuild{position:relative;display:grid;place-items:center;flex:none;width:56px;height:56px;padding:0;border:1px solid rgba(255,255,255,.12);border-radius:50%;background:rgba(255,255,255,.07);color:rgba(255,255,255,.75);cursor:pointer;transition:background-color .2s,border-color .2s,color .2s}
.watch-rebuild:hover:not(:disabled){background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.25);color:#f5f5f5}
.watch-rebuild:focus-visible{outline:2px solid #ffd24d;outline-offset:3px}
.watch-rebuild:disabled{cursor:default;opacity:.6}
.watch-rebuild[aria-busy="true"]{cursor:wait;opacity:1;color:#ffd24d;border-color:rgba(255,194,26,.4)}
.watch-rebuild-tooltip{position:absolute;bottom:calc(100% + 8px);right:0;z-index:5;width:max-content;max-width:240px;padding:6px 10px;border-radius:6px;background:rgba(18,18,20,.95);color:#f5f5f5;font-size:12px;line-height:16px;font-weight:500;white-space:normal;text-align:left;box-shadow:0 4px 14px rgba(0,0,0,.45);opacity:0;pointer-events:none;transform:translateY(4px);transition:opacity .15s,transform .15s}
.watch-rebuild:hover .watch-rebuild-tooltip,.watch-rebuild:focus-visible .watch-rebuild-tooltip{opacity:1;transform:none}
.source-warning-badge{display:flex;align-items:flex-start;gap:8px;margin:10px 0 0;padding:8px 12px;border-radius:8px;font-size:13px;line-height:18px;border:1px solid currentColor;background:rgba(0,0,0,.35)}
.source-warning-badge svg{flex:none;margin-top:1px}
.source-warning-badge.text-amber{color:#ffb020;border-color:rgba(255,176,32,.45)}
.source-warning-badge.text-red{color:#ff8a7a;border-color:rgba(255,138,122,.5)}
.watch-hint-spinner{flex:none;margin-right:6px;vertical-align:-2px}
.watch-hint{margin:8px 0 0;color:rgba(255,255,255,.6);font-size:13px;line-height:18px;text-shadow:0 1px 4px rgba(0,0,0,.7)}
.watch-options{display:flex;flex-direction:column;gap:16px;margin-top:16px;min-width:0}
.watch-section{display:flex;flex-direction:column;gap:8px;min-width:0}
.watch-label{font-size:11px;line-height:14px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:rgba(255,255,255,.34)}
.watch-chips{display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.watch-pill{display:inline-flex;align-items:center;gap:8px;max-width:220px;padding:7px 18px;box-sizing:border-box;border:1px solid rgba(255,255,255,.12);border-radius:8px;background:rgba(255,255,255,.06);color:rgba(255,255,255,.75);font:inherit;font-size:13px;line-height:18px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:background-color .18s,border-color .18s,color .18s}
.watch-pill:hover:not(.active):not(:disabled){background:rgba(255,255,255,.1);border-color:rgba(255,255,255,.22);color:#f5f5f5}
.watch-pill.active{background:rgba(245,245,245,.12);border-color:rgba(245,245,245,.35);color:#f5f5f5}
.watch-pill.missing{background:rgba(255,255,255,.02);border-color:rgba(255,255,255,.06);color:rgba(255,255,255,.3);cursor:not-allowed}
/* 0.5.7.12 phones: ✓ a prepared quality (plays at once), ⏳ one that needs a preparation first. */
.watch-pill .pill-ready{color:#7ee0a1;font-size:12px}
.watch-pill .pill-prep{font-size:11px;opacity:.8}
.watch-pill.is-candidate:not(.active){border-style:dashed}
.source-warning-switch{flex:none;margin-left:auto;padding:4px 10px;border:1px solid currentColor;border-radius:6px;background:transparent;color:inherit;font:inherit;font-weight:700;cursor:pointer}
.watch-pill.missing s{text-decoration-thickness:1px}
.watch-pill:focus-visible,.watch-refresh:focus-visible{outline:2px solid #ffd24d;outline-offset:2px}
.watch-flag{flex:none;width:18px;height:12px;border-radius:2px;box-shadow:0 0 0 1px rgba(255,255,255,.18)}
.audio-pill{gap:6px}
.audio-icon{flex:none}
.watch-series{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.watch-season{width:160px}
.watch-episode{width:220px}
.watch-refresh{display:grid;place-items:center;flex:none;width:40px;height:40px;padding:0;border:1px solid rgba(255,255,255,.12);border-radius:8px;background:rgba(255,255,255,.06);color:rgba(255,255,255,.7);cursor:pointer;transition:background-color .18s,border-color .18s,color .18s}
.watch-refresh:hover:not(:disabled){background:rgba(255,255,255,.1);border-color:rgba(255,255,255,.22);color:#f5f5f5}
.watch-refresh:disabled{cursor:wait;opacity:.6}
.spinning{animation:watch-spin .8s linear infinite}
.watch-error{margin:12px 0 0;color:#ff8a7a;font-size:14px;line-height:20px}
.watch-message{margin:12px 0 0;color:rgba(255,255,255,.7);font-size:14px;line-height:20px}
.watch-toast{position:fixed;left:50%;bottom:24px;z-index:9998;display:flex;align-items:center;gap:10px;max-width:min(560px,calc(100vw - 32px));padding:12px 16px;box-sizing:border-box;transform:translateX(-50%);border:1px solid rgba(127,216,168,.4);border-radius:12px;background:rgba(18,20,24,.96);color:#f5f5f5;font-size:14px;line-height:20px;box-shadow:0 12px 32px rgba(0,0,0,.55)}
.watch-toast svg{flex:none;color:#8fdcb4}
.watch-toast-close{flex:none;margin-left:4px;padding:0 4px;border:0;background:none;color:rgba(255,255,255,.6);font:inherit;cursor:pointer}
.watch-toast-close:hover{color:#fff}
.watch-toast-close:focus-visible{outline:2px solid #ffd24d;outline-offset:2px}
.watch-toast-enter-active,.watch-toast-leave-active{transition:opacity .2s,transform .2s}
.watch-toast-enter-from,.watch-toast-leave-to{opacity:0;transform:translate(-50%,8px)}
@keyframes watch-spin{to{transform:rotate(360deg)}}

.audio-modal-backdrop{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.65);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px)}
.audio-modal{background:#1a1e2e;border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:0;min-width:320px;max-width:480px;width:90%;max-height:80vh;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 24px 64px rgba(0,0,0,.8)}
.audio-modal-header{display:flex;align-items:center;justify-content:space-between;padding:20px 24px 0}
.audio-modal-header h3{margin:0;font-size:17px;line-height:24px;font-weight:700;color:#fff}
.audio-modal-close{display:grid;place-items:center;width:36px;height:36px;padding:0;border:1px solid rgba(255,255,255,.12);border-radius:8px;background:rgba(255,255,255,.06);color:rgba(255,255,255,.7);font:inherit;cursor:pointer;transition:background .18s}
.audio-modal-close:hover{background:rgba(255,255,255,.14);color:#fff}
.audio-modal-list{list-style:none;margin:12px 0 0;padding:0 12px;overflow-y:auto;flex:1}
.audio-modal-item{display:flex;align-items:center;gap:12px;padding:12px 14px;border-radius:10px;cursor:pointer;border:1px solid transparent;transition:background .15s,border-color .15s}
.audio-modal-item:hover{background:rgba(255,255,255,.07)}
.audio-modal-item.active{background:rgba(255,194,26,.1);border-color:rgba(255,194,26,.3)}
.audio-modal-check{flex:none;width:20px;text-align:center;color:#ffd24d;font-weight:700;font-size:15px}
.audio-modal-flag{display:inline-flex;align-items:center;flex:none}
.audio-modal-name{flex:1;min-width:0;font-size:14px;line-height:20px;font-weight:500;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.audio-modal-badge{flex:none;margin-left:auto;padding:2px 8px;border-radius:6px;font-size:11px;line-height:16px;font-weight:700;letter-spacing:.05em;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);color:rgba(255,255,255,.85);transition:background .15s,border-color .15s,color .15s}
.audio-modal-item.active .audio-modal-badge{background:rgba(255,210,77,.18);border-color:rgba(255,210,77,.45);color:#ffd24d}
.audio-modal-browser-badge{display:inline-grid;place-items:center;flex:none;width:26px;height:20px;box-sizing:border-box;border-radius:6px;background:rgba(127,216,168,.1);border:1px solid rgba(127,216,168,.32);color:#8fdcb4}
.audio-modal-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.audio-modal-item.desktop-only{border-color:rgba(132,170,255,.28);border-style:dashed}
.audio-modal-desktop-badge{display:inline-flex;align-items:center;gap:4px;flex:none;height:20px;padding:0 6px;box-sizing:border-box;border-radius:6px;background:rgba(132,170,255,.1);border:1px solid rgba(132,170,255,.32);color:#a9c1ff;font-size:11px;line-height:16px;font-weight:700}
.audio-modal-mismatch{margin:12px 12px 0;padding:12px 14px;border-radius:10px;background:rgba(132,170,255,.08);border:1px solid rgba(132,170,255,.26);color:rgba(255,255,255,.85);font-size:13px;line-height:19px}
.audio-modal-mismatch p{margin:0}
.audio-modal-mismatch p.audio-modal-switch{margin-top:8px}
.audio-modal-mismatch .audio-modal-browser-badge{display:inline-grid;vertical-align:-4px;margin-left:6px}
.audio-modal-desktop{margin-top:10px;min-height:36px;padding:6px 14px;border:0;border-radius:8px;background:linear-gradient(135deg,#ffe36e 0%,#ffc21a 46%,#ff9e1b 100%);color:#1a1405;font:inherit;font-size:13px;font-weight:700;cursor:pointer}
.audio-modal-desktop:disabled{opacity:.6;cursor:default}
.audio-modal-desktop:focus-visible{outline:2px solid #ffd24d;outline-offset:2px}
.audio-modal-legend{display:flex;align-items:center;gap:8px;margin:12px 0 0;padding:0 24px 12px;font-size:12px;line-height:16px;color:rgba(255,255,255,.55)}
.audio-modal-tip{margin:0;padding:16px 24px 20px;font-size:13px;line-height:18px;color:rgba(255,255,255,.5);border-top:1px solid rgba(255,255,255,.07)}

/* Phones: the library error flows on its own line under the buttons (never over the status, never off-screen);
   hover tooltips make no sense on a touch screen. Desktop keeps the floating tooltip / feedback. */
@media(max-width:640px){.watch-actions :deep(.library-control){display:contents}.watch-actions :deep(.library-tooltip){display:none}.watch-actions :deep(.library-feedback){position:static;order:10;flex:1 0 100%;width:auto;max-width:none;box-sizing:border-box;margin:0;overflow-wrap:anywhere}}
@media(max-width:640px){.watch-actions{flex-wrap:wrap}.watch-button{flex:1 1 0;min-width:0;padding:0 16px;font-size:14px;white-space:normal}.watch-pill{max-width:none;padding:4px 9px;font-size:11px}.watch-season,.watch-episode{flex:1 1 140px;width:auto}}
@media(prefers-reduced-motion:reduce){.watch-button,.watch-pill,.watch-refresh,.watch-toast-enter-active,.watch-toast-leave-active{transition:none}.spinning{animation:none}}
</style>
