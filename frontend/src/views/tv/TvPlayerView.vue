<script setup lang="ts">
/**
 * KINOSOTA TV player (/tv/player): full-screen video driven by the remote.
 * OK — pause / resume, ←/→ — accelerating seek (10 s → 30 s → 1 min), ↓ — audio /
 * subtitles / episodes sheet, ↑ — title card, Back — save progress, release the stream
 * and return to the same card of /tv (useTvNavigation focus memory).
 * Torrents: torrentPlaybackApi.playbackTicket; catalogue: apiClient.startPlayback / startSeriesPlayback.
 *
 * One mechanism for every TV: the moment the view opens (the Play click), control passes to ONE TV PlayerAdapter that plays
 * the whole prestart and the film in turn on the same hardware decoder:
 *   Intro -> Pre-roll ad -> Film (+ Mid-roll / Post-roll)
 * Tizen: Samsung AVPlay on the <object id="av-player"> plane, NO <video> in the DOM in any phase.
 * Other Smart TVs: one <video> element, released and given DECODER_RELEASE_MS between clips (no background <video> that
 * warms the ad, no AudioContext, no crossorigin). Ads are plain JSON (tvAds.ts) until the adapter opens their creative.
 * Every clip, the film and the Range probe come straight from a Media Node (ZERO MEDIA ON VPS1/VPS2).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ApiError, apiClient } from '@/api/client'
import { failText } from './tvPlayError'
import { torrentPlaybackApi, torrentsApi } from '@/api/torrents'
import { createHistoryWriter, getResume } from '@/api/watchHistory'
import { useAuthStore } from '@/stores/auth'
import { resolveTvKey, useTvNavigation, type TvAction, type TvRow, type TvSelectTarget } from '@/composables/useTvNavigation'
import {
  FILM_WAIT_LIMIT_MS, createIntroGate, introClock, introConfig, introEnabledFor, introPosterHint, introRemaining, loadIntroConfig,
  probeFilmBytes, warmBytes, AD_WARM_BYTES, AD_WARM_WAIT_MS, FILM_WARM_BYTES, type IntroTarget,
} from '@/lib/cinemaIntro'
import {
  SEEK_COMMIT_MS, SEEK_SERIES_MS, TV_CONTROLS_HIDE_MS,
  formatClock, formatSeekDelta, parseTvPlayTarget, seekStep, tvPlayerQuery, type TvPlayTarget,
} from './tvPlayback'
import { episodeProgressKey, markEpisodeStarted, markEpisodeWatched, seriesProgressKey } from './tvEpisodeProgress'
import {
  DECODER_RELEASE_MS, VEIL_MS,
  createHtml5TvAdapter,
  createTizenAvplayAdapter,
  hasTizenAvplay,
  loadTizenWebApis,
  registerTizenMediaKeys,
  waitDecoderRelease,
  type NativePlayerCallbacks,
  type PlayerAdapter,
} from './tvNativePlayer'
import { AD_PREPARE_WAIT_MS, AD_WATCHDOG_MS, adPlanPath, createTvAdPlan, type TvAd, type TvAdPlan, type TvAdSurface, type TvAdTarget } from './tvAds'
import type { Cue } from '@/utils/adTimeline'
import { installTvDebugConsole, tvDebugFatal, tvDebugLog } from './tvDebugConsole'
import { endTvSession, formatUncleanSession, installTvCrashHandlers, startTvSession, tvCrumb, tvSessionAlive } from './tvCrashLog'
import { StreamRecovery, isFinalRecoveryError, type RecoveryAttempt, type RecoveryResult } from './tvRecovery'
import { SeekHold, formatHudClock, fractionAt, timeAtFraction } from './tvSeekBar'
import {
  audioMetaFromCatalog, audioMetaFromTorrent, audioParamOf, buildAudioOptions, supportsNodeAudio, switchableSources, withAudioParam,
  type AudioAction, type AudioMeta,
} from './tvAudioChoice'
import { keepTvScreenAwake, refreshTvScreenAwake } from './tvScreenAwake'
import type { TorrentSource } from '@/api/torrents'
import type { NativeTrackOption } from './tvNativePlayer'

interface TvEpisode { key: string; label: string; season: number; episode: number; episodeId?: string }
interface TrackOption { label: string; active: boolean; hint?: string; action?: AudioAction }
type PanelTab = 'audio' | 'subtitles' | 'episodes'
type Mode = 'playback' | 'panel' | 'info'
/** What the adapter plays right now. */
type Stage = 'intro' | 'preroll' | 'film' | 'midroll' | 'postroll'
/** What the viewer sees: the intro layer, an ad (HUD), or the film (+ controls). */
type Phase = 'intro' | 'ads' | 'content'

const HISTORY_SAVE_EVERY_MS = 30_000
const SEEK_PLAQUE_MS = 1200
/** The intro clip that makes no progress this long counts as played out (a stalled clip never holds the film). */
const INTRO_MAX_MS = 15_000

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()

const target = ref<TvPlayTarget | null>(parseTvPlayTarget(route.query))
const video = ref<HTMLVideoElement | null>(null)
const panelRoot = ref<HTMLElement | null>(null)

const status = ref<'loading' | 'ready' | 'error'>('loading')
const errorText = ref('')
const streamUrl = ref('')
const title = ref('')
const overview = ref('')
const year = ref<number | null>(null)
const backdrop = ref('')

const paused = ref(true)
const buffering = ref(true)
const currentTime = ref(0)
const duration = ref(0)
const controlsVisible = ref(true)
const mode = ref<Mode>('playback')

const episodes = ref<TvEpisode[]>([])
const episodeIndex = ref(0)
const audioOptions = ref<TrackOption[]>([])
const subtitleOptions = ref<TrackOption[]>([{ label: 'Выкл', active: true }])

const seekDelta = ref<number | null>(null)
const seekTarget = ref(0)

let loadId = 0
let sessionId = ''
let resumeAt = 0
let heartbeatTimer: ReturnType<typeof setInterval> | undefined
let hideTimer: ReturnType<typeof setTimeout> | undefined
let seekCommitTimer: ReturnType<typeof setTimeout> | undefined
let seekPlaqueTimer: ReturnType<typeof setTimeout> | undefined
let lastHistorySave = 0
let released = false
let seekPending = false
let historyWriter = createHistoryWriter()
const seekSeries = { dir: 0, count: 0, last: 0 }
// AVPlay already present (webapis.js loaded with the page): the <object> plane renders from the first frame, never a <video>.
const useNativeAvplay = ref(hasTizenAvplay())
const activeEngine = ref<'Tizen AVPlay' | 'HTML5'>(useNativeAvplay.value ? 'Tizen AVPlay' : 'HTML5')
if (useNativeAvplay.value && typeof document !== 'undefined') document.documentElement.classList.add('tv-native-plane')
let suspendedAt = -1

const currentEpisode = computed(() => episodes.value[episodeIndex.value] ?? null)
const isSeries = computed(() => target.value?.kind === 'tv' || target.value?.kind === 'series')
const progress = computed(() => (duration.value > 0 ? Math.min(100, (currentTime.value / duration.value) * 100) : 0))
const historyEnabled = computed(() => auth.isAuthenticated.value && target.value?.src === 'catalog' && target.value.kind === 'movie')

// ── The one TV PlayerAdapter and the sequence it plays ───────────────────────────────────────────────
const phase = ref<Phase>('intro')
let stage: Stage = 'intro'
let adapter: PlayerAdapter | null = null
/** Clips the adapter opened: the TV needs DECODER_RELEASE_MS between two of them. */
let clipsOpened = 0

/** Intro layer: the still / poster the moment the view opens (never black); «Загружаем фильм…» only after the clip. */
const introPoster = ref(introPosterHint())
const introPosterOk = ref(true)
const introClipPlaying = ref(false)
const waitingFilm = ref(false)
/** The browser of a TV refused a start with sound: the clip plays muted, OK brings the sound in. */
const soundBlocked = ref(false)

interface AdHud { remaining: number; canSkip: boolean; skipIn: number }
const adHud = ref<AdHud | null>(null)
let adPlan: TvAdPlan | null = null
// Stage hand-over (intro -> pre-roll -> film): the outgoing picture fades to black over VEIL_MS, the next clip opens under the
// black (the decoder re-initialisation is never seen) and fades in on its first frame: no jerk, no gap, no black flash.
const VEIL_SAFETY_MS = 6000
const veilOn = ref(false)
let veilTimer: ReturnType<typeof setTimeout> | undefined
let veilSafety: ReturnType<typeof setTimeout> | undefined

function liftVeil() {
  clearTimeout(veilSafety)
  veilOn.value = false
}

function coverStage(next: () => void) {
  if (released) return
  clearTimeout(veilTimer)
  clearTimeout(veilSafety)
  veilOn.value = true
  // Whatever happens under the veil (slow node, an error screen), it never stays black.
  veilSafety = setTimeout(liftVeil, VEIL_SAFETY_MS)
  veilTimer = setTimeout(() => { if (!released) next() }, VEIL_MS)
}

// Next-stage warm-up (pre-roll while the intro plays, film while the pre-roll plays): aborted with the player.
let adWarm: Promise<unknown> | null = null
let warmAbort: AbortController | null = null
let currentAd: TvAd | null = null
let adStarted = false
let adWatchdog: ReturnType<typeof setTimeout> | undefined
let midRollBusy = false

/**
 * Intro (>= MIN_INTRO_MS, 5 s) → pre-roll → film, as VideoPlayer.vue / TorrentPlayer.vue / Desktop Player: the 5 s apply
 * only when the film's bytes are ready at the mark; otherwise the clip plays to its end. The film is probed straight on
 * its Media Node (one Range request), never buffered under the intro (a TV has one hardware decoder).
 * Ads are never governed by this: they always play in full.
 */
let introStartedAt = introClock.now()
let introGate = createIntroGate(introStartedAt)
let clipEnded = false
let introSkipped = false
let filmBytes: 'pending' | 'ready' | 'failed' = 'pending'
let introHoldTimer: ReturnType<typeof setTimeout> | undefined
let introFallbackTimer: ReturnType<typeof setTimeout> | undefined
let introLimitTimer: ReturnType<typeof setTimeout> | undefined
let introLastTime = -1
let filmUnavailable = false
let leavingIntro = false

/** Smart TV surfaces (Ad Studio «Среды показа», admin «Интро престарта»): tv_telegram / tv_torrent. */
const adSurface = computed<TvAdSurface>(() => (target.value?.src === 'torrent' ? 'tv_torrent' : 'tv_telegram'))
const introTarget = computed<IntroTarget>(() => (target.value?.src === 'torrent' ? 'tv_torrent' : 'tv_telegram'))
const adTarget = computed<TvAdTarget | null>(() => {
  const current = target.value
  if (!current) return null
  if (current.src === 'torrent') {
    const episode = current.kind === 'tv' ? currentEpisode.value : null
    return { torrentKind: current.kind, tmdbId: Number(current.id), season: episode?.season ?? current.season, episode: episode?.episode ?? current.episode }
  }
  if (current.kind === 'movie') return { targetId: current.id, targetType: 'movie' as const }
  return { targetId: currentEpisode.value?.episodeId ?? current.episodeId, targetType: 'episode' as const }
})
/** An ad is on screen (pre-roll or a mid-roll over the film): the remote cannot seek it. */
const adBusy = computed(() => phase.value === 'ads')

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return 'invalid-url' }
}

