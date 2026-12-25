<script setup lang="ts">
/**
 * In-page player area: the PRO paywall for free users, access-check states and,
 * once a source is ready, an optional in-browser fallback. The primary
 * «▶ Смотреть» (KINOSOTA Player) lives in the detail info block.
 *
 * Browsers decode only a baseline of codecs; KINOSOTA Player decodes all of
 * them. When the selected release names codecs this browser lacks, or the
 * video fails / plays without picture or sound, this window shows the
 * incompatibility notice with «Продолжить в KINOSOTA Player» (the app opens by itself);
 * its ✕ closes the notice and leaves the viewer on the page.
 *
 * The video box keeps the 16:9 proportions of the ready card before, during and
 * after the stream starts. «Смотреть в браузере» starts the KINOSOTA intro at once;
 * the film warms up muted underneath (muted autoplay is never blocked, so there is no
 * second click) and, only once it really shows moving frames, the intro cross-dissolves
 * into it while the intro sound fades out and the film sound in. A slow torrent never
 * shows black: the intro holds its final picture until the film takes over.
 *
 * The intro always plays at least MIN_INTRO_MS (5 s), even when the film is ready at once; its maximum
 * is the clip itself (a slow stream keeps it running naturally).
 *
 * Ads (Ad Studio «torrent_browser»): the plan is requested and the pre-roll prepared at the click,
 * in parallel with the stream ticket. Once the intro ran its 5 s and the pre-roll is prepared (or the
 * film has its first frames), the film holds paused and muted and the intro dissolves into the pre-roll:
 * Intro → Pre-roll → film. The intro layer is then done: after the ad the film starts with sound at
 * once, never through the intro again. Without an ad the intro dissolves straight into the film.
 *
 * Zero-Gap: with a pre-roll the intro runs exactly its 5 s, then the warmed-up ad (first frames decoded)
 * starts WITH sound and the intro dissolves (900 ms) only once the ad picture really moves (`playing`).
 * Without a pre-roll the intro runs at least 5 s and simply plays on until the film has decoded its first
 * frames, then dissolves straight into it. No «Загрузка рекламы…» caption under the intro.
 * A 403 on the ticket (torrents for PRO only) opens the PRO checkout.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { routerKey } from 'vue-router'
import { ApiError } from '@/api/client'
import { Globe } from 'lucide-vue-next'
import CinemaIntro from './CinemaIntro.vue'
import AdPlaybackContainer from './AdPlaybackContainer.vue'
import TorrentPlaybackSubscription from './TorrentPlaybackSubscription.vue'
import { isProRequired } from '@/lib/accessErrors'
import PlaybackCompatibility from './PlaybackCompatibility.vue'
import PlaybackUnavailable from './PlaybackUnavailable.vue'
import { torrentPlaybackApi, type MobilePlaybackTicketOptions, type PlaybackTicket, type StreamChoice, type TorrentPlaybackStatus } from '@/api/torrents'
import { codecList, containerRisk, isMobileBrowser, missingPicture, soundWatcher, unsupportedCodecs, type CodecRisk, type CompatibilityIssue } from '@/lib/browserCodecs'
import { detectMobilePlatform, type MobilePlaybackSelection } from '@/lib/mobilePlaybackPath'
import { pictureWatcher } from '@/lib/mobileCompat'
import { hlsPrewarm } from '@/lib/hlsPrewarm'
import { isSmartTvClient } from '@/lib/tvClient'
import { VEIL_SAFETY_MS, createStageVeil, type StageVeil } from '@/lib/stageVeil'
import { StreamRecovery, isFinalRecoveryError, recoverableMediaError, resumeTarget, type RecoveryAttempt, type RecoveryResult } from '@/lib/streamRecovery'
import { DISSOLVE_MS, FILM_WAIT_LIMIT_MS, MIN_INTRO_MS, createIntroGate, fadeInFilm, firstFrameWatcher, holdWarm, introClock, introConfig, introEnabledFor, introRemaining, loadIntroConfig, prefersReducedMotion, type IntroGate } from '@/lib/cinemaIntro'
// TZ «unified mobile player» (phones only): the shared stage orchestrator, the gain manager and the stage log.
import { AFTER_AD_FILM_LIMIT_MS, INTRO_AD_PENDING_MAX_MS, createFailoverFunnel, createPhoneIntroGate, createSeekGuard, createSeekIndicator, createStageFlow, hlsFailureFatal, hlsStartFails, hlsStartIssue, phoneReleaseVerdict, probeHlsStart, stageLog, watchFrameMotion, withVideoCodecs, type PhoneIntroGate, type ReleaseMedia } from '@/lib/mobileStageFlow'
import { INTRO_FADE_OUT_MS, unlockStageAudio, isFadingIn, releaseStageAudio, retainStageAudio } from '@/lib/mobileAudioFade'
// iOS phones (0.5.7.11): the intro's audio-only file is fetched + decoded when the page opens, ready at the ▶ tap.
import { warmIntroAudio } from '@/lib/introBufferAudio'
const props = withDefaults(defineProps<{
  access: boolean | null
  accessError: boolean
  /** 0.5.8: why access is false: 'sign_in' (a guest: sign-in invite) or 'pro'. The PRO screen only for 'pro'. */
  accessReason?: 'ok' | 'sign_in' | 'pro'
  poster?: string
  kind: 'movie' | 'tv'
  tmdbId?: number
  torrentStatus?: TorrentPlaybackStatus
  /** Selected source is prepared (wins over torrentStatus when given). */
  ready?: boolean
  choice?: StreamChoice
  /**
   * Mobile `?a=N`: 1-based audio track the node leads the stream with (BrowserPlan.audioOrdinal).
   * null/1 leave the ticket URL untouched, so PC and Smart TV streams never change.
   */
  audioOrdinal?: number | null
  /** R2 mobile-only path from useTorrentWatch; null for desktop and Smart TV clients. */
  mobilePlaybackPath?: MobilePlaybackSelection | null
  /**
   * 0.6.1 SEL-1a (phones on the node's HLS only): 'auto' = the viewer chose nothing, the server picks the compatible
   * release with the fastest first frame; 'manual' = the viewer's own pick, never replaced. Desktop / TV: unused.
   */
  selection?: 'auto' | 'manual' | null
  /** Release name of the selected source: the codecs it names are checked against this browser. */
  sourceTitle?: string
  /**
   * Sound of the track the browser plays, read from the file: '' plays (AAC/MP3), a codec label
   * («Dolby Digital (AC-3)») when the browser drops it, null/undefined unknown (the title decides).
   */
  audioRisk?: string | null
  /**
   * The chosen voice is not the first track of any ready release of the chosen quality: the browser
   * plays the file's first track «playing» (🌐 when «browser»: it sounds here) and the banner under
   * the player hands the chosen voice «wanted» to KINOSOTA Player.
   */
  voiceNotice?: { wanted: string; playing: string; browser?: boolean } | null
  /** Which release the browser opens for the chosen voice, shown under «Смотреть в браузере». */
  browserNote?: string
  /** KINOSOTA Player hand-off state, owned by the detail page. */
  launchBusy?: boolean
  launchMessage?: string
  launchError?: string
  /** Phones: server facts of the selected file (`file_name`, `video_codec`, `video_bit_depth`…; absent = unknown). */
  sourceMedia?: ReleaseMedia | null
  /**
   * 0.5.7.12 phones (useTorrentWatch.phoneAlternative): what the list offers instead of the shown release — the
   * notice then never promises «выберите ниже другое качество» when there is none. null: unknown (old text).
   */
  phoneAlternative?: 'ready' | 'candidate' | 'none' | null
}>(), { poster: undefined, tmdbId: undefined, torrentStatus: undefined, ready: undefined, choice: undefined, mobilePlaybackPath: null, sourceTitle: undefined, audioRisk: undefined, voiceNotice: null, browserNote: '', launchBusy: false, launchMessage: '', launchError: '', sourceMedia: null, phoneAlternative: null })
/** «silent»: the browser played the stream without sound — the page drops that release's browser badge. */
const emit = defineEmits<{retry: []; desktop: []; silent: [kind: 'audio']; prestart: []; 'sign-in': [] }>()

const streamUrl = ref<string | null>(null)
/** Phone/tablet: no «KINOSOTA Player» prompts (there is no desktop player on a phone). */
const mobile = isMobileBrowser()
const usingHls = ref(false)
const hlsFallbackUsed = ref(false)
/** Banner over a progressive fallback of the phone's HLS path (hlsFallbackText); '' when none. */
const hlsNotice = ref('')
const mobileHlsAllowed = computed(() => mobile && !isSmartTvClient() && !!props.mobilePlaybackPath)
const mobilePlatform = computed(() => mobileHlsAllowed.value ? detectMobilePlatform() : 'desktop')
const usingAndroidHls = computed(() => mobileHlsAllowed.value && mobilePlatform.value === 'android' && usingHls.value)
/** 0.5.7.12: the phone stage of a torrent (never desktop, never the Smart TV portal). */
const phoneUi = mobile && !isSmartTvClient()
/**
 * 0.5.7.13 iPhone (TZ «mobile zero-delay startup» факт 2): the film's <video> never decodes under the intro — the rule of
 * the clean Telegram player (VideoPlayer filmPreload, no autoplay under the intro). The 0.5.7.12 INTRO_QUIET_MS pause is
 * gone: nothing of the network waits — the ticket, the HLS probe (plain fetch: playlist, init / first segment headers,
 * no decoder) and `/ads/prepare` all start at the tap. The decoder is released when the intro leaves: Intro → Ad (the
 * film is paused and buffers under the ad), Intro → Film (preload auto + play() at once, never waiting for frames).
 */
const decoderHeld = ref(false)
/** This start holds the decoder (iPhone stage with an intro): its no-ad exits start the film themselves. */
let decoderHoldStart = false
const filmPreload = computed(() => (decoderHeld.value ? 'metadata' : 'auto'))
function releaseDecoder() {
  if (!decoderHeld.value) return
  decoderHeld.value = false
  stageLog('film:decoder', { surface: 'torrent', held: false })
}
/** 0.5.7.12 phones: the server's / player's own sentence on a busy / timeout / limit notice. */
const issueMessage = ref('')
type HlsInstanceLike = {
  loadSource: (url: string) => void
  attachMedia: (element: HTMLVideoElement) => void
  destroy: () => void
}
let activeHls: HlsInstanceLike | null = null
const currentTicket = ref<PlaybackTicket | null>(null)
/** The ticket URL with `a=N` for a non-first voice (mobile only, see props.audioOrdinal). */
function withAudio(url: string, ordinal: number | null | undefined = props.audioOrdinal): string {
  let parsed: URL
  try { parsed = new URL(url, window.location.href) } catch { return url }
  const had = parsed.searchParams.get('a')
  const want = ordinal && ordinal > 1 ? String(ordinal) : null
  if (had === want) return url
  if (want) parsed.searchParams.set('a', want)
  else parsed.searchParams.delete('a')
  return parsed.toString()
}
function withHlsOptions(url: string, ordinal: number | null | undefined, caps: string, start?: number | null): string {
  let parsed: URL
  try { parsed = new URL(url, window.location.href) } catch { return url }
  parsed.searchParams.delete('a')
  parsed.searchParams.delete('caps')
  parsed.searchParams.delete('start')
  if (ordinal && ordinal > 1) parsed.searchParams.set('a', String(ordinal))
  parsed.searchParams.set('caps', caps)
  if (start && start > 0) parsed.searchParams.set('start', String(Math.floor(start)))
  // Phones (Блок Г п.2.3): the video codecs this phone decodes; the node answers 415 for any other.
  return mobile ? withVideoCodecs(parsed.toString()) : parsed.toString()
}
function destroyHls() {
  const current = activeHls
  activeHls = null
  try { current?.destroy() } catch { /* stop/unmount can race hls.js teardown */ }
}
/**
 * HLS landing (TZ §2 step 2): render_playlist() of kinomap/node 2.4.0 carries no #EXT-X-START, so
 * every HLS source starts at segment 0 unless the player seeks. hls.js gets `startPosition` (a new
 * instance per source, see loadAndroidHls); WebKit's native HLS is seeked at loadedmetadata and the
 * guard below re-seeks (twice at most) when the first real frames show it snapped back elsewhere.
 */
const HLS_LANDING_SLACK_S = 3
let hlsLanding: { at: number; tries: number } | null = null
/**
 * Phones (TZ «mobile Safari» Block 4 п.2; 0.6.1 WEB-1f): the second the player itself last moved `currentTime` to
 * (landing, reopen, nudge). Only the next `seeking` AT that second is the player's own; any other `seeking` is the
 * viewer's, also within the same second (no blind time window): the landing guard then stops pulling the film back.
 */
let ownSeekTo: number | null = null
function markOwnSeek(at: number) { ownSeekTo = Number.isFinite(at) ? at : null }
/** Consumes the mark: true only for the `seeking` the player's own `currentTime` set caused. */
function isOwnSeeking(v: HTMLVideoElement): boolean {
  const at = ownSeekTo
  ownSeekTo = null
  return at !== null && Number.isFinite(v.currentTime) && Math.abs(v.currentTime - at) <= 1
}
function resumeAfterSourceChange(el: HTMLVideoElement, at: number, wasPlaying: boolean) {
  hlsLanding = at > 0 ? { at, tries: 0 } : null
  const resume = () => {
    if (at > 0) { markOwnSeek(at); try { el.currentTime = at } catch { /* seek once metadata is available */ } }
    if (wasPlaying) void el.play().catch(() => {})
  }
  el.addEventListener('loadedmetadata', resume, { once: true })
}
function checkHlsLanding(el: HTMLVideoElement) {
  const landing = hlsLanding
  if (!landing) return
  if (!usingHls.value) { hlsLanding = null; return }
  if (el.seeking || el.readyState < 2) return
  if (Math.abs(el.currentTime - landing.at) <= HLS_LANDING_SLACK_S || landing.tries >= 2) { hlsLanding = null; return }
  landing.tries += 1
  markOwnSeek(landing.at)
  try { el.currentTime = landing.at } catch { hlsLanding = null }
}
/** The voice the props ask for: the HLS ordinal on the phone's HLS path, else the progressive `?a=N`. */
function wantedOrdinal(): number | null | undefined {
  return mobileHlsAllowed.value && props.mobilePlaybackPath?.mode === 'hls' ? hlsOrdinal() : props.audioOrdinal
}
/**
 * 0.6.1 SEL-1b: the ordinal of the planned voice in the release the server picked on an automatic start (its track
 * order may differ from the page's release); null = the page's own plan. Kept for the re-tickets of that release.
 */
let ticketOrdinal: number | null = null
function hlsOrdinal(): number | undefined {
  return ticketOrdinal ?? props.mobilePlaybackPath?.audioOrdinal
}
/** The phone should be on HLS for the current voice (and this launch has not fallen back already). */
function hlsWanted(): boolean {
  return mobileHlsAllowed.value && !hlsFallbackUsed.value && props.mobilePlaybackPath?.mode === 'hls'
}
/**
 * A voice switch on a phone that involves HLS, always resumed at the same second: the ticket's HLS
 * URL for the new track (a fresh hls.js instance starting at that second), the progressive URL when
 * the new voice needs no HLS, or — a launch that started progressive — a fresh ticket asking for HLS.
 */
