<script setup lang="ts">
import { t, tr } from '@/i18n'
import { adRequest } from '@/api/client'
import {createHistoryWriter} from '@/api/watchHistory'
import AdPlaybackContainer from './AdPlaybackContainer.vue'
import CinemaIntro from './CinemaIntro.vue'
import { missingPicture, soundWatcher } from '@/lib/browserCodecs'
import { DISSOLVE_MS, FILM_PROBE_TIMEOUT_MS, FILM_WAIT_LIMIT_MS, MIN_INTRO_MS, createIntroGate, introClock, introConfig, introEnabledFor, introRemaining, loadIntroConfig, pausedFilmReady, prefersReducedMotion, probeFilmBytes, type IntroGate } from '@/lib/cinemaIntro'
import { computed, ref, onMounted, onBeforeUnmount, watch } from 'vue'

const props = withDefaults(defineProps<{
  src: string;
  historySessionId?: string;
  initialPosition?: number;
  requested?: boolean;
  trafficId?: string;
  targetId?: string;
  targetType?: 'movie' | 'episode';
  poster?: string;
  title?: string;
}>(), { requested: true })

// 'codec-issue': the browser silently plays without picture ('video') or sound ('audio').
const emit = defineEmits(['close', 'ended', 'media-error', 'codec-issue'])

const videoRef = ref<HTMLVideoElement | null>(null)
const adsRef=ref<InstanceType<typeof AdPlaybackContainer>|null>(null)
/**
 * Prestart intro for Telegram streams in the browser (admin target «browser_telegram»).
 * Strict order: Intro → Pre-roll → film. While the intro plays the film and the pre-roll wait;
 * the intro then dissolves away and the ad container takes over. The intro is not an ad.
 * The intro always plays at least MIN_INTRO_MS (5 s). Then it gives way as soon as the pre-roll is
 * prepared, or (no ad) as soon as the film can play; at the latest at the end of the clip. After the
 * pre-roll the film starts at once: the intro never comes back.
 * Zero-Gap: with a pre-roll the intro gives way at exactly 5 s to the warmed-up ad, which starts WITH
 * sound; the intro dissolves only once the ad picture really moves (`playing`). Without a pre-roll the
 * intro plays on (never frozen) for as long as the film needs, then dissolves into it.
 */
const introPlaying = ref(false), introShown = ref(false), introKey = ref(0)
let introTimer: ReturnType<typeof setTimeout> | undefined, introFade: ReturnType<typeof setTimeout> | undefined
let introMin: ReturnType<typeof setTimeout> | undefined, introPoll: ReturnType<typeof setInterval> | undefined
let introStartedAt = 0
/** The intro handed over to a pre-roll: it stays opaque until the ad really plays (or this grace runs out). */
const awaitingAd = ref(false)
const AD_REVEAL_GRACE_MS = 4000
/** Explicit unavailability only: a film not ready this long after the start gives way to the player's error. */
const INTRO_SAFETY_MS = FILM_WAIT_LIMIT_MS
let introGate: IntroGate | null = null
let clipEnded = false
const filmSuspended = ref(false)
/** The intro clip ended but the film's bytes are not ready yet: a visible «loading» status over the held frame. */
const waitingFilm = ref(false)
/** Direct Range probe of the film's Media Node (never via this site): the bytes really arrive, whatever a paused <video> does. */
let filmBytesReady = false, filmProbeFailed = false
let probeAbort: AbortController | null = null
/** The intro started inside the Play click (before the stream URL is known): keeps the user gesture for its sound. */
let primed = false
let primeTimer: ReturnType<typeof setTimeout> | undefined
const PRIME_LIMIT_MS = 20_000
let startGuard: ReturnType<typeof setTimeout> | undefined
let adReveal: ReturnType<typeof setTimeout> | undefined
const introLeaving = computed(() => !introPlaying.value && !(awaitingAd.value && !adsRef.value?.playing && !adsRef.value?.blocked))
function clearIntroTimers() { clearTimeout(startGuard); clearTimeout(introTimer); clearTimeout(introFade); clearTimeout(introMin); clearInterval(introPoll); clearTimeout(adReveal); introMin = undefined; introPoll = undefined; introFade = undefined }
/** Bumped on every new source: a late config answer for an older source never starts its intro. */
let introDecision = 0
/**
 * The admin «browser_telegram» checkbox decides with the FRESH config, never with a stale tab copy:
 * the old code decided from the cached value and only <CinemaIntro> (mounted only when the intro is
 * already on) ever reloaded it, so a tab that once saw `false` never showed the intro again.
 * While the answer is on its way (one revalidation, at most its 3 s timeout) the film and the
 * pre-roll are held exactly as during the intro, so neither starts under an intro that follows.
 */