async function closeClip(): Promise<void> {
  adapter?.stop()
}

/** stop → release → DECODER_RELEASE_MS → open: never two streams in the hardware decoder. */
async function openClip(url: string): Promise<boolean> {
  const current = adapter
  if (!current || released) return false
  tvDebugLog('info', `open ${stage}: ${hostOf(url)}`)
  if (clipsOpened > 0 && current.engine !== 'HTML5') {
    current.stop()
    await waitDecoderRelease(DECODER_RELEASE_MS)
    if (released || adapter !== current) return false
  }
  clipsOpened += 1
  return current.open(url)
}

function clearIntroTimers() {
  clearTimeout(introHoldTimer)
  clearTimeout(introFallbackTimer)
  clearTimeout(introLimitTimer)
}

/** The intro clip that makes no progress for INTRO_MAX_MS counts as played out. */
function watchIntroClip() {
  clearTimeout(introFallbackTimer)
  introFallbackTimer = setTimeout(() => {
    if (released || phase.value !== 'intro') return
    onIntroClipDone()
  }, INTRO_MAX_MS)
}

function onIntroClipDone() {
  if (stage !== 'intro' || clipEnded) return
  clipEnded = true
  introClipPlaying.value = false
  clearTimeout(introFallbackTimer)
  onIntroDone()
}

function onIntroDone() {
  if (phase.value !== 'intro' || released || leavingIntro) return
  clearTimeout(introHoldTimer)
  // An intro switched off in the admin never waits; otherwise never before the 5 s minimum while a clip is shown.
  if (!introSkipped) {
    const wait = introRemaining(introStartedAt)
    if (wait > 0) {
      introHoldTimer = setTimeout(onIntroDone, wait)
      return
    }
    // Not before the film's bytes are ready; a film not ready at the mark lets the clip play out first.
    // An explicit failure (or the wait limit) gives way to the player's own error message.
    const limitReached = introClock.now() - introStartedAt >= FILM_WAIT_LIMIT_MS
    if (!introGate.open(filmBytes !== 'pending', clipEnded) && !limitReached) {
      // The «Загружаем фильм…» plate: only once the clip is over and neither a film nor an ad can take the screen.
      waitingFilm.value = clipEnded
      return
    }
    // Nothing at all came from the film's Media Node for the whole wait limit: an explicit error, never a hand-over into emptiness.
    filmUnavailable = limitReached && filmBytes === 'pending'
  }
  leaveIntro()
}

function leaveIntro() {
  leavingIntro = true
  // There is something to fade out of only when the intro really showed a clip or its poster.
  const hadPicture = introClipPlaying.value || (!!introPoster.value && introPosterOk.value)
  clearIntroTimers()
  waitingFilm.value = false
  introClipPlaying.value = false
  if (filmUnavailable) {
    filmUnavailable = false
    void closeClip()
    phase.value = 'content'
    stage = 'film'
    status.value = 'error'
    errorText.value = 'Не удалось начать воспроизведение. Нажмите OK, чтобы повторить, или «Назад».'
    return
  }
  // The intro fades out to black, the next stage opens under it (see coverStage).
  if (hadPicture) coverStage(() => { void afterIntro() })
  else void afterIntro()
}

/** Pre-roll (when planned and prepared) or straight to the film. */
async function afterIntro() {
  // The ticket already failed (401 / 403 / 409 ...): straight to the error screen, no pre-roll over a film that cannot play.
  if (status.value === 'error' || (filmBytes === 'failed' && !streamUrl.value)) {
    tvDebugLog('info', 'intro done -> error screen (no ad over a failed film)')
    void startFilm()
    return
  }
  const plan = adPlan
  let ad: TvAd | null = null
  if (plan && plan.state() === 'pending') {
    // A slow ad service never holds the film: the prepared creative is waited for AD_PREPARE_WAIT_MS at most.
    ad = await Promise.race([plan.preroll, new Promise<null>((resolve) => { setTimeout(() => resolve(null), AD_PREPARE_WAIT_MS) })])
  } else if (plan?.state() === 'ready') {
    ad = await plan.preroll
  }
  if (ad && adWarm) {
    // The pre-roll lives on the Node: its first MB was read while the intro played; wait for it briefly, never longer.
    await Promise.race([adWarm, new Promise<void>((resolve) => { setTimeout(resolve, AD_WARM_WAIT_MS) })])
  }
  if (released) return
  if (ad) {
    tvDebugLog('info', 'intro done -> pre-roll')
    void playAd(ad, 'preroll')
    return
  }
  tvDebugLog('info', 'intro done -> film')
  void startFilm()
}

/** The film's first bytes, asked of its Media Node; transient answers (503 / 502 / 408 / 425 / 429) are asked again. */
async function probeFilm(url: string) {
  const deadline = introClock.now() + FILM_WAIT_LIMIT_MS
  while (!released && streamUrl.value === url && phase.value === 'intro' && introClock.now() < deadline) {
    const result = await probeFilmBytes(url)
    if (result === 'timeout') continue
    if (released || streamUrl.value !== url) return
    filmBytes = result === 'ready' ? 'ready' : 'failed'
    onIntroDone()
    return
  }
}

// ── Ads on the same adapter ──────────────────────────────────────────────────────────────────────────
function updateAdHud(elapsed: number) {
  const ad = currentAd
  if (!ad) { adHud.value = null; return }
  const skipAfter = ad.skip_after
  adHud.value = {
    remaining: Math.max(0, Math.ceil((ad.duration_sec || 0) - elapsed)),
    canSkip: skipAfter != null && elapsed >= skipAfter,
    skipIn: skipAfter != null && elapsed < skipAfter ? Math.ceil(skipAfter - elapsed) : 0,
  }
}

function armAdWatchdog() {
  clearTimeout(adWatchdog)
  adWatchdog = setTimeout(() => { if (currentAd) finishAd('error') }, AD_WATCHDOG_MS)
}

async function playAd(ad: TvAd, kind: 'preroll' | 'midroll' | 'postroll') {
  if (released) return
  stage = kind
  phase.value = 'ads'
  showControls()
  currentAd = ad
  adStarted = false
  introClipPlaying.value = false
  waitingFilm.value = false
  paused.value = false
  updateAdHud(0)
  armAdWatchdog()
  // While the pre-roll plays the film's first MB is read: no gap and no buffering after the ad.
  if (kind === 'preroll' && streamUrl.value) void warmBytes(streamUrl.value, FILM_WARM_BYTES, { signal: warmAbort?.signal })
  const opened = await openClip(ad.media_url)
  if (!opened && currentAd === ad) finishAd('error')
}

function onAdStarted() {
  const ad = currentAd
  if (!ad || adStarted) return
  adStarted = true
  adPlan?.report(ad, 'impression')
  armAdWatchdog()
}

function finishAd(kind: 'completion' | 'skip' | 'error') {
  const ad = currentAd
  if (!ad) return
  if (kind === 'skip' && !adHud.value?.canSkip) return
  clearTimeout(adWatchdog)
  if (kind !== 'error' && adStarted) adPlan?.report(ad, kind)
  currentAd = null
  adHud.value = null
  const finished = stage
  if (finished === 'preroll') { coverStage(() => { void startFilm() }); return }
  if (finished === 'midroll') { coverStage(() => { void resumeFilm() }); return }
  void nextPostRoll()
}

function skipAd() { finishAd('skip') }

watch(status, (value) => { if (value === 'error') liftVeil() })

/** A mid-roll is due (also crossed by a forward seek): keep the position, play the ad, reopen the film there. */
async function runMidRoll() {
  const plan = adPlan
  if (!plan || midRollBusy || stage !== 'film' || released) return
  const time = adapter?.getCurrentTime() ?? 0
  const total = mediaDuration()
  const due = plan.due(time, total || Infinity)
  if (!due.length) {
    const next = plan.upcoming(time, total || Infinity)
    if (next) void plan.prepare(next)
    return
  }
  midRollBusy = true
  try {
    for (const cue of due) {
      plan.markPlayed(cue)
      const ad = await plan.prepare(cue)
      if (released || !ad) continue
      resumeAt = time
      void saveHistory(false, true)
      await playAd(ad, 'midroll')
      return
    }
  } finally {
    midRollBusy = false
  }
}

async function resumeFilm() {
  if (released) return
  stage = 'film'
  phase.value = 'content'
  await openFilm()
}

let postRolls: Cue[] = []
async function startPostRolls() {
  const plan = adPlan
  if (!plan) return
  postRolls = plan.rest(mediaDuration() || Infinity)
  await nextPostRoll()
}

async function nextPostRoll() {
  const plan = adPlan
  while (plan && postRolls.length && !released) {
    const cue = postRolls.shift()!
    plan.markPlayed(cue)
    const ad = await plan.prepare(cue)
    if (ad) { await playAd(ad, 'postroll'); return }
  }
  // Nothing (more) to show after the film: the TV rests on the end of the title.
  stage = 'film'
  phase.value = 'content'
  paused.value = true
  showControls()
}

// ── The film ────────────────────────────────────────────────────────────────────────────────────────
async function startFilm() {
  if (released) return
  clearIntroTimers()
  waitingFilm.value = false
  introClipPlaying.value = false
  stage = 'film'
  phase.value = 'content'
  showControls()
  if (!streamUrl.value) void closeClip() // the intro clip never keeps playing under the error screen / the ticket wait
  if (streamUrl.value && !filmOpened) await openFilm()
  // else loadStream() opens it the moment the ticket arrives (the spinner «Подготовка потока…» meanwhile)
}

let filmOpened = false
async function openFilm() {
  const url = streamUrl.value
  if (!url || released || stage !== 'film') return
  filmOpened = true
  recordEpisodeStart()
  buffering.value = true
  paused.value = false // the film is on its way: the spinner, never the pause glyph
  const opened = await openClip(url)
  if (!opened && !released) onMediaError('OPEN_FAILED')
}

// ── Reopen at a position (054): dub switch, another release, auto-recovery ─────────────────────────────
const recoveryNote = ref('')
const seekHold = new SeekHold()

/** The film again from `url` at `position`: the timeline stays on the position the whole time. */
async function reopenFilm(url: string, position: number, reason: string): Promise<boolean> {
  if (released || !url) return false
  const id = loadId
  tvCrumb('reopen', { reason, pos: position, host: hostOf(url), a: audioParamOf(url) })
  filmOpened = false
  if (released || id !== loadId) return false
  streamUrl.value = url
  resumeAt = Math.max(0, position)
  recovery.notePosition(resumeAt)
  seekHold.hold(resumeAt)
  currentTime.value = resumeAt
  status.value = 'ready'
  errorText.value = ''
  stage = 'film'
  phase.value = 'content'
  await openFilm()
  return !released && id === loadId
}