async function switchMobileSource(el: HTMLVideoElement, at: number, wasPlaying: boolean): Promise<void> {
  const id = launchId
  const ticket = currentTicket.value
  if (!ticket) return
  const wantHls = hlsWanted()
  if (wantHls && !(ticket.hls_available && ticket.hls_url)) {
    let fresh: PlaybackTicket
    try {
      const choice = { ...(props.choice ?? {}), ...(playingSourceId ? { source_id: playingSourceId } : {}) }
      fresh = await requestPlaybackTicket(choice, at)
    } catch { return /* keep the progressive stream that plays now */ }
    if (id !== launchId) return
    resumeAfterSourceChange(el, at, wasPlaying)
    await setTicketSource(fresh, id, at)
    if (id === launchId && !usingAndroidHls.value) { try { el.load() } catch { /* jsdom */ } }
    return
  }
  const next = wantHls
    ? withHlsOptions(ticket.hls_url!, wantedOrdinal(), props.mobilePlaybackPath?.caps ?? '', at)
    : withAudio(ticket.stream_url, wantedOrdinal())
  if (next === streamUrl.value) return
  resumeAfterSourceChange(el, at, wasPlaying)
  usingHls.value = wantHls
  streamUrl.value = next
  if (wantHls && mobilePlatform.value === 'android') {
    await nextTick()
    if (id !== launchId) return
    if (!(await loadAndroidHls(next, id, at)) && id === launchId) await fallbackHlsToProgressive(id, -1)
    return
  }
  destroyHls()
  await nextTick()
  if (id === launchId) { try { el.load() } catch { /* jsdom */ } }
}
watch(() => [props.audioOrdinal ?? null, props.mobilePlaybackPath?.mode ?? null, props.mobilePlaybackPath?.audioOrdinal ?? null, props.mobilePlaybackPath?.caps ?? null] as const, () => {
  ticketOrdinal = null   // the viewer changed the voice: the page's plan again
  const el = video.value
  const current = streamUrl.value
  if (!el || !current) return
  const at = el.currentTime
  if (mobileHlsAllowed.value && currentTicket.value && (usingHls.value || hlsWanted())) {
    void switchMobileSource(el, at, !el.paused)
    return
  }
  const next = withAudio(current, wantedOrdinal())
  if (next === current) return
  // Progressive Release 1 voice switches retain their existing reload and resume behavior.
  const resume = () => {
    if (at > 0) { try { el.currentTime = at } catch { /* not seekable yet */ } }
    void el.play().catch(() => {})
  }
  el.addEventListener('loadedmetadata', resume, { once: true })
  streamUrl.value = next
})
/** Background read-ahead of the held film (holdFilm), aborted on play / reset / unmount. */
let holdAbort: AbortController | null = null
const streamError = ref('')
const streamLoading = ref(false)
/** From «Смотреть в браузере» until the video really plays; cleared on an error or stop. */
const launching = ref(false)
/** The intro clip is over and the film's frames are still not there: the only text the launch screen ever shows (as VideoPlayer). */
const waitingFilm = ref(false)
/** A fresh intro for every start: it restarts from its first frame with full sound. */
const introKey = ref(0)
const root = ref<HTMLElement | null>(null)
/**
 * Phones (TZ «mobile player redesign», Blocks А/Г): ONE 16:9 stage at the top of the title page — the
 * backdrop with ▶ before the start, then Intro → Pre-roll → Film → Mid-roll → Film → Post-roll, every joint
 * through the black veil (`.tv-veil` pattern: fade out → switch under black → fade in on the first frame).
 * Desktop never creates a veil and keeps its layout and cross-dissolves.
 */
const veil: StageVeil | null = mobile ? createStageVeil() : null
/** Phones: the prestart backdrop stays over the stage while the veil fades in after the tap. */
const stageHold = ref(false)
/** Phones: the intro overlay stays on screen (film already on) until the veil covers it. */
const overlayHold = ref(false)
/** Phones: nothing runs on the stage yet (backdrop + ▶). */
const prestart = computed(() => !streamUrl.value && !launching.value && !starting.value)
/**
 * Phones (TZ «mobile Safari» Block 2 п.2): the stage of the sequential scene, as on the Smart TV player —
 * prestart → intro → preroll → film (→ break: mid / post-roll → film) → prestart; `notice` for an honest
 * decode notice. Derived from the launch state, so it can never disagree with it; the native controls of the
 * film exist only in `film` (never over the backdrop, the intro or an ad).
 */
type MobileStage = 'prestart' | 'intro' | 'preroll' | 'film' | 'break' | 'notice'
const stage = computed<MobileStage>(() => {
  if (issue.value || pickedFatal.value || unavailable.value) return 'notice'
  if (adsRef.value?.active) return launching.value ? 'preroll' : 'break'
  if (starting.value || stageHold.value || (launching.value && !introGone.value) || overlayHold.value) return 'intro'
  if (launching.value) return 'preroll'
  return streamUrl.value ? 'film' : 'prestart'
})
/** A black veil never stays up longer than this, whatever went wrong (the stage is never stuck black). */
const VEIL_STUCK_MS = 10000
let veilGuard: ReturnType<typeof setTimeout> | undefined
let stageSafety: ReturnType<typeof setTimeout> | undefined
/** Phones: the intro of this start reported its first frame. */
let introPlaying = false
/** Phones: Intro → Film is fading into black right now. */
let revealing = false
const video = ref<HTMLVideoElement | null>(null)
/** Ads for torrent streams in the browser (Ad Studio surface «torrent_browser»): Intro → Pre-roll → film. */
const adsRef = ref<InstanceType<typeof AdPlaybackContainer> | null>(null)
const adSeason = computed(() => props.kind === 'tv' ? props.choice?.season ?? undefined : undefined)
const adEpisode = computed(() => props.kind === 'tv' ? props.choice?.episode ?? undefined : undefined)
/** The opening ad phase is over (pre-roll played / skipped, or no ad): the film may start with sound. */
const adsSettled = ref(false)
/** The film has frames and waits, paused and muted, for the pre-roll: the ad container may play now. */
const adsRequested = ref(false)
/** A fresh plan for every start (a new click is a new viewing). */
const adKey = ref(0)
/** The ad service gets this long to start an ad once the film is ready; then the film goes on without it. */
const AD_WAIT_MS = 5000
let adWait: ReturnType<typeof setTimeout> | undefined
/** A refused autoplay hands the film its own controls only after the intro minimum. */
let refusedHold: ReturnType<typeof setTimeout> | undefined
/** An ad that is on but never reports `playing` (a stall) gets the screen after this long anyway. */
const AD_REVEAL_GRACE_MS = 4000
let adReveal: ReturnType<typeof setTimeout> | undefined
/** When the intro of this start began: it gives way no earlier than MIN_INTRO_MS after it. */
let introStart = 0
let introHold: ReturnType<typeof setTimeout> | undefined
/** Intro rule: the 5 s minimum counts only when the film's frames are ready at the mark; else the clip plays to its end. */
let introGate: IntroGate | null = null
let clipEnded = false
/** An intro that ended and still has no film after this long gives way to the error message. */
let filmLimit: ReturnType<typeof setTimeout> | undefined
/** The film reached its first moving frames (it may be held paused under the intro since). */
let filmWarm = false
/** The pre-roll took over the screen: the intro layer is done for this start and never comes back. */
const introGone = ref(false)
const router = inject(routerKey, null)
const isPlayable = computed(() => props.ready !== undefined ? props.ready : props.torrentStatus === 'playable' || props.torrentStatus === 'partial')
/** Phones: the top 16:9 stage is always there (backdrop + status while the release is being prepared). */
const visible = computed(() => mobile || props.access !== true || props.accessError || isPlayable.value)
/**
 * What this browser cannot play, asked of the browser itself: a file format it cannot open, the
 * video codecs named by the release, and for the sound the codec of the track the browser plays
 * when it is known from the file (the title otherwise). Empty: the film plays here with sound.
 */
const risks = computed<CodecRisk[]>(() => {
  const container = containerRisk(props.sourceTitle)
  const hlsPath = mobileHlsAllowed.value && props.mobilePlaybackPath?.mode === 'hls'
  const named = [...(!hlsPath && container ? [container] : []), ...unsupportedCodecs(props.sourceTitle).filter((risk) => !hlsPath || risk.kind === 'video')]
  if (props.audioRisk === null || props.audioRisk === undefined) return named
  const video = named.filter((r) => r.kind === 'video')
  return !hlsPath && props.audioRisk ? [...video, { label: props.audioRisk, kind: 'audio' }] : video
})
/**
 * Phones (TZ «unified mobile player» Блок Г п.1): HLS-solvable risks (MKV / MP4 + H.264 / HEVC on the node's HLS
 * path) give no warning; a release this phone can never show (AVI / TS…, VC-1 / MPEG-2 / XviD, an undecodable
 * AV1 / HEVC, 10-bit H.264) shows the honest notice on ▶ at once: no intro, no ticket, no /ads/prepare.
 */
const phoneVerdict = computed(() => (mobile && !isSmartTvClient() && (props.sourceTitle || props.sourceMedia)
  ? phoneReleaseVerdict({ name: props.sourceTitle, media: props.sourceMedia, hlsPath: mobileHlsAllowed.value && props.mobilePlaybackPath?.mode === 'hls' })
  : null))
/** Phones: per-start state shared with the Telegram player (first bytes, fatal reason, joint markers). */
const flow = createStageFlow('torrent')
/**
 * Phones (Блок Б п.1): the intro-exit decision of the shared module (>= 5 s AND first bytes; cold at the mark → the whole
 * clip, then the first bytes / an error / the time limit). Desktop keeps createIntroGate.
 */
let phoneGate: PhoneIntroGate | null = null
/**
 * Phones: `/ads/prepare` (an `ad_deliveries` row). 0.5.7.13: allowed in the ▶ tap itself (t = 0, startPlayback) — the
 * later calls below (probe / metadata / frames / intro exit) are no-ops kept for the desktop-free shared flow log.
 */
const adPrepareAllowed = ref(!mobile)
function allowAdPrepare(source: string) {
  if (!mobile || adPrepareAllowed.value || !launching.value) return
  adPrepareAllowed.value = true
  flow.allowPrepare()
  stageLog('ad:prepare-allowed', { surface: 'torrent', source })
}
/**
 * Phones (Блок Г п.1): the picked release can never show its picture on this phone — the honest notice is in the stage
 * already on the selection screen, before ▶ (no intro, no ticket, no ad). ✕ on it hides it for this pick.
 */
const pickDismissed = ref('')
const pickKey = computed(() => `${JSON.stringify(props.choice ?? {})}|${props.sourceTitle ?? ''}|${props.sourceMedia?.file_name ?? ''}`)
const pickedFatal = computed(() => mobile && !issue.value && prestart.value && !!phoneVerdict.value?.fatal && pickDismissed.value !== pickKey.value)
const shownIssue = computed(() => issue.value ?? (pickedFatal.value ? { kind: (phoneVerdict.value?.reason === 'unavailable' ? 'unavailable' : 'format') as CompatibilityIssue, stopped: true } : null))
/** Phones: «Загрузка фрагмента…» over the film after ~600 ms of waiting / seeking (Блок В п.3). */
const seekLoading = ref(false)
const seekIndicator = createSeekIndicator((on) => { seekLoading.value = on })
/** 0.6.0 phones: isolates HLS seeking from frozen-frame failover and ticket-killing refreshes. */
const seekGuard = createSeekGuard()
/** 0.6.0 phones: bounded re-check after MIN_INTRO_MS if ad plan/prepare is still 'pending'. */
let adPendingCap: ReturnType<typeof setTimeout> | undefined
function onWaiting() { if (mobile && filmPlayed) seekIndicator.wait() }
/** Phones: the intro's sound fades out (gain) together with the black veil before the pre-roll takes over. */
const introRef = ref<{ end?: () => Promise<void> } | null>(null)
function fadeIntroForBreak(): Promise<void> | undefined {
  if (!launching.value || introGone.value) return undefined
  flow.mark('intro:fade-out', { to: 'ad', ms: INTRO_FADE_OUT_MS })
  return introRef.value?.end?.()
}
const riskText = computed(() => codecList(risks.value))
/** The viewer chose the browser despite the warning for this source. */
const riskAccepted = ref(false)
/** The browser failed to decode (stream stopped) or silently lost picture / sound (video paused). */
const issue = ref<null | { kind: CompatibilityIssue; stopped: boolean }>(null)
/**
 * Desktop only: the codec warning before the start. Phones start on the FIRST tap (TZ Block Б) — a real
 * decode failure then shows one honest notice inside the 16:9 stage instead.
 */
const warnBefore = computed(() => !mobile && risks.value.length > 0 && !riskAccepted.value)
/** The notice names the voice problem (the codecs, when any, come first). */
const noticeVoice = computed(() => props.voiceNotice ?? null)
let ignoreSilent = false
/** Bumped by every start and stop: a ticket that arrives late never starts a stale stream. */
let launchId = 0
/** Intro switched off in the admin: no intro layer, the film's sound starts at full volume on its first frames. */
let introOn = true
/** Autoplay was refused although the film's metadata arrived: its bytes are there, only play() is not allowed. */
let refusedReady = false
/** Phones: the film's first bytes (HLS probe) open the gate for a ready pre-roll (the film buffers under the ad); Intro → Film still waits for a decoded frame. */
const filmReady = () => filmWarm || refusedReady || (mobile && flow.bytesReady && adsRef.value?.preroll === 'ready')
const sound = soundWatcher(4)
/**
 * Phones: the picture is judged only on real playback (TZ Block 2 п.3) — never at `loadedmetadata`, where
 * iOS native HLS reports videoWidth 0 before its first decoded frame.
 */
const picture = pictureWatcher(2.5)
const frames = firstFrameWatcher()
/** The film warms up muted under the intro; the dissolve brings its sound in. */
const filmMuted = ref(true)
/** The browser paused the film for turning audible on its own: it plays on muted, one tap brings the sound. */
const soundLocked = ref(false)
/**
 * Phones (TZ §2 п.1): the player box with the film <video> and the ad <video> appears at the Play tap,
 * before any network answer, so both elements can be unlocked inside that tap (unlockMedia).
 */
const starting = ref(false)
/**
 * 0.5.9 phones (TZ torrent liveness / failover): the film's frames really move (rVFC → webkitDecodedFrameCount →
 * videoWidth / readyState / currentTime, mobileStageFlow.watchFrameMotion). Only then does the film get its own
 * controls; until then a black cover (spinner, or ▶ when autoplay was refused) hides the <video>, so the raw
 * crossed-out Play of a failed start is never on screen.
 */
const framesMoving = ref(false)
/** 0.5.9 phones: autoplay was refused after the hand-over — the cover offers our own ▶ instead of the native one. */
const tapToPlay = ref(false)
/** 0.5.9 phones: the failover funnel ran dry (or no live alternative): the honest «unavailable» text, '' = none. */
const unavailable = ref('')
/**
 * Called from the Play tap on phones, before startPlayback awaits anything: right after Vue mounts the
 * player box (same task, the tap's microtask checkpoint) `load()` under the user gesture lifts the
 * «gesture required» restriction of the film and the ad elements (WebKit, Android WebView), so the
 * pre-roll and the dissolve into the film later start with sound from a timer.
 */
