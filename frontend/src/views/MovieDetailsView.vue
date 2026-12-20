<script setup lang="ts">
import { t } from '@/i18n'
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick } from 'vue'
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router'
import { listingHistoryBack, returnToListing } from '@/router/catalogNavigation'
// 0.5.7.13 phones: a scrub on the stage never navigates away from the film (see lib/stageNavGuard.ts).
import { createStageNavGuard } from '@/lib/stageNavGuard'
import { apiClient, ApiError } from '@/api/client'
import {getResume} from '@/api/watchHistory'
import type { AudioTrack, MovieDetail } from '@/types/movie'
import type { Comment, MovieReaction } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import AudioTracksList from '@/components/AudioTracksList.vue'
import VideoPlayer from '@/components/VideoPlayer.vue'
import PlaybackCompatibility from '@/components/PlaybackCompatibility.vue'
import DesktopPlayerModal from '@/components/DesktopPlayerModal.vue'
import { torrentPlaybackApi } from '@/api/torrents'
import { useDesktopHandoff } from '@/composables/useDesktopHandoff'
import { isMobileBrowser, type CompatibilityIssue } from '@/lib/browserCodecs'
import { isSmartTvClient } from '@/lib/tvClient'
import { telegramPhoneVerdict, type FatalReason } from '@/lib/mobileStageFlow'
import { loadIntroConfig } from '@/lib/cinemaIntro'
import PlaybackUnavailable from '@/components/PlaybackUnavailable.vue'
import PlaybackSubscription from '@/components/PlaybackSubscription.vue'
import ReactionsBlock from '@/components/ReactionsBlock.vue'
import CommentsBlock from '@/components/CommentsBlock.vue'
import { Play } from 'lucide-vue-next'

const route = useRoute()
const router = useRouter()
const backTarget = computed(() => {
  void route.fullPath
  return listingHistoryBack(window.history.state?.back) || '/movies'
})
const { user: currentUser, isAuthenticated, token, fetchCurrentUser } = useAuthStore()

const movieId = computed(() => route.params.id as string)

const movie = ref<MovieDetail | null>(null)
const audioTracks = ref<AudioTrack[] | null>(null)
const streamUrl = ref<string | null>(null)
const trafficId = ref('')
const historySessionId=ref(''),resumePosition=ref(0)
let resumeLoaded=false, disposed=false
const selectedSourceId = ref<string | undefined>(undefined)
const selectedPart = computed(() => movie.value?.parts?.find(p => p.source_id === selectedSourceId.value))
const shouldPlay = ref(false)
const playbackStarting = ref(false)
/**
 * Phones (TZ §2.2): the Play tap primes the intro and unlocks the media elements synchronously, so the
 * player key must not follow the resumed source (a remount after `await getResume()` lost the user
 * gesture and the intro started silent or not at all), and the player is shown right away instead of
 * playing the intro inside a display:none container. Desktop keeps the previous key and timing.
 */
const mobile = isMobileBrowser()
/**
 * Phones only (`isMobileBrowser() && !isSmartTvClient()`, TZ «unified mobile player» Блок А п.1 / Г п.1): the
 * player is the edge-to-edge 16:9 top stage of TorrentCatalogView (backdrop || poster, 68 px ▶, bottom vignette);
 * VideoPlayer and its prestart live in that ONE stage (no splash unmount + v-show swap), the honest notice too.
 */
const mobileStage = mobile && !isSmartTvClient()
const VERDICT_ISSUES: Record<FatalReason, CompatibilityIssue> = { container: 'container', 'video-codec': 'codec', 'bit-depth': 'pixel', unavailable: 'unavailable' }
/** Phones: a tap on the stage while a notice / check owns it does nothing (the ▶ is not drawn then). */
function stageTap() {
  if (subscriptionRequired.value || unavailableWarning.value || diagnosing.value) return
  void handlePlay()
}
const playerEpoch = ref(0)
const playerKey = computed(() => mobile ? `${movieId.value}:${playerEpoch.value}` : (selectedSourceId.value || movieId.value))
const introStarting = ref(false)
/**
 * Phones (TZ §2 п.3): the saved position is read with the page, in parallel with the film card, so the
 * first Play tap does not wait an extra round trip. A read only (GET, nothing recorded). The answer is
 * applied by handlePlay; a failed prefetch is retried there. Desktop keeps reading it on Play.
 */
type ResumeAnswer = Awaited<ReturnType<typeof getResume>>
let resumePrefetch: { movieId: string; answer: Promise<{ ok: true; value: ResumeAnswer } | { ok: false; error: unknown }> } | null = null
function prefetchResume() {
  if (!mobile || !isAuthenticated.value || resumeLoaded) return
  const id = movieId.value
  resumePrefetch = { movieId: id, answer: getResume(id).then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error })) }
}
async function readResume(): Promise<ResumeAnswer> {
  const pending = resumePrefetch && resumePrefetch.movieId === movieId.value ? resumePrefetch.answer : null
  resumePrefetch = null
  if (pending) {
    const settled = await pending
    if (settled.ok) return settled.value
  }
  return getResume(movieId.value)
}
const subscriptionRequired = ref(false)