/** A fresh stream URL for the same title / episode / release (new ticket or session): an expired token is renewed. */
async function freshStreamUrl(): Promise<string> {
  const current = target.value
  if (!current) throw new Error('NO_TARGET')
  const keepAudio = audioParamOf(streamUrl.value)
  let url: string
  if (current.src === 'torrent') {
    const episode = currentTorrentEpisode()
    const choice = { ...(episode ?? {}), ...(activeSourceId.value ? { source_id: activeSourceId.value } : {}) }
    const ticket = await torrentPlaybackApi.playbackTicket(current.kind, Number(current.id), choice)
    if (ticket.source_id) activeSourceId.value = ticket.source_id
    url = ticket.stream_url
  } else if (current.kind === 'movie') {
    // The old session ends BEFORE the new one starts (awaited, not a keepalive beacon): its slot is
    // free when the backend counts concurrent streams, so the reopen never hits a false limit.
    const previous = sessionId
    endLease(false)
    if (previous) await apiClient.stopPlayback(previous).catch(() => {})
    const res = await apiClient.startPlayback(current.id)
    if (!res.media_url) throw new Error('NO_MEDIA_URL')
    beginLease(res.session_id, res.heartbeat_interval_seconds)
    url = res.media_url
  } else {
    const episodeId = currentEpisode.value?.episodeId ?? current.episodeId
    if (!episodeId) throw new ApiError(409, 'NO_EPISODES')
    const res = await apiClient.startSeriesPlayback(episodeId)
    if (!res.media_url) throw new Error('NO_MEDIA_URL')
    url = res.media_url
  }
  return keepAudio > 1 ? withAudioParam(url, keepAudio) : url
}

/** Another torrent release (voice-over) of the same title / episode, from the same second. */
async function switchSource(sourceId: string, position: number) {
  const current = target.value
  if (!current || current.src !== 'torrent') return
  const id = loadId
  recoveryNote.value = 'Переключаем озвучку…'
  tvCrumb('audio_source', { pos: position })
  try {
    const episode = currentTorrentEpisode()
    const ticket = await torrentPlaybackApi.playbackTicket(current.kind, Number(current.id), { ...(episode ?? {}), source_id: sourceId })
    if (id !== loadId || released) return
    activeSourceId.value = ticket.source_id || sourceId
    const source = torrentSources.value.find(item => item.source_id === activeSourceId.value)
    audioMeta.value = audioMetaFromTorrent(source?.audio_tracks)
    engineAudio = []
    audioPreselected = true
    await reopenFilm(ticket.stream_url, position, 'source')
  } catch (error) {
    tvCrumb('audio_source_failed', { msg: error instanceof Error ? error.message : String(error) })
    tvDebugLog('error', `source switch failed: ${failText(error)}`)
    recoveryNote.value = 'Эта озвучка сейчас недоступна'
    setTimeout(() => { if (recoveryNote.value === 'Эта озвучка сейчас недоступна') recoveryNote.value = '' }, 4000)
    return
  }
  recoveryNote.value = ''
}

async function runRecovery(attempt: RecoveryAttempt): Promise<RecoveryResult> {
  if (released || stage !== 'film') return true
  tvCrumb('recovery', { n: attempt.attempt, why: attempt.reason, pos: attempt.position, fresh: attempt.refresh, engine: activeEngine.value })
  tvDebugLog('warn', `recovery #${attempt.attempt} (${attempt.reason}) at ${Math.round(attempt.position)} s${attempt.refresh ? ' · fresh URL' : ''}`)
  recoveryNote.value = 'Восстанавливаем поток…'
  try {
    const url = attempt.refresh ? await freshStreamUrl() : streamUrl.value
    const ok = await reopenFilm(url, attempt.position, `recovery:${attempt.reason}`)
    return ok
  } catch (error) {
    tvCrumb('recovery_failed', { n: attempt.attempt, msg: error instanceof Error ? error.message : String(error) })
    // No access / gone: no retry can change that, the error screen shows at once.
    return isFinalRecoveryError(error) ? 'final' : false
  }
}

const recovery = new StreamRecovery(runRecovery)
recovery.onGiveUp = () => showPlaybackError('GAVE_UP')

// ── Bottom sheet (audio / subtitles / episodes), its own D-pad model ─────────
const tabs = computed<{ id: PanelTab; label: string }[]>(() => [
  { id: 'audio', label: 'Звуковая дорожка' },
  { id: 'subtitles', label: 'Субтитры' },
  ...(isSeries.value && episodes.value.length > 1 ? [{ id: 'episodes' as const, label: 'Серии' }] : []),
])
const panelTab = ref(0)
const activeTab = computed<PanelTab>(() => tabs.value[panelTab.value]?.id ?? 'audio')
const panelOptions = computed<TrackOption[]>(() => {
  if (activeTab.value === 'episodes') return episodes.value.map((item, index) => ({ label: item.label, active: index === episodeIndex.value }))
  if (activeTab.value === 'subtitles') return subtitleOptions.value
  return audioOptions.value.length ? audioOptions.value : [{ label: 'Дорожка по умолчанию', active: true }]
})
// TZ 057: the options are a vertical list of the central popup — one row per option, ↑ / ↓ walks the list
// (↑ from the first option goes back to the tabs, ↑ on the tabs closes the popup).
const panelRows = computed<TvRow[]>(() => [
  { id: 'tabs', size: tabs.value.length },
  ...panelOptions.value.map((_, index) => ({ id: `option-${index}`, size: 1 })),
])

function focusPanelOption(index: number) {
  panelNav.focusRow(`option-${Math.max(0, Math.min(index, panelOptions.value.length - 1))}`, 0)
}

const panelNav = useTvNavigation({ rows: panelRows, root: panelRoot, listen: false, onSelect: onPanelSelect })

watch(panelNav.focusKey, (key) => {
  if (key?.startsWith('tabs:')) panelTab.value = Number(key.slice(5))
})

function openPanel() {
  mode.value = 'panel'
  controlsVisible.value = true
  clearTimeout(hideTimer)
  panelTab.value = 0
  readTracks()
  void nextTick(() => panelNav.focusRow('tabs', 0))
}

function closePanel() {
  mode.value = 'playback'
  showControls()
}

function onPanelSelect(selected: TvSelectTarget) {
  if (selected.area !== 'content') return
  if (selected.rowId === 'tabs') {
    panelTab.value = selected.index
    focusPanelOption(panelOptions.value.findIndex(option => option.active))
    return
  }
  const index = selected.rowId.startsWith('option-') ? Number(selected.rowId.slice(7)) : selected.index
  if (activeTab.value === 'audio') selectAudio(index)
  else if (activeTab.value === 'subtitles') selectSubtitle(index)
  else selectEpisode(index)
}

// ── Media tracks (the adapter knows its engine: AVPlay streams or <video> tracks) ────────
// ── Audio / dub (054): engine tracks, the Media Node's `a=N`, other torrent releases ─────────────────
// AVPlay (and a <video> with audioTracks) switches by itself; a TV browser without audioTracks gets the same file
// with the chosen track first from the Media Node; a torrent title can also move to another release (voice-over).
// Every switch keeps the second the viewer was at. Media bytes: Client → Media Node only.
const audioMeta = ref<AudioMeta[]>([])
const torrentSources = ref<TorrentSource[]>([])
const activeSourceId = ref<string | null>(null)
let engineAudio: NativeTrackOption[] = []

/** A real AudioTrackList on a fresh <video> (TV Chromium without the experimental flag has none). */
function html5HasAudioTracksApi(): boolean {
  try {
    const list = (document.createElement('video') as unknown as { audioTracks?: { length?: unknown } }).audioTracks
    return !!list && typeof list.length === 'number'
  } catch {
    return false
  }
}

function nodeAudioCapable(): boolean {
  if (useNativeAvplay.value || activeEngine.value === 'Tizen AVPlay') return false
  if (adapter?.canSwitchAudio?.()) return false
  return supportsNodeAudio(streamUrl.value)
}

function currentTorrentEpisode(): { season: number; episode: number } | null {
  const current = target.value
  if (!current || current.src !== 'torrent' || current.kind !== 'tv') return null
  const season = currentEpisode.value?.season ?? current.season
  const episode = currentEpisode.value?.episode ?? current.episode
  return season != null && episode != null ? { season, episode } : null
}

function rebuildAudioOptions() {
  audioOptions.value = buildAudioOptions({
    engineTracks: engineAudio,
    engineCanSwitch: adapter?.canSwitchAudio?.() ?? false,
    meta: audioMeta.value,
    nodeCapable: nodeAudioCapable(),
    nodeOrdinal: audioParamOf(streamUrl.value),
    sources: switchableSources(torrentSources.value, currentTorrentEpisode()),
    activeSourceId: activeSourceId.value,
  })
}

function readTracks() {
  if (!adapter || stage !== 'film') return
  const found = adapter.getTracks()
  engineAudio = found.audio
  subtitleOptions.value = found.text.map(({ label, active }) => ({ label, active }))
  rebuildAudioOptions()
  applyPreferredAudio()
}

// The soundtrack picked on the title card (audio_track / audio_lang in the query) is applied ONCE, the first
// time the film reports its tracks; after that (or after a manual switch) the viewer's choice is never overridden.
let audioPreselected = false

/** 1-based position of the title card's soundtrack among the file's audio tracks, or -1. */
function preferredAudioOrdinal(labels: string[]): number {
  const current = target.value
  if (!current) return -1
  // torrent: ContainerAudioTrack.index (1-based); Telegram catalogue: track_index (0-based).
  if (current.audioTrack !== undefined && current.audioTrack !== null) {
    const ordinal = current.src === 'torrent' ? current.audioTrack : current.audioTrack + 1
    if (ordinal >= 1) return ordinal
  }
  if (current.audioLang && labels.length) {
    const code = current.audioLang.toLowerCase()
    const names: Record<string, string[]> = { ru: ['ru', 'rus', 'рус'], uk: ['uk', 'ukr', 'ua', 'укр'], en: ['en', 'eng', 'англ'] }
    const words = names[code] ?? [code]
    const position = labels.findIndex(label => words.some(word => new RegExp(`(^|[^a-zа-я])${word}`, 'i').test(label)))
    if (position >= 0) return position + 1
  }
  return -1
}

function applyPreferredAudio() {
  if (audioPreselected || stage !== 'film' || !engineAudio.length) return
  audioPreselected = true
  // Without an engine switch the choice was already put into the URL (`a=N`, initialAudioUrl); with `a=N` the
  // chosen track is the file's first one already, so the engine must not switch again.
  if (audioParamOf(streamUrl.value) > 1) return
  if (!adapter?.canSwitchAudio?.()) {
    // audioTracks exists but lists < 2 tracks (common for MKV on TV browsers): the node switches instead, once, now.
    const ordinal = preferredAudioOrdinal(audioMeta.value.map(meta => meta.label))
    if (ordinal >= 2 && nodeAudioCapable() && audioMeta.value.length >= ordinal) {
      tvCrumb('audio_node', { a: ordinal, preselected: true })
      void reopenFilm(withAudioParam(streamUrl.value, ordinal), playbackPosition(), 'audio')
    }
    return
  }
  const position = preferredAudioOrdinal(engineAudio.map((track, i) => audioMeta.value[i]?.label ?? track.label)) - 1
  if (position < 0 || position >= engineAudio.length || engineAudio[position].active) return
  adapter.setAudio(position)
  tvCrumb('audio_engine', { pos: position, preselected: true })
  readTracks()
}

