/**
 * Hand a server-issued launch over to KINOSOTA Player via the kinosota:// scheme.
 *
 * Browsers do not tell a page whether a custom-scheme handler exists, so the
 * site asks the backend whether the desktop app redeemed the launch. No
 * credentials ever travel in the link: it only carries a short-lived launch id
 * that the app redeems with its own signed-in session.
 */
import { torrentPlaybackApi, type LaunchState } from '@/api/torrents'

export type { LaunchState }

/** Exact wording requested for the "player is not installed" dialog. */
export const DESKTOP_PLAYER_TEXT = 'Для просмотра фильмов в максимальном качестве и со всеми аудиодорожками скачайте и установите приложение KINOSOTA Player. Плеер уже доступен для скачивания в вашем Профиле'

/** Known PC, no answer this time: never the install text. */
export const DESKTOP_PLAYER_SILENT_TEXT = 'KINOSOTA Player не ответил. Если окно плеера уже открыто, закройте его и нажмите «Повторить». Если плеер удалён или не запускается, переустановите его из Профиля.'

export const DEEP_LINK_RE = /^kinosota:\/\/watch\?launch=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:&mode=(?:compact|fullscreen))?$/

/** Chromium keeps the page when no handler exists; Firefox/Safari would show an error page, so use a frame. */
export function openDeepLink(url: string): void {
  if (!DEEP_LINK_RE.test(url)) throw new Error('Unexpected launch link')
  const chromium = /\b(Chrome|Chromium|Edg|OPR|YaBrowser)\//.test(navigator.userAgent)
  if (chromium) {
    window.location.href = url
    return
  }
  const frame = document.createElement('iframe')
  frame.style.display = 'none'
  frame.setAttribute('aria-hidden', 'true')
  frame.src = url
  document.body.appendChild(frame)
  setTimeout(() => frame.remove(), 5000)
}

/** What the site shows while it waits: the app is starting, starting slowly, or already answered. */
export type LaunchPhase = 'launching' | 'slow' | 'contacted'

export type LaunchResult =
  | { outcome: 'opened' }
  | { outcome: 'failed'; code: string; terminal: boolean; message: string }
  /** KINOSOTA Player is known on this PC but did not answer: retry / reinstall, never the install modal. */
  | { outcome: 'silent' }
  /** No sign of the app at all on a PC where it never answered: the install modal. */
  | { outcome: 'missing' }
  | { outcome: 'expired' }
  | { outcome: 'aborted' }

export type TrackOptions = {
  signal?: AbortSignal
  /** Status poll period. */
  intervalMs?: number
  /** After this, "launching" becomes "slow" (a cold first start). */
  slowMs?: number
  /** Unknown PC, page kept focus, no contact: the player is missing. */
  missingMs?: number
  /** Unknown PC, focus moved away (browser prompt / app window), no contact. */
  focusLostMs?: number
  /** Known PC, no contact: "KINOSOTA Player не ответил" (retry / reinstall). */
  knownMs?: number
  /** The player answered but neither opened nor failed within this time. */
  contactedMs?: number
  /** Override the per-PC memory (tests, background follow-up). */
  known?: boolean
  /** Re-opening the same launch: contacts / errors up to this attempt count are old news. */
  sinceAttempts?: number
  onPhase?: (phase: LaunchPhase) => void
}

export const LAUNCH_PHASE_TEXT: Record<LaunchPhase, string> = {
  launching: 'Открываем KINOSOTA Player…',
  slow: 'Запускаем KINOSOTA Player… Первый запуск может занять до 15 секунд',
  contacted: 'KINOSOTA Player открывает фильм…',
}