const loading = ref(true)
const error = ref<string | null>(null)
const isNotFound = ref(false)
const descriptionExpanded = ref(false)
const compatibilityWarning = ref(false)
const unavailableWarning = ref(false)
const diagnosing = ref(false)
const playError = ref<string | null>(null)   // inline error under the player
/** Why the browser cannot play this film (server probe reason or the media error). */
const compatIssue = ref<CompatibilityIssue>(null)
/** The browser plays without picture / sound: the notice is drawn over the paused video. */
const codecIssue = ref<'video' | 'audio' | null>(null)
const videoPlayer = ref<InstanceType<typeof VideoPlayer> | null>(null)
// «Продолжить в KINOSOTA Player»: the installed app opens by itself and plays this film.
const handoff = useDesktopHandoff(() => torrentPlaybackApi.catalogLaunch(movieId.value), () => {
  // The film now plays in the app: free the browser session it no longer uses.
  if (codecIssue.value || shouldPlay.value) {
    releasePlaybackSession()
    shouldPlay.value = false
    streamUrl.value = null
  }
  codecIssue.value = null
})
const PROBE_ISSUES: Record<string, CompatibilityIssue> = {
  unsupported_container: 'container', unsupported_codec: 'codec', unsupported_pixel_format: 'pixel',
}
watch(() => compatibilityWarning.value || !!codecIssue.value, (shown) => { if (shown) void handoff.checkAccess() })
function onCodecIssue(kind: 'video' | 'audio') {
  if (!shouldPlay.value || !streamUrl.value || compatibilityWarning.value) return
  videoPlayer.value?.pause()
  codecIssue.value = kind
}
function continueInBrowser() {
  handoff.closeInstall()
  if (!codecIssue.value) return
  codecIssue.value = null
  videoPlayer.value?.resume()
}
function openInPlayer() {
  void handoff.launch()
}
/** ✕ on the incompatibility notice: close it and stay on the page. */
function dismissCompatibility() {
  codecIssue.value = null
  compatibilityWarning.value = false
}
const commentError = ref<string | null>(null) // inline error in comments section


const formattedFileSize = computed(() => {
  if (!movie.value?.file_size) return null
  const bytes = movie.value.file_size
  if (bytes >= 1073741824) {
    return `${(bytes / 1073741824).toFixed(2)} GB`
  }
  if (bytes >= 1048576) {
    return `${(bytes / 1048576).toFixed(1)} MB`
  }
  return `${(bytes / 1024).toFixed(0)} KB`
})

const formattedRuntime = computed(() => {
  if (!movie.value?.runtime) return null
  const hrs = Math.floor(movie.value.runtime / 60)
  const mins = movie.value.runtime % 60
  if (hrs > 0) {
    return `${hrs}h ${mins}m`
  }
  return `${mins} min`
})

async function fetchData() {
  loading.value = true
  error.value = null
  isNotFound.value = false

  try {
    prefetchResume()
    const movieData = await apiClient.getMovie(movieId.value)
    movie.value = movieData
    selectedSourceId.value = movieData.parts?.[0]?.source_id

    // Fetch audio tracks
    try {
      audioTracks.value = await apiClient.getAudioTracks(movieId.value)
    } catch (e) {
      console.warn("Could not load audio tracks", e)
    }

    // NOTE: playback is deliberately NOT pre-started here.
    // POST /playback/start opens a session that holds Media Node capacity, so
    // starting it on page load created a live session for every visitor who
    // never pressed Play - sessions nobody could ever stop. The session is now
    // opened only in handlePlay(), when the user actually starts watching.

  } catch (err: any) {
    if (err instanceof ApiError && err.status === 404) {
      isNotFound.value = true
    } else {
      error.value = err?.message || 'Failed to load movie details'
    }
  } finally {
    loading.value = false
  }
}