/** A browser without audioTracks starts the film with the chosen soundtrack straight away (no reopen). */
function initialAudioUrl(url: string): string {
  if (useNativeAvplay.value || html5HasAudioTracksApi() || !supportsNodeAudio(url)) return url
  const ordinal = preferredAudioOrdinal([])
  return ordinal >= 2 ? withAudioParam(url, ordinal) : url
}

/** Container track names (torrent release / catalogue file) and the other releases of the title. */
async function loadAudioMeta(id: number) {
  const current = target.value
  if (!current) return
  try {
    if (current.src === 'torrent') {
      const view = await torrentPlaybackApi.sources(current.kind, Number(current.id))
      if (id !== loadId) return
      torrentSources.value = view?.sources ?? []
      const active = torrentSources.value.find(source => source.source_id === activeSourceId.value)
        ?? torrentSources.value.find(source => source.source_id === view?.selected_source_id)
      if (!activeSourceId.value && active?.source_id) activeSourceId.value = active.source_id
      audioMeta.value = audioMetaFromTorrent(active?.audio_tracks)
    } else if (current.kind === 'movie') {
      const tracks = await apiClient.getAudioTracks(current.id)
      if (id !== loadId) return
      audioMeta.value = audioMetaFromCatalog(tracks)
    }
  } catch (error) {
    tvCrumb('audio_meta_failed', { msg: error instanceof Error ? error.message : String(error) })
  }
  rebuildAudioOptions()
}

function playbackPosition(): number {
  if (seekHold.active) return seekHold.value ?? currentTime.value
  const engine = adapter?.getCurrentTime() ?? 0
  return engine > 0 ? engine : currentTime.value
}

async function selectAudio(index: number) {
  const option = audioOptions.value[index]
  const action = option?.action
  // TZ 057: a pick of any voice-over applies at once (at the current second) and folds the popup away.
  if (!option || option.active || !action || action.kind === 'none') { closePanel(); return }
  audioPreselected = true
  if (action.kind === 'engine') {
    adapter?.setAudio(action.listIndex)
    tvCrumb('audio_engine', { pos: action.listIndex })
    readTracks()
    closePanel()
    return
  }
  const position = playbackPosition()
  closePanel()
  if (action.kind === 'node') {
    tvCrumb('audio_node', { a: action.ordinal, pos: position })
    await reopenFilm(withAudioParam(streamUrl.value, action.ordinal), position, 'audio')
    return
  }
  await switchSource(action.sourceId, position)
}

// ── Series progress (localStorage): the episode that starts becomes «continue here», a finished one turns grey ──
let watchedMarked = ''

function episodeRecord(): { series: string; episode: string } | null {
  const current = target.value
  if (!current || !isSeries.value) return null
  const season = currentEpisode.value?.season ?? (current.src === 'torrent' ? current.season : undefined)
  const number = currentEpisode.value?.episode ?? (current.src === 'torrent' ? current.episode : undefined)
  if (season == null || number == null) return null
  return { series: seriesProgressKey(current), episode: episodeProgressKey(season, number) }
}

function recordEpisodeStart() {
  const record = episodeRecord()
  if (record) markEpisodeStarted(record.series, record.episode)
}

function recordEpisodeWatched() {
  const record = episodeRecord()
  if (!record || watchedMarked === `${record.series}/${record.episode}`) return
  watchedMarked = `${record.series}/${record.episode}`
  markEpisodeWatched(record.series, record.episode)
}

function selectSubtitle(index: number) {
  adapter?.setSubtitle(index)
  readTracks()
}

function selectEpisode(index: number) {
  if (index === episodeIndex.value || !episodes.value[index]) { closePanel(); return }
  void saveHistory(false, true)
  episodeIndex.value = index
  const episode = episodes.value[index]
  const current = target.value
  if (current?.src === 'torrent') target.value = { ...current, season: episode.season, episode: episode.episode }
  else if (current?.src === 'catalog') target.value = { ...current, episodeId: episode.episodeId }
  if (target.value) void router.replace({ path: '/tv/player', query: tvPlayerQuery(target.value) })
  closePanel()
  resumeAt = 0
  // Another episode has its own mid / post-rolls: the old plan (and its played set) is dropped.
  adPlan?.cancel()
  postRolls = []
  midRollBusy = false
  adPlan = createTvAdPlan(adPlanPath(adTarget.value, adSurface.value), { preroll: false })
  void loadStream()
}

// ── Controls visibility ───────────────────────────────────────────────────────────────
function showControls() {
  controlsVisible.value = true
  clearTimeout(hideTimer)
  // The picture is playing (film, intro or pre-roll): the controls and the Back hint fade, nothing stays over it.
  if ((!paused.value || phase.value === 'intro' || phase.value === 'ads') && mode.value === 'playback') {
    hideTimer = setTimeout(() => { controlsVisible.value = false }, TV_CONTROLS_HIDE_MS)
  }
}

// ── Playback control ──────────────────────────────────────────────────────────────────
function mediaCurrentTime(): number {
  return adapter?.getCurrentTime() ?? 0
}

function mediaDuration(): number {
  const value = adapter?.getDuration() ?? 0
  return Number.isFinite(value) && value > 0 ? value : duration.value
}

function play() {
  if (!adapter || stage !== 'film') return
  adapter.play()
  onPlay()
}

function pause() {
  if (!adapter || stage !== 'film') return
  adapter.pause()
  onPause()
}

function togglePlay() {
  if (status.value !== 'ready') return
  if (adapter?.isPaused() ?? paused.value) play()
  else pause()
}

/** OK on a TV that had to start muted: the sound comes in. */
function enableSound() {
  soundBlocked.value = false
  const el = video.value
  if (el) { el.muted = false; try { el.volume = 1 } catch { /* read-only volume */ } }
  adapter?.resume()
}

function seekBy(dir: 1 | -1) {
  if (!adapter || stage !== 'film') return
  if (status.value !== 'ready') return
  const now = Date.now()
  const continues = seekSeries.dir === dir && now - seekSeries.last <= SEEK_SERIES_MS
  seekSeries.count = continues ? seekSeries.count + 1 : 0
  seekSeries.dir = dir
  seekSeries.last = now
  if (!seekPending) {
    seekPending = true
    seekDelta.value = 0
    seekTarget.value = mediaCurrentTime()
  }
  const from = seekTarget.value
  const total = mediaDuration()
  const max = Number.isFinite(total) && total > 0 ? Math.max(0, total - 1) : Infinity
  const next = Math.max(0, Math.min(max, from + dir * seekStep(seekSeries.count)))
  seekDelta.value = (seekDelta.value ?? 0) + (next - from)
  seekTarget.value = next
  clearTimeout(seekPlaqueTimer)
  clearTimeout(seekCommitTimer)
  seekCommitTimer = setTimeout(commitSeek, SEEK_COMMIT_MS)
}

/**
 * One committed seek — remote (D-pad series), timeline click / drag, HUD buttons. The timeline holds the target
 * until the engine reports it (SeekHold), so it never jumps back to the old second while the stream rebuffers.
 */
function seekTo(seconds: number, via: string) {
  if (!adapter || stage !== 'film' || adBusy.value) return
  const total = mediaDuration()
  const max = Number.isFinite(total) && total > 0 ? Math.max(0, total - 1) : Math.max(0, seconds)
  const to = Math.max(0, Math.min(max, seconds))
  adapter.seek(to)
  seekHold.hold(to)
  recovery.notePosition(to)
  currentTime.value = to
  tvCrumb('seek', { to, via })
}

// ── Pointer HUD (054): LG Magic Remote / mouse / touch over the same D-pad player ───────────────────────────────
// The timeline seeks on click and on drag with a time preview; the HUD buttons are pointer-only (no D-pad focus
// stop), so the remote keeps working exactly as before.
const timelineEl = ref<HTMLElement | null>(null)
const scrubbing = ref(false)
const hoverFraction = ref<number | null>(null)
let pointerDown = false

const shownProgress = computed(() => {
  if (scrubbing.value && hoverFraction.value !== null) return hoverFraction.value * 100
  return progress.value
})
const targetPercent = computed(() => {
  if (!duration.value) return 0
  if (scrubbing.value && hoverFraction.value !== null) return hoverFraction.value * 100
  return Math.min(100, (seekTarget.value / duration.value) * 100)
})
const hoverClock = computed(() => (hoverFraction.value === null ? '' : formatHudClock(timeAtFraction(hoverFraction.value, duration.value))))

function pointerFraction(event: { clientX: number }): number {
  const el = timelineEl.value
  return el ? fractionAt(event.clientX, el.getBoundingClientRect()) : 0
}

function touchPoint(event: TouchEvent): { clientX: number } | null {
  const touch = event.changedTouches?.[0] ?? event.touches?.[0]
  return touch ? { clientX: touch.clientX } : null
}

function timelineStart(point: { clientX: number }, event: Event) {
  if (adBusy.value || stage !== 'film' || !duration.value || status.value !== 'ready') return
  event.preventDefault()
  pointerDown = true
  scrubbing.value = true
  hoverFraction.value = pointerFraction(point)
  controlsVisible.value = true
  clearTimeout(hideTimer)
}

function timelineMove(point: { clientX: number }) {
  if (!duration.value) return
  hoverFraction.value = pointerFraction(point)
  if (pointerDown) { controlsVisible.value = true; clearTimeout(hideTimer) }
}

function timelineEnd(point: { clientX: number } | null) {
  if (!pointerDown) return
  pointerDown = false
  timelineReleasedAt = Date.now()
  scrubbing.value = false
  const fraction = point ? pointerFraction(point) : hoverFraction.value ?? 0
  hoverFraction.value = null
  seekTo(timeAtFraction(fraction, duration.value), 'pointer')
  showControls()
}

function timelineCancel() {
  pointerDown = false
  scrubbing.value = false
  hoverFraction.value = null
}

const hasPointerEvents = typeof window !== 'undefined' && 'PointerEvent' in window
const timelineHandlers = hasPointerEvents
  ? {
      pointerdown: (event: PointerEvent) => {
        timelineStart(event, event)
        try { (event.currentTarget as Element | null)?.setPointerCapture?.(event.pointerId) } catch { /* old WebView */ }
      },
      pointermove: (event: PointerEvent) => timelineMove(event),
      pointerup: (event: PointerEvent) => timelineEnd(event),
      pointercancel: () => timelineCancel(),
      pointerleave: () => { if (!pointerDown) hoverFraction.value = null },
    }
  : {
      mousedown: (event: MouseEvent) => timelineStart(event, event),
      mousemove: (event: MouseEvent) => timelineMove(event),
      mouseup: (event: MouseEvent) => timelineEnd(event),
      mouseleave: () => { if (pointerDown) timelineCancel(); else hoverFraction.value = null },
      touchstart: (event: TouchEvent) => { const point = touchPoint(event); if (point) timelineStart(point, event) },
      touchmove: (event: TouchEvent) => { const point = touchPoint(event); if (point) timelineMove(point) },
      touchend: (event: TouchEvent) => timelineEnd(touchPoint(event)),
      touchcancel: () => timelineCancel(),
    }

