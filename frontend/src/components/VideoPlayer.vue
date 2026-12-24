<script setup lang="ts">
import { t, tr } from '@/i18n'
import { adRequest } from '@/api/client'
import {createHistoryWriter} from '@/api/watchHistory'
import AdPlaybackContainer from './AdPlaybackContainer.vue'
import CinemaIntro from './CinemaIntro.vue'
import { isMobileBrowser, missingPicture, soundWatcher } from '@/lib/browserCodecs'
import { pictureWatcher } from '@/lib/mobileCompat'
import { VEIL_SAFETY_MS, createStageVeil } from '@/lib/stageVeil'
import { DISSOLVE_MS, FILM_WAIT_LIMIT_MS, MIN_INTRO_MS, createIntroGate, introClock, introConfig, introEnabledFor, introRemaining, loadIntroConfig, pausedFilmReady, prefersReducedMotion, probeFilmBytes, type IntroGate } from '@/lib/cinemaIntro'
import { StreamRecovery, isFinalRecoveryError, recoverableMediaError, resumeTarget, type RecoveryAttempt, type RecoveryReason, type RecoveryResult } from '@/lib/streamRecovery'
import { isSmartTvClient } from '@/lib/tvClient'
// TZ «unified mobile player» (phones only): the shared intro-exit gate, «Загрузка фрагмента…», stage audio fades.
import { createPhoneIntroGate, createSeekIndicator, stageLog, type PhoneIntroGate } from '@/lib/mobileStageFlow'
import { INTRO_FADE_OUT_MS, fadeMedia, releaseStageAudio, retainStageAudio, routeThroughGain, unlockStageAudio, volumeWritable } from '@/lib/mobileAudioFade'
// iOS phones (0.5.7.11): the intro's audio-only file is fetched + decoded when the page opens, ready at the ▶ tap.
import { warmIntroAudio } from '@/lib/introBufferAudio'
import { computed, nextTick, ref, onMounted, onBeforeUnmount, watch } from 'vue'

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
  /**
   * A fresh URL of the same film (new playback session) for the stream recovery. Without it the
   * player reopens the current URL. A rejection with a final HTTP status (no access, gone) ends the
   * recovery at once; any other rejection is retried with backoff.
   */
  refreshStream?: (reason: RecoveryReason) => Promise<string>;
}>(), { requested: true, refreshStream: undefined })

// 'codec-issue': the browser silently plays without picture ('video') or sound ('audio').
const emit = defineEmits(['close', 'ended', 'media-error', 'codec-issue'])

const videoRef = ref<HTMLVideoElement | null>(null)
const adsRef=ref<InstanceType<typeof AdPlaybackContainer>|null>(null)
/**
 * Phones (TZ «mobile player redesign», Block Г): every joint of a viewing — Prestart → Intro → Pre-roll →
 * Film → Mid-roll → Film → Post-roll — goes through a black veil (`.tv-veil` pattern): the outgoing stream
 * fades into black, the stage switches under it, the veil lifts on the next stream's first frame. Desktop
 * never creates one (its dissolves are unchanged).
 */
const phone = isMobileBrowser()
const veil = phone ? createStageVeil() : null
/**
 * Phones only (`isMobileBrowser() && !isSmartTvClient()`, TZ «unified mobile player» Блок А п.3 / Б / В п.3): the
 * same stage as TorrentPlayer — no desktop HTML HUD, native `controls` on the film stage only, the shared intro
 * gate (>= 5 s AND first bytes), the intro's gain fade-out before the ad / film, the film's fade-in, `/ads/prepare`
 * held until the viewer's ▶ started a stream, «Загрузка фрагмента…» after ~600 ms of waiting / seeking.
 * Desktop (and any TV client) keeps every branch below exactly as before.
 */
const mobileUi = phone && !isSmartTvClient()
const FILM_FADE_IN_MS = 600
let phoneGate: PhoneIntroGate | null = null
/** Phones: the intro's sound / picture are fading out; the film and the pre-roll wait for 0 (never over it). */
const introFading = ref(false)
const introRef = ref<{ end?: () => Promise<void> } | null>(null)
const seekLoading = ref(false)
const seekIndicator = createSeekIndicator((on) => { seekLoading.value = on })
/** Phones: the poster stays over the stage while the veil fades in after the Play tap. */
const stageHold = ref(false)
let introOnScreen = false
let stageSafety: ReturnType<typeof setTimeout> | undefined, veilGuard: ReturnType<typeof setTimeout> | undefined
/**
 * Phones: the Play tap covered the poster while no intro runs (admin intro off, or the fresh config turned the
 * primed intro off): the veil stays black until the pre-roll (ad container) or the film's first frame lifts it.
 */
let stagePrimed = false
/** Phones, episode switch: the previous picture is being covered; its source stays on the element meanwhile. */
const heldSrc = ref<string | null>(null)
let switching = 0
/** Phones, Prestart → Intro: the poster fades into black, the intro (started in the tap) comes up under the veil. */
function coverStage() {
  if (!veil) return
  introOnScreen = false
  stageHold.value = true
  void veil.cover().then(() => {
    if (!stageHold.value) return
    stageHold.value = false
    liftForIntro()
    // No intro under the veil but the film already plays (a fast stream): its frame lifts the veil now.
    if (stagePrimed && !introShown.value) liftForFilm()
  })
}
function liftForIntro() {
  if (!veil || stageHold.value || !veil.shown.value || !introShown.value || !introPlaying.value) return
  clearTimeout(stageSafety)
  if (!introOnScreen) { stageSafety = setTimeout(() => { introOnScreen = true; liftForIntro() }, VEIL_SAFETY_MS); return }
  veil.lift()
}
/**
 * Phones: the film itself comes up under the veil (no intro on screen, no ad running): the veil lifts on its
 * first frame. Never while the poster is still held, an episode switch is covering, or an ad owns the stage.
 */