/** A fresh ad plan per start (the keyed container is created anew). */
function resetAds() {
  adsSettled.value = false
  adsRequested.value = false
  // Phones: the pre-mounted container (and its unlocked ad <video>) is restarted, never re-created.
  if (!mobile) adKey.value++
}
function unlockMedia() {
  try { video.value?.load() } catch { /* jsdom */ }
  adsRef.value?.unlock?.()
}
function validStartSeconds(seconds?: number | null): number | undefined {
  if (!Number.isFinite(seconds) || !seconds || seconds <= 0) return undefined
  return Math.min(86400, Math.max(1, Math.floor(seconds)))
}
function ticketMobileOptions(seconds?: number | null, failoverFrom?: string[] | null, launch = false): MobilePlaybackTicketOptions | undefined {
  // 0.5.9: `failover_from` exists only in this mobile branch (phones; never desktop, TV or the Telegram player).
  const failover = phoneUi && failoverFrom?.length ? { failover_from: failoverFrom.slice(0, 2) } : {}
  if (!mobileHlsAllowed.value) return failover.failover_from ? failover : undefined
  const start = validStartSeconds(seconds)
  if (!hlsFallbackUsed.value && props.mobilePlaybackPath?.mode === 'hls') {
    // 0.6.1 SEL-1a: only a start / failover ticket says how the release was chosen; the re-tickets of the release
    // already playing (reconnect, seek) pin it by its id, exactly as before.
    const selection = launch && props.selection
      ? { selection: props.selection, ...(props.selection === 'auto' ? { audio_ordinal: props.mobilePlaybackPath.audioOrdinal } : {}) }
      : {}
    return { mobile_hls: true, needs_transcode: props.mobilePlaybackPath.needsTranscode, ...(start ? { start_seconds: start } : {}), ...failover, ...selection }
  }
  return start || failover.failover_from ? { ...(start ? { start_seconds: start } : {}), ...failover } : undefined
}
function requestPlaybackTicket(choice: StreamChoice, seconds?: number | null, failoverFrom?: string[] | null, launch = false): Promise<PlaybackTicket> {
  const mobileOptions = ticketMobileOptions(seconds, failoverFrom, launch)
  return mobileOptions
    ? torrentPlaybackApi.playbackTicket(props.kind, props.tmdbId!, choice, undefined, mobileOptions)
    : torrentPlaybackApi.playbackTicket(props.kind, props.tmdbId!, choice)
}
/** 0.6.1 SEL-1b: the server's ordinal for the release it picked on an automatic start; null keeps the page's plan. */
function autoTicketOrdinal(ticket: PlaybackTicket): number | null {
  return ticket.selection === 'auto' && typeof ticket.audio_ordinal === 'number' && ticket.audio_ordinal > 0 ? ticket.audio_ordinal : null
}
async function loadAndroidHls(url: string, id: number, resume = 0): Promise<boolean> {
  const el = video.value
  if (!el) return false
  try {
    // This is the sole runtime import site. Desktop and TV never execute this mobile-only branch.
    const Hls = (await import('hls.js')).default
    if (id !== launchId || !usingHls.value) return true
    if (!Hls.isSupported()) return false
    // A new instance per source: hls.js re-applies its *configured* startPosition on loadSource(),
    // so a reused instance would fetch segment 0 first after a voice switch or a reconnect.
    destroyHls()
    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 60,
      maxBufferLength: 24,
      // 0.6.1 (WEB-1, TZ section 5): explicit modern load policies instead of the legacy fragLoading* knobs. A cold
      // torrent segment may take up to 45 s at the node: TTFB 50 s, one request at most 65 s (the web final limit),
      // and one bounded cycle of up to 4 requests (pauses 1/2/4 s) so 504,504,504,200 passes without a new Hls.
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 50_000,
          maxLoadTimeMs: 65_000,
          timeoutRetry: { maxNumRetry: 1, retryDelayMs: 1_000, maxRetryDelayMs: 1_000 },
          errorRetry: { maxNumRetry: 3, retryDelayMs: 1_000, maxRetryDelayMs: 4_000, backoff: 'exponential' },
        },
      },
      manifestLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 20_000,
          maxLoadTimeMs: 30_000,
          timeoutRetry: { maxNumRetry: 1, retryDelayMs: 1_000, maxRetryDelayMs: 1_000 },
          errorRetry: { maxNumRetry: 2, retryDelayMs: 1_000, maxRetryDelayMs: 4_000, backoff: 'exponential' },
        },
      },
      startPosition: resume > 0 ? resume : -1,
    })
    activeHls = hls as unknown as HlsInstanceLike
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (id !== launchId || !data.fatal || activeHls !== (hls as unknown as HlsInstanceLike)) return
      onHlsFatal(id, Number((data as { response?: { code?: unknown } }).response?.code) || 0)
    })
    hls.loadSource(url)
    hls.attachMedia(el)
    return true
  } catch {
    return false
  }
}
/**
 * A fatal hls.js error (Android). 415 is the node refusing the video codec; a failing reconnect
 * attempt goes back to the recovery controller; a stream that already played reconnects like the
 * progressive one; a start that never played falls back to progressive `?a=N` with the banner.
 */
function onHlsFatal(id: number, status: number) {
  if (status === 415) { void hlsStartFailed(id, 415); return }
  if (settleAttempt) { finishAttempt(false); return }
  if (filmPlayed) {
    if (recovery.busy) return
    const v = video.value
    logRecovery('stream dropped', { reason: 'hls', code: status, position: v ? Math.round(v.currentTime) : null })
    if (recovery.trigger('error')) { reconnecting.value = true; return }
  }
  void hlsStartFailed(id, status)
}
/** The HTTP status of the HLS playlist (WebKit's native HLS reports no status of its own); 0: fine / unknown. */
async function hlsPlaylistStatus(url: string | null): Promise<number> {
  if (!url || typeof fetch !== 'function') return 0
  try {
    const response = await fetch(url, { cache: 'no-store', credentials: 'omit' })
    return response.ok ? 0 : response.status
  } catch {
    return 0
  }
}
/**
 * HLS could not start (TZ §1.B/§2 step 2). 415 hls_unsupported_codec — a video codec the node never
 * transcodes — gets the honest message (progressive would not show it either); anything else (422
 * hls_no_index, 503 hls_busy / hls_capacity, 504, network) falls back to progressive with the banner.
 * `status` null: native HLS, the playlist is asked once more for its status.
 */
async function hlsStartFailed(id: number, status: number | null): Promise<void> {
  if (id !== launchId || !usingHls.value || hlsFallbackUsed.value) return
  const code = status ?? await hlsPlaylistStatus(streamUrl.value)
  if (id !== launchId || !usingHls.value || hlsFallbackUsed.value) return
  if (code === 415) {
    stopPlayback()
    issue.value = { kind: 'hls-video', stopped: true }
    return
  }
  // Phones: the node says the source is gone — one honest notice, never a progressive retry.
  if (mobile && (code === 404 || code === 410)) {
    // 0.5.9 phones: after the hand-over the failover funnel tries another release first.
    if (phoneUi && !launching.value && playingSourceId) { void failover(`hls-${code}`); return }
    stopPlayback()
    issue.value = { kind: 'unavailable', stopped: true }
    return
  }
  await fallbackHlsToProgressive(id, code)
}
/** The banner over a progressive fallback: why the phone path is off, and what to do without sound. */
function hlsFallbackText(status: number): string {
  const why = status === 422
    ? 'Эту раздачу не удалось подготовить для телефона — фильм идёт в обычном режиме.'
    : status === 503 || status === 504
      ? 'Режим для телефона сейчас занят — фильм идёт в обычном режиме.'
      : 'Режим для телефона не запустился — фильм идёт в обычном режиме.'
  return `${why} Если нет звука или изображения, выберите другую озвучку или раздачу.`
}
/** iOS / WebKit opens the progressive file only when it is an MP4 (never MKV / TS / AVI). */
function iosProgressiveOk(): boolean {
  return /\.(?:mp4|m4v|mov)\s*$/i.test(String(props.sourceMedia?.file_name || props.sourceTitle || ''))
}
/** iOS (Блок Г п.2.3): after 422 / 503 / 504 (or no HLS slot) a progressive MKV / TS / AVI never goes into <video>. */
function refuseProgressive(status: number, reason?: string | null) {
  stopPlayback()
  // 0.6.1 (WEB-2, TZ section 4): 422 = the node could not index / prepare this file, not an unsupported format.
  if (status === 422) issue.value = { kind: phoneUi ? 'no-index' : 'format', stopped: true }
  // 0.5.7.12 phones: one honest screen inside the stage — a really loaded node (busy) vs a slow / failed start
  // (timeout), never the old «Режим для телефона сейчас занят» text over the poster.
  else if (phoneUi) issue.value = { kind: hlsStartIssue(status, reason), stopped: true }
  else streamError.value = 'Режим для телефона сейчас занят. Повторите попытку через минуту или выберите другую раздачу.'
  stageLog('flow:no-progressive-fallback', { surface: 'torrent', status, reason: reason ?? null })
}
/** Phones: the light HLS start probe under the intro (first bytes, or a fatal 415 / 404 / 410 / 422 at once). */
let hlsProbeAbort: AbortController | null = null
function startHlsProbe(url: string, id: number) {
  hlsProbeAbort?.abort()
  if (!mobile || typeof AbortController !== 'function') return
  const controller = new AbortController()
  hlsProbeAbort = controller
  void probeHlsStart(url, controller.signal).then((result) => {
    // 0.6.1 WEB-1d: the startup probe belongs to the start only — an answer that arrives after the first frame
    // never stops, refuses or fails over a film that already played (TZ section 4: «стартовый probe»).
    if (id !== launchId || controller.signal.aborted || filmPlayed) return
    if (result.state === 'ready') { flow.firstBytes('hls'); allowAdPrepare('hls-probe'); handoff(); return }
    if (result.state !== 'failed' || !result.status) return
    const progressiveOk = mobilePlatform.value !== 'ios' || iosProgressiveOk()
    if (!hlsFailureFatal(result.status, progressiveOk)) {
      // 0.5.7.12: iOS with an MKV / TS / AVI has no progressive way out — a 502 / 503 / 504 of the playlist, the init or
      // the first segment ends the intro now (no ad, no /ads/prepare) and shows the honest screen.
      if (!phoneUi || progressiveOk || !hlsStartFails(result.status)) return
      flow.fatal(`hls-${result.status}`)
      refuseProgressive(result.status)
      return
    }
    // A fatal answer while the intro plays aborts it at once (MIN_INTRO_MS does not apply).
    flow.fatal(`hls-${result.status}`)
    if (result.status === 422) { refuseProgressive(422); return }
    void hlsStartFailed(id, result.status)
  })
}
async function fallbackHlsToProgressive(id = launchId, status = 0): Promise<boolean> {
  if (!usingHls.value || hlsFallbackUsed.value || id !== launchId) return false
  const ticket = currentTicket.value
  if (!ticket) return false
  if (mobilePlatform.value === 'ios' && !iosProgressiveOk()) { refuseProgressive(status); return false }
  hlsFallbackUsed.value = true
  hlsNotice.value = hlsFallbackText(status)
  hlsLanding = null
  const el = video.value
  const at = el && Number.isFinite(el.currentTime) ? Math.max(0, el.currentTime) : 0
  resumeAt = at > 0 ? at : null
  destroyHls()
  usingHls.value = false
  const ordinal = hlsOrdinal() ?? props.audioOrdinal
  streamUrl.value = withAudio(ticket.stream_url, ordinal)
  await nextTick()
  if (id === launchId && el) { try { el.load() } catch { /* jsdom */ } }
  return true
}
async function setTicketSource(ticket: PlaybackTicket, id: number, resume = 0, loadAndroid = true): Promise<void> {
  currentTicket.value = ticket
  const wantsHls = mobileHlsAllowed.value && !hlsFallbackUsed.value && props.mobilePlaybackPath?.mode === 'hls'
  // The backend gave no HLS and this iPhone cannot open the file progressively: the honest screen at once (the intro
  // stops right here, no ad is prepared), with the server's reason (busy vs timeout).
  if (wantsHls && !(ticket.hls_available && ticket.hls_url) && mobilePlatform.value === 'ios' && !iosProgressiveOk()) {
    refuseProgressive(503, ticket.hls_reason ?? null)
    return
  }
  if (wantsHls && ticket.hls_available && ticket.hls_url) {
    const url = withHlsOptions(ticket.hls_url, hlsOrdinal(), props.mobilePlaybackPath?.caps ?? '', resume)
    resumeAt = resume > 0 ? resume : null
    hlsLanding = resume > 0 ? { at: resume, tries: 0 } : null
    usingHls.value = true
    streamUrl.value = url
    // 0.6.1 WEB-1d: no startup probe once the film played (a voice switch / fresh ticket mid-film is not a start).
    if (mobile && !filmPlayed) startHlsProbe(url, id)
    if (loadAndroid && mobilePlatform.value === 'android') {
      await nextTick()
      const loaded = await loadAndroidHls(url, id, resume)
      if (!loaded && id === launchId) await fallbackHlsToProgressive(id, -1)
    }
    return
  }

  // The backend gave no HLS (hls_available: false — no free slot / node without HLS): progressive + banner.
  if (wantsHls && mobilePlatform.value === 'ios' && !iosProgressiveOk()) { refuseProgressive(503, ticket.hls_reason ?? null); return }
  if (wantsHls) { hlsFallbackUsed.value = true; hlsNotice.value = hlsFallbackText(503) }
  destroyHls()
  usingHls.value = false
  if (resume > 0) resumeAt = resume
  const ordinal = wantsHls ? hlsOrdinal() : props.audioOrdinal
  streamUrl.value = withAudio(ticket.stream_url, ordinal)
}
/** Phones: the background HLS warm-up of this start (hlsPrewarm, autoplay refused), aborted by any stop. */
let prewarmAbort: AbortController | null = null
function startHlsPrewarm(url: string) {
  stopHlsPrewarm()
  if (typeof AbortController !== 'function') return
  const controller = new AbortController()
  prewarmAbort = controller
  void hlsPrewarm(url, controller.signal).finally(() => { if (prewarmAbort === controller) prewarmAbort = null })
}
function stopHlsPrewarm() {
  prewarmAbort?.abort()
  prewarmAbort = null
}
/**
 * Phones (TZ «mobile Safari» Block 2 п.1): the admin intro answer is asked for when the page opens, so the
 * Play tap never waits for it (an await inside the tap lets iOS Safari's user gesture expire: the intro
 * then started blocked or without sound). `introAnswered`: that early answer (or its failure) is in.
 */
let introAnswered = false
// Phones (0.5.7.9b): the stage AudioContext lives while this player is mounted (fresh context per page, see VideoPlayer).
if (mobile) { onMounted(retainStageAudio); onBeforeUnmount(releaseStageAudio) }
if (mobile) onMounted(() => { void loadIntroConfig().then((config) => { introAnswered = true; void warmIntroAudio(config) }, () => { introAnswered = true }) })
/** WebKit pauses an autoplayed video that turns audible without a user gesture within a moment. */
const SOUND_GUARD_MS = 250
let soundGuard: ReturnType<typeof setTimeout> | undefined