function resetProbe() { probeAbort?.abort(); probeAbort = null; filmBytesReady = false; filmProbeFailed = false }
/** Bytes or frames of the film are there: paused-element readiness OR the Media Node answered the Range probe. */
function filmReadyNow(film: HTMLVideoElement | null | undefined) { return filmBytesReady || pausedFilmReady(film, filmSuspended.value) }
async function probeFilm(src: string, decision: number) {
  probeAbort?.abort()
  const control = probeAbort = typeof AbortController === 'function' ? new AbortController() : null
  filmBytesReady = false; filmProbeFailed = false
  if (typeof fetch !== 'function') return
  const attempts = Math.ceil(FILM_WAIT_LIMIT_MS / FILM_PROBE_TIMEOUT_MS)
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await probeFilmBytes(src, { signal: control?.signal })
    if (decision !== introDecision || control?.signal.aborted) return
    if (result === 'ready') { filmBytesReady = true; if (introPlaying.value) introHandoff(); return }
    if (result === 'failed') { filmProbeFailed = true; return }
    // 'timeout': nothing arrived yet, the Media Node is slow, not dead: ask again.
  }
}
function startIntroFor(src: string) {
  const decision = ++introDecision
  // The browser's «suspend» of the previous source/episode says nothing about this one.
  filmSuspended.value = false
  if (primed && introShown.value && src) {
    // The intro already runs (started inside the Play click): only the film's own readiness is new.
    primed = false; clearTimeout(primeTimer)
    introPlaying.value = true
    resetProbe()
    void probeFilm(src, decision)
    void loadIntroConfig().then(() => {
      if (decision === introDecision && introShown.value && !introEnabledFor(introConfig.value, 'browser_telegram')) finishIntro(true)
    }, () => {})
    return
  }
  primed = false; clearTimeout(primeTimer)
  clearIntroTimers(); resetProbe()
  awaitingAd.value = false; introShown.value = false; waitingFilm.value = false
  if (!src) { introPlaying.value = false; return }
  introPlaying.value = true
  videoRef.value?.pause()
  // The admin checkbox is always decided with the FRESH answer (never a stored copy); the intro of a Play click
  // keeps its user gesture through primeIntro() instead.
  void loadIntroConfig().then(() => decideIntro(src, decision), () => decideIntro(src, decision))
}
function beginIntro() {
  introShown.value = true
  introKey.value++
  introStartedAt = introClock.now()
  introGate = createIntroGate(introStartedAt)
  clipEnded = prefersReducedMotion()
  waitingFilm.value = false
  videoRef.value?.pause()
  // Explicit unavailability only: a film that is still not ready this long gives way to the player's error.
  clearTimeout(introTimer); introTimer = setTimeout(introSafety, INTRO_SAFETY_MS)
  // After its 5 s the intro hands over to whatever is ready first (see introHandoff).
  clearTimeout(introMin); clearInterval(introPoll)
  introMin = setTimeout(() => { introMin = undefined; introPoll = setInterval(introHandoff, 250); introHandoff() }, MIN_INTRO_MS)
}
function decideIntro(src: string, decision: number) {
  if (decision !== introDecision || props.src !== src || props.requested !== true || !introPlaying.value) return
  if (!introEnabledFor(introConfig.value, 'browser_telegram')) {
    introPlaying.value = false
    // No ads for this video: the film starts itself; otherwise the released ad container starts it.
    if (!props.targetId) resilientPlay(videoRef.value)
    return
  }
  beginIntro()
  void probeFilm(src, decision)
}
/**
 * Called by the details view synchronously inside the Play click, BEFORE the resume / stream requests: the intro
 * (and its sound) then starts within the user gesture, not seconds later when the gesture has expired.
 */