/** Magic Remote / mouse moving over the picture shows the HUD like a key press does. */
function onPointerActivity() {
  if (phase.value !== 'content' || mode.value !== 'playback') return
  if (!controlsVisible.value) pointerWokeAt = Date.now()
  showControls()
}

/** Elements with their own pointer handling: a click on them is never a click "on the picture". */
const SURFACE_OWN_TARGETS = '.tv-hud, .tv-timeline, .tv-player-top, .tv-panel, .tv-player-error, .tv-ad-hud, button, a, [role="slider"]'
/** A click this soon after the pointer woke the HUD (a touch tap: touchstart then click) only shows the controls. */
const SURFACE_WAKE_GRACE_MS = 400
let pointerWokeAt = 0
let timelineReleasedAt = 0

/**
 * Magic Remote / mouse / touch click on the picture itself (TZ § 2.2), outside the HUD, the timeline and the panel:
 * hidden controls come back first; with the controls on screen the click is OK (play / pause). The D-pad never
 * produces this event, and a drag released off the timeline (the click lands on the root) is not a click.
 */
function onSurfaceClick(event: MouseEvent) {
  if (phase.value !== 'content' || mode.value !== 'playback' || status.value !== 'ready' || adBusy.value) return
  const target = event.target as Element | null
  if (target && typeof target.closest === 'function' && target.closest(SURFACE_OWN_TARGETS)) return
  const now = Date.now()
  if (pointerDown || now - timelineReleasedAt < SURFACE_WAKE_GRACE_MS) return
  if (!controlsVisible.value || now - pointerWokeAt < SURFACE_WAKE_GRACE_MS) {
    showControls()
    return
  }
  togglePlay()
  showControls()
}

function hudSkip(seconds: number) {
  if (status.value !== 'ready') return
  seekTo(playbackPosition() + seconds, 'hud')
  showControls()
}

function hudPanel(tab: PanelTab) {
  if (status.value !== 'ready' || adBusy.value) return
  openPanel()
  const index = tabs.value.findIndex(item => item.id === tab)
  if (index >= 0) {
    panelTab.value = index
    void nextTick(() => focusPanelOption(panelOptions.value.findIndex(option => option.active)))
  }
}

function commitSeek() {
  if (seekPending && adapter) seekTo(seekTarget.value, 'remote')
  seekPending = false
  seekSeries.dir = 0
  clearTimeout(seekPlaqueTimer)
  seekPlaqueTimer = setTimeout(() => { seekDelta.value = null }, SEEK_PLAQUE_MS)
}

// ── Remote ──────────────────────────────────────────────────────────────────────────────
function handle(action: TvAction) {
  if (action === 'select' && soundBlocked.value) { enableSound(); return }
  // An ad cannot be seeked; it can be skipped when its campaign allows (after skip_after); Back leaves the player.
  if (phase.value === 'ads') {
    if (action === 'back') void exit()
    else if (action === 'select' || action === 'playPause') skipAd()
    return
  }
  // The intro is not seekable or skippable from the remote; Back leaves the player.
  if (phase.value !== 'content') {
    if (action === 'back') void exit()
    return
  }
  if (action === 'back' && mode.value === 'playback') { void exit(); return }

  if (mode.value === 'panel') {
    if (action === 'back' || (action === 'up' && panelNav.currentRow.value?.id === 'tabs')) { closePanel(); return }
    if (action === 'playPause') { togglePlay(); return }
    panelNav.handle(action)
    return
  }

  if (mode.value === 'info') {
    mode.value = 'playback'
    if (action === 'back' || action === 'up') return
  }

  if (status.value === 'error') {
    if (action === 'select') void loadStream()
    return
  }

  switch (action) {
    case 'select':
    case 'playPause':
      togglePlay(); break
    case 'play': play(); break
    case 'pause': pause(); break
    case 'left':
    case 'rewind':
      seekBy(-1); break
    case 'right':
    case 'fastForward':
      seekBy(1); break
    case 'down': openPanel(); break
    case 'up': mode.value = 'info'; break
  }
}

function onKeydown(event: KeyboardEvent) {
  const action = resolveTvKey(event)
  if (!action) return
  event.preventDefault()
  handle(action)
  // After handle(): the auto-hide timer depends on the mode the key left us in.
  if (!released) showControls()
}

// ── Engine events (the adapter reports them, the current stage decides what they mean) ──────────
function onPlay() {
  paused.value = false
  recoveryNote.value = ''
  recovery.setExpectPlaying(true)
  keepTvScreenAwake(true)
  showControls()
}
function onPause() {
  paused.value = true
  recovery.setExpectPlaying(false)
  keepTvScreenAwake(false)
  showControls()
  void saveHistory(false, true)
}

function onEnded() {
  recordEpisodeWatched()
  paused.value = true
  showControls()
  void saveHistory(true, true)
  void startPostRolls()
}

function showPlaybackError(detail: string) {
  recoveryNote.value = ''
  keepTvScreenAwake(false)
  recovery.setExpectPlaying(false)
  tvCrumb('error_screen', { detail, pos: recovery.position, engine: activeEngine.value })
  tvDebugFatal(`playback error · engine ${activeEngine.value} · ${hostOf(streamUrl.value)} · ${detail}`)
  status.value = 'error'
  errorText.value = 'Видео не удалось воспроизвести на этом устройстве. Нажмите OK, чтобы повторить.'
}

/** An engine error on the film: reopen at the last good second first (054); the error screen only when that fails. */
function onMediaError(detail = 'ERROR') {
  if (!streamUrl.value) return
  tvCrumb('media_error', { detail, pos: recovery.position, buf: adapter?.bufferedAhead?.() ?? -1, engine: activeEngine.value })
  if (stage === 'film' && filmOpened && recovery.trigger('error')) {
    buffering.value = true
    recoveryNote.value = 'Восстанавливаем поток…'
    return
  }
  showPlaybackError(detail)
}

const engineCallbacks: NativePlayerCallbacks = {
  onCanPlay() {
    if (stage !== 'film') return
    buffering.value = false
    const total = adapter?.getDuration() ?? 0
    if (total > 0) duration.value = total
    if (resumeAt > 0) {
      adapter?.seek(resumeAt)
      currentTime.value = resumeAt
      seekHold.hold(resumeAt)
      resumeAt = 0
    }
    readTracks()
  },
  onPlaying() {
    if (stage === 'intro') {
      introClipPlaying.value = true
      watchIntroClip()
    } else if (stage === 'film') {
      buffering.value = false
      liftVeil()
      onPlay()
    } else {
      liftVeil()
      onAdStarted()
    }
  },
  onWaiting() {
    if (stage === 'film') buffering.value = true
  },
  onTimeUpdate(cur, dur) {
    if (stage === 'intro') {
      // A moving clip is never cut off (an admin may upload an intro longer than INTRO_MAX_MS).
      if (cur > introLastTime) { introLastTime = cur; watchIntroClip() }
      return
    }
    if (stage === 'film') {
      // A committed seek holds the timeline on its target until the engine is there (no jump back while rebuffering).
      const shown = seekHold.display(cur)
      if (!seekPending) currentTime.value = shown
      if (!seekHold.active) recovery.noteProgress(cur)
      if (dur > 0) duration.value = dur
      if (dur > 120 && cur / dur >= 0.9) recordEpisodeWatched()
      void runMidRoll()
      if (Date.now() - lastHistorySave >= HISTORY_SAVE_EVERY_MS) void saveHistory(false, false)
      return
    }
    updateAdHud(cur)
    armAdWatchdog()
  },
  onTracksChanged(audioTracks, subtitleTracks) {
    if (stage !== 'film') return
    engineAudio = audioTracks
    subtitleOptions.value = subtitleTracks.map(({ label, active }) => ({ label, active }))
    rebuildAudioOptions()
    applyPreferredAudio()
  },
  onEnded() {
    if (stage === 'intro') onIntroClipDone()
    else if (stage === 'film') {
      // A cut progressive stream «ends» long before the film does: reopen at that second instead of the credits.
      // 0.4.9: also with an unknown duration (.ts, cut before the metadata) once the film played (no loop at the end).
      const position = recovery.position
      if (recovery.endedEarly(position, duration.value)) {
        tvCrumb('ended_early', { pos: position, dur: duration.value })
        if (recovery.trigger('ended_early')) { buffering.value = true; recoveryNote.value = 'Восстанавливаем поток…'; return }
      }
      onEnded()
    }
    else finishAd('completion')
  },
  onError(detail) {
    if (stage === 'intro') { onIntroClipDone(); return }
    if (stage === 'film') { tvDebugLog('error', `${activeEngine.value} error ${detail ?? ''}`); onMediaError(detail); return }
    finishAd('error')
  },
  onPlay() { if (stage === 'film') onPlay() },
  onPause() { if (stage === 'film') onPause() },
}

// ── Watch history & session lease ───────────────────────────────────────────────────────
async function saveHistory(ended: boolean, keepalive: boolean) {
  if (!historyEnabled.value || !sessionId || !adapter || stage !== 'film') return
  const total = mediaDuration()
  if (!(total > 0)) return
  lastHistorySave = Date.now()
  try { await historyWriter(sessionId, mediaCurrentTime(), total, ended, keepalive) } catch { /* best effort */ }
}

function beginLease(id: string, intervalSeconds?: number) {
  sessionId = id
  historyWriter = createHistoryWriter()
  clearInterval(heartbeatTimer)
  const every = Math.max(10, intervalSeconds ?? 30) * 1000
  heartbeatTimer = setInterval(() => {
    void apiClient.heartbeatPlayback(id).then((res) => {
      // The backend dropped this session (lease expired / taken over): reopen with a fresh one from
      // the same second instead of letting the Media Node cut the film later.
      if (res && res.ok === false && sessionId === id && stage === 'film' && !released) {
        tvCrumb('lease_lost', { pos: recovery.position })
        if (recovery.trigger('lease_lost')) recoveryNote.value = 'Восстанавливаем поток…'
      }
    }).catch(() => { /* transient: the lease window absorbs it */ })
  }, every)
}

function endLease(stop = true) {
  clearInterval(heartbeatTimer)
  heartbeatTimer = undefined
  if (stop && sessionId) void apiClient.stopPlayback(sessionId, { keepalive: true }).catch(() => {})
  sessionId = ''
}

