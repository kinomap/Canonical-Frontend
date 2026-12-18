<script setup lang="ts">
/**
 * The incompatibility notice shown in the player window: the browser cannot
 * play this film's codecs, KINOSOTA Player can. «Продолжить в KINOSOTA Player»
 * hands the film over to the installed app, which opens by itself; ✕ closes
 * the notice (the page decides what stays on screen). Phones get no ✕.
 */
import { computed } from 'vue'
import { isMobileBrowser, type CompatibilityIssue } from '@/lib/browserCodecs'
/** A phone has no KINOSOTA Player: the notice offers another release or browsing anyway, never the app. */
const mobile = isMobileBrowser()
const props = withDefaults(defineProps<{
  poster?: string
  /** Codecs named by the release, e.g. «HEVC (H.265) и DTS». */
  codecs?: string
  /** The chosen voice the browser cannot play (no ready release has it as the first track)… */
  voice?: string
  /** …and the first track of the file: the voice the browser plays instead. */
  playing?: string
  issue?: CompatibilityIssue
  /** Drawn over a paused video instead of replacing the player. */
  overlay?: boolean
  /** The browser can still try (no sound / risky release); a fatal decode error cannot. */
  canBrowse?: boolean
  busy?: boolean
  status?: string
  error?: string
  /** false: KINOSOTA Player needs PRO for this account; null: unknown. */
  pro?: boolean | null
}>(), { poster: undefined, codecs: '', voice: '', playing: '', issue: null, overlay: false, canBrowse: false, busy: false, status: '', error: '', pro: null })
const emit = defineEmits<{ desktop: []; browser: []; close: [] }>()