async function handlePlay() {
  if (playbackStarting.value) return
  if (!isAuthenticated.value) {
    router.push('/login')
    return
  }
  playError.value = null
  subscriptionRequired.value = false
  compatibilityWarning.value = false
  unavailableWarning.value = false
  compatIssue.value = null
  codecIssue.value = null
  handoff.reset()
  // Phones (Блок Г п.1 / п.2.4): the catalogue already says this film cannot play here — the notice shows in the
  // stage at once: no intro, no unlock, no playback session, no /ads/prepare.
  if (mobileStage && movie.value) {
    const verdict = telegramPhoneVerdict({ status: movie.value.status, mime: movie.value.mime_type })
    if (verdict.fatal) {
      compatIssue.value = (verdict.reason && VERDICT_ISSUES[verdict.reason]) || 'codec'
      compatibilityWarning.value = true
      return
    }
  }
  // Revalidate the admin intro targets in parallel with the stream request (no extra wait).
  void loadIntroConfig()
  // The intro starts right here, inside the click (its sound needs the user gesture), not after the requests below.
  // (Desktop: a saved source remounts the player, see playerKey, so then it is primed right after the
  // resume answer. Phones: the key ignores the resumed source, so the intro is always primed here.)
  if (!streamUrl.value && (resumeLoaded || mobile)) {
    if (mobile) { videoPlayer.value?.unlockMedia?.(); introStarting.value = true }
    videoPlayer.value?.primeIntro?.()
  }
  if (streamUrl.value) {
    shouldPlay.value = true
    return
  }
  playbackStarting.value = true
  // Resolve the saved source before mounting ads/player (multipart must not mount twice).
  if (!streamUrl.value) {
    try {
      if(!resumeLoaded){
        const saved=await readResume()
        resumeLoaded=true
        if(saved?.item?.available&&!saved.item.completed){selectedSourceId.value=saved.item.source_id||undefined;resumePosition.value=saved.item.position}
        await nextTick()
        if(!disposed)videoPlayer.value?.primeIntro?.()
      }
      if(disposed)return
      const res = selectedSourceId.value
        ? await apiClient.startPlayback(movieId.value, selectedSourceId.value)
        : await apiClient.startPlayback(movieId.value)
      if(disposed){void apiClient.stopPlayback(res.session_id,{keepalive:true}).catch(()=>{});return}
      trafficId.value = res.traffic_id || ''
      historySessionId.value=res.session_id
      // Use media_url directly (points to Media Worker)
      if (!res.media_url) {
        throw new Error('No media_url returned from backend')
      }
      streamUrl.value = res.media_url
      beginSessionLease(res.session_id, res.heartbeat_interval_seconds)
      // Keep the splash mounted until a usable URL is ready: no empty player gap.
      shouldPlay.value = true
    } catch (err: any) {
      if (err?.status === 403 && err?.detail?.code === 'entitlement_required' && err?.detail?.entitlement === 'content:premium') {
        subscriptionRequired.value = true
      } else if (err?.detail?.code === 'MEDIA_UNAVAILABLE' || err?.status === 404 || err?.status === 410) {
        unavailableWarning.value = true
      } else if (err?.detail?.code === 'BROWSER_MEDIA_UNSUPPORTED') {
        compatIssue.value = PROBE_ISSUES[String(err?.detail?.reason || '')] || 'codec'
        await diagnoseFailure(4)
      }
      // 401 is handled globally by auth:expired → no duplicate message
      if (err?.status !== 401 && !subscriptionRequired.value && !unavailableWarning.value && err?.detail?.code !== 'BROWSER_MEDIA_UNSUPPORTED') {
        playError.value = err?.message || 'Failed to start playback'
      }
      shouldPlay.value = false
      videoPlayer.value?.cancelPrimedIntro?.()
    } finally {
      playbackStarting.value = false
      introStarting.value = false
    }
  }
}

async function diagnoseFailure(code: number) {
  diagnosing.value = true
  compatibilityWarning.value = false
  unavailableWarning.value = false
  playError.value = null
  try {
    const result = await apiClient.diagnosePlayback(movieId.value)
    if (result.state === 'unavailable') unavailableWarning.value = true
    else if (result.state === 'available' && (code === 3 || code === 4)) compatibilityWarning.value = true
    else playError.value = 'Не удалось загрузить видео. Попробуйте позднее или проверьте соединение.'
  } catch (err: any) {
    if (err?.status !== 401) playError.value = 'Не удалось проверить доступность фильма. Попробуйте позднее.'
  } finally { diagnosing.value = false }
}

async function handleMediaError(code: number) {
  // Do not infer deletion or codecs from an idle player, an ad, or a generic network error.
  if (!shouldPlay.value || !streamUrl.value || diagnosing.value) return
  releasePlaybackSession()
  shouldPlay.value = false
  streamUrl.value = null
  codecIssue.value = null
  compatIssue.value = 'codec'
  await diagnoseFailure(code)
}

// ── Playback session lease ────────────────────────────────────────────
// A live session occupies Media Node capacity and blocks node removal, so the
// player must renew it while watching and release it the moment watching ends.
// Every exit path is covered: finished video, leaving the page, closing the
// tab. If all of them fail (crash, network loss) the backend lease simply
// lapses - the backend never depends on this goodbye message.

const playbackSessionId = ref<string | null>(null)
let heartbeatTimer: ReturnType<typeof setInterval> | null = null

function beginSessionLease(sessionId: string, intervalSeconds?: number) {
  endSessionLease()
  playbackSessionId.value = sessionId
  const periodMs = Math.max((intervalSeconds ?? 30), 5) * 1000
  heartbeatTimer = setInterval(() => {
    const id = playbackSessionId.value
    if (!id) return
    apiClient.heartbeatPlayback(id)
      .then(res => {
        if (res.ok || playbackSessionId.value !== id) return
        endSessionLease()
        // The backend dropped the session: the player reopens the film from the same second with a
        // fresh one (refreshStream) instead of letting the Media Node cut it later.
        videoPlayer.value?.leaseLost?.()
      })
      .catch(() => { /* transient failure: the lease window absorbs it */ })
  }, periodMs)
}

function endSessionLease() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

/** Release the session. Idempotent on the backend, so duplicates are safe. */
function releasePlaybackSession(opts: { keepalive?: boolean } = {}) {
  const id = playbackSessionId.value
  endSessionLease()
  if (!id) return
  playbackSessionId.value = null
  apiClient.stopPlayback(id, opts).catch(() => { /* lease expiry is the fallback */ })
}