function primeIntro() {
  if (props.requested === true || introShown.value || !introEnabledFor(introConfig.value, 'browser_telegram')) return
  primed = true
  introPlaying.value = true
  beginIntro()
  // The fresh admin answer overrules the stored copy this early start was based on.
  void loadIntroConfig().then(() => { if (primed && !introEnabledFor(introConfig.value, "browser_telegram")) cancelPrimedIntro() }, () => {})
  clearTimeout(primeTimer)
  primeTimer = setTimeout(cancelPrimedIntro, PRIME_LIMIT_MS)
}
/** The stream could not be started: the primed intro goes away (its sound stops with it). */
function cancelPrimedIntro() {
  if (!primed) return
  primed = false; clearTimeout(primeTimer)
  stopIntro()
}
function introSafety() {
  if (!introPlaying.value) return
  if (!filmReadyNow(videoRef.value)) { emit('media-error', videoRef.value?.error?.code || 0); finishIntro(true); return }
  finishIntro()
}
/** Past the 5 s minimum: a prepared pre-roll takes over at once; without an ad, the film once it can play. */
function introHandoff() {
  if (!introPlaying.value) { clearInterval(introPoll); introPoll = undefined; return }
  const film = videoRef.value
  // A broken film source gives way to the player's error message, never to a black screen.
  if (film?.error) return finishIntro(true)
  const ready = filmReadyNow(film)
  // The intro minimum counts only when the film's bytes are ready; otherwise the clip plays to its end.
  if (!introGate?.open(ready, clipEnded)) {
    waitingFilm.value = clipEnded && introRemaining(introStartedAt) <= 0
    // The source is really unreachable (the probe failed and the element has not got a single byte): no waiting.
    if (waitingFilm.value && filmProbeFailed && !ready && (film?.readyState ?? 0) === 0) { emit('media-error', 0); finishIntro(true) }
    return
  }
  waitingFilm.value = false
  const preroll = adsRef.value?.preroll
  if (preroll === 'ready') return finishIntro()
  const noAd = !props.targetId || preroll === 'none'
  if (noAd) finishIntro()
}
function finishIntro(force: boolean | Event = false) {
  if (!introPlaying.value) return
  // Never before the 5 s minimum, whatever ends the intro (its clip, a refused autoplay, the safety net);
  // only a broken film source (`force`) leaves at once so the player's error message is not delayed.
  const wait = force === true ? 0 : introRemaining(introStartedAt)
  if (wait > 0) { clearTimeout(introTimer); introTimer = setTimeout(finishIntro, wait); return }
  clearTimeout(introTimer)
  clearTimeout(introMin); clearInterval(introPoll); introMin = undefined; introPoll = undefined
  waitingFilm.value = false
  // A warmed-up pre-roll takes over: the intro stays on until the ad picture moves, then dissolves over it.
  awaitingAd.value = !!props.targetId && adsRef.value?.preroll === 'ready'
  if (awaitingAd.value) adReveal = setTimeout(() => { awaitingAd.value = false }, AD_REVEAL_GRACE_MS)
  introPlaying.value = false
  // No ads for this video: the film starts itself; otherwise the ad container starts the pre-roll, then the film.
  if (!props.targetId && props.requested !== false) resilientPlay(videoRef.value)
  guardFilmStart()
}
/** play() of the film: an audible start refused by a strict autoplay policy falls back to muted, never to a dead pause. */
function resilientPlay(v: HTMLVideoElement | null | undefined) {
  if (!v) return
  let played: Promise<void> | undefined
  try { played = v.play() as Promise<void> | undefined } catch { return }
  played?.catch?.((error: { name?: string }) => {
    if (error?.name !== 'NotAllowedError') return
    v.muted = true; isMuted.value = true
    try { (v.play() as Promise<void> | undefined)?.catch?.(() => {}) } catch { /* ignore */ }
  })
}
/** Whoever starts the film (host, ad container) may be refused: a film still paused 1.5 s after the hand-over is started (muted if need be). */
function guardFilmStart() {
  clearTimeout(startGuard)
  startGuard = setTimeout(() => {
    const v = videoRef.value
    if (!v || props.requested !== true || !props.src || introPlaying.value || adsRef.value?.busy || !v.paused || v.ended) return
    resilientPlay(v)
  }, 1500)
}
function onFilmError() {
  emit('media-error', videoRef.value?.error?.code || 0)
  if (introPlaying.value && introShown.value) finishIntro(true)
}
function introStarted(result: string) { if (result === 'blocked') finishIntro() }
/** The clip reached its final picture: hand over only to something ready (the intro rests on its last frame meanwhile). */
function introClipDone() { clipEnded = true; if (introRemaining(introStartedAt) <= 0) introHandoff() }
watch(introLeaving, (leaving) => {
  if (!leaving || !introShown.value) return
  clearTimeout(adReveal); clearTimeout(introFade)
  introFade = setTimeout(() => { introShown.value = false; awaitingAd.value = false }, DISSOLVE_MS)
})
/**
 * Idle player (no source, or the viewer has not pressed Play yet): nothing may sound. A hidden
 * (`v-show`) player is still in the DOM and browsers play the audio of hidden media, so the intro
 * must never be armed by a prefetched source alone — only by an explicit `requested`.
 */
