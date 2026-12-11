/**
 * Film stream auto-recovery (TV player 054, task 1).
 *
 * A TV media pipeline turns a short network drop (Media Node restart, Wi-Fi hiccup, a Range cut by
 * the proxy, an expired stream token) into a fatal «error» — the viewer used to land on the error
 * screen 10–15 minutes into a film. The controller watches the film and, on an engine error, a
 * premature «ended» or a stall without progress, reopens the stream at the last good position with
 * backoff. From the second attempt on it asks for a FRESH stream URL (new ticket / session), which
 * also covers an expired token. Only after the attempt budget is spent does the error screen show.
 */

export type RecoveryReason = 'error' | 'stall' | 'ended_early' | 'resume'

export interface RecoveryAttempt {
  /** 1-based attempt number inside the current window */
  attempt: number
  reason: RecoveryReason
  /** position (s) to resume the film at */
  position: number
  /** true: ask the backend for a new stream URL before reopening */
  refresh: boolean
}

export interface RecoveryOptions {
  backoffMs?: number[]
  /** attempts allowed inside windowMs before giving up */
  maxAttempts?: number
  windowMs?: number
  /** playing without the position moving this long counts as a stall */
  stallMs?: number
  /** steady progress this long forgets earlier attempts */
  healthyMs?: number
  /** attempt number from which a fresh URL is requested */
  refreshFrom?: number
  now?: () => number
  schedule?: (fn: () => void, ms: number) => unknown
  cancel?: (handle: unknown) => void
}

const DEFAULTS = {
  backoffMs: [700, 2000, 4000, 7000, 10000, 15000],
  maxAttempts: 6,
  windowMs: 10 * 60_000,
  stallMs: 30_000,
  healthyMs: 90_000,
  refreshFrom: 2,
}

/** «ended» this far before the known duration is a cut stream, not the end of the film. */
export const EARLY_END_MARGIN_S = 45

export function isEarlyEnd(position: number, duration: number): boolean {
  return duration > 0 && Number.isFinite(duration) && position > 0 && position < duration - EARLY_END_MARGIN_S
}

export class StreamRecovery {
  private readonly opts: Required<Omit<RecoveryOptions, 'now' | 'schedule' | 'cancel'>>
  private readonly now: () => number
  private readonly schedule: (fn: () => void, ms: number) => unknown
  private readonly cancel: (handle: unknown) => void
  private attempts: number[] = []
  private pending: unknown = null
  private running = false
  private lastPosition = 0
  private lastProgressAt: number
  private healthySince: number
  private expectPlaying = false
  private disposed = false

  constructor(private readonly run: (attempt: RecoveryAttempt) => Promise<boolean>, options: RecoveryOptions = {}) {
    this.opts = {
      backoffMs: options.backoffMs ?? DEFAULTS.backoffMs,
      maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
      windowMs: options.windowMs ?? DEFAULTS.windowMs,
      stallMs: options.stallMs ?? DEFAULTS.stallMs,
      healthyMs: options.healthyMs ?? DEFAULTS.healthyMs,
      refreshFrom: options.refreshFrom ?? DEFAULTS.refreshFrom,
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
    if (this.now() - this.lastProgressAt < this.opts.stallMs) return false
    return this.trigger('stall')
  }

  /** Request a recovery. false: the budget is spent (show the error) or one is already running. */
  trigger(reason: RecoveryReason): boolean {
    if (this.disposed) return false
    if (this.busy) return true
    this.prune()
    if (this.attempts.length >= this.opts.maxAttempts) return false
    this.attempts.push(this.now())
    const attempt = this.attempts.length
    const delay = this.opts.backoffMs[Math.min(attempt - 1, this.opts.backoffMs.length - 1)]
    const position = this.lastPosition
    this.pending = this.schedule(() => { void this.execute({ attempt, reason, position, refresh: attempt >= this.opts.refreshFrom }) }, delay)
    return true
  }

  private async execute(attempt: RecoveryAttempt): Promise<void> {
    this.pending = null
    if (this.disposed) return
    this.running = true
    try {
      const ok = await this.run(attempt)
      this.lastProgressAt = this.now()
      this.healthySince = this.now()
      if (!ok && !this.disposed) {
        this.running = false
        if (!this.trigger(attempt.reason)) this.onGiveUp?.(attempt)
      }
    } finally {
      this.running = false
    }
  }

  /** Called when a failed attempt cannot be retried any more. */
  onGiveUp?: (attempt: RecoveryAttempt) => void

  /** A brand-new film / episode: forget everything. */
  reset(position = 0): void {
    if (this.pending !== null) this.cancel(this.pending)
    this.pending = null
    this.running = false
    this.attempts = []
    this.lastPosition = position
    this.lastProgressAt = this.now()
    this.healthySince = this.now()
  }

  dispose(): void {
    this.disposed = true
    if (this.pending !== null) this.cancel(this.pending)
    this.pending = null
  }

  private prune(): void {
    const since = this.now() - this.opts.windowMs
    this.attempts = this.attempts.filter(at => at >= since)
  }
}