async function selectPart(sourceId: string) {
  if (playbackStarting.value) return
  const id = playbackSessionId.value
  endSessionLease()
  playbackSessionId.value = null
  // Stop allocation before requesting the next part, even on a one-slot node.
  if (id) await apiClient.stopPlayback(id).catch(() => {})
  resumeLoaded=true;resumePosition.value=0
  selectedSourceId.value = sourceId
  playerEpoch.value++
  shouldPlay.value = false
  streamUrl.value = null
  await handlePlay()
}

/**
 * Stream recovery (0.4.9): a fresh session of the same film and part for the player, which reopens it
 * at the second the viewer was at. The old session ends FIRST (awaited) so its slot is free when the
 * backend counts concurrent streams. The page's `streamUrl` stays as it is: the player swaps the
 * source on its element only, so the intro and the pre-roll never run again.
 */
async function refreshStream(): Promise<string> {
  const previous = playbackSessionId.value
  endSessionLease()
  playbackSessionId.value = null
  if (previous) await apiClient.stopPlayback(previous).catch(() => {})
  const res = selectedSourceId.value
    ? await apiClient.startPlayback(movieId.value, selectedSourceId.value)
    : await apiClient.startPlayback(movieId.value)
  if (disposed || !shouldPlay.value) {
    void apiClient.stopPlayback(res.session_id, { keepalive: true }).catch(() => {})
    throw new Error('PLAYBACK_CLOSED')
  }
  if (!res.media_url) throw new Error('No media_url returned from backend')
  trafficId.value = res.traffic_id || trafficId.value
  historySessionId.value = res.session_id
  beginSessionLease(res.session_id, res.heartbeat_interval_seconds)
  return res.media_url
}

function handlePlaybackEnded() {
  releasePlaybackSession()
  shouldPlay.value = false
  streamUrl.value = null
  // An explicit next-part button avoids promising seamless concatenation.
}

// Tab closed, navigated away or backgrounded by a mobile OS. `pagehide` fires
// in cases where `beforeunload` does not (notably iOS Safari / bfcache).
function handlePageHide() {
  releasePlaybackSession({ keepalive: true })
}

onMounted(() => {
  window.addEventListener('pagehide', handlePageHide)
})

onBeforeUnmount(() => {
  disposed=true
  window.removeEventListener('pagehide', handlePageHide)
  releasePlaybackSession({ keepalive: true })
})

const stageEl = ref<HTMLElement | null>(null)
const navGuard = createStageNavGuard(() => mobileStage && shouldPlay.value && !!streamUrl.value)
watch(stageEl, (el) => navGuard.attach(el))
onBeforeUnmount(() => navGuard.detach())

onBeforeRouteLeave(() => {
  // 0.5.7.13: a back fired by the scrub gesture is cancelled once (the film and its session stay).
  if (navGuard.shouldBlock()) return false
  releasePlaybackSession()
})

// Reactions and comments logic is now handled by components
onMounted(() => {
  if (!currentUser.value && token.value) {
    fetchCurrentUser()
  }
  void fetchData().then(()=>{if(route.query.watch==='1'&&movie.value)void handlePlay()})
})
</script>