function stopIntro() {
  clearIntroTimers(); resetProbe(); waitingFilm.value = false; primed = false; clearTimeout(primeTimer)
  ++introDecision
  introPlaying.value = false
  introShown.value = false
  awaitingAd.value = false
}
watch([() => props.src, () => props.requested], ([src, requested]) => {
  if (!src || requested !== true) { stopIntro(); videoRef.value?.pause(); return }
  startIntroFor(src)
}, { immediate: true })
onBeforeUnmount(() => { clearIntroTimers(); resetProbe(); clearTimeout(primeTimer) })
const isPlaying = ref(false)
const currentTime = ref(0)
const duration = ref(0)
const volume = ref(1)
const isMuted = ref(false)
const isFullscreen = ref(false)
const buffered = ref(0)
const isBuffering = ref(true)
const isDragging = ref(false)
const dragPosition = ref(0) // 0 to 1

// Controls auto-hide logic
const isControlsVisible = ref(true)
let hideControlsTimeout: ReturnType<typeof setTimeout> | null = null

function showControls() {
  isControlsVisible.value = true
  if (hideControlsTimeout) {
    clearTimeout(hideControlsTimeout)
    hideControlsTimeout = null
  }
  if (isPlaying.value) {
    hideControlsTimeout = setTimeout(() => {
      isControlsVisible.value = false
    }, 2500)
  }
}

function handleMouseLeave() {
  if (isPlaying.value) {
    isControlsVisible.value = false
  }
}

watch(isPlaying, (playing) => {
  if (!playing) {
    isControlsVisible.value = true
    if (hideControlsTimeout) clearTimeout(hideControlsTimeout)
  } else {
    showControls()
  }
})

function formatTime(seconds: number) {
  if (!isFinite(seconds) || seconds < 0) return '0:00'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
  }
  return `${m}:${s.toString().padStart(2, '0')}`
}

function togglePlay() {
  if(props.requested===false)return
  if (adsRef.value?.busy) return
  if (!videoRef.value) return
  if (videoRef.value.paused) {
    videoRef.value.play().catch(() => {})
  } else {
    videoRef.value.pause()
  }
}

function skip(amount: number) {
  if (adsRef.value?.busy) return
  if (!videoRef.value) return
  videoRef.value.currentTime = Math.max(0, Math.min(videoRef.value.duration || Infinity, videoRef.value.currentTime + amount))
  showControls()
}

function handleTimeUpdate() {
  if (!videoRef.value || isDragging.value) return
  adsRef.value?.tick()
  currentTime.value = videoRef.value.currentTime
  if (!silentReported && !adsRef.value?.busy && sound.check(videoRef.value)) { silentReported = true; emit('codec-issue', 'audio') }
  
  if (videoRef.value.buffered.length > 0) {
    const bufferedEnd = videoRef.value.buffered.end(videoRef.value.buffered.length - 1)
    buffered.value = (bufferedEnd / (videoRef.value.duration || 1)) * 100
  }
}

let resumeApplied=false, mainPlayed=false, historyEnded=false, lastHistorySave=0
let historyWriter=createHistoryWriter()
const historySaveError=ref(false)
async function saveHistory(keepalive=false){
 const v=videoRef.value,id=props.historySessionId
 if(!id||!v||!mainPlayed||!Number.isFinite(v.duration)||v.duration<=0)return
 lastHistorySave=Date.now()
 try{await historyWriter(id,v.currentTime,v.duration,historyEnded,keepalive);historySaveError.value=false}catch{historySaveError.value=true}
}
watch(()=>props.historySessionId,()=>{historyWriter=createHistoryWriter();mainPlayed=false;historyEnded=false;lastHistorySave=0;historySaveError.value=false})
watch(()=>props.src,()=>{resumeApplied=false;silentReported=false;sound.reset()})
/** One silent-codec report per source; the owner decides whether to pause. */
let silentReported=false
const sound=soundWatcher(4)
function pause(){videoRef.value?.pause()}
/** Continue in the browser after the incompatibility notice (no second report). */
function resume(){silentReported=true;sound.finish();const played=videoRef.value?.play() as Promise<void>|undefined;played?.catch?.(()=>{})}
defineExpose({pause,resume,primeIntro,cancelPrimedIntro})
function handleSeeked(){if(videoRef.value&&!videoRef.value.ended)historyEnded=false;void saveHistory()}
function handleLoadedMetadata() {
  if (!videoRef.value) return
  duration.value = videoRef.value.duration
  if (!silentReported && props.src && missingPicture(videoRef.value)) { silentReported = true; emit('codec-issue', 'video') }
  if(!resumeApplied&&Number.isFinite(duration.value)&&duration.value>0){
   resumeApplied=true
   const position=props.initialPosition||0
   if(Number.isFinite(position)&&position>0){videoRef.value.currentTime=Math.min(position,Math.max(0,duration.value-0.1));currentTime.value=videoRef.value.currentTime}
  }
}

