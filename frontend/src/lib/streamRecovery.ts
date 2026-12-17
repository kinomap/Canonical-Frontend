/**
 * Film stream auto-recovery shared by every web player (0.4.9 «playback resilience»).
 *
 * A film must never close silently in the middle. A short network drop (Media Node restart, Wi-Fi
 * hiccup, a Range cut by a proxy, an expired stream token, a lost session lease) used to end the
 * film: the browser reported it as an «error» or a premature «ended» and the player closed. The
 * controller watches the film and, on an engine error, a premature «ended», a stall without progress
 * or a lost lease, reopens the stream at the last good second with exponential backoff. From the
 * second attempt on (at once for a lost lease) it asks for a FRESH stream URL (new ticket /
 * session), which also covers an expired token. The budget is bounded (attempts inside a window);
 * steady playback forgets earlier attempts. Only when it is spent, or the server answers with a
 * final status (no access, gone), does the owner show an explicit error.
 *
 * Born as the TV player's tvRecovery (054); the TV app keeps its own tuning (see tvRecovery.ts).
 */

export type RecoveryReason = 'error' | 'stall' | 'ended_early' | 'resume' | 'lease_lost' | 'seek_stall'

export interface RecoveryAttempt {
  /** 1-based attempt number inside the current window */
  attempt: number
  reason: RecoveryReason
  /** position (s) to resume the film at */
  position: number
  /** true: ask the backend for a new stream URL before reopening */
  refresh: boolean
}

/**
 * Outcome of one attempt: true = the film plays again, false = retry with backoff,
 * 'final' = the server refused for good (no access, gone): give up at once.
 */
export type RecoveryResult = boolean | 'final'

export interface RecoveryOptions {
  backoffMs?: number[]
  /** attempts allowed inside windowMs before giving up */
  maxAttempts?: number
  windowMs?: number
  /** playing without the position moving this long counts as a stall */
  stallMs?: number
  /** 0.4.10: a seek that has not landed this long (cold torrent, abandoned Range) counts as a stall */
  seekStallMs?: number
  /** steady progress this long forgets earlier attempts */
  healthyMs?: number
  /** attempt number from which a fresh URL is requested */
  refreshFrom?: number
  now?: () => number
  schedule?: (fn: () => void, ms: number) => unknown
  cancel?: (handle: unknown) => void
}

/** Web policy 0.4.9: 1, 2, 4, 8, 15, 30 s; 6 attempts per 15 min; 2 min of steady play forgets them. */
export const RECOVERY_DEFAULTS = {
  backoffMs: [1000, 2000, 4000, 8000, 15000, 30000],
  maxAttempts: 6,
  windowMs: 15 * 60_000,
  stallMs: 45_000,
  seekStallMs: 20_000,
  healthyMs: 120_000,
  refreshFrom: 2,
}

/** «ended» this far before the known duration is a cut stream, not the end of the film. */
export const EARLY_END_MARGIN_S = 45
/**
 * Unknown duration (a live-like MPEG-TS, metadata never parsed, Infinity): a film that played at
 * least this long and «ends» was cut (parity with the Desktop Player's MIN_PLAYED_S).
 */
export const UNKNOWN_DURATION_MIN_PLAYED_S = 1
/**
 * Unknown duration: a reopened stream that «ends» again with less new progress than this past the
 * second it was cut at has really ended (parity with RESUME_PROGRESS_S); a real end never loops.
 */
export const RESUME_PROGRESS_S = 3
/** The reopened film starts this much before the last good second (the viewer never misses a line). */
export const RESUME_REWIND_S = 3
/**
 * 0.4.10: where a recovery reopens the film. A seek that never landed reopens exactly at its target (the
 * viewer chose that second); anything else RESUME_REWIND_S before the last good second.
 */
export function resumeTarget(attempt: Pick<RecoveryAttempt, 'reason' | 'position'>): number {
  return attempt.reason === 'seek_stall' ? Math.max(0, attempt.position) : Math.max(0, attempt.position - RESUME_REWIND_S)
}

/** HTTP answers that no retry can change: bad request, no auth / access, gone, unprocessable. */
export const FINAL_RECOVERY_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 410, 422])