/** Only the sound is named (AC-3, DTS…, no video codec): the browser shows the picture without sound. */
const audioOnly = computed(() => !!props.codecs && /AC-3|DTS|TrueHD|PCM|FLAC|Layer II/.test(props.codecs) && !/HEVC|AV1|VC-1|MPEG-2|XviD|формат файла/.test(props.codecs))
const lead = computed(() => {
  // Phones (TZ «unified mobile player» Блок Г): one honest message, known before any intro.
  if (mobile && props.issue === 'format') return `Формат этой раздачи${props.codecs ? ` (${props.codecs})` : ''} не поддерживается на этом устройстве.`
  if (mobile && props.issue === 'unavailable') return 'Эта раздача сейчас недоступна.'
  if (audioOnly.value) return mobile
    ? `Аудиокодеки этого фильма не поддерживаются браузером телефона: ${props.codecs}. В браузере он пойдёт без звука — выберите другую раздачу или смотрите без звука.`
    : `Аудиокодеки этого фильма не поддерживаются вашим браузером: ${props.codecs}. В браузере он пойдёт без звука — продолжите в KINOSOTA Player или смотрите без звука.`
  if (props.codecs) return `Этот фильм записан кодеками, которые ваш браузер не воспроизводит: ${props.codecs}.`
  switch (props.issue) {
    case 'container': return 'Формат файла этого фильма или его кодеки не поддерживаются вашим браузером.'
    case 'pixel': return 'Видео этого фильма записано в формате изображения (например, 10 бит), который кодеки вашего браузера не поддерживают.'
    case 'video': return 'Браузер воспроизводит звук, но не может показать изображение: видеокодек этого фильма не поддерживается.'
    case 'audio': return 'Браузер показывает изображение, но не воспроизводит звук: аудиокодек этого фильма (например, AC-3 или DTS) не поддерживается.'
    // Release 2: the node answered 415 hls_unsupported_codec (phones only; it never transcodes video).
    case 'hls-video': return 'Видеокодек этой раздачи (например, VC-1, MPEG-2 или XviD) в браузере телефона не воспроизводится.'
    default: return 'Видео или звук этого фильма записаны кодеками, которые ваш браузер не поддерживает.'
  }
})
/** Only the voice is the problem: the browser plays the file, but another track. */
const voiceOnly = computed(() => !!props.voice && !props.codecs && !props.issue)
const heading = computed(() => voiceOnly.value ? 'Выбранная озвучка недоступна в браузере' : mobile ? 'Этот формат не воспроизводится в браузере телефона' : 'Фильм несовместим с вашим браузером')
const voiceText = computed(() => {
  if (!props.voice) return ''
  const instead = props.playing ? `В браузере звучит: «${props.playing}». ` : ''
  return mobile
    ? `${instead}Выбранная озвучка «${props.voice}» в браузере телефона недоступна.`
    : `${instead}Выбранная озвучка «${props.voice}» звучит только в KINOSOTA Player.`
})
/** iPhone / iPad + MKV (Release 1): no desktop app on a phone, the format is coming to the browser itself. */
const iosMatroska = computed(() => mobile && /MKV/.test(props.codecs) && props.issue !== 'format')
/** Phones: the picture can never be shown here — no «Смотреть в браузере»; it stays only for a sound problem or a voice notice. */
const phoneFatal = computed(() => mobile && ((!!props.issue && props.issue !== 'audio') || (!!props.codecs && !audioOnly.value)))
const browseLabel = computed(() => {
  if (audioOnly.value) return 'Смотреть в браузере без звука'
  if (props.issue === 'audio') return 'Смотреть в браузере без звука'
  if (props.issue === 'codec' || props.issue === 'container') return 'Попробовать ещё раз в браузере'
  return 'Всё равно смотреть в браузере'
})
</script>
<template>
 <section class="compatibility" :class="{ 'is-overlay': overlay, 'is-mobile': mobile }" role="alert" aria-labelledby="compatibility-title" data-testid="codec-notice">
  <img v-if="poster && !overlay" :src="poster" alt="" class="compatibility-backdrop" loading="lazy" />
  <div class="compatibility-card">
   <div class="compatibility-badge" aria-hidden="true">!</div>
   <h2 id="compatibility-title">{{ heading }}</h2>
   <p v-if="!voiceOnly" class="compatibility-lead">{{ lead }}</p>
   <p v-if="voiceText" class="compatibility-lead" data-testid="codec-notice-voice">{{ voiceText }}</p>
   <p v-if="iosMatroska" data-testid="codec-notice-ios-mkv">Этот формат на iPhone скоро заработает прямо в браузере.</p>
   <!-- TZ «mobile player redesign» Block Б: one honest notice — another quality below, or Smart TV / a computer (no desktop CTA on a phone). -->
   <p v-if="mobile" data-testid="codec-notice-mobile">Выберите ниже другое качество или озвучку — просмотр запустится сразу. Этот фильм также можно посмотреть на Smart TV или на компьютере.</p>
   <p v-else>В KINOSOTA Player таких ограничений нет: продолжите просмотр в нём — плеер откроется автоматически, запускать его отдельно на компьютере не нужно.</p>
   <div class="compatibility-actions">
    <router-link v-if="!mobile && pro === false" class="primary" to="/profile?tab=billing">Оформить PRO</router-link>
    <button v-else-if="!mobile" type="button" class="primary" data-testid="codec-notice-desktop" :disabled="busy" :aria-busy="busy" @click="emit('desktop')">{{ busy ? 'Открываем KINOSOTA Player…' : '▶ Продолжить в KINOSOTA Player' }}</button>
    <button v-if="canBrowse && issue !== 'hls-video' && !phoneFatal" type="button" :class="mobile ? 'primary' : 'secondary'" data-testid="codec-notice-browser" @click="emit('browser')">{{ browseLabel }}</button>
   </div>
   <p v-if="!mobile && pro === false" class="compatibility-note">KINOSOTA Player — приложение для Windows, macOS и Linux, доступно с подпиской PRO.</p>
   <p v-if="status" class="compatibility-status" role="status">{{ status }}</p>
   <p v-if="error" class="compatibility-error" role="alert">{{ error }}</p>
   <p v-if="!mobile" class="compatibility-links"><router-link to="/profile#desktop-player">Скачать KINOSOTA Player</router-link><span aria-hidden="true">·</span><router-link to="/player">Подробнее о KINOSOTA Player</router-link></p>
  </div>
  <!-- Phones: one honest notice without ✕ (TZ «mobile Safari» Block 2 п.3); another quality / voice below restarts the choice. -->
  <button v-if="!mobile" type="button" class="compatibility-close" aria-label="Закрыть" title="Закрыть" data-testid="codec-notice-close" @click="emit('close')">✕</button>
 </section>