function liftForFilm() {
  if (!veil || !veil.shown.value || stageHold.value || switching || introShown.value || adsRef.value?.busy) return
  const v = videoRef.value
  // Only a film that is really being played lifts it (a source still on its way keeps the stage black).
  if (!v || v.paused || !props.src || props.requested !== true) return
  stagePrimed = false
  veil.liftOn(v)
}
/** The film / ad / intro was on screen (the previous episode): a switch must go through black. */
function pictureOnScreen() {
  const v = videoRef.value
  if (introShown.value) return true
  return !!v && !!v.getAttribute('src') && (v.currentTime > 0 || !v.paused)
}
/**
 * Phones, episode switch (SeriesDetailsView keeps `requested` and swaps `src`): the previous picture keeps its
 * source and fades into black with its sound; only under the opaque veil the new source goes on and its intro
 * (or pre-roll, or film) starts — the veil lifts on that next first frame.
 */
function switchVeiled(src: string) {
  // An ad break owns the veiled flow already (runVeiled): nothing to hold then.
  if (!veil || adsRef.value?.busy) return startIntroFor(src)
  const v = videoRef.value
  const id = ++switching
  heldSrc.value = v?.getAttribute('src') || null
  stageHold.value = false; clearTimeout(stageSafety)
  void veil.cover(v).then(() => {
    if (id !== switching) return
    switching = 0
    heldSrc.value = null
    if (props.src !== src || props.requested !== true) return
    videoRef.value?.pause()
    stagePrimed = true
    startIntroFor(src)
  })
}
/** A black veil never stays up for long, whatever went wrong. */
if (veil) watch(() => veil.shown.value, (on) => { clearTimeout(veilGuard); if (on) veilGuard = setTimeout(() => veil.lift(), 10000) })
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
const introLeaving = computed(() => !introPlaying.value && !introFading.value && !(awaitingAd.value && !adsRef.value?.playing && !adsRef.value?.blocked))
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
  const deadline = Date.now() + FILM_WAIT_LIMIT_MS
  while (Date.now() < deadline) {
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
  phoneGate = mobileUi ? createPhoneIntroGate(introStartedAt) : null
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
    // Phones: the veil of the tap / episode switch lifts on the film's first frame (an ad lifts it itself).
    if (!props.targetId) { resilientPlay(videoRef.value); liftForFilm() }
    return
  }
  stagePrimed = false
  beginIntro()
  void probeFilm(src, decision)
}
/**
 * Called by the details view synchronously inside the Play click, BEFORE the resume / stream requests: the intro
 * (and its sound) then starts within the user gesture, not seconds later when the gesture has expired.
 * Phones without an intro (admin «browser_telegram» off): the poster still fades into black inside the tap,
 * so Prestart → Pre-roll / Film is a veiled joint too, never a cut.
 */
function primeIntro() {
  if (props.requested === true || introShown.value) return
  if (!introEnabledFor(introConfig.value, 'browser_telegram')) {
    if (veil && !stagePrimed) { stagePrimed = true; coverStage() }
    return
  }
  primed = true
  stagePrimed = false
  introPlaying.value = true
  beginIntro()
  coverStage()
  // The fresh admin answer overrules the stored copy this early start was based on.
  void loadIntroConfig().then(() => { if (primed && !introEnabledFor(introConfig.value, "browser_telegram")) introTurnedOff() }, () => {})
  clearTimeout(primeTimer)
  primeTimer = setTimeout(cancelPrimedIntro, PRIME_LIMIT_MS)
}
/** The stream could not be started: the primed intro goes away (its sound stops with it), the veil lifts. */
function cancelPrimedIntro() {
  if (stagePrimed && !primed) {
    stagePrimed = false
    stageHold.value = false; clearTimeout(stageSafety)
    veil?.lift()
    return
  }
  if (!primed) return
  primed = false; clearTimeout(primeTimer)
  stopIntro()
}
/**
 * The fresh admin answer turned the primed intro off before the stream arrived. Desktop: the intro simply goes.
 * Phones: the poster already went under the veil — the intro goes under it and the stage stays black until the
 * pre-roll or the film's first frame (or a failed start: cancelPrimedIntro) lifts it.
 */