/** Site wording for the payload-free failure codes stored by the backend. */
export const LAUNCH_ERROR_TEXT: Record<string, string> = {
  paid_required: 'Для просмотра в KINOSOTA Player нужна подписка PRO',
  account_unavailable: 'Аккаунт заблокирован или недоступен',
  slot_busy: 'К аккаунту уже привязан другой компьютер. Отвяжите его в Профиле → Безопасность и нажмите «Смотреть» ещё раз',
  device_invalid: 'KINOSOTA Player не смог привязать этот компьютер. Переустановите плеер из Профиля',
  expired: 'Ссылка устарела. Нажмите «Смотреть» ещё раз',
  used: 'Ссылка уже использована. Нажмите «Смотреть» ещё раз',
  source_not_found: 'Раздача не найдена. Выберите другую раздачу',
  file_not_found: 'Такой серии нет в выбранной раздаче',
  source_not_ready: 'Раздача ещё готовится. Нажмите «Смотреть» чуть позже',
  not_ready: 'Раздача ещё готовится. Нажмите «Смотреть» чуть позже',
  files_not_loaded: 'Файлы раздачи ещё загружаются. Нажмите «Смотреть» чуть позже',
  node_full: 'Все серверы сейчас заняты. Нажмите «Смотреть» через минуту',
  node_unconfigured: 'Сервер потока сейчас недоступен. Повторите позже',
  internal: 'KINOSOTA Player не смог открыть фильм. Нажмите «Смотреть» ещё раз',
  stalled: 'KINOSOTA Player не завершил запуск. Нажмите «Смотреть» ещё раз',
}

export const launchErrorText = (code: string): string => LAUNCH_ERROR_TEXT[code] || LAUNCH_ERROR_TEXT.internal

/** KINOSOTA Player answered on this PC at least once (per browser profile, no account data). */
export const PLAYER_KNOWN_KEY = 'kinosota.player.known'
const KNOWN_TTL_MS = 365 * 24 * 3600 * 1000

export function playerKnown(now = Date.now()): boolean {
  try {
    const at = Number(window.localStorage.getItem(PLAYER_KNOWN_KEY) || 0)
    return at > 0 && now - at < KNOWN_TTL_MS
  } catch {
    return false
  }
}

export function rememberPlayer(now = Date.now()): void {
  try { window.localStorage.setItem(PLAYER_KNOWN_KEY, String(now)) } catch { /* private mode: ignore */ }
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', finish)
    resolve()
  }
  const timer = setTimeout(finish, ms)
  if (signal?.aborted) finish()
  else signal?.addEventListener('abort', finish, { once: true })
})

/**
 * One state machine for every "open in KINOSOTA Player" button.
 *
 * launching (0–slowMs) → slow → contacted (the app reached /open, so it is
 * installed) → opened / failed. Without any contact: on a PC where the player
 * answered before the result is "silent" (retry / reinstall) after knownMs;
 * otherwise "missing" (install modal) after missingMs, or focusLostMs when the
 * focus moved to a browser prompt or an app window. A terminal failure code
 * ends the wait at once; a retryable one is reported as soon as it is stored.
 */
export async function trackLaunch(launchId: string, options: TrackOptions = {}): Promise<LaunchResult> {
  const {
    signal, intervalMs = 700, slowMs = 6000, missingMs = 15000, focusLostMs = 45000,
    knownMs = 45000, contactedMs = 90000, onPhase,
  } = options
  const known = options.known ?? playerKnown()
  let focusLost = false
  const lost = () => { focusLost = true }
  const hidden = () => { if (document.visibilityState === 'hidden') focusLost = true }
  window.addEventListener('blur', lost)
  window.addEventListener('pagehide', lost)
  document.addEventListener('visibilitychange', hidden)
  const started = Date.now()
  let contactedAt = 0
  let phase: LaunchPhase | null = null
  const enter = (next: LaunchPhase) => {
    if (phase === next) return
    phase = next
    onPhase?.(next)
  }
  enter('launching')
  try {
    while (!signal?.aborted) {
      await sleep(intervalMs, signal)
      if (signal?.aborted) break
      const now = Date.now()
      try {
        const state: LaunchState = await torrentPlaybackApi.launchStatus(launchId, signal)
        if (signal?.aborted) break
        if (state.opened) {
          rememberPlayer()
          return { outcome: 'opened' }
        }
        const fresh = (state.attempts ?? (state.contacted ? 1 : 0)) > (options.sinceAttempts ?? 0)
        if (state.contacted && fresh) {
          rememberPlayer()
          if (!contactedAt) contactedAt = now
          if (state.error) {
            return { outcome: 'failed', code: state.error, terminal: !!state.terminal, message: launchErrorText(state.error) }
          }
          enter('contacted')
        }
        if (state.expired) return { outcome: 'expired' }
      } catch { /* transient network error: keep waiting until the deadline */ }
      if (contactedAt) {
        if (now - contactedAt >= contactedMs) {
          return { outcome: 'failed', code: 'stalled', terminal: false, message: launchErrorText('stalled') }
        }
        continue
      }
      const waited = now - started
      if (waited >= slowMs) enter('slow')
      if (known) {
        if (waited >= knownMs) return { outcome: 'silent' }
      } else if (waited >= (focusLost ? focusLostMs : missingMs)) {
        return { outcome: 'missing' }
      }
    }
    return { outcome: 'aborted' }
  } finally {
    window.removeEventListener('blur', lost)
    window.removeEventListener('pagehide', lost)
    document.removeEventListener('visibilitychange', hidden)
  }
}