async function startPlayback(force = false) {
  if (!props.tmdbId || !isPlayable.value || streamLoading.value) return
  if (force) riskAccepted.value = true
  // A release with codecs this browser lacks: the notice is on screen first.
  if (warnBefore.value) return
  // Phones (Блок Г п.1): a release this phone can never show — the notice at once, no intro, no /ads/prepare.
  if (mobile && phoneVerdict.value?.fatal) {
    stopPlayback()
    issue.value = { kind: phoneVerdict.value.reason === 'unavailable' ? 'unavailable' : 'format', stopped: true }
    stageLog('flow:fatal-before-intro', { surface: 'torrent', reason: phoneVerdict.value.reason })
    return
  }
  const id = ++launchId
  // 0.5.9 phones: a start of the viewer (tap, «Повторить», another pick) opens a fresh failover funnel.
  funnel.reset()
  stopFrames()
  unavailable.value = ''
  destroyHls()
  usingHls.value = false
  hlsFallbackUsed.value = false
  hlsNotice.value = ''
  hlsLanding = null
  currentTicket.value = null
  issue.value = null
  issueMessage.value = ''
  streamError.value = ''
  streamLoading.value = true
  decoderHeld.value = false
  decoderHoldStart = false
  // Phones: the box (film + ad elements) mounts at the tap with a fresh ad plan and is unlocked in it;
  // desktop keeps its order (fresh plan once launching, below).
  // The pre-mounted film shell and the stage AudioContext are unlocked synchronously in the tap; the ad element
  // (mounted by this tap) once more on the same task's microtask.
  // The ad container is pre-mounted (manual) on phones: its new plan starts once the props of this start rendered.
  if (mobile) {
    resetAds(); starting.value = true; unlockStageAudio(); unlockMedia(); flow.begin()
    // 0.5.7.13 (TZ «zero-delay startup» п.3.1): `/ads/prepare` runs at t = 0 like the KINOSOTA Player (app.py
    // _prepare_preroll), never after the film's playlist / init / first segment. A rare failed start leaves one idle
    // delivery (the owner's explicit trade-off); the intro and the ad are stopped at once (stopPlayback → halt()).
    adPrepareAllowed.value = true; flow.allowPrepare(); stageLog('ad:prepare-allowed', { surface: 'torrent', source: 'tap' })
    coverStage(id)
    void nextTick(() => { if (id === launchId) adsRef.value?.restart?.() })
  }
  // A known «on» starts the intro at once (the Play click keeps its user gesture); only a cached «off» waits
  // for the fresh admin answer, so a stale tab still sees a newly enabled intro and never reads it half loaded.
  const configured = loadIntroConfig().catch(() => {})
  const cachedOn = introEnabledFor(introConfig.value, 'browser_torrents')
  // Phones: the early answer (onMounted) already decided — the tap never awaits the network.
  if (!cachedOn && !(mobile && introAnswered)) {
    await configured
    if (id !== launchId) return
  }
  starting.value = false
  introOn = introEnabledFor(introConfig.value, 'browser_torrents')
  // iPhone stage with an intro: the film's decoder waits for the intro to leave (see decoderHeld).
  decoderHoldStart = phoneUi && mobilePlatform.value === 'ios' && introOn
  decoderHeld.value = decoderHoldStart
  refusedReady = false
  launching.value = true
  waitingFilm.value = false
  introKey.value++
  introStart = introClock.now()
  clearTimeout(introHold); introHold = undefined
  clearTimeout(adPendingCap); adPendingCap = undefined
  clearTimeout(refusedHold); refusedHold = undefined
  clearTimeout(filmLimit)
  introGate = createIntroGate(introStart)
  phoneGate = mobile ? createPhoneIntroGate(introStart) : null
  clipEnded = prefersReducedMotion() // A still picture has no clip to wait for.
  filmWarm = false
  introGone.value = false
  filmMuted.value = true
  soundLocked.value = false
  clearTimeout(soundGuard)
  clearTimeout(adWait)
  clearTimeout(adReveal)
  if (!mobile) resetAds()
  liftStage(id)
  // The mark decides: the gate latches "film ready or not" exactly at MIN_INTRO_MS.
  if (introOn) introHold = setTimeout(() => { introHold = undefined; handoff() }, MIN_INTRO_MS)
  // The admin switched the intro off meanwhile (fresh answer after a cached «on»): it gives way as if it were off.
  if (cachedOn) void configured.then(() => {
    if (id !== launchId || !launching.value || introGone.value || !introOn || introEnabledFor(introConfig.value, 'browser_torrents')) return
    introOn = false; clearTimeout(introHold); introHold = undefined
    if (decoderHeld.value) {
      releaseDecoder(); decoderHoldStart = false
      const v = video.value
      if (v && streamUrl.value) playFilm(v, () => autoplayRefused(v))
    }
    handoff()
  })
  filmLimit = setTimeout(() => {
    if (id !== launchId || !launching.value || filmWarm || introGone.value) return
    stopPlayback()
    if (phoneUi) { showStartIssue('timeout', 'Фильм слишком долго не начинается — повторите попытку или выберите другое качество.'); return }
    streamError.value = 'Не удалось начать воспроизведение. Повторите попытку.'
  }, FILM_WAIT_LIMIT_MS)
  try {
    const ticket = await requestPlaybackTicket(props.choice ?? {}, undefined, undefined, true)
    // Closed, or another quality / voice / episode was picked meanwhile.
    if (id !== launchId) return
    ticketOrdinal = autoTicketOrdinal(ticket)
    sound.reset()
    picture.reset()
    frames.reset()
    ignoreSilent = false
    resetRecovery()
    playingSourceId = ticket.source_id ?? null
    await setTicketSource(ticket, id)
    if (id === launchId && phoneUi && video.value) watchFrames(video.value)
  } catch (e) {
    if (id !== launchId) return
    launching.value = false
    starting.value = false
    if (isProRequired(e)) {
      // Torrents for PRO subscribers only (the server's TORRENT_PRO_REQUIRED code, 0.5.8): straight to the PRO checkout.
      // Any other 403 (CSRF, Origin, TV slot, 2FA) is a different problem and falls through to its own message.
      streamError.value = 'Просмотр торрентов доступен по подписке PRO.'
      void router?.push('/profile?tab=billing')
      return
    }
    if (e instanceof ApiError && e.status === 409 && e.detail?.code === 'CONCURRENT_STREAM_LIMIT') {
      // Other devices of the account already use every stream: say so instead of a generic failure.
      if (phoneUi) { stopPlayback(); showStartIssue('limit', e.detail.message || ''); return }
      streamError.value = e.detail.message || 'Превышен лимит одновременных просмотров на аккаунте. Остановите просмотр на другом устройстве.'
      return
    }
    if (phoneUi) { stopPlayback(); showStartIssue('timeout', 'Не удалось получить ссылку для воспроизведения — повторите попытку.'); return }
    streamError.value = 'Не удалось получить ссылку для воспроизведения. Повторите попытку.'
  } finally {
    if (id === launchId) streamLoading.value = false
  }
}

/** 0.5.7.12 phones: a start that failed (busy / timeout / limit) — the one honest notice of the stage, with «Повторить». */
function showStartIssue(kind: 'busy' | 'timeout' | 'limit', message = '') {
  issueMessage.value = message
  issue.value = { kind, stopped: true }
}
const retryable = computed(() => phoneUi && !!issue.value && ['busy', 'timeout', 'limit', 'network', 'no-index'].includes(issue.value.kind ?? ''))
/** «Повторить» on that notice: the tap is a user gesture, the whole chain (intro, ticket, probe) runs again.
 *  0.6.1: after the film was shown («network») it continues from that second on the same source, no intro. */
function retryStart() {
  const resumeHere = issue.value?.kind === 'network' && retryAt !== null && !!streamUrl.value
  issue.value = null
  issueMessage.value = ''
  if (resumeHere) { retryNetwork(); return }
  void startPlayback()
}
function stopPlayback() {
  launchId++
  decoderHeld.value = false
  decoderHoldStart = false
  destroyHls()
  usingHls.value = false
  hlsFallbackUsed.value = false
  hlsNotice.value = ''
  hlsLanding = null
  currentTicket.value = null
  resetRecovery()
  clearTimeout(soundGuard)
  clearTimeout(adWait)
  clearTimeout(adReveal)
  clearTimeout(introHold); introHold = undefined
  clearTimeout(adPendingCap); adPendingCap = undefined
  clearTimeout(refusedHold); refusedHold = undefined
  clearTimeout(filmLimit)
  filmWarm = false
  refusedReady = false
  stopFrames()
  waitingFilm.value = false
  introGone.value = false
  adsRequested.value = false
  soundLocked.value = false
  streamUrl.value = null
  streamError.value = ''
  streamLoading.value = false
  launching.value = false
  starting.value = false
  // Phones: any stop ends a transition; the veil fades away over the backdrop / the notice.
  stageHold.value = false
  overlayHold.value = false
  introPlaying = false
  revealing = false
  clearTimeout(stageSafety)
  // Phones: nothing of this start survives the stop (warm-ups, watchers) — the next tap runs the whole chain again.
  if (mobile) { releaseHold(); stopHlsPrewarm(); picture.reset(); clipEnded = false; introGate = null; phoneGate = null; hlsProbeAbort?.abort(); hlsProbeAbort = null; seekIndicator.clear(); seekGuard.reset(); flow.end('stop'); adPrepareAllowed.value = false; adsRef.value?.halt?.() }
  veil?.lift()
}

function reset() {
  releaseHold()
  stopPlayback()
  issue.value = null
  unavailable.value = ''
  riskAccepted.value = false
}

/**
 * Called from the «player is not installed» dialog: the viewer explicitly picked the browser.
 * A release with codecs this browser lacks shows its notice (KINOSOTA Player / browse anyway) first.
 */
async function playInBrowser() {
  // Phones: the stage is at the top of the page — no scroll jump (only when it is entirely out of view).
  if (!mobile) root.value?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  else if ((root.value?.getBoundingClientRect?.().bottom ?? 1) <= 0) root.value?.scrollIntoView?.({ block: 'start' })
  if (warnBefore.value) return
  await startPlayback(true)
}

/**
 * Stream recovery (0.4.9): a film that already played is never closed by a broken stream. An engine
 * error, a premature «ended» (a cut connection) or a frozen position while playing reopen the stream
 * at the last good second (minus RESUME_REWIND_S) with backoff; from the 2nd attempt with a fresh
 * ticket of the same release (source_id pinned: the voice-over never changes). Intro and pre-roll
 * never run again. Only a spent budget or a final refusal shows the «interrupted» message.
 */
const reconnecting = ref(false)
/** The film really plays (intro / pre-roll handed over, frames moving): from now on it is recovered. */
let filmPlayed = false
let resumeAt: number | null = null
/**
 * 0.6.1 (WEB-1, TZ sections 2/4/5): a phone on HLS after the first frame owns every recovery IN PLACE.
 * The viewer's explicit seek target is exact (−3 s only after a drop without a seek), a seek during a busy recovery
 * wins at once, a paused viewer stays paused (frame only, no sound), no fresh ticket and no release switch happen
 * on their own, and one final 65 s limit from the last gesture ends in an honest network notice with «Повторить».
 */