<template>
  <div class="movie-details-page" :class="{ 'is-mobile': mobileStage }">
    <nav class="details-nav">
      <a :href="backTarget" class="back-link" @click="returnToListing(router, $event)">
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m15 18-6-6 6-6"/>
        </svg> {{ t("Back to Catalog") }} </a>
    </nav>

    <!-- Loading Skeleton (matches exact YouTube layout to avoid UI flash) -->
    <div v-if="loading" class="yt-layout skeleton-layout">
      <div class="player-container player-skeleton" :class="{ 'is-mobile-stage': mobileStage }"></div>
      <div class="main-content">
        <div class="title-skeleton"></div>
        <div class="reactions-skeleton"></div>
        <div class="desc-skeleton"></div>
      </div>
    </div>

    <!-- 404 Not Found State -->
    <div v-else-if="isNotFound" class="details-state not-found-state">
      <div class="state-icon text-amber">
        <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <path d="m15 9-6 6"/>
          <path d="m9 9 6 6"/>
        </svg>
      </div>
      <h2>{{ t("Movie Not Found") }}</h2>
      <p>{{ t("The requested movie does not exist or has been removed.") }}</p>
      <router-link to="/" class="nav-btn">{{ t("Return to Catalog") }}</router-link>
    </div>

    <!-- Error State -->
    <div v-else-if="error" class="details-state error-state">
      <div class="state-icon text-red">
        <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <line x1="12" y1="8" x2="12" y2="12"/>
          <line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
      </div>
      <h2>{{ t("Error Loading Details") }}</h2>
      <p>{{ error }}</p>
      <button class="nav-btn" @click="fetchData">{{ t("Retry") }}</button>
    </div>

    <!-- Details View (YouTube-style) -->
    <div v-else-if="movie" class="yt-layout" :class="{ 'is-mobile': mobileStage }">
      <section v-if="movie.parts?.length" class="movie-parts" aria-label="Части фильма">
        <p>Фильм разделён на {{ movie.parts.length }} части. Выберите часть для просмотра.</p>
        <div class="movie-part-buttons">
          <button v-for="part in movie.parts" :key="part.source_id" type="button"
            :aria-pressed="selectedSourceId === part.source_id" :disabled="playbackStarting"
            @click="selectPart(part.source_id)">Часть {{ part.number }} из {{ part.total }}</button>
        </div>
        <p v-if="selectedPart" role="status">Выбрана часть {{ selectedPart.number }} из {{ selectedPart.total }}</p>
      </section>
      <!-- Player Area -->
      <!-- Phones: ONE edge-to-edge 16:9 stage — the player, its prestart (backdrop + ▶) and the honest notice. -->
      <div v-if="mobileStage" ref="stageEl" class="mobile-stage tg-stage" :class="{ 'has-notice': compatibilityWarning }" data-testid="mobile-stage">
        <VideoPlayer ref="videoPlayer" :key="playerKey" :history-session-id="historySessionId" :initial-position="resumePosition" :traffic-id="trafficId" :target-id="isAuthenticated?movie?.id:undefined" target-type="movie" :requested="shouldPlay" :src="streamUrl||''" :poster="movie.backdrop || movie.poster || undefined" :title="movie.title" :refresh-stream="refreshStream" @ended="handlePlaybackEnded" @media-error="handleMediaError" @codec-issue="onCodecIssue">
          <template #overlay>
            <PlaybackCompatibility v-if="codecIssue" overlay can-browse :issue="codecIssue" :busy="handoff.busy" :status="handoff.status" :error="handoff.error" :pro="handoff.pro" @desktop="openInPlayer" @browser="continueInBrowser" @close="dismissCompatibility" />
          </template>
        </VideoPlayer>
        <div v-if="!shouldPlay && !introStarting && !compatibilityWarning" class="player-container stage-prestart" :aria-busy="playbackStarting" data-testid="mobile-prestart" @click="stageTap">
          <img v-if="movie.backdrop || movie.poster" :src="movie.backdrop || movie.poster || undefined" alt="" class="stage-backdrop" data-testid="stage-backdrop" />
          <button v-if="!subscriptionRequired && !unavailableWarning && !diagnosing" type="button" class="stage-play" data-testid="stage-play" :disabled="playbackStarting" :aria-label="playbackStarting ? 'Подготовка…' : 'Смотреть'" @click.stop="stageTap"><span class="stage-play__icon" aria-hidden="true"></span></button>
          <p v-if="diagnosing" class="stage-status" role="status">Проверяем доступность фильма…</p>
        </div>
        <PlaybackCompatibility v-if="compatibilityWarning" overlay :issue="compatIssue || 'codec'" :busy="handoff.busy" :status="handoff.status" :error="handoff.error" :pro="handoff.pro" @desktop="openInPlayer" @close="dismissCompatibility" />
      </div>
      <div v-else-if="!shouldPlay && !introStarting && !subscriptionRequired && !compatibilityWarning && !unavailableWarning && !diagnosing" class="player-container" :aria-busy="playbackStarting" @click="handlePlay">
        <div class="player-splash" :style="{ backgroundImage: `url(${movie.backdrop || movie.poster})` }">
          <div class="player-overlay">
            <div class="play-circle">
              <Play :size="48" fill="currentColor" class="play-icon" />
            </div>
          </div>
        </div>
      </div>
      <PlaybackSubscription v-if="subscriptionRequired" :poster="movie.backdrop || movie.poster || undefined" />
      <!-- Phones: the ad's PRO offer (AdPlaybackContainer teleports it here, under the stage, never over the ad). -->
      <div v-if="mobileStage" class="ad-pro-slot" data-ad-pro-slot></div>
      <VideoPlayer v-if="!mobileStage" ref="videoPlayer" :key="playerKey" :history-session-id="historySessionId" :initial-position="resumePosition" :traffic-id="trafficId" :target-id="isAuthenticated?movie?.id:undefined" target-type="movie" v-show="shouldPlay || introStarting" :requested="shouldPlay" :src="streamUrl||''" :poster="movie.backdrop || movie.poster || undefined" :title="movie.title" :refresh-stream="refreshStream" @ended="handlePlaybackEnded" @media-error="handleMediaError" @codec-issue="onCodecIssue">
        <template #overlay>
          <PlaybackCompatibility v-if="codecIssue" overlay can-browse :issue="codecIssue" :busy="handoff.busy" :status="handoff.status" :error="handoff.error" :pro="handoff.pro" @desktop="openInPlayer" @browser="continueInBrowser" @close="dismissCompatibility" />
        </template>
      </VideoPlayer>
      <p v-if="diagnosing && !mobileStage" role="status">Проверяем доступность фильма…</p>
      <PlaybackUnavailable v-if="unavailableWarning" />
      <PlaybackCompatibility v-else-if="compatibilityWarning && !mobileStage" :poster="movie.backdrop || movie.poster || undefined" :issue="compatIssue || 'codec'" :busy="handoff.busy" :status="handoff.status" :error="handoff.error" :pro="handoff.pro" @desktop="openInPlayer" @close="dismissCompatibility" />
      <p v-else-if="handoff.status && !codecIssue && !(mobileStage && compatibilityWarning)" class="handoff-status" role="status">{{ handoff.status }}</p>
      <DesktopPlayerModal :show="handoff.installPrompt || handoff.playerSilent" :variant="handoff.playerSilent ? 'silent' : 'missing'" :can-browse="!!codecIssue" @close="handoff.closeInstall()" @browser="continueInBrowser" @retry="handoff.retry()" />
      <!-- Inline player error (non-auth failures only) -->
      <div v-if="playError && !compatibilityWarning && !unavailableWarning" class="inline-error" role="alert">
        <span>{{ playError }}</span>
        <button class="inline-error-close" @click="playError = null" :aria-label="t('Dismiss')">&times;</button>
      </div>

      <!-- Main Content Area -->
      <div class="main-content">
        <!-- Title & Reactions -->
        <div class="header-content">
          <h1 class="movie-title">{{ movie.title }}</h1>
          <ReactionsBlock :target-id="movieId" target-type="movie" />
        </div>

        <!-- Collapsible Description -->
        <div class="description-box" :class="{ expanded: descriptionExpanded }" @click="descriptionExpanded = !descriptionExpanded">
          <div class="desc-stats">
            <span class="stat-badge">{{ movie.rating?.toFixed(1) || 'N/A' }} ⭐</span>
            <span class="stat-text" v-if="movie.year">{{ movie.year }}</span>
            <span class="stat-text" v-if="formattedRuntime">{{ formattedRuntime }}</span>
            <span class="stat-text" v-if="formattedFileSize">{{ formattedFileSize }}</span>
            <span class="stat-text quality" v-if="movie.quality">{{ movie.quality }}</span>
          </div>
          
          <div class="desc-genres" v-if="movie.genres?.length">
            <span v-for="g in movie.genres" :key="g.id" class="desc-genre">#{{ g.slug }}</span>
          </div>

          <div class="desc-text">
            {{ movie.overview || 'No description provided.' }}
          </div>
          
          <AudioTracksList v-if="descriptionExpanded && audioTracks?.length" :tracks="audioTracks" class="audio-tracks-mt" />

          <button class="expand-btn" @click.stop="descriptionExpanded = !descriptionExpanded">
            {{ descriptionExpanded ? 'Show less' : 'Show more' }}
          </button>
        </div>

        <!-- Comments Section -->
        <div class="content-row comments-row" v-if="movie">
          <div class="main-column">
            <CommentsBlock :target-id="movieId" target-type="movie" />
          </div>
        </div>

      </div>
    </div>
  </div>