/** UI hooks of one launch (watch panel, catalogue hand-off). */
export type LaunchUi = {
  phase: (phase: LaunchPhase) => void
  opened: () => void
  failed: (code: string, message: string, terminal: boolean) => void
  /** Install modal (unknown PC, no contact). */
  missing: () => void
  /** Known PC, no answer: "не ответил" + retry + reinstall. */
  silent: () => void
  /** A late contact closes the modal again. */
  dismiss: () => void
}

/**
 * Drives the UI through one launch. After "missing", "silent" or a retryable
 * failure it keeps following the same launch in the background (up to
 * followMs), so a player that starts late still closes the modal and shows
 * the real outcome instead of a stale install prompt.
 */
export async function driveLaunch(launchId: string, ui: LaunchUi, options: TrackOptions & { followMs?: number } = {}): Promise<boolean> {
  const { followMs = 90000, ...track } = options
  const first = await trackLaunch(launchId, { ...track, onPhase: ui.phase })
  if (first.outcome === 'opened') { ui.opened(); return true }
  if (first.outcome === 'aborted') return false
  if (first.outcome === 'expired') { ui.failed('expired', launchErrorText('expired'), true); return false }
  if (first.outcome === 'failed') {
    // The player showed its own error; «Смотреть» re-opens the same, still unused link.
    ui.failed(first.code, first.message, first.terminal)
    return false
  }
  if (first.outcome === 'missing') ui.missing()
  else ui.silent()
  void trackLaunch(launchId, {
    signal: track.signal, intervalMs: Math.max(track.intervalMs ?? 700, 1500), slowMs: 0,
    known: true, knownMs: followMs, contactedMs: followMs, sinceAttempts: track.sinceAttempts,
    onPhase: (phase) => { if (phase === 'contacted') { ui.dismiss(); ui.phase(phase) } },
  }).then((late) => {
    if (track.signal?.aborted) return
    if (late.outcome === 'opened') { ui.dismiss(); ui.opened() }
    else if (late.outcome === 'failed') { ui.dismiss(); ui.failed(late.code, late.message, late.terminal) }
  })
  return false
}

/**
 * The previous launch can be opened again (same launch id) while the player
 * never redeemed it: a cold retry after "source not ready", a freed PC slot or
 * a player that did not answer. Returns the attempt baseline, or null when a
 * new launch is needed.
 */
export async function reusableLaunch(launchId: string, expiresAt: string, signal?: AbortSignal, now = Date.now()): Promise<number | null> {
  const expires = Date.parse(expiresAt)
  if (!Number.isFinite(expires) || expires - now < 60_000) return null
  try {
    const state: LaunchState = await torrentPlaybackApi.launchStatus(launchId, signal)
    if (state.opened || state.expired || state.terminal && state.error !== 'slot_busy') return null
    return state.attempts ?? 0
  } catch {
    return null
  }
}