const OWNED_FINAL_MS = 65_000
let ownedTarget: number | null = null
let ownedSince = 0
let ownedDeadline: ReturnType<typeof setTimeout> | undefined
let resumePaused = false
let retryAt: number | null = null
function inPlaceHls(): boolean {
  return phoneUi && usingHls.value && filmPlayed
}
function armOwnedDeadline() {
  clearTimeout(ownedDeadline)
  ownedSince = Date.now()
  const id = launchId
  ownedDeadline = setTimeout(() => {
    ownedDeadline = undefined
    if (id !== launchId || issue.value || (ownedTarget === null && !recovery.busy)) return
    networkGiveUp(ownedTarget ?? recovery.position)
  }, OWNED_FINAL_MS)
}
/** The viewer's own seek (also while a recovery is busy): exact target, new final limit, pause state kept. */
function ownSeek(v: HTMLVideoElement, target: number) {
  // no corrective seek to an older target survives the viewer's new one (P0.2 table: hlsLanding)
  if (hlsLanding && Math.abs(hlsLanding.at - target) > 2) hlsLanding = null
  ownedTarget = target
  resumePaused = v.paused
  armOwnedDeadline()
  recovery.notePosition(target)
  if (resumeAt !== null) resumeAt = target
}
const OWNED_LANDING_WINDOW_S = 30
function ownedLanded(at: number, duration: number): boolean {
  if (ownedTarget === null || !Number.isFinite(at)) return false
  const end = Number.isFinite(duration) && duration > 0 ? duration : knownDuration
  const pass = end > 0 ? Math.min(ownedTarget + 2, Math.max(ownedTarget, end - 0.5)) : ownedTarget + 2
  return at >= pass && at <= ownedTarget + OWNED_LANDING_WINDOW_S
}
function releaseOwnership() {
  ownedTarget = null
  resumePaused = false
  clearTimeout(ownedDeadline); ownedDeadline = undefined
}
/** Finite, honest outcome after the first frame: the same source stays, «Повторить» resumes from this second. */
function networkGiveUp(at: number) {
  logRecovery('hls recovery final', { position: Math.round(at) })
  recovery.reset(at)
  finishAttempt(false)
  reconnecting.value = false
  seekIndicator.clear()
  hlsLanding = null
  resumeAt = null
  releaseOwnership()
  retryAt = at
  try { video.value?.pause() } catch { /* already stopped */ }
  issueMessage.value = 'Не удалось загрузить видео с этой секунды: сеть или раздача не ответили вовремя. Нажмите «Повторить» — просмотр продолжится с того же места.'
  issue.value = { kind: 'network', stopped: true }
}
function retryNetwork() {
  const v = video.value
  const at = retryAt ?? recovery.position
  retryAt = null
  if (!v) { void startPlayback(); return }
  ownSeek(v, at)
  resumePaused = false                         // the «Повторить» tap is a gesture: play with sound
  if (recovery.trigger('error')) reconnecting.value = true
  else networkGiveUp(at)
}
/** Longest duration the film announced: a browser shrinks it to the cut point on a dropped stream. */
let knownDuration = 0
let playingSourceId: string | null = null
let settleAttempt: ((ok: boolean) => void) | null = null
let stallTimer: ReturnType<typeof setInterval> | undefined
/** One reopen gets this long to play again before it counts as failed. */
const RECOVERY_LOAD_LIMIT_MS = 30_000
const STALL_CHECK_MS = 2000
function finishAttempt(ok: boolean) {
  const settle = settleAttempt
  settleAttempt = null
  if (ok) reconnecting.value = false
  settle?.(ok)
}
function logRecovery(event: string, detail: Record<string, unknown>) {
  // Never the URL: it carries the stream token.
  console.warn(`[torrent-player] ${event}`, detail)
}
async function runRecovery(attempt: RecoveryAttempt): Promise<RecoveryResult> {
  const id = launchId
  if (!streamUrl.value || !video.value || !props.tmdbId) return true
  const inPlace = inPlaceHls()
  const target = inPlace && ownedTarget !== null ? ownedTarget : resumeTarget(attempt)
  if (inPlace) {
    if (!ownedDeadline) armOwnedDeadline()
    if (Date.now() - ownedSince >= OWNED_FINAL_MS) return 'final'
  }
  // 0.6.1 WEB-1f (P0.2 table): one owner. The seekGuard only silences the frozen-frame detector while seeking; it
  // has no retry budget and no «toast = done» outcome: a slow seek is recovered here like any drop (exact target,
  // no fresh ticket after the first frame, the one 65 s final limit, then the honest network notice).
  reconnecting.value = true
  logRecovery('stream recovery', { attempt: attempt.attempt, reason: attempt.reason, position: Math.round(attempt.position), fresh: attempt.refresh })
  let freshTicket: PlaybackTicket | null = null
  // 0.6.1: in place (phone HLS after the first frame) a fresh ticket is never taken on its own: only a confirmed
  // lease / ticket loss would justify it, and the web player has no such signal; the same source is reattached.
  if (attempt.refresh && !inPlace) {
    try {
      const choice = { ...(props.choice ?? {}), ...(playingSourceId ? { source_id: playingSourceId } : {}) }
      freshTicket = await requestPlaybackTicket(choice, target)
      if (id !== launchId) return true
    } catch (error) {
      if (id !== launchId) return true
      logRecovery('stream refresh failed', { attempt: attempt.attempt, status: (error as { status?: number } | null)?.status ?? 0 })
      return isFinalRecoveryError(error) ? 'final' : false
    }
  }
  const v = video.value
  if (!v || id !== launchId) return true
  // Phones on iOS native HLS (TZ Block 4 п.2): a stall is never answered with v.load() — that threw the film back to
  // 0:00 and restarted the whole seek; the same element is moved to the target instead and played again only when
  // the viewer was playing. Everything else (a media error, an early end, an Android stall) reattaches the same
  // source at the target below: one in-place path, no separate «still loading = done» outcome.
  if (mobile && usingHls.value && !freshTicket && !usingAndroidHls.value && (attempt.reason === 'stall' || attempt.reason === 'seek_stall')) {
    const settled = new Promise<boolean>((resolve) => { settleAttempt = resolve })
    const limit = setTimeout(() => finishAttempt(false), RECOVERY_LOAD_LIMIT_MS)
    markOwnSeek(target)
    try { v.currentTime = target } catch { /* not seekable now */ }
    if (!(inPlace && resumePaused)) { try { void (v.play() as Promise<void> | undefined)?.catch?.(() => {}) } catch { /* jsdom */ } }
    const ok = await settled
    clearTimeout(limit)
    return id === launchId ? ok : true
  }
  resumeAt = target  // 0.4.10: a stuck seek reopens exactly at its target
  if (freshTicket) await setTicketSource(freshTicket, id, target, false)
  else if (usingHls.value && mobileHlsAllowed.value && currentTicket.value?.hls_url) {
    const url = withHlsOptions(currentTicket.value.hls_url, props.mobilePlaybackPath?.audioOrdinal, props.mobilePlaybackPath?.caps ?? '', target)
    streamUrl.value = url
  }
  const settled = new Promise<boolean>((resolve) => { settleAttempt = resolve })
  const limit = setTimeout(() => finishAttempt(false), RECOVERY_LOAD_LIMIT_MS)
  await nextTick()
  if (usingAndroidHls.value) {
    const url = streamUrl.value
    // A new hls.js instance at `target` either way (loadAndroidHls): a reused one would restart at its
    // configured startPosition and fetch the wrong segment first.
    if (url) {
      const loaded = await loadAndroidHls(url, id, target)
      if (!loaded && id === launchId) await fallbackHlsToProgressive(id, -1)
    }
  } else {
    if (usingHls.value) hlsLanding = target > 0 ? { at: target, tries: 0 } : null
    try { v.load() } catch { /* jsdom */ }
  }
  const ok = await settled
  clearTimeout(limit)
  return ok
}
function giveUpRecovery(attempt: RecoveryAttempt) {
  logRecovery('stream recovery gave up', { attempts: attempt.attempt, reason: attempt.reason, position: Math.round(attempt.position) })
  // 0.6.1: after the first frame on HLS the release is never switched on its own: finite network notice instead.
  if (inPlaceHls()) { networkGiveUp(ownedTarget ?? attempt.position); return }
  // 0.5.9 phones: this release is spent — the failover funnel tries another one (then the honest «unavailable»).
  if (phoneUi && playingSourceId && !failingOver) { void failover('recovery', attempt.position); return }
  // Explicit, never silent: the viewer sees why the film stopped and can start it again.
  stopPlayback()
  if (phoneUi) { showStartIssue('timeout', 'Воспроизведение прервалось — проверьте соединение и повторите попытку.'); return }
  streamError.value = 'Воспроизведение прервалось. Проверьте соединение и повторите попытку.'
}
const recovery = new StreamRecovery(runRecovery)
recovery.onGiveUp = giveUpRecovery
function resetRecovery() {
  recovery.reset(0)
  finishAttempt(false)
  clearInterval(stallTimer); stallTimer = undefined
  reconnecting.value = false
  filmPlayed = false
  resumeAt = null
  releaseOwnership()
  retryAt = null
  knownDuration = 0
  seekGuard.reset()
}

/**
 * 0.5.9 phones (TZ torrent liveness / failover): ONE funnel for a film that never moved after the hand-over
 * (AFTER_AD_FILM_LIMIT_MS), a frozen picture (frames stand while currentTime runs, FROZEN_PICTURE_MS), a stream
 * that broke after the hand-over and a spent recovery budget. At most FAILOVER_ATTEMPTS other releases: the ticket
 * carries `failover_from` (the backend leaves those releases out and only asks for their background re-check —
 * a phone never strikes a release by itself); then the honest «unavailable». Intro and pre-roll never run again.
 */
const funnel = createFailoverFunnel()
let failingOver = false
let stopFrameWatch: (() => void) | null = null
let filmStartLimit: ReturnType<typeof setTimeout> | undefined
function watchFrames(v: HTMLVideoElement) {
  if (!phoneUi) return
  stopFrameWatch?.()
  const id = launchId
  stopFrameWatch = watchFrameMotion(v, {
    onMoving: () => {
      if (id !== launchId || video.value !== v) return
      framesMoving.value = true
      tapToPlay.value = false
      clearTimeout(filmStartLimit); filmStartLimit = undefined
    },
    onFrozen: () => {
      // 0.6.0: silence frozen-frame failover while seeking, during seekGrace (10 s) or while buffering (readyState < 3).
      if (id !== launchId || video.value !== v || launching.value || failingOver || seekGuard.suppressFrozen(v) || recovery.busy || adsRef.value?.busy || issue.value) return
      // 0.6.1: a frozen picture after the first frame on HLS is recovered in place, never by a release switch.
      if (inPlaceHls()) { if (recovery.trigger('stall')) reconnecting.value = true; return }
      void failover('frozen', Number.isFinite(v.currentTime) ? v.currentTime : 0)
    },
  })
}
function stopFrames() {
  stopFrameWatch?.(); stopFrameWatch = null
  clearTimeout(filmStartLimit); filmStartLimit = undefined
  framesMoving.value = false
  tapToPlay.value = false
}
/** The film is handed over (launching off): its frames must move within AFTER_AD_FILM_LIMIT_MS, else the funnel. */
function armFilmStartLimit(v: HTMLVideoElement) {
  if (!phoneUi || framesMoving.value) return
  clearTimeout(filmStartLimit)
  const id = launchId
  filmStartLimit = setTimeout(() => {
    filmStartLimit = undefined
    if (id !== launchId || video.value !== v || framesMoving.value || tapToPlay.value || issue.value || unavailable.value || adsRef.value?.busy) return
    void failover('no-frames')
  }, AFTER_AD_FILM_LIMIT_MS)
}
/** ▶ on the cover (autoplay refused): the tap is a user gesture, the film starts with sound and gets the limit. */
function playTapped() {
  const v = video.value
  if (!v) return
  tapToPlay.value = false
  unmuteFilm(v)
  playFilm(v)
  armFilmStartLimit(v)
}
function showUnavailable(message = '') {
  stageLog('film:unavailable', { surface: 'torrent', tried: funnel.used })
  stopPlayback()
  unavailable.value = message || 'Мы попробовали другие раздачи — ни одна сейчас не запускается. Повторите попытку чуть позже или выберите другое качество.'
}
/** «Повторить» on «unavailable»: the tap is a user gesture, the whole chain runs again with a fresh funnel. */
function retryUnavailable() {
  unavailable.value = ''
  void startPlayback()
}
async function failover(reason: string, at = 0): Promise<void> {
  if (!phoneUi || failingOver || unavailable.value) return
  const id = launchId
  const failed = playingSourceId
  const from = funnel.next(failed)
  stageLog('film:failover', { surface: 'torrent', reason, attempt: funnel.used, from: failed ?? null, left: from !== null })
  if (!from || !failed) { showUnavailable(); return }
  failingOver = true
  const resume = at > 1 ? at : 0
  try {
    try { video.value?.pause() } catch { /* jsdom */ }
    stopFrameWatch?.(); stopFrameWatch = null
    clearTimeout(filmStartLimit); filmStartLimit = undefined
    framesMoving.value = false
    tapToPlay.value = false
    resetRecovery()
    hlsProbeAbort?.abort(); hlsProbeAbort = null
    destroyHls()
    usingHls.value = false
    hlsFallbackUsed.value = false
    hlsNotice.value = ''
    hlsLanding = null
    seekIndicator.clear()
    const ticket = await requestPlaybackTicket(props.choice ?? {}, resume || null, from, true)
    if (id !== launchId) return
    ticketOrdinal = autoTicketOrdinal(ticket)
    sound.reset()
    picture.reset()
    ignoreSilent = false
    playingSourceId = ticket.source_id ?? null
    await setTicketSource(ticket, id, resume)
    await nextTick()
    const el = video.value
    if (id !== launchId || issue.value || !el) return
    if (!usingAndroidHls.value) { try { el.load() } catch { /* jsdom */ } }
    playFilm(el, () => { el.muted = true; filmMuted.value = true; soundLocked.value = true; playFilm(el) })
    guardSound(el)
    watchFrames(el)
    armFilmStartLimit(el)
  } catch (e) {
    if (id !== launchId) return
    const noLive = e instanceof ApiError && e.status === 409 && e.detail?.code === 'NO_LIVE_ALTERNATIVE'
    stageLog('film:failover-failed', { surface: 'torrent', reason, status: e instanceof ApiError ? e.status : null })
    showUnavailable(noLive ? (e.detail?.message || '') : '')
  } finally {
    failingOver = false
  }
}
/** The film plays for real: start watching it (once per start). */
function markFilmPlaying(v: HTMLVideoElement) {
  if (launching.value || v.paused || adsRef.value?.busy) return
  recovery.setExpectPlaying(true)
  if (filmPlayed) return
  filmPlayed = true
  recovery.notePosition(v.currentTime)
  stallTimer = setInterval(() => {
    if (!filmPlayed || adsRef.value?.busy || !recovery.check()) return
    reconnecting.value = true
    logRecovery('stream dropped', { reason: 'stall', position: Math.round(recovery.position) })
  }, STALL_CHECK_MS)
}
function onPlaying() {
  const v = video.value
  seekIndicator.clear()
  if (phoneUi) seekGuard.landed()
  onProgress()
  if (!v) return
  markFilmPlaying(v)
  if (settleAttempt && resumeAt === null) finishAttempt(true)
}
function onPause() {
  recovery.setExpectPlaying(false)
}
/** 0.4.10: a seek starts its own stall clock: one that never lands (cold torrent) reopens at the target. */
function onSeeking() {
  const v = video.value
  const viewers = !!v && !isOwnSeeking(v)
  // Phones on HLS: the viewer's own seek wins over the landing guard (it never pulls the film back).
  if (viewers && mobile && usingHls.value && hlsLanding) hlsLanding = null
  // 0.6.1: the viewer's own seek is accepted at once, also during a busy recovery (TZ section 4).
  if (v && viewers && inPlaceHls() && !issue.value && Number.isFinite(v.currentTime)) ownSeek(v, v.currentTime)
  if (!v || !filmPlayed || resumeAt !== null || recovery.busy) return
  // Phones on HLS: no 20 s seek clock (a cold segment of a big release may take longer on the node, and a
  // reopen would only restart the seek); the target becomes the resume point and seekGuard isolates the seek.
  if (mobile && usingHls.value) {
    seekGuard.start(v.currentTime)
    recovery.notePosition(v.currentTime)
  } else recovery.noteSeeking(v.currentTime)
  if (mobile) seekIndicator.wait()
}
function onSeeked() {
  const v = video.value
  seekIndicator.clear()
  if (phoneUi) seekGuard.landed()
  if (v && ownedTarget !== null && resumeAt === null && v.paused && v.readyState >= 2 && Math.abs(v.currentTime - ownedTarget) <= 2) {
    if (settleAttempt) finishAttempt(true)
    releaseOwnership()
  }
  if (v && filmPlayed && resumeAt === null && !recovery.busy) recovery.noteSeeked(v.currentTime)
}

function onVideoError() {
  // 0.5.7.12 phones: the element of a start that is already stopped (an honest notice is on) reports nothing new.
  if (phoneUi && (issue.value || unavailable.value || failingOver || !streamUrl.value)) return
  if (usingHls.value) {
    // hls.js (Android) reports its own failures through Hls.Events.ERROR (onHlsFatal).
    if (usingAndroidHls.value) return
    // Native HLS that never played: the playlist status decides (415 honest / anything else banner).
    if (!filmPlayed && !settleAttempt) { void hlsStartFailed(launchId, null); return }
    // Native HLS that already played: reconnect below exactly like the progressive stream.
  }
  const code = video.value?.error?.code ?? 0
  if (inPlaceHls()) {
    // 0.6.1: after the first frame neither a decoder code nor a failed fallback is a format verdict, and the
    // release is never switched on its own: the same source is reattached in place within the final limit.
    if (settleAttempt) { finishAttempt(false); return }
    if (recovery.busy) return
    if (!ownedDeadline) { resumePaused = !!video.value?.paused; armOwnedDeadline() }
    logRecovery('stream dropped', { reason: 'error', code, position: Math.round(ownedTarget ?? recovery.position) })
    if (recovery.trigger('error')) { reconnecting.value = true; return }
    networkGiveUp(ownedTarget ?? recovery.position)
    return
  }
  // A reopen in progress failed: the controller retries with backoff.
  if (settleAttempt) { finishAttempt(false); return }
  if (recovery.busy) return
  if (recoverableMediaError(code, filmPlayed)) {
    logRecovery('stream dropped', { reason: 'error', code, position: Math.round(recovery.position) })
    if (recovery.trigger('error')) { reconnecting.value = true; return }
  }
  // 0.5.9 phones: a stream that broke after the hand-over (not a codec the phone lacks) tries another release first.
  if (phoneUi && !launching.value && code !== 3 && code !== 4 && playingSourceId) { void failover('error', filmPlayed ? recovery.position : 0); return }
  stopPlayback()
  // 3 = decode, 4 = format / codecs not supported; anything else is the connection.
  if (code === 3 || code === 4) issue.value = { kind: risks.value.length || code === 3 ? 'codec' : 'container', stopped: true }
  else if (phoneUi) showStartIssue('timeout', 'Воспроизведение прервалось — проверьте соединение и повторите попытку.')
  else streamError.value = 'Воспроизведение прервалось. Проверьте соединение и повторите попытку.'
}
function silent(kind: 'video' | 'audio') {
  video.value?.pause()
  launching.value = false
  issue.value = { kind, stopped: false }
  if (kind === 'audio') emit('silent', 'audio')
}
/** A refused play() is caught, never thrown: the intro keeps holding instead of a black, paused film. */
/**
 * The film holds (paused, muted) under the intro / pre-roll, and its stream keeps being read ahead in
 * the background (holdWarm): no cold swarm and no buffering when the ad hands over (0.4.4).
 */
