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
  /**
   * 0.5.7.12 phones (mobile torrents): what the list below offers instead of this release — 'ready' another prepared
   * quality / voice the phone plays, 'candidate' only releases that still need a preparation, 'none' nothing; null
   * (every other caller, the Telegram player included): the notice keeps its previous text.
   */
  alternative?: 'ready' | 'candidate' | 'none' | null
  /** 0.5.7.12 phones: «Повторить» on a busy / timeout / limit notice. */
  retry?: boolean
  /** 0.5.7.12 phones: the server's own sentence for a limit / start failure (shown instead of the generic lead). */
  message?: string
}>(), { poster: undefined, codecs: '', voice: '', playing: '', issue: null, overlay: false, canBrowse: false, busy: false, status: '', error: '', pro: null, alternative: null, retry: false, message: '' })
const emit = defineEmits<{ desktop: []; browser: []; close: []; retry: [] }>()
/** 0.5.7.12 phones: a start that failed (load / timeout / account limit), not a format the phone cannot show. */
// 0.6.1: «network» (the film was shown, then the next second never arrived) and «no-index» (422: the node could
// not prepare this file) are temporary / preparation failures with «Повторить», never a format verdict.
const startIssue = computed(() => mobile && ['busy', 'timeout', 'limit', 'network', 'no-index'].includes(props.issue ?? ''))

/** Only the sound is named (AC-3, DTS…, no video codec): the browser shows the picture without sound. */
const audioOnly = computed(() => !!props.codecs && /AC-3|DTS|TrueHD|PCM|FLAC|Layer II/.test(props.codecs) && !/HEVC|AV1|VC-1|MPEG-2|XviD|формат файла/.test(props.codecs))
const lead = computed(() => {
  // Phones (TZ «unified mobile player» Блок Г): one honest message, known before any intro.
  if (mobile && props.issue === 'format') return `Формат этой раздачи${props.codecs ? ` (${props.codecs})` : ''} не поддерживается на этом устройстве.`
  if (mobile && props.issue === 'unavailable') return 'Эта раздача сейчас недоступна.'
  if (mobile && props.issue === 'busy') return 'Сервер для телефона сейчас перегружен — попробуйте через минуту.'
  if (mobile && props.issue === 'timeout') return props.message || 'Раздача слишком медленно отвечает — повторите попытку или выберите другое качество.'
  if (mobile && props.issue === 'network') return props.message || 'Не удалось загрузить видео с этой секунды: сеть или раздача не ответили вовремя. Нажмите «Повторить» — просмотр продолжится с того же места.'
  if (mobile && props.issue === 'no-index') return props.message || 'Эту раздачу не удалось подготовить для телефона. Повторите попытку позже или выберите другое качество.'
  if (mobile && props.issue === 'limit') return props.message || 'Превышен лимит одновременных просмотров на аккаунте. Остановите просмотр на другом устройстве.'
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
const heading = computed(() => {
  if (voiceOnly.value) return 'Выбранная озвучка недоступна в браузере'
  if (startIssue.value) return props.issue === 'limit' ? 'Слишком много одновременных просмотров' : props.issue === 'busy' ? 'Сервер для телефона занят' : props.issue === 'network' ? 'Воспроизведение прервалось' : 'Фильм не запустился'
  return mobile ? 'Этот формат не воспроизводится в браузере телефона' : 'Фильм несовместим с вашим браузером'
})
/**
 * Phones: the honest hint under the notice. With `alternative` known (mobile torrents) it never promises a release
 * that is not there; without it (the Telegram player, older callers) the previous sentence stays.
 */
const mobileHint = computed(() => {
  if (props.alternative === 'none') return 'Другого подходящего качества для телефона сейчас нет. Этот фильм можно посмотреть на Smart TV или на компьютере.'
  if (props.alternative === 'candidate') return 'Выберите ниже другое качество или озвучку — её подготовка займёт несколько минут. Этот фильм также можно посмотреть на Smart TV или на компьютере.'
  if (props.alternative === 'ready') return 'Выберите ниже другое качество или озвучку — просмотр запустится сразу. Этот фильм также можно посмотреть на Smart TV или на компьютере.'
  return 'Выберите ниже другое качество или озвучку — просмотр запустится сразу. Этот фильм также можно посмотреть на Smart TV или на компьютере.'
})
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
/** «Повторить»: a start that may work a moment later (busy / timeout / limit), never a format refusal. */
const retryShown = computed(() => startIssue.value && props.retry)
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
   <p v-if="mobile && !(startIssue && alternative === null)" data-testid="codec-notice-mobile">{{ mobileHint }}</p>
   <p v-else>В KINOSOTA Player таких ограничений нет: продолжите просмотр в нём — плеер откроется автоматически, запускать его отдельно на компьютере не нужно.</p>
   <div class="compatibility-actions">
    <router-link v-if="!mobile && pro === false" class="primary" to="/profile?tab=billing">Оформить PRO</router-link>
    <button v-else-if="!mobile" type="button" class="primary" data-testid="codec-notice-desktop" :disabled="busy" :aria-busy="busy" @click="emit('desktop')">{{ busy ? 'Открываем KINOSOTA Player…' : '▶ Продолжить в KINOSOTA Player' }}</button>
    <button v-if="retryShown" type="button" class="primary" data-testid="codec-notice-retry" @click="emit('retry')">Повторить</button>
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