function introTurnedOff() {
  if (!primed) return
  if (!veil) return cancelPrimedIntro()
  primed = false; clearTimeout(primeTimer)
  clearIntroTimers(); resetProbe(); waitingFilm.value = false
  ++introDecision
  introPlaying.value = false
  introShown.value = false
  awaitingAd.value = false
  stagePrimed = true
  if (!stageHold.value) liftForFilm()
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
  if (phoneGate) {
    // Phones: the ONE decision point shared with TorrentPlayer (mobileStageFlow.createPhoneIntroGate). The TG film is
    // held paused under the intro, so its first bytes (probeFilmBytes / readyState) are enough (needFrames false).
    const preroll = !props.targetId ? 'none' : (adsRef.value?.preroll ?? 'pending')
    const decision = phoneGate.decide({ bytesReady: ready, framesReady: false, preroll, clipEnded, fatal: false, needFrames: false })
    if (decision === 'wait') {
      waitingFilm.value = clipEnded && introRemaining(introStartedAt) <= 0 && !ready
      // iOS never buffers a paused <video>: a refused probe at the clip's end hands over to the element itself.
      if (waitingFilm.value && filmProbeFailed) finishIntro()
      return
    }
    waitingFilm.value = false
    return finishIntro(decision === 'abort')
  }
  // The intro minimum counts only when the film's bytes are ready; otherwise the clip plays to its end.
  if (!introGate?.open(ready, clipEnded)) {
    waitingFilm.value = clipEnded && introRemaining(introStartedAt) <= 0
    // Phones: iOS never buffers a paused <video> (it may stop at HAVE_METADATA), and a refused fetch probe
    // (CORS, proxy) is no proof the element cannot play the source: once the probe failed and the clip
    // ended, hand over whatever the readyState and let the element's own error / recovery decide.
    if (waitingFilm.value && filmProbeFailed && !ready && isMobileBrowser()) { finishIntro(); return }
    // Desktop: the source is really unreachable (the probe failed and the element has not got a single byte): no waiting.
    if (waitingFilm.value && filmProbeFailed && !ready && (film?.readyState ?? 0) === 0) {
      emit('media-error', 0); finishIntro(true)
    }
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
  // Phones: no dissolve over the ad — the veil covers the joint instead (see watch(introLeaving)).
  awaitingAd.value = !veil && !!props.targetId && adsRef.value?.preroll === 'ready'
  if (awaitingAd.value) adReveal = setTimeout(() => { awaitingAd.value = false }, AD_REVEAL_GRACE_MS)
  introPlaying.value = false
  if (mobileUi) { leaveIntroFaded(force === true); return }
  // No ads for this video: the film starts itself; otherwise the ad container starts the pre-roll, then the film.
  if (!props.targetId && props.requested !== false) resilientPlay(videoRef.value)
  guardFilmStart()
}
/**
 * Phones, Intro → Ad / Film (Блок Б п.2): the intro's sound reaches gain 0 together with the black veil BEFORE the
 * pre-roll (ad container `requested`) or the film's sound starts — never a film at 100 % over a fading intro.
 * A fatal start (`aborted`) leaves at once: the honest notice is not delayed.
 */
function leaveIntroFaded(aborted: boolean) {
  const decision = introDecision
  // 0.5.7.9: the ONE `intro:fade-out` marker is CinemaIntro's own (same INTRO_FADE_OUT_MS, see :fade-ms below);
  // this one names the hand-over only (the live log used to show two fade-outs, 750 and 900 ms).
  stageLog('intro:handoff', { surface: 'telegram', to: props.targetId ? 'ad' : 'film', ms: INTRO_FADE_OUT_MS, aborted })
  const done = () => {
    if (!introFading.value) return
    introFading.value = false
    if (decision !== introDecision) return
    if (!aborted && !props.targetId && props.requested !== false) playFilmFaded(videoRef.value)
    guardFilmStart()
  }
  introFading.value = true
  if (aborted) { done(); return }
  const safety = new Promise<void>((resolve) => setTimeout(resolve, INTRO_FADE_OUT_MS + VEIL_SAFETY_MS))
  void Promise.race([Promise.all([veil?.cover(), introRef.value?.end?.()]), safety]).catch(() => {}).then(done)
}
/**
 * Phones: the film's sound fades in (equal-power / smoothstep) — through a GainNode only for a CORS progressive file
 * (never MediaElementAudioSource over iOS native HLS), else by a writable `volume` (Android); on iOS (read-only
 * volume) the outgoing intro / ad already reached 0, so the film simply starts.
 */
function playFilmFaded(v: HTMLVideoElement | null | undefined) {
  if (!v) return
  const nativeHls = /\.m3u8(?:[?#]|$)/i.test(v.currentSrc || v.getAttribute('src') || '')
  const route = v.crossOrigin && !nativeHls ? routeThroughGain(v, 'film') : null
  if (route) { route.set(0); resilientPlay(v); void route.fadeTo(1, FILM_FADE_IN_MS); stageLog('film:fade-in', { path: 'gain', ms: FILM_FADE_IN_MS }); return }
  if (volumeWritable(v)) {
    try { v.volume = 0 } catch { /* read-only */ }
    resilientPlay(v)
    void fadeMedia(v, 1, FILM_FADE_IN_MS, 'film')
    stageLog('film:fade-in', { path: 'volume', ms: FILM_FADE_IN_MS })
    return
  }
  stageLog('film:fade-in', { path: 'none' })
  resilientPlay(v)
}
/** Phones: the browser refused the audible start and the film plays muted (chip «Звук выключен — нажмите»). */
const soundBlocked = ref(false)
/** play() of the film: an audible start refused by a strict autoplay policy falls back to muted, never to a dead pause. */
function resilientPlay(v: HTMLVideoElement | null | undefined) {
  if (!v) return
  let played: Promise<void> | undefined
  try { played = v.play() as Promise<void> | undefined } catch { return }
  played?.catch?.((error: { name?: string }) => {
    if (error?.name !== 'NotAllowedError') return
    v.muted = true; isMuted.value = true
    // Phones: the control bar hides itself, so the forced mute gets a visible chip over the film.
    if (isMobileBrowser()) soundBlocked.value = true
    try { (v.play() as Promise<void> | undefined)?.catch?.(() => {}) } catch { /* ignore */ }
  })
}
/** «Звук выключен — нажмите» (phones): the tap is a user gesture, so the film gets its sound back at once. */
function restoreFilmSound() {
  const v = videoRef.value
  soundBlocked.value = false
  if (!v) return
  v.muted = false; isMuted.value = false
  if (v.paused && !v.ended) { try { (v.play() as Promise<void> | undefined)?.catch?.(() => {}) } catch { /* ignore */ } }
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
  const code = videoRef.value?.error?.code || 0
  // A reopen in progress failed: the controller retries with backoff.
  if (settleAttempt) { lastErrorCode = code; finishAttempt(false); return }
  if (recovery.busy) return
  if (filmPlayed && tgStuckAt.value !== null) return   // 0.6.1: the honest status with «Повторить» already stands
  if (recoverableMediaError(code, filmPlayed)) {
    lastErrorCode = code
    logRecovery('stream dropped', { reason: 'error', code, position: Math.round(recovery.position) })
    if (recovery.trigger('error')) { reconnecting.value = true; return }
  }
  emit('media-error', code)
  if (introPlaying.value && introShown.value) finishIntro(true)
}
function introStarted(result: string) {
  introOnScreen = true
  liftForIntro()
  if (result === 'blocked') finishIntro()
}
/** The clip reached its final picture: hand over only to something ready (the intro rests on its last frame meanwhile). */
function introClipDone() { clipEnded = true; if (introRemaining(introStartedAt) <= 0) introHandoff() }
watch(introLeaving, (leaving) => {
  if (!leaving || !introShown.value) return
  clearTimeout(adReveal); clearTimeout(introFade)
  if (veil) {
    // Phones, Intro → Pre-roll / Film: the intro fades into black and goes under it; the ad container lifts
    // the veil on the ad's first frame, otherwise the film's first frame does.
    void veil.cover().then(() => {
      if (!introLeaving.value || !introShown.value) return
      introShown.value = false; awaitingAd.value = false
      if (!adsRef.value?.busy) veil.liftOn(videoRef.value)
    })
    return
  }
  introFade = setTimeout(() => { introShown.value = false; awaitingAd.value = false }, DISSOLVE_MS)
})
/**
 * Idle player (no source, or the viewer has not pressed Play yet): nothing may sound. A hidden
 * (`v-show`) player is still in the DOM and browsers play the audio of hidden media, so the intro
 * must never be armed by a prefetched source alone — only by an explicit `requested`.
 */
function stopIntro() {
  clearIntroTimers(); resetProbe(); waitingFilm.value = false; primed = false; clearTimeout(primeTimer)
  stageHold.value = false; clearTimeout(stageSafety); stagePrimed = false; switching = 0; heldSrc.value = null; veil?.lift()
  ++introDecision
  introPlaying.value = false
  introShown.value = false
  awaitingAd.value = false
}
watch([() => props.src, () => props.requested], ([src, requested], old) => {
  if (!src || requested !== true) { stopIntro(); videoRef.value?.pause(); return }
  // Phones: another episode while one is on screen goes through black (the old source is held meanwhile).
  const [oldSrc, oldRequested] = (old || []) as [string | undefined, boolean | undefined]
  if (veil && oldSrc && oldSrc !== src && oldRequested === true && !primed && !stagePrimed && pictureOnScreen()) return switchVeiled(src)
  startIntroFor(src)
}, { immediate: true })
onBeforeUnmount(() => { seekIndicator.dispose(); clearIntroTimers(); resetProbe(); clearTimeout(primeTimer); clearTimeout(stageSafety); clearTimeout(veilGuard); switching = 0; veil?.dispose() })
/**
 * Stream recovery (0.4.9): a film that already played is never closed by a broken stream. An engine
 * error, a premature «ended» (the browser's view of a cut connection), a frozen position while
 * playing or a lost session lease reopen the film at the last good second (minus RESUME_REWIND_S)
 * with backoff; from the 2nd attempt (at once for a lost lease) with a fresh URL from the owner.
 * Only a spent budget or a final refusal reaches the owner, as an explicit `media-error`.
 * The fresh URL replaces `src` on the element only: intro and pre-roll never run again.
 */
const recoverySrc = ref<string | null>(null)
const filmSrc = computed(() => heldSrc.value || (props.src ? recoverySrc.value || props.src : '') || undefined)
const reconnecting = ref(false)
/** The film really played (moving frames, no ad on): from now on a broken stream is reopened. */
let filmPlayed = false
/** Position to restore once the reopened stream has its metadata. */
let resumeAt: number | null = null
// 0.6.1 (TZ P0.1 item 5 / section 4): a reopen never plays unconditionally. The viewer's pause intent and own seek
// target (also one made while a recovery is busy) are kept apart from the element state our reload changes.
let viewerPaused = false
let resumePaused = false
let seekTarget: number | null = null
// 0.6.1 WEB-1f: the second our own reopen moved currentTime to. Only the next `seeking` AT that second is ours; any
// other one is the viewer's, also within the same second (no blind time window).
let ownSeekTo: number | null = null
function isOwnSeeking(v: HTMLVideoElement): boolean {
  const at = ownSeekTo
  ownSeekTo = null
  return at !== null && Number.isFinite(v.currentTime) && Math.abs(v.currentTime - at) <= 1
}
/**
 * 0.6.1 (TZ section 5, TG progressive): a separate, finite budget. From the viewer's seek or the start of a
 * recovery the target frame has TG_TARGET_FRAME_MS to show up; without it the automatic wait ends — an honest
 * status with «Повторить» at that very second (the pause kept, the intro never again).
 */
const TG_TARGET_FRAME_MS = 20_000
const tgStuckAt = ref<number | null>(null)
let tgBudget: { target: number; timer: ReturnType<typeof setTimeout> } | null = null
function clearTargetBudget() {
  if (tgBudget) clearTimeout(tgBudget.timer)
  tgBudget = null
}
/** restart: a new command of the viewer (seek / «Повторить»); a system reopen inherits the running budget. */
function armTargetBudget(target: number, restart: boolean) {
  if (!filmPlayed || !Number.isFinite(target)) return
  if (tgBudget && !restart) return
  clearTargetBudget()
  tgStuckAt.value = null
  tgBudget = { target, timer: setTimeout(targetBudgetSpent, TG_TARGET_FRAME_MS) }
}
function targetFrameShown(v: HTMLVideoElement, target: number): boolean {
  return !v.seeking && v.readyState >= 2 && resumeAt === null && Number.isFinite(v.currentTime)
    && v.currentTime >= target - 2 && v.currentTime <= target + 30
}
function checkTargetBudget() {
  const v = videoRef.value
  if (tgBudget && v && targetFrameShown(v, tgBudget.target)) clearTargetBudget()
}
function targetBudgetSpent() {
  const budget = tgBudget
  tgBudget = null
  const v = videoRef.value
  if (!budget || !filmPlayed || !props.src || !v || targetFrameShown(v, budget.target)) return
  logRecovery('target frame budget spent', { position: Math.round(budget.target), ready: v.readyState })
  stageLog('film:tg-budget', { position: Math.round(budget.target), ready: v.readyState })
  recovery.reset(budget.target)          // the pending / running attempt never reports back: no endless reconnect
  recovery.setExpectPlaying(false)
  finishAttempt(false)
  reconnecting.value = false
  resumeAt = null
  seekIndicator.clear()
  tgStuckAt.value = budget.target
}
/** «Повторить»: the same second, the same source, the viewer's pause kept (no intro, no new ticket by itself). */
function retryTarget() {
  const at = tgStuckAt.value
  if (at === null || !props.src) return
  tgStuckAt.value = null
  seekTarget = at
  recovery.reset(at)
  armTargetBudget(at, true)
  if (recovery.trigger('stall')) reconnecting.value = true
}
let lastErrorCode = 0
/** Longest duration the film announced: a browser shrinks it to the cut point on a dropped stream. */
let knownDuration = 0
let settleAttempt: ((ok: boolean) => void) | null = null
/** One reopen gets this long to play again before it counts as failed. */
const RECOVERY_LOAD_LIMIT_MS = 30_000
function finishAttempt(ok: boolean) {
  const settle = settleAttempt
  settleAttempt = null
  if (ok) reconnecting.value = false
  settle?.(ok)
}
function logRecovery(event: string, detail: Record<string, unknown>) {
  // Never the URL: it carries the stream token.
  console.warn(`[player] ${event}`, detail)
}
async function runRecovery(attempt: RecoveryAttempt): Promise<RecoveryResult> {
  const source = props.src
  if (!source || props.requested !== true || !videoRef.value) return true
  // 0.6.1 TG budget spent: no automatic attempt until the viewer asks again («Повторить» / a new seek).
  if (tgStuckAt.value !== null) { reconnecting.value = false; return true }
  reconnecting.value = true
  logRecovery('stream recovery', { attempt: attempt.attempt, reason: attempt.reason, position: Math.round(attempt.position), fresh: attempt.refresh })
  if (attempt.refresh && props.refreshStream) {
    try {
      const fresh = await props.refreshStream(attempt.reason)
      if (props.src !== source) return true
      if (fresh) recoverySrc.value = fresh
    } catch (error) {
      if (props.src !== source) return true
      logRecovery('stream refresh failed', { attempt: attempt.attempt, status: (error as { status?: number } | null)?.status ?? 0 })
      return isFinalRecoveryError(error) ? 'final' : false
    }
  }
  const v = videoRef.value
  if (!v || props.src !== source) return true
  resumeAt = seekTarget ?? resumeTarget(attempt)  // 0.4.10 / 0.6.1: the viewer's seek target is exact (no -3)
  resumePaused = viewerPaused
  armTargetBudget(resumeAt, false)
  // Phones: the reason of every reopen is recorded (webkit-tg-seek-real-fix2 left 6 `ft: 0` samples with no trace).
  stageLog('film:recovery', { attempt: attempt.attempt, reason: attempt.reason, position: Math.round(attempt.position), resumeAt: Math.round(resumeAt), fresh: attempt.refresh })
  const settled = new Promise<boolean>((resolve) => { settleAttempt = resolve })
  const limit = setTimeout(() => finishAttempt(false), RECOVERY_LOAD_LIMIT_MS)
  await nextTick()
  try { v.load() } catch { /* jsdom */ }
  const ok = await settled
  clearTimeout(limit)
  return ok
}
function giveUpRecovery(attempt: RecoveryAttempt) {
  reconnecting.value = false
  resumeAt = null
  logRecovery('stream recovery gave up', { attempts: attempt.attempt, reason: attempt.reason, position: Math.round(attempt.position) })
  // Explicit, never silent: the owner shows its «could not load» message.
  emit('media-error', lastErrorCode || 2)
}
const recovery = new StreamRecovery(runRecovery)
recovery.onGiveUp = giveUpRecovery
function resetRecovery() {
  recovery.reset(0)
  finishAttempt(false)
  clearTargetBudget()
  tgStuckAt.value = null
  ownSeekTo = null
  recoverySrc.value = null
  reconnecting.value = false
  filmPlayed = false
  resumeAt = null
  viewerPaused = false
  resumePaused = false
  seekTarget = null
  lastErrorCode = 0
  knownDuration = 0
}
watch([() => props.src, () => props.requested], resetRecovery)
/** The owner's heartbeat says the session is gone: reopen with a fresh one. false: nothing to recover yet. */
function leaseLost(): boolean {
  if (!filmPlayed || !props.src) return false
  if (recovery.trigger('lease_lost')) reconnecting.value = true
  return true
}
onBeforeUnmount(() => { recovery.dispose(); finishAttempt(false); clearTargetBudget() })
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
  // Phones (owner: «TG films do not seek»): WebKit can end a seek / rebuffer without «seeked» / «playing» (seen after
  // an ad break). The element itself says the seek landed: not seeking and the frame at the target is there
  // (HAVE_CURRENT_DATA) — also on PAUSE (0.5.7.9: a viewer scrubbing a paused film kept «Загрузка фрагмента…» up).
  if (mobileUi && !videoRef.value.seeking && videoRef.value.readyState >= 2) {
    seekIndicator.clear()
    if (recovery.seeking && filmPlayed && resumeAt === null && !recovery.busy) recovery.noteSeeked(videoRef.value.currentTime)
  }
  if (filmPlayed && resumeAt === null && !recovery.busy && !adsRef.value?.busy) recovery.noteProgress(videoRef.value.currentTime)
  if (settleAttempt && resumeAt === null && !videoRef.value.paused && videoRef.value.readyState >= 3) finishAttempt(true)
  checkTargetBudget()
  if (!silentReported && !adsRef.value?.busy && sound.check(videoRef.value)) { silentReported = true; emit('codec-issue', 'audio') }
  // Phones: no picture only after 2.5 s of real playback on screen (never at loadedmetadata, TZ Block 2 п.3).
  if (phone && !silentReported && props.src && !adsRef.value?.busy && !introPlaying.value && !introShown.value && picture.check(videoRef.value)) { silentReported = true; emit('codec-issue', 'video') }
  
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
watch(()=>props.src,()=>{resumeApplied=false;silentReported=false;soundBlocked.value=false;sound.reset();picture.reset()})
/** One silent-codec report per source; the owner decides whether to pause. */
let silentReported=false
const sound=soundWatcher(4)
/** Phones: the picture is judged on real playback only (iOS reports no size before the first decoded frame). */
const picture=pictureWatcher(2.5)
function pause(){videoRef.value?.pause()}
/** Continue in the browser after the incompatibility notice (no second report). */
function resume(){silentReported=true;sound.finish();picture.finish();const played=videoRef.value?.play() as Promise<void>|undefined;played?.catch?.(()=>{})}
/**
 * Phones only, called synchronously inside the Play tap (before any await): iOS WebKit and Android
 * WebViews allow an audible play() only on elements that saw a user gesture. `load()` under the
 * gesture lifts that restriction for the film element (still without a source, so nothing reloads)
 * and for the pre-roll element, so «Интро -> Pre-roll -> Фильм» keeps its sound when the stream URL
 * and the ad arrive seconds later. Desktop browsers use document-level activation: untouched.
 */
function unlockMedia(){
  if(!isMobileBrowser())return
  // Phones: the stage AudioContext (intro / ad GainNodes) is resumed inside the tap itself, never in a nextTick.
  if(mobileUi)unlockStageAudio()
  const film=videoRef.value
  if(film&&!film.getAttribute('src')&&!film.currentSrc){try{film.load()}catch{/* jsdom */}}
  adsRef.value?.unlock?.()
}
// Phones (0.5.7.9b): this player holds the stage AudioContext while mounted; leaving the page (SPA route change) closes
// it, so the next viewing starts with a fresh context exactly like a cold page load (owner: SPA start crackled).
if(mobileUi){onMounted(retainStageAudio);onBeforeUnmount(releaseStageAudio)}
defineExpose({pause,resume,primeIntro,cancelPrimedIntro,leaseLost,unlockMedia})
function handleSeeked(){seekIndicator.clear();checkTargetBudget();if(videoRef.value&&!videoRef.value.ended)historyEnded=false;if(videoRef.value&&filmPlayed&&resumeAt===null&&!recovery.busy)recovery.noteSeeked(videoRef.value.currentTime);void saveHistory()}
// 0.4.10: a seek starts its own stall clock: one that never lands reopens the stream at the target.
// Phones (0.5.7.9, same as TorrentPlayer on HLS): NO 20 s seek clock — a finger on the native scrubber fires many
// seeks and a slow / paused landing is not a broken stream; the reopen (`v.load()` from byte 0) pulled the viewer back.
// The target only becomes the resume point; the regular watchdog (45 s of a PLAYING film without progress) remains.
function handleSeeking(){
  // 0.6.1 (section 4): the viewer's own seek during a busy recovery / pending reopen wins at once.
  const sv=videoRef.value
  const viewers=!!sv&&!isOwnSeeking(sv)
  // 0.6.1 TG budget: every seek of the viewer is a new command with its own 20 s for the target frame.
  if(sv&&viewers&&filmPlayed&&Number.isFinite(sv.currentTime))armTargetBudget(sv.currentTime,true)
  if(sv&&viewers&&filmPlayed&&(recovery.busy||resumeAt!==null)&&Number.isFinite(sv.currentTime)&&(resumeAt===null||Math.abs(sv.currentTime-resumeAt)>0.5)){seekTarget=sv.currentTime;if(resumeAt!==null)resumeAt=seekTarget;recovery.notePosition(seekTarget)}
  if(mobileUi&&filmPlayed&&!videoRef.value?.paused)seekIndicator.wait();adsRef.value?.tick();if(videoRef.value&&filmPlayed&&resumeAt===null&&!recovery.busy){if(mobileUi)recovery.notePosition(videoRef.value.currentTime);else recovery.noteSeeking(videoRef.value.currentTime)}}
function handleLoadedMetadata() {
  if (!videoRef.value) return
  duration.value = videoRef.value.duration
  if (Number.isFinite(duration.value) && duration.value > knownDuration) knownDuration = duration.value
  if (resumeAt !== null) {
    // The reopened stream: back to the second the viewer was at, playing again (never through the intro).
    const v = videoRef.value, at = resumeAt
    resumeAt = null
    const to = Number.isFinite(v.duration) && v.duration > 0 ? Math.min(at, Math.max(0, v.duration - 0.1)) : at
    ownSeekTo = to
    try { v.currentTime = to } catch { /* not seekable yet */ }
    currentTime.value = v.currentTime
    recovery.notePosition(at)
    seekTarget = null
    // 0.6.1: a paused viewer gets the frame at the second and stays paused (no play(), no sound).
    if (adsRef.value?.busy || resumePaused) finishAttempt(true)
    else resilientPlay(v)
    return
  }
  // Desktop only: a progressive file reports its picture size with the metadata. Phones judge it on playback
  // (handleTimeUpdate / picture): iOS fires loadedmetadata before the first frame, with videoWidth 0.
  if (!phone && !silentReported && props.src && missingPicture(videoRef.value)) { silentReported = true; emit('codec-issue', 'video') }
  if(!resumeApplied&&Number.isFinite(duration.value)&&duration.value>0){
   resumeApplied=true
   const position=props.initialPosition||0
   if(Number.isFinite(position)&&position>0){videoRef.value.currentTime=Math.min(position,Math.max(0,duration.value-0.1));currentTime.value=videoRef.value.currentTime}
  }
}

function handleWaiting() {
  isBuffering.value = true
  // Phones (Блок В п.3): «Загрузка фрагмента…» after ~600 ms of a PLAYING film that stopped to load (never on pause).
  if (mobileUi && filmPlayed && !videoRef.value?.paused) seekIndicator.wait()
}
/**
 * Phones: the film stage proper (no prestart, intro or ad on it): only here the native controls are shown — history,
 * time and fullscreen keep working through the element's own events (pause / playing / seeked / timeupdate).
 */
/** Phones: while the intro plays the film only fetches its metadata (owner: the intro stuttered at the start while the
 * film downloaded at full speed next to it); from the intro's fade on it buffers fully (under the ad / for the film). */
const filmPreload = computed(() => (mobileUi && (introPlaying.value || introShown.value) && !introFading.value ? 'metadata' : 'auto'))
const filmStage = computed(() => mobileUi && props.requested === true && !!props.src && !introShown.value && !introPlaying.value && !introFading.value && !adsRef.value?.busy)
watch(filmStage, (on) => { if (!on) seekIndicator.clear() })
/** `/ads/prepare` (an `ad_deliveries` row) is held on phones until the viewer's ▶ started a stream that passed the check. */
const adPrepareAllowed = computed(() => !mobileUi || (props.requested === true && !!props.src))
/** Desktop: a click on the picture toggles play. Phones: the native controls own the taps (no double toggle). */
function onVideoClick() { if (!mobileUi) togglePlay() }
/**
 * Desktop: the HUD shows on pointer moves / clicks over the player. Phones (0.5.7.9): none of these desktop handlers on
 * the stage — the native inline controls own every touch (no re-render of the container class while the viewer scrubs).
 */
const containerHandlers = mobileUi ? {} : { mousemove: showControls, mouseleave: handleMouseLeave, click: showControls }
/** The intro's sound fade: phones share INTRO_FADE_OUT_MS with TorrentPlayer (one value, one marker); desktop keeps DISSOLVE_MS. */
const introFadeMs = mobileUi ? INTRO_FADE_OUT_MS : DISSOLVE_MS

function handlePlaying() {
  if(adsRef.value?.busy){videoRef.value?.pause();return}
  seekIndicator.clear()
  isBuffering.value = false
  isPlaying.value = true
  // Phones: the film came up under the veil of the tap / episode switch (no intro, no ad): it lifts now.
  if (stagePrimed) liftForFilm()
  if (!introPlaying.value) filmPlayed = true
  viewerPaused = false
  recovery.setExpectPlaying(true)
  if (settleAttempt && resumeAt === null) finishAttempt(true)
  mainPlayed=true;historyEnded=false;void saveHistory()
}

function handleCanPlay() {
  isBuffering.value = false
  if (videoRef.value && !videoRef.value.paused) seekIndicator.clear()
}

function handlePause() {
  // 0.6.1: only the viewer's pause counts as intent; the pause our own reload causes does not.
  if (filmPlayed && !recovery.busy && resumeAt === null && !videoRef.value?.ended) viewerPaused = true
  void saveHistory()
  isPlaying.value = false
  recovery.setExpectPlaying(false)
  // Phones: a paused film is not «loading a part» (the native controls show its frame / scrubber state).
  if (mobileUi) seekIndicator.clear()
}

async function handleEnded() {
  const v = videoRef.value
  recovery.setExpectPlaying(false)
  if (settleAttempt) { finishAttempt(false); return }
  if (v && filmPlayed && !adsRef.value?.busy) {
    // «ended» long before the announced duration: the connection was cut, the film is not over.
    const position = Math.max(recovery.position, Number.isFinite(v.currentTime) ? v.currentTime : 0)
    if (recovery.busy) return
    if (recovery.endedEarly(position, knownDuration)) {
      logRecovery('stream dropped', { reason: 'ended_early', position: Math.round(position), duration: Math.round(knownDuration) })
      if (tgStuckAt.value !== null) return             // 0.6.1: waiting for the viewer's «Повторить»
      if (recovery.trigger('ended_early')) { reconnecting.value = true; return }
      giveUpRecovery({ attempt: recovery.attemptsInWindow, reason: 'ended_early', position, refresh: false })
      return
    }
  }
  historyEnded=true;void saveHistory(true)
  await adsRef.value?.end()
  // Phones: a post-roll ended under the black veil — it lifts over the film's last frame.
  veil?.lift()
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
  if (!isMuted.value) soundBlocked.value = false
}

function handleVolumeChange(event: Event) {
  if (!videoRef.value) return
  const val = parseFloat((event.target as HTMLInputElement).value)
  volume.value = val
  videoRef.value.volume = val
  if (val > 0) {
    isMuted.value = false
    videoRef.value.muted = false
    soundBlocked.value = false
  }
}

function toggleFullscreen() {
  const container = document.querySelector('.video-player-container') as (HTMLElement & { webkitRequestFullscreen?: () => void }) | null
  if (!document.fullscreenElement) {
    if (container && typeof container.requestFullscreen === 'function') {
      container.requestFullscreen().catch(err => {
        console.error(`Error attempting to enable fullscreen: ${err.message}`)
      })
      return
    }
    // iPhone Safari has no element fullscreen (and older iPadOS only the prefixed one): there only
    // the <video> itself can go fullscreen, with the system controls.
    if (container?.webkitRequestFullscreen) { container.webkitRequestFullscreen(); return }
    const video = videoRef.value as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null
    video?.webkitEnterFullscreen?.()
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
  void loadIntroConfig().then((config) => { if (mobileUi) void warmIntroAudio(config) }, () => {})
  trafficTimer=setInterval(()=>{if(trafficTick%2===0&&filmPlayed&&!adsRef.value?.busy&&recovery.check()){reconnecting.value=true;logRecovery('stream dropped',{reason:'stall',position:Math.round(recovery.position)})}if((isPlaying.value||historySaveError.value)&&!adsRef.value?.busy&&Date.now()-lastHistorySave>=5000)void saveHistory();sampleTraffic();if(++trafficTick%15===0)void sendTraffic()},1000)
  window.addEventListener('pagehide',onTrafficPageHide)
  document.addEventListener('visibilitychange',onHistoryVisibility)
  document.addEventListener('fullscreenchange', () => {
    isFullscreen.value = !!document.fullscreenElement
  })
  // Phones (0.5.7.9): the desktop HUD's drag handlers are not registered — there is no HTML scrubber on the phone stage,
  // the native controls own every touch (no page-wide touchmove / touchend listener next to the iOS scrubber).
  if (!mobileUi) {
    document.addEventListener('mousemove', onDocumentMouseMove)
    document.addEventListener('touchmove', onDocumentMouseMove)
    document.addEventListener('mouseup', onDocumentMouseUp)
    document.addEventListener('touchend', onDocumentMouseUp)
  }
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
    :class="{ 'fullscreen': isFullscreen, 'hide-cursor': !mobileUi && !isControlsVisible && isPlaying, 'is-mobile-stage': mobileUi }"
    v-on="containerHandlers"
  >
    <p v-if="historySaveError" class="history-save-notice" role="status">{{tr('Не удалось сохранить позицию. Повторим автоматически.','Could not save your position. Retrying automatically.')}}</p>
    <div class="video-wrap">
      <video 
        ref="videoRef"
        :src="filmSrc"
        :poster="poster"
        :preload="filmPreload"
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
        @click="onVideoClick"
        :controls="mobileUi ? filmStage : undefined"
        :autoplay="requested && !targetId && !introPlaying"
        @seeking="handleSeeking"
        @seeked="handleSeeked"
      ></video>
      
      <AdPlaybackContainer ref="adsRef" :main="videoRef" :target-id="targetId" :target-type="targetType" :source="src" :requested="requested && Boolean(src) && !introPlaying && !introFading" :prepare-allowed="adPrepareAllowed" :covered="(introPlaying || introShown) && !introLeaving" surface="telegram_browser" :veil="veil" @settled="awaitingAd = false; guardFilmStart()" />
      <div v-if="introShown" class="vp-intro" :class="{ 'is-leaving': introLeaving && !veil }" :style="{ transitionDuration: DISSOLVE_MS + 'ms' }" data-testid="telegram-intro" @click.stop>
        <CinemaIntro ref="introRef" :key="introKey" :active="introPlaying" :fade-ms="introFadeMs" target="browser_telegram" @started="introStarted" @finished="introClipDone" />
        <div v-if="waitingFilm" class="vp-intro-wait" role="status" data-testid="intro-film-wait"><span class="spinner"></span>{{ tr('Загружаем фильм…', 'Loading the film…') }}</div>
      </div>
      <img v-if="stageHold && poster" :src="poster" alt="" class="vp-stage-hold" data-testid="stage-hold" />
      <div v-if="veil" :ref="veil.bind" class="vp-veil" :class="{ on: veil.shown.value }" :style="{ transitionDuration: veil.ms + 'ms' }" aria-hidden="true" data-testid="stage-veil" />
      <slot name="overlay" />
      <!-- Buffering overlay -->
      <div class="buf-overlay" :class="{ show: mobileUi ? reconnecting : (isBuffering || reconnecting) }">
        <div class="spinner"></div>
      </div>
      <div v-if="seekLoading && filmStage && !reconnecting" class="vp-seek-wait" role="status" data-testid="seek-wait"><span class="spinner"></span>{{ tr('Загрузка фрагмента…', 'Loading this part…') }}</div>
      <button v-if="soundBlocked && !introShown && !adsRef?.busy" type="button" class="vp-sound-chip" data-testid="film-sound-chip" @click.stop="restoreFilmSound">{{ tr('Звук выключен — нажмите', 'Sound is off — tap') }}</button>
      <div v-if="tgStuckAt !== null && !reconnecting && !introShown && !introPlaying && !adsRef?.busy" class="vp-target-stuck" role="alert" data-testid="tg-target-stuck"><span>{{ tr('Этот фрагмент пока не загрузился', 'This part has not loaded yet') }}</span><button type="button" class="vp-target-retry" data-testid="tg-target-retry" @click.stop="retryTarget">{{ tr('Повторить', 'Retry') }}</button></div>
      <p v-if="reconnecting" class="reconnect-notice" role="status" data-testid="player-reconnecting">{{ tr('Связь прервалась — восстанавливаем воспроизведение…', 'Connection lost — resuming playback…') }}</p>

      <!-- Top gradient & title -->
      <!-- Phones: no desktop HTML HUD over the small stage — the native controls of the film stage only. -->
      <transition v-if="!mobileUi" name="fade-slide-down">
        <div class="top-controls-overlay" v-show="isControlsVisible || !isPlaying">
          <div class="now-playing-title">{{ title }}</div>
        </div>
      </transition>

      <!-- Bottom controls overlay -->
      <transition v-if="!mobileUi" name="fade-slide-up">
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
/* Phones: the row fits 320 px; volume is the phone's own buttons (mute icon stays), 40 px targets. */
@media (max-width: 480px) {
  .btn-row { gap: 6px; }
  .ctrl-btn { min-width: 40px; min-height: 40px; padding: 6px; }
  .ctrl-btn.big svg { width: 28px; height: 28px; }
  .time-display { font-size: 0.75rem; margin-left: 2px; white-space: nowrap; }
  .vol-wrap { gap: 6px; }
  .fullscreen-btn { margin-left: 0; }
}
@media (hover: none) and (pointer: coarse) {
  input[type="range"].vol-slider { display: none; }
  .progress-wrap { height: 8px; }
  .progress-thumb { opacity: 1; }
}
</style>

<style scoped>
/* Phones: the poster held over the stage during the first fade, and the black transition veil (above the intro and ads). */
.vp-stage-hold{position:absolute;inset:0;z-index:44;width:100%;height:100%;object-fit:cover;pointer-events:none}
.vp-veil{position:absolute;inset:0;z-index:45;background:#000;opacity:0;pointer-events:none;transition-property:opacity;transition-timing-function:ease}
.vp-veil.on{opacity:1}
@media (prefers-reduced-motion:reduce){.vp-veil{transition:none}}
.vp-sound-chip{position:absolute;top:12px;right:12px;z-index:31;display:inline-flex;align-items:center;gap:6px;border:1px solid #ffffff59;border-radius:999px;background:#111c;color:#fff;padding:7px 12px;font-family:inherit;font-weight:600;font-size:13px;line-height:1.2;cursor:pointer;max-width:calc(100% - 24px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.vp-sound-chip:before{content:'🔇';font-size:14px}.reconnect-notice{position:absolute;left:50%;bottom:96px;transform:translateX(-50%);z-index:31;background:#181818e6;color:#fff;padding:8px 14px;font-size:13px;border:1px solid #313131;border-radius:8px;pointer-events:none;white-space:nowrap;max-width:calc(100% - 24px);overflow:hidden;text-overflow:ellipsis}.history-save-notice{position:absolute;top:8px;left:8px;right:8px;z-index:30;background:#181818e6;color:#fff;padding:8px 12px;font-size:12px;border:1px solid #313131;border-radius:8px;pointer-events:none}.video-player-container.is-mobile-stage{max-width:none;border-radius:0;background:#000}.vp-seek-wait{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:33;display:flex;align-items:center;gap:8px;max-width:calc(100% - 24px);box-sizing:border-box;padding:6px 12px;border-radius:999px;background:rgba(7,11,14,.72);color:#fff;font-size:13px;line-height:1.3;pointer-events:none;white-space:nowrap}.vp-seek-wait .spinner{width:14px;height:14px;border-width:2px}.vp-target-stuck{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:34;display:flex;align-items:center;gap:10px;max-width:calc(100% - 24px);box-sizing:border-box;padding:8px 12px;border-radius:12px;background:rgba(7,11,14,.86);color:#fff;font-size:13px;line-height:1.3}.vp-target-retry{border:1px solid #ffffff59;border-radius:999px;background:#fff;color:#111;padding:6px 12px;font-family:inherit;font-weight:600;font-size:13px;cursor:pointer;white-space:nowrap}</style>