function handleWaiting() {
  isBuffering.value = true
}

function handlePlaying() {
  if(adsRef.value?.busy){videoRef.value?.pause();return}
  isBuffering.value = false
  isPlaying.value = true
  mainPlayed=true;historyEnded=false;void saveHistory()
}

function handleCanPlay() {
  isBuffering.value = false
}

function handlePause() {
  void saveHistory()
  isPlaying.value = false
}

async function handleEnded() {
  historyEnded=true;void saveHistory(true)
  await adsRef.value?.end()
  isPlaying.value = false
  // Playback finished on its own: the owner can release the playback session.
  emit('ended')
}

// Scrubbing
function getFraction(e: MouseEvent | TouchEvent): number {
  const wrap = document.querySelector('.progress-wrap') as HTMLElement | null
  if (!wrap) return 0
  const rect = wrap.getBoundingClientRect()
  const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX
  const pos = (clientX - rect.left) / rect.width
  return Math.max(0, Math.min(1, pos))
}

function onProgressMouseDown(e: MouseEvent | TouchEvent) {
  if (adsRef.value?.busy) return
  if (!videoRef.value || !duration.value) return
  isDragging.value = true
  dragPosition.value = getFraction(e)
  currentTime.value = dragPosition.value * duration.value
  showControls()
}

function onDocumentMouseMove(e: MouseEvent | TouchEvent) {
  if (adsRef.value?.busy) return
  if (!isDragging.value || !duration.value) return
  dragPosition.value = getFraction(e)
  currentTime.value = dragPosition.value * duration.value
  showControls()
}

function onDocumentMouseUp(e: MouseEvent | TouchEvent) {
  if (adsRef.value?.busy) return
  if (!isDragging.value || !videoRef.value || !duration.value) return
  isDragging.value = false
  const frac = getFraction(e)
  videoRef.value.currentTime = frac * duration.value
  currentTime.value = frac * duration.value
}

function toggleMute() {
  if (!videoRef.value) return
  isMuted.value = !isMuted.value
  videoRef.value.muted = isMuted.value
}

function handleVolumeChange(event: Event) {
  if (!videoRef.value) return
  const val = parseFloat((event.target as HTMLInputElement).value)
  volume.value = val
  videoRef.value.volume = val
  if (val > 0) {
    isMuted.value = false
    videoRef.value.muted = false
  }
}

function toggleFullscreen() {
  const container = document.querySelector('.video-player-container') as HTMLElement | null
  if (!document.fullscreenElement) {
    container?.requestFullscreen().catch(err => {
      console.error(`Error attempting to enable fullscreen: ${err.message}`)
    })
  } else {
    document.exitFullscreen().catch(() => {})
  }
}