function holdFilm(v: HTMLVideoElement) {
  v.pause()
  if (usingHls.value) return
  const url = streamUrl.value
  if (holdAbort || !url || v.currentTime > 5 || typeof AbortController !== 'function') return
  const controller = new AbortController()
  holdAbort = controller
  void holdWarm(url, { signal: controller.signal }).catch(() => 0)
}
function releaseHold() {
  holdAbort?.abort()
  holdAbort = null
}
function playFilm(v: HTMLVideoElement, refused?: () => void) {
  releaseHold()
  try {
    const played = v.play() as Promise<void> | undefined
    played?.catch?.((error: unknown) => { if ((error as { name?: string } | null)?.name === 'NotAllowedError') refused?.() })
  } catch { /* jsdom */ }
}
/** Even muted autoplay refused (iOS Low Power Mode, a strict site setting): hand over the film's own play control. */
function autoplayRefused(v: HTMLVideoElement) {
  if (video.value !== v || !launching.value) return
  // The film's metadata is in (its bytes are ready), only play() is not allowed. The refusal never bypasses the
  // intro gate (minimum / whole clip) nor a pre-roll: the same flow runs, the film then gets its own play control.
  refusedReady = true
  allowAdPrepare('autoplay-refused')
  // iOS native HLS that may not play yet loads only its playlist: the node prepares the first segment meanwhile,
  // so the viewer's own Play finds it ready (TZ Block 4 п.3). A playing film fetches it itself (no double fetch).
  if (mobile && usingHls.value && !usingAndroidHls.value && streamUrl.value) startHlsPrewarm(streamUrl.value)
  const preroll = adsRef.value?.preroll
  const flowPending = (introOn && !introGone.value && !adsSettled.value) || (adsRequested.value && !adsSettled.value)
    || (!adsSettled.value && !!props.kind && (preroll === 'ready' || preroll === 'pending'))
  if (flowPending) { handoff(); return }
  clearTimeout(refusedHold); refusedHold = undefined
  launching.value = false
  unmuteFilm(v)
  if (phoneUi) tapToPlay.value = true
}
function unmuteFilm(v: HTMLVideoElement) {
  soundLocked.value = false
  filmMuted.value = false
  v.muted = false
  // Phones: right after a pre-roll the film fades in (resumeFilmFaded); never jump it back to 100 % meanwhile.
  if (!isFadingIn(v)) { try { v.volume = 1 } catch { /* read-only volume (iOS) */ } }
}
function onMetadata() {
  const v = video.value
  if (!v) return
  if (Number.isFinite(v.duration) && v.duration > knownDuration) knownDuration = v.duration
  if (resumeAt !== null) {
    // The reopened stream: back to the second the viewer was at, with sound (never through the intro).
    const at = resumeAt
    resumeAt = null
    const to = Number.isFinite(v.duration) && v.duration > 0 ? Math.min(at, Math.max(0, v.duration - 0.1)) : at
    markOwnSeek(to)
    try { v.currentTime = to } catch { /* not seekable yet */ }
    recovery.notePosition(at)
    if (adsRef.value?.busy) { finishAttempt(true); return }
    // 0.6.1: a viewer who was paused gets the frame at the target and stays paused (no play(), no sound).
    if (resumePaused && inPlaceHls()) { finishAttempt(true); return }
    playFilm(v, () => { v.muted = true; filmMuted.value = true; soundLocked.value = true; playFilm(v) })
    return
  }
  // Desktop only: progressive files report their picture size with the metadata. Phones judge the picture on
  // real playback (onTime / picture), since iOS native HLS has no size before its first decoded frame.
  if (!mobile && !ignoreSilent && missingPicture(v)) return silent('video')
  if (!launching.value) return
  // Phones: the film's metadata = its first bytes are in.
  allowAdPrepare('metadata')
  if (decoderHeld.value) {
    // 0.5.7.13 iPhone: never play() under the intro (the decode crackled the intro's sound); the intro may leave now.
    flow.firstBytes('metadata')
    handoff()
    return
  }
  // Silent under the intro until the dissolve brings the sound in; started explicitly next to `autoplay`.
  try { v.volume = 0 } catch { /* read-only volume (iOS) */ }
  // The pre-roll is on screen: the film stays paused under it (the ad container resumes it).
  if (adsRef.value?.busy) return
  playFilm(v, () => autoplayRefused(v))
}
/**
 * `playing` / `timeupdate`: dissolve only once the film really shows moving frames. Never on `canplay`:
 * it fires on the first container bytes, while TorrServer is still buffering and no frame is decoded.
 */
function onProgress() {
  const v = video.value
  if (!v || !launching.value || filmWarm || !frames.check(v)) return
  filmWarm = true
  allowAdPrepare('frames')
  // The pre-roll is already on: the film waits for it, paused and muted.
  if (adsRequested.value && !adsSettled.value) return holdFilm(v)
  handoff()
}
/**
 * The intro gives way: never before MIN_INTRO_MS, and only to something ready — the prepared
 * pre-roll, or the film's first frames. Until then the intro simply plays on.
 */
function handoff() {
  const v = video.value
  if (!launching.value || introGone.value) return
  if (introOn) {
    // Never before the minimum, nor before the film's frames are ready; a film not ready at the mark: the clip plays to its end.
    // Phones: the shared decision point (mobileStageFlow.createPhoneIntroGate) — the same rule as the Telegram player.
    if (!(phoneGate ? phoneIntroOpen(phoneGate) : introGate?.open(filmReady(), clipEnded))) {
      // A status only once the clip has played out and the film is still not there; never over a moving intro.
      waitingFilm.value = clipEnded && introRemaining(introStart) <= 0
      if (filmWarm && !adsRequested.value && v) holdFilm(v) // The ready film holds, paused and muted, under the intro.
      const wait = introRemaining(introStart)
      if (wait > 0 && !introHold) introHold = setTimeout(() => { introHold = undefined; handoff() }, wait)
      // 0.6.0 phones: if the intro minimum elapsed and ad plan/prepare is still 'pending', cap wait at INTRO_AD_PENDING_MAX_MS.
      else if (phoneUi && wait <= 0 && !adsSettled.value && adsRef.value?.preroll === 'pending' && !adPendingCap) {
        adPendingCap = setTimeout(() => { adPendingCap = undefined; handoff() }, INTRO_AD_PENDING_MAX_MS)
      }
      return
    }
  } else if (!filmReady() && !(!adsRequested.value && adsRef.value?.preroll === 'ready')) return
  clearTimeout(adPendingCap); adPendingCap = undefined
  waitingFilm.value = false
  const adPendingTimedOut = phoneUi && !adsSettled.value && !adsRequested.value && adsRef.value?.preroll === 'pending'
    && introRemaining(introStart) <= 0 && (introClock.now() - introStart >= MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS)
  if (adsSettled.value || adPendingTimedOut || (!adsRequested.value && adsRef.value?.preroll === 'none')) {
    // 0.5.7.13 iPhone, Intro → Film without an ad: the bytes are warm (probe / metadata) and a held decoder makes no
    // frames — the intro starts its fade and the decoder starts at the same moment (preload auto + play()).
    if (v && decoderHeld.value && !refusedReady) {
      clearTimeout(adWait)
      adsSettled.value = true
      startHeldFilm(v)
      return
    }
    // No pre-roll: Intro (>= 5 s, and on for as long as the film needs) → film, as soon as it has frames.
    if (v && filmWarm) {
      clearTimeout(adWait)
      adsSettled.value = true
      if (v.paused) playFilm(v, () => autoplayRefused(v)) // Held under the intro for its 5 s.
      revealFilm(v)
    } else if (v && refusedReady) {
      // Autoplay refused: the intro (and any pre-roll) ran its course, the viewer starts the film with its own control.
      clearTimeout(adWait)
      adsSettled.value = true
      launching.value = false
      unmuteFilm(v)
      if (phoneUi) tapToPlay.value = true
    } else if (phoneUi && v) {
      // 0.6.0: never silently freeze on the intro's last frame up to 120 s when preroll='none'/timed-out and
      // decoderHeld was already released without filmWarm — hand over into film_loading (film-cover + 15 s limit).
      clearTimeout(adWait)
      adsSettled.value = true
      startHeldFilm(v)
    }
    return
  }
  if (adsRequested.value) return
  // Intro (>= 5 s) → Pre-roll: the film holds (paused, muted) while the ad container takes over.
  if (v) holdFilm(v)
  // 0.5.7.13 iPhone: the decoder is free from now on (paused: pause() above cleared autoplay; the node warms below).
  releaseDecoder()
  // Phones on HLS: the node prepares the film's first segment while the ad plays (it buffers under the ad).
  if (mobile && usingHls.value && streamUrl.value) startHlsPrewarm(streamUrl.value)
  flow.mark('intro:leave', { to: 'ad' })
  adsRequested.value = true
  clearTimeout(adWait)
  // Phones: a pre-roll the container is still resolving / fading in (busy) is never dropped by this timer —
  // the container bounds itself (plan 5 s, prepare 6 s, watchdog) and always settles.
  adWait = setTimeout(() => { if (!adsSettled.value && !(mobile ? adsRef.value?.busy : adsRef.value?.active)) onAdsSettled() }, AD_WAIT_MS)
}
/** Phones: may the intro give way now (Intro → Ad / Intro → Film)? A fatal start never waits (it is stopped elsewhere). */
function phoneIntroOpen(gate: PhoneIntroGate): boolean {
  const preroll = adsSettled.value ? 'none' : (adsRef.value?.preroll ?? 'none')
  const decision = gate.decide({ bytesReady: flow.bytesReady || refusedReady, framesReady: filmWarm || refusedReady, preroll, clipEnded, fatal: !!flow.fatalReason, needFrames: !decoderHeld.value, adWithoutBytes: true })
  if (decision === 'to-ad' || decision === 'to-film') { allowAdPrepare('intro-exit'); return true }
  return false
}
/** The pre-roll is over (or there is none): the film starts with sound — never through the intro again. */
function onAdsSettled() {
  clearTimeout(adWait)
  clearTimeout(adPendingCap); adPendingCap = undefined
  if (adsSettled.value) return
  adsSettled.value = true
  const v = video.value
  if (!v || !launching.value) return
  // 0.6.0: if ads settled (empty/error) before adsRequested became true, re-run handoff so intro never stalls.
  if (!adsRequested.value) { if (phoneUi && !introGone.value) handoff(); return }
  // The pre-roll played: straight into the film, no second intro, no overlay animation.
  if (introGone.value) return startFilmAfterAd(v)
  // No ad was shown: the intro dissolves into the film (as soon as it has frames).
  if (!filmWarm) {
    if (refusedReady) { launching.value = false; unmuteFilm(v); if (phoneUi) tapToPlay.value = true }
    // 0.5.7.13 iPhone: the decoder was held under the intro, so there are no frames to wait for — start it now.
    else if (decoderHoldStart) startHeldFilm(v)
    return
  }
  playFilm(v, () => autoplayRefused(v))
  revealFilm(v)
}
/** 0.5.7.13 iPhone, Intro → Film: the held decoder starts together with the intro's fade (no artificial wait). */
function startHeldFilm(v: HTMLVideoElement) {
  releaseDecoder()
  flow.mark('film:start', { from: 'intro' })
  playFilm(v, () => autoplayRefused(v))
  revealFilm(v)
}
function startFilmAfterAd(v: HTMLVideoElement) {
  launching.value = false
  unmuteFilm(v)
  playFilm(v, () => { v.muted = true; filmMuted.value = true; soundLocked.value = true; playFilm(v) })
  // 0.5.9 phones: the film takes over only with a frame (readyState >= 2 / first frame); until then the black cover
  // with a spinner stays over it. Once launching is off the 120 s launch limit no longer applies, so the film gets
  // its own AFTER_AD_FILM_LIMIT_MS: no moving frames by then → the failover funnel.
  if (phoneUi) { stageLog('film:after-ad', { surface: 'torrent', readyState: v.readyState }); armFilmStartLimit(v) }
  // Phones, Pre-roll → Film: the ad faded into black (container); the film's sound fades in and the veil
  // lifts on its first frame.
  if (veil) { fadeInFilm(v, veil.ms); veil.liftOn(v, VEIL_SAFETY_MS, false) }
  guardSound(v)
}
/**
 * Phones, Intro → Film: the film is on at once (launching off: progress, recovery and controls run as on
 * desktop) while the intro overlay is only held on screen until the veil covers it; under the black the
 * overlay goes, the film's sound fades in and the veil lifts on its first frame.
 */
