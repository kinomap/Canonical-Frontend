/**
 * Persistent TV player breadcrumbs (TV player 054, task 1).
 *
 * The «выброс» on a TV usually kills the whole WebView (Media Station X restarts), so an in-memory log
 * dies with it. Breadcrumbs are written synchronously to localStorage — a small ring of safe events
 * (names, positions, engine, buffered seconds, JS heap) plus a session marker. A session that never
 * wrote «session_end» was killed: the next start reports it (debug console, ↑↑↓↓ or the info overlay)
 * with its last breadcrumbs, so the cause can be read on the TV itself after the restart.
 *
 * Never stored: tokens, query strings, full stream URLs, user data. Hosts / paths are masked.
 */

const LOG_KEY = 'kinosota.tv.crashlog.v1'
const SESSION_KEY = 'kinosota.tv.session.v1'
const MAX_ENTRIES = 160
const MAX_TEXT = 160

export interface Breadcrumb {
  /** epoch ms */
  t: number
  /** session id */
  s: string
  /** event name */
  e: string
  d?: Record<string, string | number | boolean | null>
}

export interface PlayerSession {
  id: string
  startedAt: number
  lastAliveAt: number
  ended: boolean
  endReason?: string
  meta?: Record<string, string | number | boolean | null>
  alive?: Record<string, string | number | boolean | null>
}

export interface UncleanSession {
  session: PlayerSession
  /** ms between the last heartbeat and this start (how long the TV was gone) */
  silentForMs: number
  lastCrumbs: Breadcrumb[]
}

let storageRef: Storage | null | undefined
let currentSession: PlayerSession | null = null
let memoryLog: Breadcrumb[] = []

function storage(): Storage | null {
  if (storageRef !== undefined) return storageRef
  try {
    const store = typeof window !== 'undefined' ? window.localStorage : null
    if (store) {
      const probe = '__kinosota_probe__'
      store.setItem(probe, '1')
      store.removeItem(probe)
    }
    storageRef = store
  } catch {
    storageRef = null
  }
  return storageRef
}

/** Test hook: forget the cached storage handle and in-memory state. */
export function resetTvCrashLogForTests(): void {
  storageRef = undefined
  currentSession = null
  memoryLog = []
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
// A secret-looking run: long, and mixing letters with digits (identifiers like «previous_session_unclean» stay).
const LONG_TOKEN_RE = /[A-Za-z0-9_\-~+=]{24,}/g

/** Strip anything secret-looking: query / fragment, UUIDs, long tokens; clamp the length. */
export function sanitizeCrumbText(value: unknown): string {
  let text = typeof value === 'string' ? value : value instanceof Error ? `${value.name}: ${value.message}` : String(value)
  text = text.replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1')
  text = text.replace(UUID_RE, '<id>').replace(LONG_TOKEN_RE, run => (/\d/.test(run) && /[A-Za-z]/.test(run) ? '<redacted>' : run))
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text
}

function cleanData(data?: Record<string, unknown>): Breadcrumb['d'] | undefined {
  if (!data) return undefined
  const out: NonNullable<Breadcrumb['d']> = {}
  for (const [key, value] of Object.entries(data).slice(0, 12)) {
    if (value === undefined) continue
    if (value === null || typeof value === 'boolean') out[key] = value
    else if (typeof value === 'number') out[key] = Number.isFinite(value) ? Math.round(value * 10) / 10 : null
    else out[key] = sanitizeCrumbText(value)
  }
  return out
}

function readJson<T>(key: string, fallback: T): T {
  const store = storage()
  if (!store) return fallback
  try {
    const raw = store.getItem(key)
    return raw ? JSON.parse(raw) as T : fallback
  } catch {
    return fallback
  }
}

function writeJson(key: string, value: unknown): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(key, JSON.stringify(value))
  } catch {
    // Quota: keep the newest half and try once more; a TV with no storage just loses the trail.
    if (key === LOG_KEY && Array.isArray(value)) {
      try { store.setItem(key, JSON.stringify(value.slice(-Math.floor(MAX_ENTRIES / 2)))) } catch { /* ignore */ }
    }
  }
}

export function readTvCrumbs(): Breadcrumb[] {
  const stored = readJson<Breadcrumb[]>(LOG_KEY, [])
  return Array.isArray(stored) ? stored : memoryLog
}