function release() {
  if (released) return
  released = true
  loadId++
  warmAbort?.abort()
  clearTimeout(veilTimer)
  clearTimeout(veilSafety)
  clearIntroTimers()
  clearTimeout(adWatchdog)
  clearTimeout(hideTimer)
  clearTimeout(seekCommitTimer)
  clearTimeout(seekPlaqueTimer)
  adPlan?.cancel()
  recovery.dispose()
  clearInterval(watchdogTimer)
  keepTvScreenAwake(false)
  endTvSession('exit')
  adapter?.stop()
  adapter = null
  document.documentElement.classList.remove('tv-native-plane')
  streamUrl.value = ''
  endLease()
}

async function exit() {
  await saveHistory(false, true)
  release()
  const back = (router.options.history.state as { back?: unknown } | undefined)?.back
  if (typeof back === 'string' && back.startsWith('/tv') && !back.startsWith('/tv/player') && !back.startsWith('/tv/auth')) router.back()
  else void router.replace('/tv')
}

// ── Loading ───────────────────────────────────────────────────────────────────────────────────────────────
async function loadInfo(current: TvPlayTarget) {
  if (current.src === 'torrent') {
    const [detail, sources] = await Promise.allSettled([
      torrentsApi.detail(current.kind, current.id),
      current.kind === 'tv' ? torrentPlaybackApi.sources('tv', Number(current.id)) : Promise.resolve(null),
    ])
    if (detail.status === 'fulfilled') {
      title.value = detail.value.title
      overview.value = detail.value.overview ?? ''
      year.value = detail.value.year ?? null
      backdrop.value = detail.value.backdrop ?? ''
    }
    if (sources.status === 'fulfilled' && sources.value) {
      const list = [...(sources.value.episodes ?? [])].sort((a, b) => a.season - b.season || a.episode - b.episode)
      episodes.value = list.map(item => ({ key: `${item.season}-${item.episode}`, label: `Сезон ${item.season} · Серия ${item.episode}`, season: item.season, episode: item.episode }))
      const wanted = episodes.value.findIndex(item => item.season === current.season && item.episode === current.episode)
      episodeIndex.value = Math.max(0, wanted)
    }
    return
  }
  if (current.kind === 'movie') {
    const [movie, resume] = await Promise.allSettled([
      apiClient.getMovie(current.id),
      auth.isAuthenticated.value ? getResume(current.id) : Promise.resolve(null),
    ])
    if (movie.status === 'fulfilled') {
      title.value = movie.value.title
      overview.value = movie.value.overview ?? ''
      year.value = movie.value.year ?? null
      backdrop.value = movie.value.backdrop || movie.value.poster || ''
    }
    const item = resume.status === 'fulfilled' ? resume.value?.item : null
    if (item && !item.completed && item.position > 30 && (!item.duration || item.position < item.duration - 60)) resumeAt = item.position
    return
  }
  const series = await apiClient.getSeriesDetail(current.id)
  title.value = series.title
  overview.value = series.overview ?? ''
  year.value = series.year ?? null
  backdrop.value = series.backdrop_url || series.poster_url || ''
  episodes.value = [...series.seasons]
    .sort((a, b) => a.season_number - b.season_number)
    .flatMap(season => [...season.episodes]
      .filter(item => item.is_playable !== false)
      .sort((a, b) => a.episode_number - b.episode_number)
      .map(item => ({
        key: item.id,
        label: `Сезон ${season.season_number} · Серия ${item.episode_number}${item.title ? ` — ${item.title}` : ''}`,
        season: season.season_number,
        episode: item.episode_number,
        episodeId: item.id,
      })))
  episodeIndex.value = Math.max(0, episodes.value.findIndex(item => item.episodeId === current.episodeId))
}


async function loadStream() {
  const current = target.value
  if (!current) return
  const id = ++loadId
  // A new title / episode / manual retry: fresh recovery budget, no held seek, the title card's soundtrack again.
  recovery.reset(0)
  seekHold.clear()
  recoveryNote.value = ''
  engineAudio = []
  audioPreselected = false
  endLease()
  if (stage === 'film') { void closeClip(); filmOpened = false }  // a retry / another episode: the film restarts
  status.value = 'loading'
  errorText.value = ''
  streamUrl.value = ''
  filmBytes = 'pending'
  buffering.value = true
  currentTime.value = 0
  duration.value = 0
  seekDelta.value = null
  seekPending = false
  try {
    let url = ''
    if (current.src === 'torrent') {
      // The title card (loadInfo) runs beside the ticket, never before it: season / episode come from the query.
      const season = currentEpisode.value?.season ?? current.season
      const episode = currentEpisode.value?.episode ?? current.episode
      if (current.kind === 'tv' && (season == null || episode == null)) throw new ApiError(409, 'NO_EPISODES')
      const choice = current.kind === 'tv' ? { season: season!, episode: episode! } : {}
      const request = (sourceId?: string) => torrentPlaybackApi.playbackTicket(current.kind, Number(current.id), sourceId ? { ...choice, source_id: sourceId } : choice)
      const ticket = await request(current.sourceId).catch((error: unknown) => {
        // The chosen file does not suit this TV: the server names a fitting one of the same title.
        const alternative = error instanceof ApiError && error.status === 409 && error.detail?.code === 'TV_MEDIA_UNSUPPORTED' ? error.detail.alternative_source_id : undefined
        if (!alternative || alternative === current.sourceId) throw error
        return request(alternative)
      })
      if (id !== loadId) return
      url = ticket.stream_url
      activeSourceId.value = ticket.source_id || current.sourceId || null
      if (!title.value) title.value = ticket.title
    } else if (current.kind === 'movie') {
      const res = await apiClient.startPlayback(current.id)
      if (id !== loadId) { void apiClient.stopPlayback(res.session_id, { keepalive: true }).catch(() => {}); return }
      if (!res.media_url) throw new Error('NO_MEDIA_URL')
      beginLease(res.session_id, res.heartbeat_interval_seconds)
      url = res.media_url
    } else {
      const episodeId = currentEpisode.value?.episodeId ?? current.episodeId
      if (!episodeId) throw new ApiError(409, 'NO_EPISODES')
      const res = await apiClient.startSeriesPlayback(episodeId)
      if (id !== loadId) return
      if (!res.media_url) throw new Error('NO_MEDIA_URL')
      url = res.media_url
    }
    streamUrl.value = initialAudioUrl(url)
    void loadAudioMeta(id)
    status.value = 'ready'
    showControls()
    if (phase.value === 'intro') void probeFilm(url)
    else if (phase.value === 'content' && stage === 'film' && !filmOpened) void openFilm()
  } catch (error) {
    if (id !== loadId) return
    filmBytes = 'failed'
    status.value = 'error'
    errorText.value = failText(error)
    if (phase.value === 'intro') onIntroDone()
  }
}

/** webm where the TV browser plays it, otherwise the MP4 (AVPlay always takes the MP4). */
function introClipUrl(): string {
  const config = introConfig.value
  const webm = config.webm_url
  if (webm && !hasTizenAvplay() && video.value?.canPlayType?.('video/webm')) return webm
  return config.video_url
}

async function createAdapter(): Promise<PlayerAdapter | null> {
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '').toLowerCase() : ''
  const tizen = ua.includes('tizen') || Boolean((window as unknown as { tizen?: unknown }).tizen)
  // Never fall back to <video> while $WEBAPIS/webapis.js may still be loading.
  if (tizen) await loadTizenWebApis()
  if (released) return null
  if (hasTizenAvplay()) {
    tvDebugLog('info', 'engine: Tizen AVPlay for the intro, the ads and the film (no <video> in the DOM)')
    useNativeAvplay.value = true
    activeEngine.value = 'Tizen AVPlay'
    document.documentElement.classList.add('tv-native-plane')
    await nextTick() // the <object id="av-player"> exists before AVPlay opens a clip
    return released ? null : createTizenAvplayAdapter(engineCallbacks)
  }
  tvDebugLog(tizen ? 'warn' : 'info', `engine: one HTML5 <video> for the intro, the ads and the film${tizen ? ' (webapis.avplay unavailable)' : ''}`)
  useNativeAvplay.value = false
  activeEngine.value = 'HTML5'
  await nextTick() // the single <video> is in the DOM
  return released ? null : createHtml5TvAdapter(() => video.value, engineCallbacks, { onSoundBlocked: (blocked) => { soundBlocked.value = blocked } })
}

/** The Play click: control goes to the adapter at once; nothing waits for the title card. */
async function start() {
  const current = target.value
  if (!current) {
    status.value = 'error'
    errorText.value = 'Не удалось определить видео. Нажмите «Назад», чтобы вернуться в каталог.'
    return
  }
  introStartedAt = introClock.now()
  introGate = createIntroGate(introStartedAt)
  clipEnded = false
  introSkipped = false
  leavingIntro = false
  filmOpened = false
  phase.value = 'intro'
  stage = 'intro'
  showControls()
  adPlan?.cancel()
  warmAbort?.abort()
  warmAbort = typeof AbortController === 'function' ? new AbortController() : null
  adWarm = null
  adPlan = createTvAdPlan(adPlanPath(adTarget.value, adSurface.value))
  // The creative itself is read in the background as soon as the plan knows it (no <video>, no second decoder).
  const warmedPlan = adPlan
  void warmedPlan.preroll.then((ad) => {
    if (ad && !released && adPlan === warmedPlan) adWarm = warmBytes(ad.media_url, AD_WARM_BYTES, { signal: warmAbort?.signal })
  }).catch(() => { /* the plan reports its own errors */ })
  const freshIntro = loadIntroConfig().catch(() => introConfig.value)
  void loadInfo(current).catch(() => { /* the title card is optional */ })
  const streaming = loadStream()
  clearTimeout(introLimitTimer)
  introLimitTimer = setTimeout(onIntroDone, FILM_WAIT_LIMIT_MS)
  adapter = await createAdapter()
  if (!adapter || released) return
  // A cached answer starts the intro at once; otherwise the fresh one (3 s at most) decides.
  if (!introEnabledFor(introConfig.value, introTarget.value)) await freshIntro
  if (released) return
  const config = introConfig.value
  const clip = introEnabledFor(config, introTarget.value) ? introClipUrl() : ''
  if (!clip) {
    introSkipped = true
    introPoster.value = ''
    onIntroDone()
    await streaming
    return
  }
  introPoster.value = config.poster_url || config.still_url || introPoster.value
  watchIntroClip()
  const opened = await openClip(clip)
  if (!opened) onIntroClipDone()
  await streaming
}

function onPageHide() {
  tvCrumb('pagehide', { pos: recovery.position, stage })
  endTvSession('pagehide')
  void saveHistory(false, true)
  endLease()
}

// Tizen suspend / Smart Hub: a hidden app gives the hardware decoder back and reopens at the same position.
function onVisibilityChange() {
  tvCrumb(document.hidden ? 'hidden' : 'visible', { pos: recovery.position, paused: paused.value })
  // Hidden: no timeupdate is not a stall. Visible: the wake lock the browser dropped is taken again.
  recovery.setExpectPlaying(!document.hidden && !paused.value && stage === 'film')
  if (!document.hidden) refreshTvScreenAwake()
  if (document.hidden) {
    if (!adapter || phase.value !== 'content' || !useNativeAvplay.value) return
    suspendedAt = mediaCurrentTime()
    tvDebugLog('info', `hidden: closing Tizen AVPlay at ${Math.round(suspendedAt)}s`)
    void saveHistory(false, true)
    adapter.stop()
    filmOpened = false
    return
  }
  if (suspendedAt < 0 || released) return
  resumeAt = suspendedAt > 1 ? suspendedAt : 0
  suspendedAt = -1
  if (streamUrl.value && phase.value === 'content') {
    tvDebugLog('info', 'visible again: reopening the stream')
    void openFilm()
  }
}