</template>

<style scoped>
.movie-details-page {
  width: 100%;
  max-width: var(--page-frame-max);
  margin: 0 auto;
  padding: var(--page-frame-top) var(--page-frame-gutter) 64px;
  box-sizing: border-box;
}

.details-nav {
  width: 100%;
  display: flex;
  justify-content: flex-start;
  margin-bottom: 16px;
}

.back-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--ui-secondary);
  text-decoration: none;
  font-size: 0.95rem;
  font-weight: 500;
  transition: color 0.15s ease;
}

.back-link:hover {
  color: var(--ui-text);
}

/* Common states */
.details-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 80px 16px;
  text-align: center;
  background: var(--ui-raised);
  border-radius: var(--ui-radius-panel);
  border: 1px solid var(--ui-border);
  color: var(--ui-secondary);
}

/* Skeleton layout for seamless zero-flicker loading */
.skeleton-layout {
  opacity: 0.85;
}

.player-skeleton {
  background: var(--ui-surface);
  background-size: 200% 100%;
  animation: shimmer 1.6s infinite;
  cursor: default;
}

.title-skeleton {
  height: 32px;
  width: 60%;
  max-width: 450px;
  border-radius: var(--ui-radius);
  background: var(--ui-surface);
  background-size: 200% 100%;
  animation: shimmer 1.6s infinite;
  margin-bottom: 16px;
}

.reactions-skeleton {
  height: 36px;
  width: 240px;
  border-radius: var(--ui-radius-panel);
  background: var(--ui-raised);
  margin-bottom: 20px;
}

.desc-skeleton {
  height: 100px;
  width: 100%;
  border-radius: var(--ui-radius);
  background: var(--ui-surface);
  background-size: 200% 100%;
  animation: shimmer 1.6s infinite;
}

@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

.nav-btn {
  display: inline-block;
  padding: 8px 20px;
  background: var(--ui-primary);
  color: var(--ui-on-primary);
  border: none;
  border-radius: var(--ui-radius);
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  margin-top: 16px;
}

/* YouTube Layout */
.yt-layout {
  display: flex;
  flex-direction: column;
  gap: 20px;
  max-width: 1000px;
  margin: 0 auto;
}

/* Player */
.player-container {
  width: 100%;
  aspect-ratio: 16 / 9;
  background: var(--ui-bg);
  border-radius: var(--ui-radius);
  overflow: hidden;
  cursor: pointer;
  position: relative;
  box-shadow: none;
}

.player-splash {
  width: 100%;
  height: 100%;
  background-size: cover;
  background-position: center;
  transition: transform 0.3s ease;
}

.player-overlay {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.3);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.3s ease;
}

.player-container:hover .player-overlay {
  background: rgba(0, 0, 0, 0.1);
}

.player-container:hover .player-splash {
  transform: scale(1.02);
}

.play-circle {
  width: 80px;
  height: 80px;
  background: var(--ui-raised);
  backdrop-filter: none;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  transition: transform 0.2s ease, background 0.2s ease;
}

.player-container:hover .play-circle {
  background: var(--ui-raised);
  transform: scale(1.1);
}

.play-icon {
  margin-left: 6px;
}