function revealFilmVeiled(v: HTMLVideoElement, stage: StageVeil) {
  if (revealing) return
  revealing = true
  overlayHold.value = true
  launching.value = false
  const id = launchId
  flow.mark('intro:leave', { to: 'film', fadeMs: INTRO_FADE_OUT_MS })
  // The intro's sound reaches 0 (gain) together with the black veil BEFORE the film's sound comes in.
  void Promise.all([stage.cover(), introRef.value?.end?.()]).then(() => {
    revealing = false
    overlayHold.value = false
    if (id !== launchId || video.value !== v) return
    filmMuted.value = false
    flow.mark('film:unmute')
    fadeInFilm(v, stage.ms)
    guardSound(v)
    stage.liftOn(v, VEIL_SAFETY_MS, false)
  })
}
/** Phones, Prestart → Intro: the backdrop fades into black at the tap; the intro starts under the veil. */
function coverStage(id: number) {
  if (!veil) return
  introPlaying = false
  stageHold.value = true
  void veil.cover().then(() => {
    if (id !== launchId) return
    stageHold.value = false
    liftStage(id)
  })
}
/** Phones: the veil of the Prestart → Intro joint lifts on the intro's first frame (or at once without an intro). */
function liftStage(id = launchId) {
  if (!veil || id !== launchId || stageHold.value || !veil.shown.value) return
  if (!launching.value || introGone.value || adsRequested.value || revealing) return
  clearTimeout(stageSafety)
  if (introOn && !introPlaying) {
    stageSafety = setTimeout(() => { introPlaying = true; liftStage(id) }, VEIL_SAFETY_MS)
    return
  }
  if (!introOn) waitingFilm.value = true
  veil.lift()
}
function revealFilm(v: HTMLVideoElement) {
  // 0.5.9 phones: the hand-over without an ad gets the same limit (the 120 s launch limit stops with launching).
  if (phoneUi) armFilmStartLimit(v)
  if (veil) return revealFilmVeiled(v, veil)
  launching.value = false
  filmMuted.value = false
  fadeInFilm(v, introOn ? DISSOLVE_MS : 0)
  guardSound(v)
}
function guardSound(v: HTMLVideoElement) {
  // WebKit pauses an autoplayed film that turns audible outside a user gesture: keep the picture running muted.
  clearTimeout(soundGuard)
  soundGuard = setTimeout(() => {
    // A pre-roll pauses the film on purpose: never fight the ad container.
    if (video.value !== v || !v.paused || v.ended || issue.value || adsRef.value?.busy) return
    filmMuted.value = true
    v.muted = true
    soundLocked.value = true
    playFilm(v)
  }, SOUND_GUARD_MS)
}
// The intro gives way to a pre-roll that becomes ready after its 5 s.
watch(() => adsRef.value?.preroll, () => handoff())
function onIntroClip() { clipEnded = true; handoff() }
/** An intro that cannot play at all (autoplay refused) has no clip to wait for. */
function onIntroStarted(result: string) {
  introPlaying = true
  liftStage()
  if (result === 'blocked') onIntroClip()
}
// The pre-roll is on screen: the intro dissolves away over it and its layer is done for this start.
// Zero-Gap: the intro stays over the ad until the ad picture really moves (`playing`), then dissolves over it.
function dropIntro() {
  clearTimeout(adReveal)
  waitingFilm.value = false
  if (launching.value && adsRequested.value) introGone.value = true
}
watch(() => !!(adsRef.value?.playing || adsRef.value?.blocked), (on) => { if (on) dropIntro() })
watch(() => adsRef.value?.active, (on) => {
  clearTimeout(adReveal)
  // Phones, Intro → Pre-roll: the container turns the ad on only under the black veil — the intro goes at once.
  if (on && veil && launching.value && adsRequested.value) { dropIntro(); return }
  if (on && launching.value && adsRequested.value && !introGone.value) adReveal = setTimeout(dropIntro, AD_REVEAL_GRACE_MS)
})
/** «Включить звук»: the tap is a user gesture, so the sound may come in now. */
function enableSound() {
  const v = video.value
  if (!v) return
  unmuteFilm(v)
  if (v.paused) playFilm(v)
}
function onTime() {
  const v = video.value
  if (v && hlsLanding) checkHlsLanding(v)
  // 0.6.1: the owned seek / recovery landed once the film moves from the target past target + 2 s (capped by the
  // duration: a target in the last 2 s lands on the last frame). A stale old position reported before the new
  // segment (600 s after a seek to 120 s) is not a landing.
  if (v && ownedTarget !== null && !v.paused && v.readyState >= 3 && ownedLanded(v.currentTime, v.duration)) {
    resumeAt = null
    if (settleAttempt) finishAttempt(true)
    releaseOwnership()
    reconnecting.value = false
  }
  onProgress()
  if (v) markFilmPlaying(v)
  // Phones: a seek / rebuffer that ended without «seeked» / «playing» (WebKit) is over when the element says so.
  if (mobile && v && !v.seeking && !v.paused && v.readyState >= 3) {
    seekIndicator.clear()
    if (recovery.seeking && filmPlayed && resumeAt === null && !recovery.busy) recovery.noteSeeked(v.currentTime)
  }
  if (v && filmPlayed && resumeAt === null && !recovery.busy && !adsRef.value?.busy) recovery.noteProgress(v.currentTime)
  if (v && settleAttempt && resumeAt === null && !v.paused && v.readyState >= 3) finishAttempt(true)
  adsRef.value?.tick()
  if (v && !ignoreSilent && !issue.value && sound.check(v)) silent('audio')
  // Phones: the film really plays (its own clock ran 2.5 s, also muted under the intro) and still has no picture:
  // only then is its video codec judged unsupported (never at loadedmetadata). Never while an ad holds it.
  // 0.5.9: frames that already move (rVFC / decoded counter) are a picture, whatever videoWidth says.
  if (mobile && v && !ignoreSilent && !issue.value && !adsRef.value?.busy && !framesMoving.value && picture.check(v)) silent('video')
}
/** Post-roll (when planned) before the player closes. */
async function onEnded() {
  const v = video.value
  // 0.5.9 phones: the old release of a failover in progress may still report «ended»: never a stop.
  if (failingOver) return
  recovery.setExpectPlaying(false)
  if (settleAttempt) { finishAttempt(false); return }
  if (v && filmPlayed && !adsRef.value?.busy) {
    if (recovery.busy) return
    // «ended» long before the announced duration: the connection was cut, the film is not over.
    // 0.6.1 WEB-1g: while the viewer's seek / recovery is owned its exact target is the position — a backward
    // seek (600 -> 120) plus an early «ended» is never thrown forward to the old second nor taken as the end.
    const position = inPlaceHls() && ownedTarget !== null
      ? ownedTarget
      : Math.max(recovery.position, Number.isFinite(v.currentTime) ? v.currentTime : 0)
    if (recovery.endedEarly(position, knownDuration)) {
      logRecovery('stream dropped', { reason: 'ended_early', position: Math.round(position), duration: Math.round(knownDuration) })
      if (recovery.trigger('ended_early')) { reconnecting.value = true; return }
      giveUpRecovery({ attempt: recovery.attemptsInWindow, reason: 'ended_early', position, refresh: false })
      return
    }
  }
  try { await adsRef.value?.end() } catch { /* ads never block closing */ }
  // Phones, Film / Post-roll → backdrop: through black (stopPlayback lifts the veil over the backdrop).
  if (veil && !issue.value) await veil.cover()
  stopPlayback()
}
/** «Смотреть в браузере» on the notice: resume the paused video, or try the stream again. */
function browseAnyway() {
  const current = issue.value
  issue.value = null
  if (current && !current.stopped && video.value) {
    ignoreSilent = true
    picture.finish()
    unmuteFilm(video.value)
    const played = video.value.play() as Promise<void> | undefined
    played?.catch?.(() => {})
    return
  }
  void startPlayback(true)
}
/** ✕ on the notice: close it and stay on the page; a paused video does not raise it again. */
function closeNotice() {
  if (!issue.value && pickedFatal.value) { pickDismissed.value = pickKey.value; return }
  const current = issue.value
  issue.value = null
  riskAccepted.value = true
  if (current?.stopped) stopPlayback()
  else if (current && !current.stopped) {
    ignoreSilent = true
    if (video.value) unmuteFilm(video.value)
  }
}
// Another quality / voice / episode: never keep playing the previous stream. A viewer watching in
// the browser goes on with the new pick (a release the browser cannot decode shows its notice instead).
watch(() => JSON.stringify(props.choice ?? {}), () => {
  // Phones: another pick after the format notice starts the new release at once (the notice goes).
  const watching = !!streamUrl.value || launching.value || (mobile && (starting.value || !!issue.value))
  reset()
  if (watching) void startPlayback()
})
watch(() => props.sourceTitle, () => { riskAccepted.value = false })
// The sound of the browser track changed (another codec verdict): start over with the right notice.
watch(() => props.audioRisk ?? '', () => {
  const watching = !!streamUrl.value || launching.value
  reset()
  if (watching) void startPlayback()
})
watch(isPlayable, (ready) => { if (!ready) reset() })
/** Phones: a stop-gap — the veil can never keep the stage black for long. */
if (veil) watch(() => veil.shown.value, (on) => { clearTimeout(veilGuard); if (on) veilGuard = setTimeout(() => veil.lift(), VEIL_STUCK_MS) })
/** Phones: a tap on the stage (backdrop / ▶) — the film starts at once when ready; else the page's action runs. */
function onStageTap() {
  if (streamLoading.value || !prestart.value) return
  if (!isPlayable.value) { emit('prestart'); return }
  void playInBrowser()
}
onBeforeUnmount(() => { veil?.dispose(); clearTimeout(veilGuard); clearTimeout(stageSafety); destroyHls(); clearTimeout(soundGuard); clearTimeout(adWait); clearTimeout(adReveal); clearTimeout(introHold); clearTimeout(adPendingCap); releaseHold(); clearInterval(stallTimer); recovery.dispose(); finishAttempt(false) })
onBeforeUnmount(() => { hlsProbeAbort?.abort(); seekIndicator.dispose(); stopFrames() })
watch(pickedFatal, (on) => { if (on) stageLog('flow:fatal-on-pick', { surface: 'torrent', reason: phoneVerdict.value?.reason }) }, { immediate: true })
/** 0.5.7.13: something runs on the stage (intro, ad or film) — the page's stage-nav guard is armed only then. */
const stageActive = computed(() => !!streamUrl.value || launching.value || starting.value)
defineExpose({ startPlayback, playInBrowser, stageActive })
</script>
<template>
  <section v-if="visible" ref="root" class="torrent-player" :class="{ 'is-mobile': mobile }" data-testid="torrent-player" aria-label="Плеер фильма">
    <TorrentPlaybackSubscription v-if="access===false&&!accessError&&accessReason!=='sign_in'" :poster="poster" />
    <div v-else-if="access===false&&!accessError" class="torrent-player-state" data-testid="torrent-sign-in"><h2>Войдите, чтобы смотреть</h2><p>Каталог и описание открыты всем. Для просмотра торрентов войдите или зарегистрируйтесь.</p><button type="button" @click="$emit('sign-in')">Войти</button></div>
    <div v-else-if="accessError" class="torrent-player-state" role="alert"><h2>Не удалось проверить доступ к просмотру</h2><p>Каталог и описание доступны. Повторите проверку перед воспроизведением.</p><button type="button" @click="$emit('retry')">Повторить проверку</button></div>
    <!-- Phones (Блок А п.1): the access check already holds the exact 16:9 stage with the backdrop (no 96 px box). -->
    <div v-else-if="access===null && mobile" class="torrent-video-wrap is-stage is-checking" data-stage="checking" data-testid="torrent-access-stage" role="status" aria-label="Проверяем доступ к просмотру…"><img v-if="poster" :src="poster" alt="" class="stage-backdrop" data-testid="stage-backdrop" /></div>
    <div v-else-if="access===null" class="torrent-player-state is-compact" role="status"><p>Проверяем доступ к просмотру…</p></div>
    <template v-else>
      <!--
        Phones (TZ «mobile player redesign»): ONE 16:9 stage — the backdrop with ▶ before the start (no 2:3
        poster, no duplicate «Смотреть в браузере», no ✕), then intro / ads / film in the same frame, every
        joint through the black veil; a decode failure shows one honest notice inside the stage.
      -->
      <div v-if="mobile" class="torrent-video-wrap is-stage" :class="{ 'has-notice': shownIssue }" :aria-busy="launching || starting" :data-stage="stage" data-testid="torrent-video-wrap">
        <!-- No native controls on the prestart, the intro or an ad: only the film stage has them. -->
        <video
          ref="video"
          data-testid="stage-film"
          @waiting="onWaiting"
          :muted="filmMuted"
          :src="usingAndroidHls ? undefined : (streamUrl || undefined)"
          :controls="stage === 'film' && (!phoneUi || framesMoving)"
          :autoplay="!decoderHeld"
          playsinline
          :preload="filmPreload"
          class="torrent-video"
          aria-label="Видеоплеер"
          @ended="onEnded"
          @error="onVideoError"
          @loadedmetadata="onMetadata"
          @playing="onPlaying"
          @pause="onPause"
          @seeking="onSeeking"
          @seeked="onSeeked"
          @timeupdate="onTime"
        />
        <div v-if="seekLoading && stage === 'film' && !issue" class="seek-wait" role="status" data-testid="seek-wait"><span class="launch-wait__dot"></span>Загрузка фрагмента…</div>
        <!-- 0.5.9 phones: the <video> is covered until its frames really move (never the raw crossed-out Play). -->
        <div v-if="phoneUi && stage === 'film' && !framesMoving" class="film-cover" role="status" aria-live="polite" data-testid="film-cover">
          <button v-if="tapToPlay" type="button" class="browser-play stage-play" data-testid="film-cover-play" aria-label="Смотреть" @click.stop="playTapped"><span class="stage-play__icon" aria-hidden="true"></span></button>
          <div v-else class="film-cover__wait" data-testid="film-cover-wait"><span class="launch-wait__dot"></span>Загружаем фильм…</div>
        </div>
        <div v-if="streamUrl || launching || starting" class="launch-overlay" :class="{ 'is-hidden': !(launching || overlayHold) || introGone }" :style="{ transitionDuration: INTRO_FADE_OUT_MS + 'ms' }" role="status" aria-live="polite" :aria-hidden="launching && !introGone ? undefined : 'true'" data-testid="launch-overlay">
          <CinemaIntro ref="introRef" :key="introKey" :active="(launching || overlayHold) && !introGone" :fade-ms="INTRO_FADE_OUT_MS" target="browser_torrents" class="launch-intro" @started="onIntroStarted" @finished="onIntroClip" />
          <div v-if="waitingFilm && !introGone" class="launch-wait" data-testid="launch-wait"><span class="launch-wait__dot"></span>Загружаем фильм…</div>
        </div>
        <button v-if="soundLocked && !issue && !launching" type="button" class="sound-btn" @click="enableSound">Включить звук</button>
        <p v-if="reconnecting && !issue" class="reconnect-notice" role="status" data-testid="torrent-reconnecting">Связь прервалась — восстанавливаем воспроизведение…</p>
        <!-- Pre-mounted (Блок Б п.3): the ad <video> exists before the tap and is unlocked synchronously in it; restart() / halt() per viewing. -->
        <AdPlaybackContainer v-if="tmdbId" :key="adKey" ref="adsRef" manual :prepare-allowed="adPrepareAllowed" :main="video" :source="streamUrl || ''" :requested="adsRequested || (!launching && !starting && !!streamUrl)" :covered="launching && !introGone" :veil="veil" :before-break="fadeIntroForBreak" host-starts surface="torrent_browser" :torrent-kind="kind" :tmdb-id="tmdbId" :season="adSeason" :episode="adEpisode" @settled="onAdsSettled" />
        <div v-if="prestart || stageHold" class="stage-prestart" :class="{ 'is-holding': !prestart }" data-testid="mobile-prestart" @click="onStageTap">
          <img v-if="poster" :src="poster" alt="" class="stage-backdrop" data-testid="stage-backdrop" />
          <template v-if="prestart && !shownIssue && !unavailable">
            <button type="button" class="browser-play stage-play" data-testid="stage-play" :disabled="streamLoading" :aria-label="streamLoading ? 'Подготовка…' : 'Смотреть'" @click.stop="onStageTap"><span class="stage-play__icon" aria-hidden="true"></span></button>
            <p v-if="streamError" role="alert" class="stage-status stream-error">{{ streamError }}</p>
            <p v-else-if="torrentStatus==='partial'" class="stage-status status-hint">Доступны не все серии — остальные появятся позже.</p>
          </template>
        </div>
        <div v-if="veil" :ref="veil.bind" class="stage-veil" :class="{ on: veil.shown.value }" :style="{ transitionDuration: veil.ms + 'ms' }" aria-hidden="true" data-testid="stage-veil" />
        <PlaybackCompatibility v-if="shownIssue" overlay :can-browse="!shownIssue.stopped" :codecs="shownIssue.kind === 'format' ? (phoneVerdict?.label || '') : ''" :issue="shownIssue.kind" :busy="launchBusy" :status="launchMessage" :error="launchError" :alternative="phoneUi ? phoneAlternative : null" :retry="retryable" :message="issueMessage" :data-picked="pickedFatal ? 'true' : undefined" @desktop="emit('desktop')" @browser="browseAnyway" @close="closeNotice" @retry="retryStart" />
        <PlaybackUnavailable v-else-if="unavailable" overlay retry :heading="kind === 'tv' ? 'Серия сейчас не запускается' : 'Фильм сейчас не запускается'" :message="unavailable" @retry="retryUnavailable" />
      </div>
      <div v-else-if="streamUrl || launching || starting" class="torrent-video-wrap" :class="{ 'has-notice': issue }" :aria-busy="launching || starting" data-testid="torrent-video-wrap">
        <!-- Phones: the element exists source-less from the tap on (unlockMedia); desktop only with a stream. -->
        <video
          v-if="streamUrl || (mobile && (starting || launching))"
          ref="video"
          :muted="filmMuted"
          :src="usingAndroidHls ? undefined : (streamUrl || undefined)"
          :controls="Boolean(streamUrl)"
          autoplay
          playsinline
          preload="auto"
          class="torrent-video"
          aria-label="Видеоплеер"
          @ended="onEnded"
          @error="onVideoError"
          @loadedmetadata="onMetadata"
          @playing="onPlaying"
          @pause="onPause"
          @seeking="onSeeking"
          @seeked="onSeeked"
          @timeupdate="onTime"
        />
        <div class="launch-overlay" :class="{ 'is-hidden': !launching || introGone }" :style="{ transitionDuration: DISSOLVE_MS + 'ms' }" role="status" aria-live="polite" :aria-hidden="launching && !introGone ? undefined : 'true'" data-testid="launch-overlay">
          <CinemaIntro :key="introKey" :active="launching && !introGone" :fade-ms="DISSOLVE_MS" target="browser_torrents" class="launch-intro" @started="onIntroStarted" @finished="onIntroClip" />
          <div v-if="waitingFilm && !introGone" class="launch-wait" data-testid="launch-wait"><span class="launch-wait__dot"></span>Загружаем фильм…</div>
        </div>
        <button v-if="soundLocked && !issue && !launching" type="button" class="sound-btn" @click="enableSound">Включить звук</button>
        <p v-if="reconnecting && !issue" class="reconnect-notice" role="status" data-testid="torrent-reconnecting">Связь прервалась — восстанавливаем воспроизведение…</p>
        <AdPlaybackContainer v-if="tmdbId" :key="adKey" ref="adsRef" :main="video" :source="streamUrl || ''" :requested="adsRequested || (!launching && !starting && !!streamUrl)" :covered="launching && !introGone" host-starts surface="torrent_browser" :torrent-kind="kind" :tmdb-id="tmdbId" :season="adSeason" :episode="adEpisode" @settled="onAdsSettled" />
        <button v-if="!issue" type="button" class="stop-btn" aria-label="Закрыть плеер" @click="stopPlayback">✕<span class="stop-label"> Закрыть плеер</span></button>
        <PlaybackCompatibility v-else overlay can-browse :issue="issue.kind" :busy="launchBusy" :status="launchMessage" :error="launchError" @desktop="emit('desktop')" @browser="browseAnyway" @close="closeNotice" />
      </div>
      <PlaybackCompatibility v-else-if="issue || warnBefore" :poster="poster" :codecs="issue ? '' : riskText" :voice="issue ? '' : noticeVoice?.wanted" :playing="issue ? '' : noticeVoice?.playing" :issue="issue ? issue.kind : null" can-browse :busy="launchBusy" :status="launchMessage" :error="launchError" @desktop="emit('desktop')" @browser="browseAnyway" @close="closeNotice" />
      <div v-else class="torrent-player-state torrent-player-ready">
        <img v-if="poster" :src="poster" alt="" class="player-backdrop" loading="lazy" />
        <div class="player-ready-copy">
          <p v-if="torrentStatus==='partial'" class="status-hint">Доступны не все серии — остальные появятся позже.</p>
          <p v-if="streamError" role="alert" class="stream-error">{{ streamError }}</p>
          <button type="button" class="browser-play" :disabled="streamLoading" @click="startPlayback(true)">
            {{ streamLoading ? 'Подготовка…' : '▶ Смотреть в браузере' }}
          </button>
          <p v-if="browserNote" class="player-note" data-testid="browser-note">{{ browserNote }}</p>
          <p v-if="!mobile" class="player-note">Максимальное качество и все аудиодорожки — в приложении KINOSOTA Player.</p>
        </div>
      </div>
      <div v-if="voiceNotice && !issue" class="voice-banner" role="status" data-testid="voice-banner">
        <p v-if="voiceNotice.browser" class="voice-banner-text">В браузере звучит: <b>«{{ voiceNotice.playing }}»</b><span class="voice-banner-globe" title="Звучит в браузере" data-testid="voice-banner-globe"><Globe :size="14" aria-hidden="true" /></span>. <template v-if="mobile">Выбранная озвучка <b>«{{ voiceNotice.wanted }}»</b> в браузере телефона недоступна — выберите другую раздачу.</template><template v-else>Чтобы слушать выбранную озвучку <b>«{{ voiceNotice.wanted }}»</b>, откройте в KINOSOTA Player</template></p>
        <p v-else class="voice-banner-text" data-testid="voice-banner-silent">В браузере звучит только дорожка <b>«{{ voiceNotice.playing }}»</b>, и звук этой раздачи браузер не гарантирует. <template v-if="mobile">Выбранная озвучка <b>«{{ voiceNotice.wanted }}»</b> в браузере телефона недоступна — выберите другую раздачу.</template><template v-else>Чтобы слушать выбранную озвучку <b>«{{ voiceNotice.wanted }}»</b>, откройте в KINOSOTA Player</template></p>
        <button v-if="!mobile" type="button" class="voice-banner-desktop" data-testid="voice-banner-desktop" :disabled="launchBusy" @click="emit('desktop')">Продолжить в KINOSOTA Player</button>
      </div>
      <div v-if="hlsNotice && !issue" class="voice-banner" role="status" data-testid="hls-fallback-banner">
        <p class="voice-banner-text">{{ hlsNotice }}</p>
      </div>
    </template>
    <!-- Phones: the ad's PRO offer (AdPlaybackContainer teleports it here, under the stage, never over the ad). -->
    <div v-if="mobile" class="ad-pro-slot" data-ad-pro-slot></div>
  </section>
