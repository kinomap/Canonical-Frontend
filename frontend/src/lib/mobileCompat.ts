/**
 * Old-WebKit compatibility for the web portal (TZ «mobile Safari playback / ads / seek», Block 1).
 *
 * The owner's iPhone 8 Plus runs iOS 15/16. Vite's `target: 'chrome64'` lowers syntax only, never
 * APIs, so a call to an API the engine lacks throws a TypeError at run time:
 * - `AbortSignal.timeout()` exists from Safari / iOS 16.0 (it silently killed every ad request on
 *   iOS 15: AdPlaybackContainer threw before its first fetch), `AbortSignal.any()` from 17.4;
 * - `Array.prototype.at`, `String.prototype.at`, `crypto.randomUUID()`, `structuredClone()` from 15.4.
 *
 * Everything here is a no-op where the engine has the API, so modern browsers behave exactly as
 * before. The Smart TV portal (/tv, /tv/lite) never imports this module and never gets the
 * polyfills: its code and behaviour stay byte for byte as they were.
 */

/**
 * A signal that aborts after `ms` (and, when given, as soon as `parent` aborts), built on
 * AbortController + setTimeout instead of `AbortSignal.timeout` / `AbortSignal.any`.
 * Without AbortController at all (very old engines) the parent (or nothing) is returned: the
 * request then simply has no client-side deadline.
 */
export function timeoutSignal(ms: number, parent?: AbortSignal | null): AbortSignal | undefined {
  if (typeof AbortController !== 'function') return parent ?? undefined
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const abort = () => {
    clearTimeout(timer)
    parent?.removeEventListener?.('abort', abort)
    if (!controller.signal.aborted) controller.abort()
  }
  if (parent?.aborted) { abort(); return controller.signal }
  parent?.addEventListener?.('abort', abort, { once: true })
  timer = setTimeout(abort, Math.max(0, ms))
  return controller.signal
}

/** `fetch` options with a client deadline (see timeoutSignal), merged into the caller's options. */
export function timedFetchOptions<T extends { signal?: AbortSignal | null }>(ms: number, options?: T): T & { signal?: AbortSignal } {
  const base = (options ?? {}) as T
  return { ...base, signal: timeoutSignal(ms, base.signal ?? null) }
}

/** A random request key (RFC 4122 v4 shape) without `crypto.randomUUID` (iOS < 15.4). */
export function randomKey(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  const bytes = new Uint8Array(16)
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes)
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => (b < 16 ? '0' : '') + b.toString(16)).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function relativeAt<T>(this: ArrayLike<T>, index: number): T | undefined {
  const length = this.length >>> 0
  let i = Math.trunc(Number(index)) || 0
  if (i < 0) i += length
  return i < 0 || i >= length ? undefined : this[i]
}

function define(target: object, name: string, value: unknown): void {
  try { Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false }) } catch { /* frozen */ }
}

/** True on the Smart TV portal: nothing of this module may change what runs there. */
function onTvPortal(): boolean {
  const path = typeof window === 'undefined' ? '' : String(window.location?.pathname ?? '')
  return path === '/tv' || path.startsWith('/tv/')
}

/**
 * Installs the missing pieces of the iOS 15.0–15.3 engine the portal code relies on
 * (`Array.prototype.at`, `String.prototype.at`, `TypedArray#at`). Only where they are missing,
 * never on /tv. Returns the names it installed (tests, diagnostics).
 */
export function installMobileCompat(): string[] {
  const installed: string[] = []
  if (onTvPortal()) return installed
  if (typeof Array.prototype.at !== 'function') { define(Array.prototype, 'at', relativeAt); installed.push('Array.prototype.at') }
  if (typeof (String.prototype as { at?: unknown }).at !== 'function') {
    define(String.prototype, 'at', function at(this: string, index: number) { return relativeAt.call(String(this), index) })
    installed.push('String.prototype.at')
  }
  const typed = typeof Uint8Array === 'function' ? Object.getPrototypeOf(Uint8Array.prototype) as { at?: unknown } : null
  if (typed && typeof typed.at !== 'function') { define(typed, 'at', relativeAt); installed.push('TypedArray.prototype.at') }
  return installed
}

/**
 * Picture missing while the film REALLY plays (TZ Block 2 п.3). iOS native HLS fires `loadedmetadata`
 * (readyState 1) once the playlist is parsed, before the first frame is decoded, with videoWidth /
 * videoHeight still 0: judging the picture there blocked films that play perfectly. This watcher asks
 * only after `seconds` of real progress of `currentTime` (playing, not seeking, a decoded current
 * frame); a resume position or a seek back restarts the count, exactly like soundWatcher.
 * 0.5.9: iOS 15.0–15.3 (iPhone 8 Plus) has no requestVideoFrameCallback; there WebKit's decoded-frame counter that
 * grew over the window proves a picture even while videoWidth / videoHeight still read 0.
 */
export function pictureWatcher(seconds = 2.5) {
  let base: number | null = null
  let baseFrames: number | null = null
  let done = false
  return {
    reset() { base = null; baseFrames = null; done = false },
    /** Stop asking for this source (the viewer chose to continue as is). */
    finish() { done = true },
    /** True exactly once when the playing film has no picture. */
    check(video: HTMLVideoElement): boolean {
      if (done || video.paused || video.ended || video.seeking || video.readyState < 2) return false
      if (base === null || video.currentTime < base) { base = video.currentTime; baseFrames = decodedFrames(video); return false }
      if (video.currentTime - base < seconds) return false
      done = true
      const frames = decodedFrames(video)
      if (frames !== null && baseFrames !== null && frames - baseFrames >= 2) return false
      return video.videoWidth === 0 && video.videoHeight === 0
    },
  }
}

/** WebKit's decoded-frame counter (the iOS 15.0–15.3 fallback of requestVideoFrameCallback); null where the engine has none. */
export function decodedFrames(video: HTMLVideoElement): number | null {
  const count = (video as HTMLVideoElement & { webkitDecodedFrameCount?: unknown }).webkitDecodedFrameCount
  return typeof count === 'number' && Number.isFinite(count) ? count : null
}