/**
 * Is an «ended» at `position` a cut stream (recover) rather than the end of the film?
 *
 * - Known duration: more than EARLY_END_MARGIN_S before it.
 * - Unknown duration (`<= 0`, NaN, Infinity: a `.ts`, a cut before the metadata): the film already
 *   played (`position >= UNKNOWN_DURATION_MIN_PLAYED_S`), unless a reconnect of this very spot
 *   brought less than RESUME_PROGRESS_S of new film (`progressSinceRecovery`): then it was the end.
 */
export function isEarlyEnd(position: number, duration: number, progressSinceRecovery: number | null = null): boolean {
  if (!Number.isFinite(position) || position <= 0) return false
  if (duration > 0 && Number.isFinite(duration)) return position < duration - EARLY_END_MARGIN_S
  if (position < UNKNOWN_DURATION_MIN_PLAYED_S) return false
  return progressSinceRecovery === null || progressSinceRecovery >= RESUME_PROGRESS_S
}

/**
 * A media error of a film that already played is a broken stream, not a codec problem: the browser
 * decoded this very file a moment ago. MEDIA_ERR_ABORTED (1) is a deliberate stop. Before the first
 * frames nothing is recovered: the owner's start-up diagnosis (codec / unavailable) stays in charge.
 */
export function recoverableMediaError(code: number, played: boolean): boolean {
  return played && code !== 1
}

/** The refresh request failed for good (no access, gone): retrying cannot help. */
export function isFinalRecoveryError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && FINAL_RECOVERY_STATUSES.has(status)
}

/** Reasons that need a fresh URL / session on the very first attempt. */
const REFRESH_AT_ONCE: ReadonlySet<RecoveryReason> = new Set(['lease_lost'])

export class StreamRecovery {
  private readonly opts: Required<Omit<RecoveryOptions, 'now' | 'schedule' | 'cancel'>>
  private readonly now: () => number
  private readonly schedule: (fn: () => void, ms: number) => unknown
  private readonly cancel: (handle: unknown) => void
  private attempts: number[] = []
  private pending: unknown = null
  private running = false
  private lastPosition = 0
  /** The second the last recovery reopened from (null: no recovery since the film started). */
  private recoveredFrom: number | null = null
  private lastProgressAt: number
  private healthySince: number
  private expectPlaying = false
  /** 0.4.10: a seek waiting to land (its target) and when it started. */
  private seekTarget: number | null = null
  private seekStartedAt = 0
  private disposed = false
  /** Bumped by reset / dispose: an attempt of an older film never reports back. */
  private generation = 0