</template>
<style scoped>
.torrent-player{margin-top:32px;width:100%;min-width:0;box-sizing:border-box;border:1px solid #313131;border-radius:12px;background:#090b0e;overflow:hidden;display:grid;grid-template-columns:minmax(0,1fr)}
.torrent-player :deep(.subscription-player){border:0;border-radius:0}
.torrent-player-state{aspect-ratio:16/9;min-height:360px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:16px;padding:40px 24px;text-align:center;color:#fff}
.torrent-player-state h2{font-size:24px;line-height:32px;margin:0;text-wrap:balance}.torrent-player-state p{max-width:620px;margin:0;color:#dedede;font-size:16px;line-height:24px}
.torrent-player-state button,.torrent-player-state a{font:inherit;display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:8px 16px;box-sizing:border-box;border:1px solid #f4cc4c;border-radius:8px;background:#f4cc4c;color:#131209;text-decoration:none;cursor:pointer}
.torrent-player-state button:focus-visible,.torrent-player-state a:focus-visible{outline:2px solid #fff;outline-offset:4px}
/* The same 16:9 box as the ready card before, during and after the stream starts. */
.torrent-video-wrap{position:relative;width:100%;aspect-ratio:16/9;min-height:360px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:#000;overflow:hidden;border-radius:12px}
.torrent-video-wrap.has-notice{min-height:420px}
.torrent-player :deep(.compatibility:not(.is-overlay)){border:0;border-radius:0}
.torrent-video{width:100%;height:100%;object-fit:contain;display:block}
/* The intro over the film: an opacity cross-dissolve (with a slight fade-shadow) once the film's first frame is decoded. */
.launch-overlay{position:absolute;inset:0;z-index:31;isolation:isolate;container-type:inline-size;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;box-sizing:border-box;color:#fff;text-align:center;opacity:1;transition:opacity .9s ease}
.launch-overlay.is-hidden{opacity:0;pointer-events:none}
.launch-wait{position:relative;z-index:3;display:flex;align-items:center;justify-content:center;gap:10px;box-sizing:border-box;max-width:calc(100% - 16px);margin:0 0 12%;padding:8px 16px;border-radius:999px;background:rgba(7,11,14,.72);font-size:14px;line-height:1.3;pointer-events:none}
@container (max-width:420px){.launch-wait{gap:6px;padding:5px 10px;font-size:12px}}
@container (max-width:240px){.launch-wait{padding:4px 8px;font-size:10px}}
.launch-wait__dot{width:12px;height:12px;border-radius:50%;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;animation:launch-wait-spin .9s linear infinite}
@keyframes launch-wait-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.launch-overlay,.launch-overlay.is-hidden{transition:none}.launch-wait__dot{animation:none}}
.stop-btn{z-index:32;position:absolute;top:12px;right:12px;background:rgba(0,0,0,.7);color:#fff;border:1px solid rgba(255,255,255,.3);border-radius:8px;padding:6px 12px;min-height:36px;cursor:pointer;font-size:13px}
.sound-btn{z-index:3;position:absolute;top:12px;left:12px;background:rgba(0,0,0,.7);color:#fff;border:1px solid rgba(255,255,255,.3);border-radius:8px;padding:6px 12px;min-height:36px;cursor:pointer;font-size:13px}
.stop-btn:focus-visible,.sound-btn:focus-visible{outline:2px solid #fff;outline-offset:2px}
/* The ad's «Включить звук» (top-right of the ad layer) sits under ✕, never beneath it. */
.torrent-video-wrap :deep(.ad-sound){top:56px;right:12px}
/* Phones (<= 480px, a ~160 px tall frame): one top row — ad label, compact «🔊 звук», ✕ alone (its label stays
   for screen readers via aria-label) — so nothing reaches the ad actions at the bottom. */
@media (max-width:480px){.stop-btn{min-width:36px;padding:6px 10px}.stop-btn .stop-label{display:none}.torrent-video-wrap :deep(.ad-sound){top:12px;right:56px}}
.voice-banner{display:flex;align-items:center;justify-content:space-between;gap:12px 16px;flex-wrap:wrap;padding:12px 16px;border-top:1px solid #313131;background:#10141c;color:#e8ecf4}
.voice-banner-text{margin:0;flex:1 1 320px;font-size:14px;line-height:20px}
.voice-banner-globe{display:inline-grid;place-items:center;vertical-align:-4px;width:26px;height:20px;margin-left:6px;box-sizing:border-box;border-radius:6px;background:rgba(127,216,168,.1);border:1px solid rgba(127,216,168,.32);color:#8fdcb4}
.voice-banner-desktop{flex:none;min-height:40px;padding:8px 16px;border:1px solid #f4cc4c;border-radius:8px;background:#f4cc4c;color:#131209;font:inherit;font-size:14px;font-weight:600;cursor:pointer}
.voice-banner-desktop:disabled{opacity:.6;cursor:default}
.voice-banner-desktop:focus-visible{outline:2px solid #fff;outline-offset:3px}
.status-hint{font-size:14px;color:#9ce8d7;margin:0 0 8px}
.stream-error{color:#ff6b6b;font-size:14px;margin:0 0 8px}
@media(max-width:600px){.torrent-player-state{aspect-ratio:auto;min-height:56.25vw;padding:20px 14px}}
/* Phones/tablets in portrait: a true 16:9 frame (the 360 px floor letterboxed the film on a 390 px screen). */
@media(max-width:767px){.torrent-video-wrap{min-height:0}}
.torrent-player-state.is-compact{aspect-ratio:auto;min-height:96px;padding:24px}
.torrent-player-ready{position:relative;overflow:hidden;isolation:isolate}
.player-backdrop{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-2;opacity:.45}
.torrent-player-ready:before{content:'';position:absolute;inset:0;z-index:-1;background:radial-gradient(ellipse at center,rgba(9,11,14,.35),rgba(9,11,14,.9))}
.player-ready-copy{display:flex;flex-direction:column;align-items:center;gap:12px}
.torrent-player-state .browser-play{background:rgba(9,11,14,.6);color:#fff;border:1px solid rgba(255,255,255,.55);min-height:48px;padding:10px 22px;font-weight:600}
.torrent-player-state .browser-play:hover:not(:disabled){border-color:#fff;background:rgba(9,11,14,.8)}
.player-note{font-size:14px!important;line-height:20px!important;color:#cfd8dc!important}
/* Phones: the top 16:9 stage (edge to edge), its prestart backdrop, the black transition veil and the in-stage notice. */
.torrent-player.is-mobile{margin-top:0;border:0;border-radius:0;background:#000}
.ad-pro-slot:empty{display:none}
.torrent-video-wrap.is-stage{min-height:0;border-radius:0;touch-action:manipulation}
/* Phones: no ✕ in the corner any more — the ad's sound button takes the top-right corner itself. */
.torrent-video-wrap.is-stage :deep(.ad-sound){top:12px;right:12px}
.stage-prestart{position:absolute;inset:0;z-index:32;display:grid;place-items:center;background:#000;cursor:pointer;-webkit-tap-highlight-color:transparent}
.stage-prestart.is-holding{cursor:default;pointer-events:none}
.stage-backdrop{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.stage-prestart:after{content:'';position:absolute;inset:0;background:linear-gradient(to bottom,rgba(0,0,0,0) 45%,rgba(0,0,0,.55) 100%);pointer-events:none}
.stage-play{position:relative;z-index:1;width:68px;height:68px;min-height:0;padding:0;border-radius:50%;border:2px solid rgba(255,255,255,.9);background:rgba(0,0,0,.5);color:#fff;display:grid;place-items:center;cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.45)}
.stage-play:disabled{opacity:.6;cursor:wait}
.stage-play:focus-visible{outline:2px solid #fff;outline-offset:3px}
.stage-play__icon{display:block;width:0;height:0;margin-left:5px;border-style:solid;border-width:12px 0 12px 20px;border-color:transparent transparent transparent #fff}
.stage-status{position:absolute;left:12px;right:12px;bottom:10px;z-index:1;margin:0;font-size:13px;line-height:1.35;color:#fff;text-align:center;text-shadow:0 1px 3px rgba(0,0,0,.9);overflow-wrap:anywhere}
.stage-veil{position:absolute;inset:0;z-index:36;background:#000;opacity:0;pointer-events:none;transition-property:opacity;transition-timing-function:ease}
.stage-veil.on{opacity:1}
.torrent-video-wrap.is-stage.has-notice{aspect-ratio:auto;min-height:56.25vw;display:block}
.torrent-video-wrap.is-stage.has-notice .torrent-video{position:absolute;inset:0}
.torrent-video-wrap.is-stage.has-notice :deep(.compatibility.is-overlay){position:relative;inset:auto;min-height:56.25vw;z-index:40}
@media (prefers-reduced-motion:reduce){.stage-veil{transition:none}}
/* Phones: the access check holds the 16:9 stage; «Загрузка фрагмента…» is a compact pill over the film. */
.torrent-video-wrap.is-checking{background:#000}
.seek-wait{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:33;display:flex;align-items:center;gap:8px;max-width:calc(100% - 24px);box-sizing:border-box;padding:6px 12px;border-radius:999px;background:rgba(7,11,14,.72);color:#fff;font-size:13px;line-height:1.3;pointer-events:none;white-space:nowrap}
/* 0.5.9 phones: the black cover over a film whose frames do not move yet (spinner, or our own ▶ after a refused autoplay). */
.film-cover{position:absolute;inset:0;z-index:30;display:grid;place-items:center;background:#000}
.film-cover__wait{display:flex;align-items:center;gap:10px;max-width:calc(100% - 24px);box-sizing:border-box;padding:8px 16px;border-radius:999px;background:rgba(7,11,14,.72);color:#fff;font-size:14px;line-height:1.3;pointer-events:none}
</style>