/* Main Content */
.header-content {
  margin-bottom: 12px;
}

.movie-title {
  font-size: 1.8rem;
  font-weight: 700;
  color: var(--ui-text);
  margin: 0 0 12px 0;
}

.actions-row {
  display: flex;
  margin-bottom: 20px;
}

.reactions-bar {
  display: flex;
  background: transparent;
  border-radius: var(--ui-radius-panel);
  padding: 4px;
  gap: 4px;
}

.reaction-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  background: transparent;
  border: none;
  padding: 8px 14px;
  border-radius: var(--ui-radius-panel);
  cursor: pointer;
  transition: background 0.2s ease;
  color: var(--ui-secondary);
  font-weight: 500;
  font-size: 0.95rem;
}

.reaction-btn:hover {
  background: var(--ui-raised);
}

.reaction-btn.active {
  background: var(--ui-raised);
  color: var(--ui-link);
}

.reaction-emoji {
  font-size: 1.1rem;
}

/* Description Box */
.description-box {
  background: var(--ui-raised);
  border-radius: var(--ui-radius);
  padding: 16px;
  cursor: pointer;
  transition: background 0.2s ease;
  margin-bottom: 24px;
}

.description-box:hover {
  background: var(--ui-raised);
}

.desc-stats {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
  font-weight: 600;
  font-size: 0.95rem;
  color: var(--ui-text);
}

.stat-badge {
  color: var(--ui-warning);
}

.stat-text {
  color: var(--ui-text);
}

.stat-text.quality {
  background: var(--ui-raised);
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 0.8rem;
}

.desc-genres {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}

.desc-genre {
  color: var(--ui-link);
  font-size: 0.9rem;
}

.desc-text {
  color: var(--ui-secondary);
  line-height: 1.5;
  font-size: 0.95rem;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.description-box.expanded .desc-text {
  -webkit-line-clamp: unset;
}

.expand-btn {
  background: transparent;
  border: none;
  color: var(--ui-secondary);
  font-weight: 600;
  padding: 0;
  margin-top: 8px;
  cursor: pointer;
  font-size: 0.9rem;
}

.expand-btn:hover {
  color: var(--ui-text);
}

.audio-tracks-mt {
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--ui-border);
}

/* Comments */
.comments-section {
  margin-top: 24px;
}

.comments-title {
  font-size: 1.2rem;
  font-weight: 700;
  color: var(--ui-text);
  margin-bottom: 20px;
}

.login-prompt {
  background: var(--ui-raised);
  padding: 16px;
  border-radius: var(--ui-radius);
  text-align: center;
  color: var(--ui-secondary);
  margin-bottom: 24px;
}

.login-link {
  color: var(--ui-link);
  text-decoration: none;
  font-weight: 600;
}

.comment-input-area {
  display: flex;
  gap: 16px;
  margin-bottom: 32px;
}

.comment-avatar {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: var(--ui-primary);
  color: var(--ui-on-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 600;
  font-size: 1.1rem;
  flex-shrink: 0;
}

.comment-avatar.me {
  background: var(--ui-danger-bg);
}

.comment-form {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.comment-input {
  width: 100%;
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--ui-control);
  color: var(--ui-text);
  font-size: 0.95rem;
  padding: 8px 0;
  outline: none;
  transition: border-color 0.2s ease;
}

.comment-input:focus {
  border-bottom-color: var(--ui-border);
}

.comment-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}

.post-btn {
  background: var(--ui-primary);
  color: var(--ui-on-primary);
  border: none;
  padding: 8px 16px;
  border-radius: var(--ui-radius-panel);
  font-weight: 600;
  cursor: pointer;
}

.post-btn:hover {
  background: var(--ui-primary);
  color: var(--ui-on-primary);
}

/* Comments List */
.comments-list {
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.comment-item {
  display: flex;
  gap: 16px;
}

.comment-body {
  flex: 1;
}

.comment-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.comment-author {
  font-weight: 600;
  color: var(--ui-text);
  font-size: 0.9rem;
}

.comment-date {
  color: var(--ui-secondary);
  font-size: 0.8rem;
}

.comment-text {
  color: var(--ui-text);
  font-size: 0.95rem;
  line-height: 1.5;
  white-space: pre-wrap;
}

.comment-admin {
  opacity: 0;
  transition: opacity 0.2s ease;
}

.comment-item:hover .comment-admin {
  opacity: 1;
}

.delete-btn {
  background: transparent;
  border: none;
  color: var(--ui-danger);
  cursor: pointer;
  padding: 8px;
  border-radius: 50%;
}

.delete-btn:hover {
  background: rgba(239, 68, 68, 0.1);
}

.no-comments {
  text-align: center;
  padding: 40px;
  color: var(--ui-muted);
  font-style: italic;
}

.edit-mode {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.edit-input {
  width: 100%;
  background: var(--ui-raised);
  border: 1px solid var(--ui-control);
  border-radius: 4px;
  padding: 8px;
  color: var(--ui-text);
  font-size: 0.95rem;
}

.edit-actions {
  display: flex;
  gap: 8px;
}

.edit-save-btn, .edit-cancel-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: transparent;
  border: none;
  font-size: 0.8rem;
  cursor: pointer;
  padding: 4px 8px;
  border-radius: 4px;
}

.edit-save-btn {
  color: var(--ui-success);
}
.edit-save-btn:hover {
  background: rgba(52, 211, 153, 0.1);
}

.edit-cancel-btn {
  color: var(--ui-danger);
}
.edit-cancel-btn:hover {
  background: rgba(248, 113, 113, 0.1);
}

.edit-btn {
  background: transparent;
  border: none;
  color: var(--ui-secondary);
  cursor: pointer;
  padding: 8px;
  border-radius: 50%;
}
.edit-btn:hover {
  background: var(--ui-raised);
  color: var(--ui-text);
}

/* Inline error banner (replaces raw alert dialogs) */
.inline-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.3);
  color: var(--ui-danger);
  padding: 10px 14px;
  border-radius: var(--ui-radius);
  font-size: 0.9rem;
  margin-top: 10px;
  animation: fadeIn 0.2s ease;
}

