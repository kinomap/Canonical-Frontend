/**
 * Timeline math for the TV HUD (TV player 054, task 2): pointer → time, and the «seek hold» that keeps
 * the timeline on the chosen point until the engine really got there (no jump back to the old
 * position while AVPlay / a progressive <video> rebuffers after a seek).
 */

export function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

/** Fraction of the bar under clientX (rect = bar.getBoundingClientRect()). */
export function fractionAt(clientX: number, rect: { left: number; width: number }): number {
  if (!rect.width || !Number.isFinite(clientX)) return 0
  return clamp01((clientX - rect.left) / rect.width)
}

/** Seconds at a fraction of the film, kept a little before the very end (the end is post-rolls / next episode). */
export function timeAtFraction(fraction: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0
  return Math.max(0, Math.min(duration - 1, clamp01(fraction) * duration))
}

export interface SeekHoldOptions {
  /** engine time this close to the target means «arrived» */
  toleranceS?: number
  /** after this long the engine time wins again, whatever it says */
  maxHoldMs?: number
  now?: () => number
}

export class SeekHold {
  private target: number | null = null
  private since = 0
  private readonly tolerance: number
  private readonly maxHold: number
  private readonly now: () => number

  constructor(options: SeekHoldOptions = {}) {
    this.tolerance = options.toleranceS ?? 3
    this.maxHold = options.maxHoldMs ?? 15_000
    this.now = options.now ?? (() => Date.now())
  }

  get active(): boolean { return this.target !== null }
  get value(): number | null { return this.target }

  hold(target: number): void {
    this.target = target
    this.since = this.now()
  }

  clear(): void { this.target = null }

  /** What the timeline shows for an engine-reported time. */
  display(engineTime: number): number {
    if (this.target === null) return engineTime
    if (Math.abs(engineTime - this.target) <= this.tolerance || this.now() - this.since > this.maxHold) {
      this.target = null
      return engineTime
    }
    return this.target
  }
}

/** «1:02:03» / «12:34» */
export function formatHudClock(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = h ? String(m).padStart(2, '0') : String(m)
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`
}