/** Append one breadcrumb (synchronous write: it must survive a renderer crash a second later). */
export function tvCrumb(event: string, data?: Record<string, unknown>): void {
  const entry: Breadcrumb = { t: Date.now(), s: currentSession?.id ?? '-', e: sanitizeCrumbText(event).slice(0, 48) }
  const cleaned = cleanData(data)
  if (cleaned && Object.keys(cleaned).length) entry.d = cleaned
  const log = storage() ? readTvCrumbs() : memoryLog
  log.push(entry)
  const trimmed = log.length > MAX_ENTRIES ? log.slice(-MAX_ENTRIES) : log
  memoryLog = trimmed
  writeJson(LOG_KEY, trimmed)
}

function newSessionId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * Start a player session. Returns the previous session when it never ended cleanly (the TV / MSX
 * killed the page): that is the crash evidence the owner asked for.
 */
export function startTvSession(meta?: Record<string, unknown>): UncleanSession | null {
  const previous = readJson<PlayerSession | null>(SESSION_KEY, null)
  let unclean: UncleanSession | null = null
  if (previous && typeof previous === 'object' && previous.id && !previous.ended) {
    unclean = {
      session: previous,
      silentForMs: Math.max(0, Date.now() - (previous.lastAliveAt || previous.startedAt || Date.now())),
      lastCrumbs: readTvCrumbs().filter(item => item.s === previous.id).slice(-10),
    }
  }
  const now = Date.now()
  currentSession = { id: newSessionId(), startedAt: now, lastAliveAt: now, ended: false, meta: cleanData(meta) }
  writeJson(SESSION_KEY, currentSession)
  if (unclean) {
    tvCrumb('previous_session_unclean', {
      prev: unclean.session.id,
      silent_s: Math.round(unclean.silentForMs / 1000),
      last: unclean.lastCrumbs[unclean.lastCrumbs.length - 1]?.e ?? 'none',
      pos: (unclean.session.alive?.pos as number | undefined) ?? null,
    })
  }
  tvCrumb('session_start', meta)
  return unclean
}

/** Heartbeat of the running session (position, buffer, memory): the last one shows where it died. */
export function tvSessionAlive(data: Record<string, unknown>): void {
  if (!currentSession || currentSession.ended) return
  currentSession = { ...currentSession, lastAliveAt: Date.now(), alive: cleanData(data) }
  writeJson(SESSION_KEY, currentSession)
}

export function endTvSession(reason: string): void {
  if (!currentSession || currentSession.ended) return
  tvCrumb('session_end', { reason })
  currentSession = { ...currentSession, ended: true, endReason: sanitizeCrumbText(reason), lastAliveAt: Date.now() }
  writeJson(SESSION_KEY, currentSession)
}

export function currentTvSessionId(): string {
  return currentSession?.id ?? ''
}

function clock(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function describe(crumb: Breadcrumb): string {
  const data = crumb.d ? Object.entries(crumb.d).map(([key, value]) => `${key}=${value}`).join(' ') : ''
  return `${clock(crumb.t)} ${crumb.e}${data ? ` ${data}` : ''}`
}

/** Human-readable report of an unclean previous session (debug console / info overlay). */
export function formatUncleanSession(unclean: UncleanSession): string[] {
  const alive = unclean.session.alive ?? {}
  const head = `Прошлый сеанс плеера оборвался (${clock(unclean.session.startedAt)}–${clock(unclean.session.lastAliveAt)}),`
    + ` позиция ${alive.pos ?? '?'} с, движок ${alive.engine ?? '?'}, буфер ${alive.buf ?? '?'} с, heap ${alive.heap ?? '?'} МБ`
  return [head, ...unclean.lastCrumbs.map(describe)]
}

/** The last N breadcrumbs as text lines (newest last). */
export function formatTvCrumbs(limit = 40): string[] {
  return readTvCrumbs().slice(-limit).map(crumb => `${crumb.s.slice(-4)} ${describe(crumb)}`)
}

let globalHandlersInstalled = false

/** window.onerror / unhandledrejection become breadcrumbs (installed once per page). */
export function installTvCrashHandlers(): void {
  if (globalHandlersInstalled || typeof window === 'undefined') return
  globalHandlersInstalled = true
  window.addEventListener('error', (event: ErrorEvent) => {
    tvCrumb('js_error', { msg: event.message, src: event.filename, line: event.lineno })
  })
  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    tvCrumb('js_rejection', { msg: event.reason instanceof Error ? event.reason.message : String(event.reason) })
  })
}