.inline-error-close {
  background: transparent;
  border: none;
  color: var(--ui-danger);
  font-size: 1.1rem;
  cursor: pointer;
  line-height: 1;
  padding: 0 2px;
  flex-shrink: 0;
}

.inline-error-close:hover {
  color: var(--ui-text);
}

@keyframes fadeIn {
  from { opacity: 0; transform: translateY(-4px); }
  to   { opacity: 1; transform: translateY(0); }
}
.movie-parts { padding: 16px; background: #181818; border-radius: 8px; }
.movie-parts p { margin: 0 0 12px; text-wrap: pretty; }
.movie-part-buttons { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.movie-part-buttons button { padding: 8px 12px; border: 1px solid #666; border-radius: 8px; background: #272727; color: white; font-size: 16px; line-height: 24px; font-weight: 600; cursor: pointer; }
.movie-part-buttons button[aria-pressed="true"] { background: #313131; border-color: white; }
.movie-part-buttons button:focus-visible { outline: 2px solid white; outline-offset: 2px; }
.movie-part-buttons button:disabled { opacity: .5; cursor: wait; }

.handoff-status{margin:12px 0 0;color:#9ce8d7;font-size:15px}
/* Phones (TZ «unified mobile player» Блок А): the top 16:9 stage edge to edge, exactly as TorrentCatalogView .mobile-stage. */
.movie-details-page.is-mobile{overflow-x:hidden;overflow-x:clip}
.movie-details-page.is-mobile .main-content,.movie-details-page.is-mobile .yt-layout{min-width:0;max-width:100%;box-sizing:border-box}
.yt-layout.is-mobile .tg-stage{order:-1}
.yt-layout.is-mobile .ad-pro-slot{order:-1;margin-top:-14px}
.ad-pro-slot:empty{display:none}
.tg-stage{position:relative;z-index:21;width:auto;margin:0 calc(-1 * var(--page-frame-gutter, 16px));aspect-ratio:16/9;background:#000;overflow:hidden;box-sizing:border-box;touch-action:manipulation}
.tg-stage :deep(.video-player-container){position:absolute;inset:0;width:100%;height:100%;max-width:none;aspect-ratio:auto;border-radius:0;background:#000}
.player-container.stage-prestart{position:absolute;inset:0;z-index:32;width:auto;aspect-ratio:auto;border-radius:0;display:grid;place-items:center;background:#000;cursor:pointer;-webkit-tap-highlight-color:transparent}
.stage-backdrop{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.stage-prestart:after{content:'';position:absolute;inset:0;background:linear-gradient(to bottom,rgba(0,0,0,0) 45%,rgba(0,0,0,.55) 100%);pointer-events:none}
.stage-play{position:relative;z-index:1;width:68px;height:68px;min-height:0;padding:0;border-radius:50%;border:2px solid rgba(255,255,255,.9);background:rgba(0,0,0,.5);color:#fff;display:grid;place-items:center;cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.45)}
.stage-play:disabled{opacity:.6;cursor:wait}
.stage-play:focus-visible{outline:2px solid #fff;outline-offset:3px}
.stage-play__icon{display:block;width:0;height:0;margin-left:5px;border-style:solid;border-width:12px 0 12px 20px;border-color:transparent transparent transparent #fff}
.stage-status{position:absolute;left:12px;right:12px;bottom:10px;z-index:1;margin:0;font-size:13px;line-height:1.35;color:#fff;text-align:center;text-shadow:0 1px 3px rgba(0,0,0,.9);overflow-wrap:anywhere}
.tg-stage.has-notice{aspect-ratio:auto;min-height:56.25vw}
.tg-stage.has-notice > :deep(.compatibility.is-overlay){position:relative;inset:auto;min-height:56.25vw;z-index:40}
.player-skeleton.is-mobile-stage{width:auto;margin:0 calc(-1 * var(--page-frame-gutter, 16px));border-radius:0}
.movie-details-page.is-mobile .movie-part-buttons{display:flex;flex-wrap:wrap;gap:8px;max-width:100%}
.movie-details-page.is-mobile .movie-part-buttons button{max-width:100%;white-space:normal}
.movie-details-page.is-mobile .desc-stats,.movie-details-page.is-mobile .desc-genres{flex-wrap:wrap;max-width:100%}
.movie-details-page.is-mobile .movie-title{overflow-wrap:anywhere}
</style>