// ── Persistent breadcrumbs + stall watchdog (054) ─────────────────────────────────────────────────────────
const WATCHDOG_MS = 5_000
const ALIVE_EVERY = 3 // × WATCHDOG_MS = a heartbeat every 15 s
let watchdogTimer: ReturnType<typeof setInterval> | undefined
let watchdogTicks = 0

function heapMb(): number | null {
  const memory = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory
  return memory?.usedJSHeapSize ? Math.round(memory.usedJSHeapSize / 1048576) : null
}

function watchdogTick() {
  if (released) return
  if (stage === 'film' && !document.hidden && recovery.check()) {
    tvCrumb('stall', { pos: recovery.position, buf: adapter?.bufferedAhead?.() ?? -1, engine: activeEngine.value })
    recoveryNote.value = 'Восстанавливаем поток…'
  }
  if (++watchdogTicks % ALIVE_EVERY === 0) {
    tvSessionAlive({
      pos: Math.round(recovery.position),
      dur: Math.round(duration.value),
      stage,
      paused: paused.value,
      buf: adapter?.bufferedAhead?.() ?? -1,
      engine: activeEngine.value,
      heap: heapMb(),
      a: audioParamOf(streamUrl.value),
    })
  }
}

onMounted(() => {
  document.documentElement.classList.add('tv-mode')
  installTvDebugConsole()
  installTvCrashHandlers()
  const unclean = startTvSession({ src: target.value?.src ?? '-', kind: target.value?.kind ?? '-', engine: useNativeAvplay.value ? 'avplay' : 'html5' })
  if (unclean) for (const line of formatUncleanSession(unclean)) tvDebugLog('warn', line)
  watchdogTimer = setInterval(watchdogTick, WATCHDOG_MS)
  registerTizenMediaKeys()
  void loadTizenWebApis()
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('pagehide', onPageHide)
  document.addEventListener('visibilitychange', onVisibilityChange)
  void start()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('pagehide', onPageHide)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  void saveHistory(false, true)
  release()
  document.documentElement.classList.remove('tv-mode')
})

defineExpose({ handle, phase, startFilm })
</script>

<template>
  <div
    class="tv-player"
    :class="{ 'controls-hidden': !controlsVisible && mode === 'playback' && ((phase === 'content' && !paused) || phase === 'intro' || phase === 'ads'), 'tv-native-plane': useNativeAvplay }"
    data-testid="tv-player"
    @mousemove="onPointerActivity"
    @touchstart.passive="onPointerActivity"
    @click="onSurfaceClick"
  >
    <div class="tv-veil" :class="{ on: veilOn }" aria-hidden="true" data-testid="tv-veil" />
    <object
      v-if="useNativeAvplay"
      id="av-player"
      type="application/avplayer"
      class="tv-video"
      style="position:fixed; left:0; top:0; width:100%; height:100%; z-index:-1;"
      data-testid="tv-avplayer"
    />
    <video
      v-else
      ref="video"
      class="tv-video"
      playsinline
      preload="metadata"
      data-testid="tv-video"
    />

    <div v-if="phase === 'intro'" class="tv-intro-layer" :class="{ 'is-clip': introClipPlaying }" data-testid="tv-intro-layer">
      <img
        v-if="introPoster && introPosterOk"
        class="tv-intro-poster"
        :src="introPoster"
        alt=""
        data-testid="tv-intro-poster"
        @error="introPosterOk = false"
      >
      <div v-if="waitingFilm" class="tv-wait-film" role="status" aria-live="polite" data-testid="tv-wait-film">
        <span class="tv-spinner-ring" aria-hidden="true" />
        <span>Загружаем фильм…</span>
      </div>
    </div>

    <div v-if="phase === 'ads' && adHud" class="tv-ad-hud" role="status" aria-live="polite" data-testid="tv-ad-hud">
      <span class="tv-ad-badge" data-testid="tv-ad-badge">Реклама</span>
      <span class="tv-ad-left" data-testid="tv-ad-remaining">{{ adHud.remaining }} с</span>
      <span v-if="adHud.canSkip" class="tv-ad-skip" data-testid="tv-ad-skip">OK — пропустить</span>
      <span v-else-if="adHud.skipIn > 0" class="tv-ad-skip-in" data-testid="tv-ad-skip-in">Пропуск через {{ adHud.skipIn }} с</span>
    </div>

    <div v-if="soundBlocked" class="tv-sound-hint" role="status" data-testid="tv-sound-hint">Звук выключен браузером телевизора · OK — включить звук</div>

    <div v-if="phase === 'content' && (status === 'loading' || (status === 'ready' && buffering && !paused))" class="tv-spinner" role="status" aria-live="polite" data-testid="tv-player-loading">
      <span class="tv-spinner-ring" aria-hidden="true" />
      <span>{{ status === 'loading' ? 'Подготовка потока…' : 'Загрузка…' }}</span>
    </div>

    <section v-if="status === 'error' && (phase === 'content' || !target)" class="tv-player-error" role="alert" data-testid="tv-player-error">
      <h2>{{ title || 'Видео недоступно' }}</h2>
      <p>{{ errorText }}</p>
      <p class="tv-hint">OK — повторить · Назад — в каталог</p>
    </section>

    <div v-if="seekDelta !== null" class="tv-seek" role="status" aria-live="polite" data-testid="tv-seek">
      <strong>{{ formatSeekDelta(seekDelta) }}</strong>
      <span>{{ formatClock(seekTarget) }}<template v-if="duration"> / {{ formatClock(duration) }}</template></span>
    </div>

    <div v-if="status === 'ready' && paused && mode === 'playback'" class="tv-paused" aria-hidden="true" data-testid="tv-paused">❚❚</div>

    <header v-show="phase === 'content'" class="tv-player-top">
      <h1 data-testid="tv-player-title">{{ title || 'KINOSOTA' }}</h1>
      <p v-if="currentEpisode && isSeries">{{ currentEpisode.label }}</p>
    </header>

    <footer v-show="phase === 'content'" class="tv-player-bottom">
      <div
        ref="timelineEl"
        class="tv-timeline"
        :class="{ 'tv-timeline--hover': hoverFraction !== null, 'tv-timeline--scrub': scrubbing }"
        role="slider"
        :aria-valuenow="Math.round(progress)"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-label="Прогресс просмотра"
        data-testid="tv-timeline"
        v-on="timelineHandlers"
      >
        <span class="tv-timeline-hit" aria-hidden="true" />
        <span class="tv-timeline-fill" :style="{ width: `${shownProgress}%` }" />
        <span v-if="(seekDelta !== null || scrubbing) && duration" class="tv-timeline-target" :style="{ left: `${targetPercent}%` }" />
        <span v-if="hoverFraction !== null && duration" class="tv-timeline-preview" :style="{ left: `${hoverFraction * 100}%` }" data-testid="tv-timeline-preview">{{ hoverClock }}</span>
      </div>
      <div class="tv-time">
        <span data-testid="tv-time-current">{{ formatClock(currentTime) }}</span>
        <span class="tv-engine-badge" data-testid="tv-player-engine">{{ activeEngine }}</span>
        <span>{{ duration ? formatClock(duration) : '--:--' }}</span>
      </div>
      <div v-if="status === 'ready' && !adBusy" class="tv-hud" data-testid="tv-hud">
        <button type="button" tabindex="-1" class="tv-hud-btn" data-testid="tv-hud-back" aria-label="Назад" @click="exit">←</button>
        <button type="button" tabindex="-1" class="tv-hud-btn" data-testid="tv-hud-rew" aria-label="Назад на 10 секунд" @click="hudSkip(-10)">−10</button>
        <button type="button" tabindex="-1" class="tv-hud-btn tv-hud-btn--main" data-testid="tv-hud-play" :aria-label="paused ? 'Смотреть' : 'Пауза'" @click="togglePlay">{{ paused ? '▶' : '❚❚' }}</button>
        <button type="button" tabindex="-1" class="tv-hud-btn" data-testid="tv-hud-fwd" aria-label="Вперёд на 30 секунд" @click="hudSkip(30)">+30</button>
        <button type="button" tabindex="-1" class="tv-hud-btn tv-hud-btn--text" data-testid="tv-hud-audio" @click="hudPanel('audio')">Озвучка</button>
        <button type="button" tabindex="-1" class="tv-hud-btn tv-hud-btn--text" data-testid="tv-hud-subs" @click="hudPanel('subtitles')">Субтитры</button>
        <button v-if="isSeries && episodes.length > 1" type="button" tabindex="-1" class="tv-hud-btn tv-hud-btn--text" data-testid="tv-hud-episodes" @click="hudPanel('episodes')">Серии</button>
      </div>
      <p class="tv-hint">OK — {{ paused ? 'смотреть' : 'пауза' }} · ←/→ — перемотка · ↓ — озвучка и субтитры · ↑ — о фильме</p>
    </footer>

    <div v-if="recoveryNote" class="tv-recovery" role="status" aria-live="polite" data-testid="tv-recovery">
      <span class="tv-spinner-ring" aria-hidden="true" />
      <span>{{ recoveryNote }}</span>
    </div>

    <section v-if="mode === 'info'" class="tv-info" data-testid="tv-info" aria-label="О фильме">
      <h2>{{ title }}</h2>
      <p class="tv-info-meta">
        <span v-if="year">{{ year }}</span>
        <span v-if="currentEpisode && isSeries">{{ currentEpisode.label }}</span>
        <span v-if="duration">{{ formatClock(duration) }}</span>
      </p>
      <p v-if="overview" class="tv-info-overview">{{ overview }}</p>
    </section>

    <div v-if="mode === 'panel'" class="tv-panel-scrim" data-testid="tv-panel-scrim" @click="closePanel" />
    <section v-if="mode === 'panel'" ref="panelRoot" class="tv-panel" data-testid="tv-panel" aria-label="Настройки воспроизведения">
      <div class="tv-panel-tabs" role="tablist">
        <button
          v-for="(tab, index) in tabs"
          :key="tab.id"
          type="button"
          role="tab"
          class="tv-panel-tab"
          :aria-selected="index === panelTab"
          :class="{ 'tv-focused': panelNav.isFocused('tabs', index), active: index === panelTab }"
          :data-tv-key="`tabs:${index}`"
          :data-testid="`tv-panel-tab-${tab.id}`"
          @click="panelTab = index"
        >
          {{ tab.label }}
        </button>
      </div>
      <div class="tv-panel-options" :class="{ episodes: activeTab === 'episodes' }">
        <button
          v-for="(option, index) in panelOptions"
          :key="`${activeTab}-${index}`"
          type="button"
          class="tv-panel-option"
          :class="{ 'tv-focused': panelNav.isFocused(`option-${index}`, 0), active: option.active }"
          :data-tv-key="`option-${index}:0`"
          :data-testid="`tv-panel-option-${index}`"
          @click="onPanelSelect({ area: 'content', rowId: `option-${index}`, index: 0 })"
        >
          {{ option.label }}
          <small v-if="option.hint" class="tv-panel-option-hint">{{ option.hint }}</small>
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.tv-player {
  position: fixed;
  inset: 0;
  z-index: 300;
  overflow: hidden;
  background: #000;
  color: #f5f5f7;
}

