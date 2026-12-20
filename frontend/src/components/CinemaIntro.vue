<script setup lang="ts">
/**
 * The KINOSOTA intro as a full-bleed layer. It starts on mount (the «Смотреть» click),
 * paints its first frame at once (poster + CSS background, never black) and, when
 * `active` turns false or the layer unmounts, fades its sound out while the parent
 * cross-fades the picture. Reduced motion shows the first frame only.
 * Ambient hold: a film slower than the clip never meets black. Near its end the clip is never
 * paused (no freeze, no stutter): it plays on to its natural end and rests on its final picture
 * (a custom clip cross-fades to its admin still), drifting in a slow zoom until the parent
 * dissolves it into the next stage.
 * The clip comes from the admin-managed config (GET /api/v1/cinema/intro, cached) and is always
 * streamed from a Media Node (https://<node>/intro/...); nothing of it is bundled with this site.
 * When the intro is switched off (or no node serves it) the layer is a plain backdrop and nothing plays.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { tr } from '@/i18n'
import { DISSOLVE_MS, HOLD_LEAD_S, attachIntroAudio, introConfig, introEnabledFor, introSources, loadIntroConfig, prefersReducedMotion, startIntro, type IntroAudio, type IntroConfig, type IntroStart, type IntroTarget } from '@/lib/cinemaIntro'
// Phones (TZ «unified mobile player» Блок Б п.2): the intro goes into the stage AudioContext unlocked in the ▶ tap.
import { fadeMedia, iosStagePhone, releasePlaybackSession, routeThroughGain } from '@/lib/mobileAudioFade'
// iOS / iPadOS WebKit phones (0.5.7.11): never a MediaElementAudioSourceNode; the intro's sound is a decoded buffer.
import { attachIntroBuffer, type IntroBufferAudio } from '@/lib/introBufferAudio'
import { mobileStageEnabled, stageLog } from '@/lib/mobileStageLog'

/** `target`: the playback surface; the intro plays only where the admin enabled it. */
const props = withDefaults(defineProps<{ active?: boolean; fadeMs?: number; target?: IntroTarget }>(), { active: true, fadeMs: DISSOLVE_MS, target: undefined })
/** `finished`: the clip reached its final picture (or cannot play): the next stage (pre-roll / film) may start. */
const emit = defineEmits<{ started: [result: IntroStart]; finished: [] }>()
const video = ref<HTMLVideoElement | null>(null)
const still = prefersReducedMotion()
// Reactive until the clip starts: a /tv view mounted before loadIntroConfig() answered (an empty TV session) begins
// the intro as soon as the answer enables it. From then on it is frozen: a refresh never swaps the clip under the viewer.
const frozen = ref<IntroConfig | null>(null)
const config = computed(() => frozen.value ?? introConfig.value)
const enabled = computed(() => !!config.value.video_url && (props.target ? introEnabledFor(config.value, props.target) : config.value.enabled))
/**
 * Phones on iOS / iPadOS WebKit (0.5.7.9): the H.264 + AAC 48 kHz mp4 only — never a WebM (VP9 + Opus) candidate first
 * for AVPlayer (the clip it really picked is logged in `intro:start`). Everyone else keeps WebM, then mp4.
 */
const iosPhone = iosStagePhone()
const sources = computed(() => (iosPhone ? introSources(config.value).filter((source) => source.type === 'video/mp4') : introSources(config.value)))
const poster = computed(() => config.value.poster_url)
const backdrop = computed(() => (poster.value ? { backgroundImage: `url('${poster.value}')` } : undefined))
const holdStill = computed(() => (config.value.is_custom ? config.value.still_url : null))
const holding = ref(false)
/** The browser started the intro muted (strict autoplay policy): a visible control brings the sound in. */
const soundBlocked = ref(false)
let audio: IntroAudio | null = null
/** iOS phones, `buffer` mode: the AudioBufferSourceNode player that follows this clip (the clip itself is muted). */
let buffered: IntroBufferAudio | null = null
let begun = false
let ending: Promise<void> | null = null

/** iOS `buffer` path: the clip plays muted (its sound is the buffer); a refused play leaves the poster, never black. */
async function startMuted(media: HTMLMediaElement): Promise<IntroStart> {
  media.muted = true
  try { await media.play(); return 'sound' } catch { return 'blocked' }
}

