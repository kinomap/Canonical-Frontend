/**
 * Keep the TV awake while a film plays (TV player 054, task 1).
 *
 * Tizen shows its screen saver (and some models suspend the web app) when no remote key was pressed
 * for a while, even during AVPlay playback, unless the app turns it off. Chromium-based TV browsers
 * honour the Screen Wake Lock API. Both are best-effort: an unsupported call never throws.
 */
interface TizenAppCommon {
  setScreenSaver?: (state: unknown, onSuccess?: () => void, onError?: (error: unknown) => void) => void
  AppCommonScreenSaverState?: { SCREEN_SAVER_OFF: unknown; SCREEN_SAVER_ON: unknown }
}

interface WakeLockSentinelLike { release: () => Promise<void> }

let wakeLock: WakeLockSentinelLike | null = null
let wanted = false
let lastTizenState: boolean | null = null

function tizenAppCommon(): TizenAppCommon | null {
  const api = (typeof window !== 'undefined' ? (window as unknown as { webapis?: { appcommon?: TizenAppCommon } }).webapis : undefined)?.appcommon
  return api && typeof api.setScreenSaver === 'function' ? api : null
}

function setTizenScreenSaver(off: boolean): void {
  const api = tizenAppCommon()
  if (!api || lastTizenState === off) return
  lastTizenState = off
  try {
    const states = api.AppCommonScreenSaverState
    const state = states ? (off ? states.SCREEN_SAVER_OFF : states.SCREEN_SAVER_ON) : (off ? 0 : 1)
    api.setScreenSaver!(state, undefined, () => { lastTizenState = null })
  } catch {
    lastTizenState = null
  }
}

async function requestWakeLock(): Promise<void> {
  const nav = typeof navigator !== 'undefined' ? navigator as unknown as { wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> } } : null
  if (!nav?.wakeLock || wakeLock) return
  try {
    const sentinel = await nav.wakeLock.request('screen')
    if (!wanted) { void sentinel.release().catch(() => {}); return }
    wakeLock = sentinel
  } catch {
    // Not allowed (hidden page, policy): the Tizen call and the playing <video> still apply.
  }
}

/** true while a film plays, false on pause / exit. Idempotent. */
export function keepTvScreenAwake(on: boolean): void {
  wanted = on
  setTizenScreenSaver(on)
  if (on) { void requestWakeLock(); return }
  const sentinel = wakeLock
  wakeLock = null
  if (sentinel) void sentinel.release().catch(() => {})
}

/** A wake lock is dropped by the browser when the page hides: take it again when it is visible. */
export function refreshTvScreenAwake(): void {
  if (wanted && !wakeLock) void requestWakeLock()
}

export function resetTvScreenAwakeForTests(): void {
  wakeLock = null
  wanted = false
  lastTizenState = null
}