</template>
<style scoped>
.compatibility{position:relative;isolation:isolate;overflow:hidden;width:100%;aspect-ratio:16/9;min-height:340px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;padding:clamp(20px,4vw,48px);background:#0b0f12;border:1px solid #b88d27;border-radius:12px;color:#eef2f6;text-align:center}
.compatibility.is-overlay{position:absolute;inset:0;z-index:40;aspect-ratio:auto;min-height:0;border:0;border-radius:0;background:rgba(5,7,9,.9);overflow:auto}
.compatibility-backdrop{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-2;opacity:.3}
.compatibility:before{content:'';position:absolute;inset:0;z-index:-1;background:radial-gradient(ellipse at center,rgba(11,15,18,.55),rgba(11,15,18,.95))}
.compatibility.is-overlay:before{display:none}
/* Phones: a long notice grows the box instead of being clipped by the 16:9 frame. */
@media (max-width:600px){.compatibility:not(.is-overlay){aspect-ratio:auto;min-height:0}}
.compatibility-card{display:flex;flex-direction:column;align-items:center;gap:12px;max-width:640px}
.compatibility-badge{display:grid;place-items:center;width:48px;height:48px;border-radius:50%;background:#ffc400;color:#141414;font-weight:800;font-size:26px;line-height:1}
.compatibility h2{font-size:clamp(20px,2.6vw,28px);margin:0;line-height:1.25;text-wrap:balance}
.compatibility p{margin:0;color:#c2cbd3;line-height:1.55;font-size:15px}
.compatibility .compatibility-lead{color:#ffe08a;font-weight:600}
.compatibility-actions{display:flex;flex-wrap:wrap;justify-content:center;gap:10px;margin-top:6px}
.compatibility .primary,.compatibility .secondary{font:inherit;display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:10px 20px;box-sizing:border-box;border-radius:10px;font-weight:700;text-decoration:none;cursor:pointer}
.compatibility .primary{background:#ffc400;color:#141414;border:1px solid #ffc400}
.compatibility .primary:disabled{opacity:.7;cursor:progress}
.compatibility .secondary{background:transparent;color:#fff;border:1px solid rgba(255,255,255,.35)}
.compatibility .secondary:hover{border-color:#fff}
.compatibility .primary:focus-visible,.compatibility .secondary:focus-visible,.compatibility-links a:focus-visible{outline:2px solid #fff;outline-offset:3px}
.compatibility .compatibility-status{color:#9ce8d7}
.compatibility .compatibility-error{color:#ff8a8a}
.compatibility .compatibility-note{font-size:14px}
.compatibility-links{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;font-size:14px!important}
.compatibility-links a{color:#ffce40;min-height:32px;display:inline-flex;align-items:center}
.compatibility-close{position:absolute;top:12px;right:12px;z-index:1;display:grid;place-items:center;width:36px;height:36px;padding:0;box-sizing:border-box;border:1px solid rgba(255,255,255,.28);border-radius:50%;background:rgba(5,7,9,.55);color:#fff;font:inherit;font-size:16px;line-height:1;cursor:pointer;transition:background .2s ease,border-color .2s ease}
.compatibility-close:hover{background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.6)}
.compatibility-close:focus-visible{outline:2px solid #fff;outline-offset:2px}
@media(max-width:600px){.compatibility{aspect-ratio:auto;min-height:56.25vw;padding:20px 14px}}
/* Phones (320–430 px): the notice inside the 16:9 stage — compact, never wider than the screen, nothing clipped. */
.compatibility.is-mobile{max-width:100%;min-width:0;padding:16px 12px 14px}
.compatibility.is-mobile .compatibility-card{gap:8px;max-width:100%;min-width:0;padding:0 26px}
.compatibility.is-mobile .compatibility-badge{display:none}
.compatibility.is-mobile h2{font-size:17px}
.compatibility.is-mobile p{font-size:14px;line-height:1.45}
.compatibility.is-mobile h2,.compatibility.is-mobile p{overflow-wrap:anywhere;max-width:100%}
.compatibility.is-mobile .compatibility-actions{width:100%}
.compatibility.is-mobile .primary,.compatibility.is-mobile .secondary{max-width:100%;white-space:normal;text-align:center;min-height:44px;padding:8px 14px}
.compatibility.is-mobile .compatibility-close{top:8px;right:8px;width:32px;height:32px}
</style>