async function begin() {
  const media = video.value
  if (!media || still || !enabled.value || begun) return
  begun = true
  frozen.value = introConfig.value
  if (iosPhone) return beginIos(media)
  const route = mobileStageEnabled() ? routeThroughGain(media, 'intro') : null
  // Phones without a route (profile `native`, no CORS): never a second, private AudioContext (it was born suspended in
  // iOS and returned a fake 900 ms `volume` ramp on a read-only volume) — a writable volume fades (Android), iOS is
  // logged honestly as `path: 'none'`. Desktop keeps attachIntroAudio.
  audio = route ? { webAudio: true, fadeOut: (ms: number) => route.fadeTo(0, ms) } : mobileStageEnabled() ? { webAudio: false, fadeOut: (ms: number) => fadeMedia(media, 0, ms, 'intro') } : attachIntroAudio(media)
  const result = await startIntro(media)
  stageLog('intro:start', { result, gain: !!route, clip: /\.webm(?:[?#]|$)/i.test(media.currentSrc || '') ? 'webm' : 'mp4' })
  // A strict autoplay policy started the intro muted: the viewer's next gesture brings the sound in.
  if (result === 'muted') { soundBlocked.value = true; armUnmute(media) }
  emit('started', result)
}

/**
 * iOS / iPadOS WebKit phones (0.5.7.11): `buffer` (the decoded intro audio is ready and the stage context was unlocked
 * in the ▶ tap) plays the clip muted and its sound through AudioBufferSourceNode → GainNode, so it fades out before the
 * ad / film; anything else is the honest `native` path: the clip's own sound, no fade (iOS volume is read-only).
 */
async function beginIos(media: HTMLVideoElement) {
  const decision = attachIntroBuffer(media, frozen.value)
  stageLog('intro:audio', decision.path === 'buffer' ? { path: 'buffer' } : { path: 'native', reason: decision.reason })
  let result: IntroStart
  if (decision.path === 'buffer') {
    const player = decision
    buffered = player
    audio = { webAudio: true, fadeOut: (ms: number) => player.fadeOut(ms).finally(() => releasePlaybackSession('intro-faded')) }
    result = await startMuted(media)
    if (result === 'blocked') { player.dispose(); buffered = null; releasePlaybackSession('intro-blocked') }
  } else {
    releasePlaybackSession('intro-native')
    audio = { webAudio: false, fadeOut: (ms: number) => fadeMedia(media, 0, ms, 'intro') }
    result = await startIntro(media)
  }
  stageLog('intro:start', { result, gain: false, path: buffered ? 'buffer' : 'native', clip: /\.webm(?:[?#]|$)/i.test(media.currentSrc || '') ? 'webm' : 'mp4' })
  if (result === 'muted' && !buffered) { soundBlocked.value = true; armUnmute(media) }
  emit('started', result)
}

const UNMUTE_EVENTS = ['pointerdown', 'touchstart', 'keydown'] as const
let disarmUnmute: (() => void) | null = null
function armUnmute(media: HTMLMediaElement) {
  if (typeof window === 'undefined') return
  const unmute = () => { disarmUnmute?.(); if (!ending) { media.muted = false; soundBlocked.value = false } }
  disarmUnmute = () => { UNMUTE_EVENTS.forEach((name) => window.removeEventListener(name, unmute)); disarmUnmute = null }
  UNMUTE_EVENTS.forEach((name) => window.addEventListener(name, unmute, { passive: true }))
}

/** Sound out over the dissolve, then pause. Safe to call more than once. */
function end(): Promise<void> {
  const media = video.value
  if (!media) return Promise.resolve()
  if (!ending) stageLog('intro:fade-out', { ms: props.fadeMs })
  ending ??= (audio ? audio.fadeOut(props.fadeMs) : Promise.resolve())
    .catch(() => {})
    .finally(() => { try { media.pause() } catch { /* jsdom */ } })
  return ending
}

/**
 * Rest on the final picture while the next stage is still loading; the dissolve later takes it from here.
 * Never `pause()` here: the clip runs out naturally (the browser keeps its last frame), so there is no
 * visual freeze and no cut in the sound.
 */
function hold() {
  const media = video.value
  if (media && !ending) emit('finished')
  if (!media || holding.value || ending || !props.active) return
  holding.value = true
}
function onTime() {
  const media = video.value
  if (!media || holding.value) return
  const { duration, currentTime } = media
  if (Number.isFinite(duration) && duration > HOLD_LEAD_S && currentTime >= duration - HOLD_LEAD_S) hold()
}

watch(() => props.active, (active) => { if (!active) void end() })
// The answer of loadIntroConfig() came after the mount and switched the intro on: start it now.
watch(enabled, (on) => { if (on && props.active) void nextTick(() => begin()) })
onMounted(() => {
  void loadIntroConfig()
  if (props.active) void begin()
})
onBeforeUnmount(() => { disarmUnmute?.(); void end().finally(() => { buffered?.dispose(); buffered = null; if (iosPhone) releasePlaybackSession('intro-unmounted') }) })
defineExpose({ end, enabled, holding, soundBlocked })
</script>

<template>
  <div class="cinema-intro" :class="{ 'is-off': !enabled, 'is-holding': holding }" :style="enabled ? backdrop : undefined" aria-hidden="true" data-testid="cinema-intro" :data-intro-version="config.version">
    <template v-if="!enabled" />
    <img v-else-if="still" :src="poster" alt="" class="cinema-intro__media" />
    <video
      v-else
      ref="video"
      class="cinema-intro__media"
      :poster="poster"
      crossorigin="anonymous"
      playsinline
      preload="auto"
      disablepictureinpicture
      disableremoteplayback
      tabindex="-1"
      @timeupdate="onTime"
      @ended="hold"
    >
      <source v-for="source in sources" :key="source.src" :src="source.src" :type="source.type" />
    </video>
    <img v-if="enabled && !still && holdStill" :src="holdStill" alt="" class="cinema-intro__media cinema-intro__hold" data-testid="cinema-intro-hold" />
  </div>
</template>

<style>
.cinema-intro{position:absolute;inset:0;z-index:0;overflow:hidden;pointer-events:none;background:#1d2e39 center/cover no-repeat}
.cinema-intro.is-off{background:#070b0e}
.cinema-intro__media{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.cinema-intro__hold{opacity:0;transition:opacity 600ms ease}
.cinema-intro.is-holding .cinema-intro__hold{opacity:1}
.cinema-intro.is-holding .cinema-intro__media{animation:cinema-intro-ambient 24s cubic-bezier(.22,.61,.36,1) forwards;transform-origin:50% 50%}
@keyframes cinema-intro-ambient{from{transform:scale(1)}to{transform:scale(1.05)}}
@media (prefers-reduced-motion: reduce){.cinema-intro.is-holding .cinema-intro__media{animation:none}}
</style>