.tv-player.tv-native-plane,
.tv-player.tv-native-plane .tv-video {
  background: transparent;
}

/* Stage hand-over: black over the outgoing picture (and over the native video plane), faded in / out by opacity only. */
.tv-veil {
  position: absolute;
  inset: 0;
  z-index: 60;
  background: #000;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.5s ease;
}

.tv-veil.on {
  opacity: 1;
}

.tv-intro-layer {
  position: absolute;
  inset: 0;
  z-index: 40;
  background: #000;
  pointer-events: none;
}

/* The clip itself plays in the engine plane under the web layer: once it moves, the poster layer is see-through. */
.tv-intro-layer.is-clip {
  background: transparent;
}

.tv-intro-poster {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: opacity 0.4s ease;
}

.tv-intro-layer.is-clip .tv-intro-poster {
  opacity: 0;
}

.tv-wait-film {
  position: absolute;
  left: 50%;
  bottom: 12%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 26px;
  border-radius: 999px;
  background: rgba(7, 11, 14, 0.72);
  color: #fff;
  font-size: 26px;
}

.tv-ad-hud {
  position: absolute;
  top: 5%;
  right: 4%;
  z-index: 41;
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 10px 22px;
  border-radius: 14px;
  background: rgba(7, 11, 14, 0.72);
  color: #fff;
  font-size: 24px;
}

.tv-ad-badge {
  padding: 2px 12px;
  border-radius: 8px;
  background: #ffd400;
  color: #070b0e;
  font-weight: 700;
}

.tv-ad-skip {
  color: #ffd400;
  font-weight: 700;
}

.tv-sound-hint {
  position: absolute;
  left: 50%;
  bottom: 5%;
  z-index: 42;
  transform: translateX(-50%);
  padding: 10px 24px;
  border-radius: 999px;
  background: rgba(7, 11, 14, 0.8);
  color: #ffd400;
  font-size: 22px;
}

.tv-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}

.tv-player-top,
.tv-player-bottom {
  position: absolute;
  left: 0;
  right: 0;
  padding: 4vh 5vw;
  transition: opacity 0.45s ease, transform 0.45s ease;
}

.tv-player-top {
  top: 0;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0.75), transparent);
}

.tv-player-top h1 {
  margin: 0;
  font-size: clamp(28px, 2.2vw, 52px);
  font-weight: 800;
}

.tv-player-top p {
  margin: 1vh 0 0;
  color: #cbd5e1;
  font-size: clamp(18px, 1.3vw, 30px);
}

.tv-player-bottom {
  bottom: 0;
  background: linear-gradient(0deg, rgba(0, 0, 0, 0.85), transparent);
}

.controls-hidden .tv-player-top {
  opacity: 0;
  transform: translateY(-20px);
}

.controls-hidden .tv-player-bottom {
  opacity: 0;
  transform: translateY(20px);
}

.controls-hidden {
  cursor: none;
}

.tv-timeline {
  position: relative;
  height: 10px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
  overflow: visible;
}

.tv-timeline-fill {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: inherit;
  background: #f4d45e;
}

.tv-timeline-hit {
  /* A finger / Magic Remote target much taller than the 10px bar. */
  position: absolute;
  inset: -18px 0;
}

.tv-timeline--hover,
.tv-timeline--scrub {
  height: 14px;
  cursor: pointer;
}

.tv-timeline-preview {
  position: absolute;
  bottom: 26px;
  padding: 4px 10px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.82);
  color: #fff;
  font-size: clamp(16px, 1.1vw, 26px);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  transform: translateX(-50%);
  pointer-events: none;
}

.tv-hud {
  display: flex;
  gap: 1vw;
  align-items: center;
  margin-top: 1.2vh;
}

.tv-hud-btn {
  min-width: 3.4vw;
  min-height: 3.4vw;
  padding: 0 1vw;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  color: #fff;
  font: inherit;
  font-size: clamp(16px, 1.1vw, 26px);
  cursor: pointer;
}

.tv-hud-btn:hover,
.tv-hud-btn:focus-visible {
  background: #f4d45e;
  color: #111;
  outline: none;
}

.tv-hud-btn--main {
  min-width: 4.4vw;
  min-height: 4.4vw;
}

.tv-panel-option-hint {
  display: block;
  margin-top: 0.3vh;
  font-size: 0.7em;
  opacity: 0.7;
}

.tv-recovery {
  position: absolute;
  top: 12vh;
  left: 50%;
  z-index: 6;
  display: flex;
  gap: 1vw;
  align-items: center;
  padding: 1.2vh 2vw;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.78);
  color: #fff;
  font-size: clamp(18px, 1.3vw, 30px);
  transform: translateX(-50%);
}

.tv-timeline-target {
  position: absolute;
  top: 50%;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #fff;
  transform: translate(-50%, -50%);
  box-shadow: 0 0 0 4px rgba(244, 212, 94, 0.6);
}

.tv-time {
  display: flex;
  justify-content: space-between;
  margin-top: 1.4vh;
  font-size: clamp(18px, 1.3vw, 30px);
  font-variant-numeric: tabular-nums;
}

.tv-hint {
  margin: 1.4vh 0 0;
  color: #9ca3af;
  font-size: clamp(16px, 1vw, 24px);
}

.tv-engine-badge {
  padding: 2px 10px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.1);
  color: #f4d45e;
  font-size: clamp(13px, 0.9vw, 20px);
  font-weight: 700;
}

.tv-seek {
  position: absolute;
  top: 50%;
  left: 50%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1vh;
  padding: 3vh 4vw;
  border-radius: 24px;
  background: rgba(0, 0, 0, 0.7);
  transform: translate(-50%, -50%);
  font-variant-numeric: tabular-nums;
}

.tv-seek strong {
  font-size: clamp(56px, 5vw, 120px);
  font-weight: 900;
  color: #f4d45e;
}

.tv-seek span {
  font-size: clamp(22px, 1.6vw, 38px);
}

.tv-paused {
  position: absolute;
  top: 50%;
  left: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  width: clamp(120px, 9vw, 200px);
  height: clamp(120px, 9vw, 200px);
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.55);
  transform: translate(-50%, -50%);
  font-size: clamp(44px, 3.4vw, 80px);
  letter-spacing: -0.1em;
}

.tv-spinner {
  position: absolute;
  top: 50%;
  left: 50%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2vh;
  transform: translate(-50%, -50%);
  font-size: clamp(20px, 1.4vw, 32px);
}

.tv-spinner-ring {
  width: 80px;
  height: 80px;
  border: 6px solid rgba(255, 255, 255, 0.2);
  border-top-color: #f4d45e;
  border-radius: 50%;
  animation: tv-spin 0.9s linear infinite;
}

@keyframes tv-spin {
  to { transform: rotate(360deg); }
}

.tv-player-error {
  position: absolute;
  top: 50%;
  left: 50%;
  width: min(1100px, 86vw);
  padding: 5vh 4vw;
  border-radius: 28px;
  background: rgba(16, 18, 24, 0.92);
  transform: translate(-50%, -50%);
  text-align: center;
}

.tv-player-error h2 {
  margin: 0 0 2vh;
  font-size: clamp(28px, 2vw, 48px);
}

.tv-player-error p {
  margin: 0;
  font-size: clamp(20px, 1.4vw, 34px);
  color: #e5e7eb;
}

.tv-info {
  position: absolute;
  top: 16vh;
  left: 5vw;
  width: min(1100px, 60vw);
  padding: 4vh 3vw;
  border-radius: 24px;
  background: rgba(10, 12, 16, 0.88);
  box-shadow: 0 30px 80px rgba(0, 0, 0, 0.6);
}

.tv-info h2 {
  margin: 0 0 1.5vh;
  font-size: clamp(30px, 2.4vw, 56px);
}

.tv-info-meta {
  display: flex;
  gap: 1.5vw;
  margin: 0 0 2vh;
  color: #f4d45e;
  font-size: clamp(18px, 1.3vw, 30px);
  font-weight: 700;
}

.tv-info-overview {
  margin: 0;
  color: #d1d5db;
  font-size: clamp(18px, 1.3vw, 30px);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 6;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* TZ 057: audio / subtitles / episodes open as a centred translucent card over the picture (it used to be a
   bottom sheet). The blur is progressive: engines without backdrop-filter keep the solid translucent plate. No
   inset / min() / flex gap here: Tizen 3-4 Chromium (47-56) does not know them. */
.tv-panel-scrim {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background: rgba(0, 0, 0, 0.32);
}

.tv-panel {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 46vw;
  max-width: 980px;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  padding: 3.2vh 2.4vw 3vh;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 24px;
  background: rgba(12, 14, 20, 0.84);
  box-shadow: 0 30px 90px rgba(0, 0, 0, 0.65);
  transform: translate(-50%, -50%);
}

@supports ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px))) {
  .tv-panel {
    background: rgba(12, 14, 20, 0.6);
    -webkit-backdrop-filter: blur(22px) saturate(1.2);
    backdrop-filter: blur(22px) saturate(1.2);
  }
}

.tv-panel-tabs,
.tv-panel-options {
  display: flex;
  gap: 1.4vw;
}

.tv-panel-options {
  flex-direction: column;
  min-height: 0;
  margin-top: 2.4vh;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-width: none;
}

.tv-panel-options::-webkit-scrollbar {
  display: none;
}

.tv-panel-tab,
.tv-panel-option {
  flex: 0 0 auto;
  padding: 1.6vh 2vw;
  border: 4px solid transparent;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.08);
  color: #d1d5db;
  font: inherit;
  font-size: clamp(18px, 1.3vw, 30px);
  font-weight: 700;
  white-space: nowrap;
  cursor: pointer;
  transition: transform 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}

.tv-panel-tab.active,
.tv-panel-option.active {
  color: #f4d45e;
}

/* TZ 057: one voice-over / subtitle / episode per line of the central popup */
.tv-panel-option {
  text-align: left;
  white-space: normal;
}

.tv-panel-tab.tv-focused,
.tv-panel-option.tv-focused,
.tv-panel-tab:hover,
.tv-panel-option:hover {
  border-color: #f4d45e;
  background: rgba(244, 212, 94, 0.14);
  color: #fff;
  transform: scale(1.05);
  outline: none;
}
</style>

<style>
html.tv-native-plane,
html.tv-native-plane body,
html.tv-native-plane #app,
html.tv-native-plane .app-wrapper,
html.tv-native-plane .app-main {
  background: transparent !important;
  background-color: transparent !important;
}
</style>