function handleKeydown(e: KeyboardEvent) {
  if(props.requested===false)return
  if (['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) return
  if (e.code === 'Space') {
    e.preventDefault()
    togglePlay()
    showControls()
  } else if (e.code === 'ArrowLeft') {
    e.preventDefault()
    skip(-10)
  } else if (e.code === 'ArrowRight') {
    e.preventDefault()
    skip(10)
  } else if (e.code === 'KeyF') {
    e.preventDefault()
    toggleFullscreen()
  } else if (e.code === 'KeyM') {
    e.preventDefault()
    toggleMute()
  }
}

// Best-effort measured main-video watch time; ads, buffering and seeks do not count.
let trafficTimer: ReturnType<typeof setInterval> | undefined
let trafficLast=performance.now(), trafficTotal=0, trafficTick=0, trafficSending=false
function sampleTraffic() {
  const now=performance.now(), dt=Math.min(2,Math.max(0,(now-trafficLast)/1000));trafficLast=now
  const v=videoRef.value
  if(props.trafficId && props.requested!==false && v && !v.paused && !v.ended && !v.seeking && v.readyState>=3 && !adsRef.value?.busy)trafficTotal+=dt
}
async function sendTraffic(keepalive=false) {
  const id=props.trafficId,v=videoRef.value
  if(!id || !v || !trafficTotal || (trafficSending && !keepalive))return
  trafficSending=true
  try {await adRequest('/ads/traffic/'+id,{method:'POST',keepalive,body:JSON.stringify({watched_total:trafficTotal,position:v.currentTime||0,duration:Number.isFinite(v.duration)&&v.duration>0?v.duration:null})})}catch{/* Analytics must never interrupt playback. */}finally{trafficSending=false}
}
watch(()=>props.trafficId,()=>{trafficTotal=0;trafficTick=0;trafficLast=performance.now()})
function onTrafficPageHide(){sampleTraffic();void sendTraffic(true);void saveHistory(true)}
function onHistoryVisibility(){if(document.visibilityState==='hidden')void saveHistory(true)}

onMounted(() => {
  // Fresh admin intro targets before «Смотреть»: the player mounts with the details page, long before the stream URL.
  void loadIntroConfig()
  trafficTimer=setInterval(()=>{if((isPlaying.value||historySaveError.value)&&!adsRef.value?.busy&&Date.now()-lastHistorySave>=5000)void saveHistory();sampleTraffic();if(++trafficTick%15===0)void sendTraffic()},1000)
  window.addEventListener('pagehide',onTrafficPageHide)
  document.addEventListener('visibilitychange',onHistoryVisibility)
  document.addEventListener('fullscreenchange', () => {
    isFullscreen.value = !!document.fullscreenElement
  })
  document.addEventListener('mousemove', onDocumentMouseMove)
  document.addEventListener('touchmove', onDocumentMouseMove)
  document.addEventListener('mouseup', onDocumentMouseUp)
  document.addEventListener('touchend', onDocumentMouseUp)
  document.addEventListener('keydown', handleKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange',onHistoryVisibility)
  onTrafficPageHide();clearInterval(trafficTimer);window.removeEventListener('pagehide',onTrafficPageHide)
  document.removeEventListener('mousemove', onDocumentMouseMove)
  document.removeEventListener('touchmove', onDocumentMouseMove)
  document.removeEventListener('mouseup', onDocumentMouseUp)
  document.removeEventListener('touchend', onDocumentMouseUp)
  document.removeEventListener('keydown', handleKeydown)
})
</script>

<template>
  <div 
    class="video-player-container" 
    :class="{ 'fullscreen': isFullscreen, 'hide-cursor': !isControlsVisible && isPlaying }"
    @mousemove="showControls"
    @mouseleave="handleMouseLeave"
    @click="showControls"
  >
    <p v-if="historySaveError" class="history-save-notice" role="status">{{tr('Не удалось сохранить позицию. Повторим автоматически.','Could not save your position. Retrying automatically.')}}</p>
    <div class="video-wrap">
      <video 
        ref="videoRef"
        :src="src||undefined"
        :poster="poster"
        preload="auto"
        playsinline
        @timeupdate="handleTimeUpdate"
        @loadedmetadata="handleLoadedMetadata"
        @error="onFilmError"
        @waiting="handleWaiting"
        @playing="handlePlaying"
        @canplay="handleCanPlay"
        @suspend="filmSuspended = true"
        @pause="handlePause"
        @ended="handleEnded"
        @click="togglePlay"
        :autoplay="requested && !targetId && !introPlaying"
        @seeking="adsRef?.tick()"
        @seeked="handleSeeked"
      ></video>
      
      <AdPlaybackContainer ref="adsRef" :main="videoRef" :target-id="targetId" :target-type="targetType" :source="src" :requested="requested && Boolean(src) && !introPlaying" :covered="(introPlaying || introShown) && !introLeaving" surface="telegram_browser" @settled="awaitingAd = false; guardFilmStart()" />
      <div v-if="introShown" class="vp-intro" :class="{ 'is-leaving': introLeaving }" :style="{ transitionDuration: DISSOLVE_MS + 'ms' }" data-testid="telegram-intro" @click.stop>
        <CinemaIntro :key="introKey" :active="introPlaying" :fade-ms="DISSOLVE_MS" target="browser_telegram" @started="introStarted" @finished="introClipDone" />
        <div v-if="waitingFilm" class="vp-intro-wait" role="status" data-testid="intro-film-wait"><span class="spinner"></span>{{ tr('Загружаем фильм…', 'Loading the film…') }}</div>
      </div>
      <slot name="overlay" />
      <!-- Buffering overlay -->
      <div class="buf-overlay" :class="{ show: isBuffering }">
        <div class="spinner"></div>
      </div>

      <!-- Top gradient & title -->
      <transition name="fade-slide-down">
        <div class="top-controls-overlay" v-show="isControlsVisible || !isPlaying">
          <div class="now-playing-title">{{ title }}</div>
        </div>
      </transition>

      <!-- Bottom controls overlay -->
      <transition name="fade-slide-up">
        <div class="bottom-controls-overlay" v-show="isControlsVisible || !isPlaying">
          <div 
            class="progress-wrap" 
            @mousedown="onProgressMouseDown"
            @touchstart="onProgressMouseDown"
          >
            <div class="progress-buf" :style="{ width: `${buffered}%` }"></div>
            <div 
              class="progress-fill" 
              :style="{ width: `${duration ? ((isDragging ? dragPosition * duration : currentTime) / duration) * 100 : 0}%` }"
            ></div>
            <div 
              class="progress-thumb" 
              :style="{ left: `${duration ? ((isDragging ? dragPosition * duration : currentTime) / duration) * 100 : 0}%` }"
            ></div>
          </div>
          
          <div class="btn-row">
            <button class="ctrl-btn" @click="skip(-10)" :title="t('−10 с')">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 17l-5-5 5-5"/><path d="M18 17l-5-5 5-5"/></svg>
            </button>
            <button class="ctrl-btn big" @click="togglePlay" :title="t('Play / Pause')">
              <svg v-if="!isPlaying" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="5 3 19 12 5 21 5 3"/></svg>
              <svg v-else xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
            </button>
            <button class="ctrl-btn" @click="skip(10)" :title="t('+10 с')">
              <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 17l5-5-5-5"/><path d="M6 17l5-5-5-5"/></svg>
            </button>
            
            <div class="time-display">
              <span>{{ formatTime(currentTime) }}</span>
              <span class="sep">/</span>
              <span>{{ formatTime(duration) }}</span>
            </div>
            
            <div class="vol-wrap">
              <span class="vol-icon" @click="toggleMute" :title="t('Mute')">
                <svg v-if="isMuted || volume === 0" xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
                <svg v-else xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
              </span>
              <input 
                type="range" 
                class="vol-slider" 
                min="0" 
                max="1" 
                step="0.02" 
                :value="isMuted ? 0 : volume" 
                @input="handleVolumeChange" 
              />
              <button class="ctrl-btn fullscreen-btn" @click="toggleFullscreen" :title="t('Во весь экран')">
                <svg v-if="!isFullscreen" xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
                <svg v-else xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>
              </button>
            </div>
          </div>
        </div>
      </transition>
    </div>
  </div>
</template>

<style scoped>
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@500&display=swap');

.video-player-container {
  width: 100%;
  max-width: 1000px;
  aspect-ratio: 16 / 9;
  margin: 0 auto;
  position: relative;
  background: var(--ui-bg);
  border-radius: var(--ui-radius);
  overflow: hidden;
  box-shadow: none;
}

.video-player-container.fullscreen {
  max-width: none;
  border-radius: 0;
  width: 100vw;
  height: 100vh;
  aspect-ratio: auto;
}

.video-player-container.hide-cursor,
.video-player-container.hide-cursor * {
  cursor: none !important;
}

.vp-intro { position: absolute; inset: 0; z-index: 40; container-type: inline-size; opacity: 1; transition-property: opacity; transition-timing-function: ease; }
.vp-intro.is-leaving { opacity: 0; pointer-events: none; }
.vp-intro-wait { position: absolute; left: 50%; bottom: 12%; transform: translateX(-50%); z-index: 3; display: flex; align-items: center; justify-content: center; gap: 10px; box-sizing: border-box; max-width: calc(100% - 16px); padding: 8px 16px; border-radius: 999px; background: rgba(7,11,14,.72); color: #fff; font-size: 14px; line-height: 1.3; text-align: center; pointer-events: none; }
@container (max-width: 420px) { .vp-intro-wait { gap: 6px; padding: 5px 10px; font-size: 12px; } }
@container (max-width: 240px) { .vp-intro-wait { padding: 4px 8px; font-size: 10px; } }
.vp-intro-wait .spinner { width: 16px; height: 16px; border-width: 2px; }
.video-wrap {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--ui-bg);
  position: relative;
}

video {
  width: 100%;
  height: 100%;
  max-height: 100vh;
  object-fit: contain;
  cursor: pointer;
  background: var(--ui-bg);
}

.buf-overlay {
  position: absolute; inset: 0;
  display: none;
  align-items: center; justify-content: center;
  background: rgba(0,0,0,0.4);
  pointer-events: none;
  z-index: 10;
}
.buf-overlay.show { display: flex; }
.spinner {
  width: 48px; height: 48px;
  border: 4px solid var(--ui-border);
  border-top-color: var(--ui-control);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* Controls Overlay */
.top-controls-overlay {
  position: absolute;
  top: 0; left: 0; width: 100%;
  padding: 24px 24px 48px;
  background: linear-gradient(to bottom, rgba(0,0,0,0.8) 0%, rgba(0,0,0,0) 100%);
  pointer-events: none;
  z-index: 20;
}
.now-playing-title {
  font-size: 1.1rem;
  font-weight: 600;
  color: var(--ui-text);
  text-shadow: 0 2px 4px rgba(0,0,0,0.8);
  margin: 0;
}

.bottom-controls-overlay {
  position: absolute;
  bottom: 0; left: 0; width: 100%;
  padding: 48px 24px 24px;
  background: linear-gradient(to top, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0) 100%);
  display: flex;
  flex-direction: column;
  gap: 16px;
  z-index: 20;
}

/* Animations */
.fade-slide-up-enter-active, .fade-slide-up-leave-active {
  transition: opacity 0.3s ease, transform 0.3s ease;
}
.fade-slide-up-enter-from, .fade-slide-up-leave-to {
  opacity: 0;
  transform: translateY(20px);
}
.fade-slide-down-enter-active, .fade-slide-down-leave-active {
  transition: opacity 0.3s ease, transform 0.3s ease;
}
.fade-slide-down-enter-from, .fade-slide-down-leave-to {
  opacity: 0;
  transform: translateY(-20px);
}

/* Progress bar */
.progress-wrap {
  position: relative;
  height: 6px;
  background: var(--ui-raised);
  border-radius: 3px;
  cursor: pointer;
  user-select: none;
  transition: height 0.1s ease;
}
.progress-wrap:hover { height: 8px; }
.progress-buf  { position: absolute; top: 0; left: 0; height: 100%; background: var(--ui-raised); border-radius: 3px; }
.progress-fill { position: absolute; top: 0; left: 0; height: 100%; background: var(--ui-primary); border-radius: 3px; color: var(--ui-on-primary); }
.progress-thumb {
  position: absolute; top: 50%;
  width: 14px; height: 14px;
  background: var(--ui-raised);
  border-radius: 50%;
  transform: translate(-50%, -50%);
  opacity: 0;
  transition: opacity 0.15s, transform 0.1s;
}
.progress-wrap:hover .progress-thumb, .progress-thumb:active { opacity: 1; }

/* Buttons */
.btn-row {
  display: flex; 
  align-items: center; 
  gap: 16px; 
}
.ctrl-btn {
  background: transparent;
  border: none;
  color: var(--ui-text);
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  opacity: 0.8;
  transition: opacity 0.15s, transform 0.1s;
  padding: 4px;
}
.ctrl-btn:hover { opacity: 1; transform: scale(1.1); }
.ctrl-btn:active { transform: scale(0.95); }
.ctrl-btn.big { opacity: 1; }
.ctrl-btn.big svg { width: 32px; height: 32px; }

.time-display {
  font-family: 'JetBrains Mono', monospace;
  font-size: 0.85rem;
  color: var(--ui-text);
  font-weight: 500;
  margin-left: 8px;
}
.time-display .sep { color: var(--ui-link); margin: 0 4px; }

.vol-wrap {
  display: flex; align-items: center; gap: 12px; margin-left: auto;
}
.vol-icon { 
  color: var(--ui-text); opacity: 0.8; cursor: pointer; transition: opacity 0.15s;
  display: flex; align-items: center;
}
.vol-icon:hover { opacity: 1; }
input[type="range"].vol-slider {
  -webkit-appearance: none;
  width: 80px; height: 4px;
  background: var(--ui-raised);
  border-radius: 2px;
  outline: none;
}
input[type="range"].vol-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 12px; height: 12px;
  border-radius: 50%;
  background: var(--ui-raised);
  cursor: pointer;
}
.fullscreen-btn {
  margin-left: 8px;
}
</style>

<style scoped>.history-save-notice{position:absolute;top:8px;left:8px;right:8px;z-index:30;background:#181818e6;color:#fff;padding:8px 12px;font-size:12px;border:1px solid #313131;border-radius:8px;pointer-events:none}</style>