  constructor(private readonly run: (attempt: RecoveryAttempt) => Promise<RecoveryResult>, options: RecoveryOptions = {}) {
    this.opts = {
      backoffMs: options.backoffMs ?? RECOVERY_DEFAULTS.backoffMs,
      maxAttempts: options.maxAttempts ?? RECOVERY_DEFAULTS.maxAttempts,
      windowMs: options.windowMs ?? RECOVERY_DEFAULTS.windowMs,
      stallMs: options.stallMs ?? RECOVERY_DEFAULTS.stallMs,
      seekStallMs: options.seekStallMs ?? RECOVERY_DEFAULTS.seekStallMs,
      healthyMs: options.healthyMs ?? RECOVERY_DEFAULTS.healthyMs,
      refreshFrom: options.refreshFrom ?? RECOVERY_DEFAULTS.refreshFrom,
    }
    this.now = options.now ?? (() => Date.now())
    this.schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms))
    this.cancel = options.cancel ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
    this.lastProgressAt = this.now()
    this.healthySince = this.now()
  }

  /** Last position the film really played at (resume point). */
  get position(): number { return this.lastPosition }
  get busy(): boolean { return this.running || this.pending !== null }
  get attemptsInWindow(): number { this.prune(); return this.attempts.length }

  /**
   * «ended» at `position`: a cut stream to recover, or the real end? Aware of an unknown duration:
   * a reconnect that brought no new film past the second it was cut at ends normally (no loop).
   */
  endedEarly(position: number, duration: number): boolean {
    const progress = this.recoveredFrom === null ? null : position - this.recoveredFrom
    return isEarlyEnd(position, duration, progress)
  }

  /** The viewer wants the film to play (false while paused, in ads, menus or hidden). */
  setExpectPlaying(value: boolean): void {
    if (value && !this.expectPlaying) this.lastProgressAt = this.now()
    this.expectPlaying = value
  }

  /** A seek / reopen to an explicit position: it becomes the resume point at once. */
  notePosition(position: number): void {
    if (Number.isFinite(position) && position >= 0) this.lastPosition = position
    this.lastProgressAt = this.now()
  }

  /** 0.4.10: «seeking» from the engine: the target becomes the resume point and the seek clock starts. */
  noteSeeking(target: number): void {
    if (!Number.isFinite(target) || target < 0) return
    this.seekTarget = target
    this.seekStartedAt = this.now()
    this.lastPosition = target
    this.lastProgressAt = this.now()
  }

  /** 0.4.10: «seeked»: the seek landed. */
  noteSeeked(position?: number): void {
    this.seekTarget = null
    if (position !== undefined) this.notePosition(position)
  }

  /** A seek is waiting to land. */
  get seeking(): boolean { return this.seekTarget !== null }

  /** timeupdate from the engine. */
  noteProgress(position: number): void {
    if (!Number.isFinite(position) || position < 0) return
    const now = this.now()
    if (Math.abs(position - this.lastPosition) >= 0.25) {
      this.lastPosition = position
      this.lastProgressAt = now
    }
    if (this.attempts.length && !this.busy && now - this.healthySince >= this.opts.healthyMs) this.attempts = []
  }

  /** Periodic check (watchdog): a playing film whose position froze is reopened. */
  check(): boolean {
    if (!this.expectPlaying || this.busy || this.disposed) return false
    // 0.4.10: a seek that never lands is a stall on its own, shorter clock (it used to hang forever).
    if (this.seekTarget !== null && this.now() - this.seekStartedAt >= this.opts.seekStallMs) return this.trigger('seek_stall')
    if (this.now() - this.lastProgressAt < this.opts.stallMs) return false
    return this.trigger('stall')
  }

  /** Request a recovery. false: the budget is spent (show the error) or the controller is disposed. */
  trigger(reason: RecoveryReason): boolean {
    if (this.disposed) return false
    if (this.busy) return true
    this.prune()
    if (this.attempts.length >= this.opts.maxAttempts) return false
    this.attempts.push(this.now())
    const attempt = this.attempts.length
    const delay = this.opts.backoffMs[Math.min(attempt - 1, this.opts.backoffMs.length - 1)]
    const position = reason === 'seek_stall' && this.seekTarget !== null ? this.seekTarget : this.lastPosition
    // Any reopen supersedes a pending seek: it reopens at `position`, which already is the seek target (noteSeeking
    // moved it there), and the players ignore the seeking / seeked of a reopen. A seek clock left running after an
    // «error» / «lease_lost» reopen would fire a second, spurious «seek_stall» reopen ~seekStallMs after the
    // original seek and rewind a film that already plays again (0.4.10 audit).
    this.seekTarget = null
    const refresh = attempt >= this.opts.refreshFrom || REFRESH_AT_ONCE.has(reason)
    this.recoveredFrom = position
    this.pending = this.schedule(() => { void this.execute({ attempt, reason, position, refresh }) }, delay)
    return true
  }

  private async execute(attempt: RecoveryAttempt): Promise<void> {
    this.pending = null
    if (this.disposed) return
    const generation = this.generation
    this.running = true
    let result: RecoveryResult
    try {
      result = await this.run(attempt)
    } catch {
      result = false
    }
    // reset() / dispose() meanwhile: a new film owns the controller now.
    if (generation !== this.generation || this.disposed) return
    this.lastProgressAt = this.now()
    this.healthySince = this.now()
    this.running = false
    if (result === true) return
    if (result === 'final' || !this.trigger(attempt.reason)) this.onGiveUp?.(attempt)
  }

  /** Called when a failed attempt cannot be retried any more. */
  onGiveUp?: (attempt: RecoveryAttempt) => void

  /** A brand-new film / episode: forget everything. */
  reset(position = 0): void {
    this.generation++
    if (this.pending !== null) this.cancel(this.pending)
    this.pending = null
    this.running = false
    this.attempts = []
    this.lastPosition = position
    this.seekTarget = null
    this.recoveredFrom = null
    this.lastProgressAt = this.now()
    this.healthySince = this.now()
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    if (this.pending !== null) this.cancel(this.pending)
    this.pending = null
    this.running = false
  }

  private prune(): void {
    const since = this.now() - this.opts.windowMs
    this.attempts = this.attempts.filter(at => at >= since)
  }
}
