/**
 * Film stream auto-recovery (TV player 054, task 1).
 *
 * A TV media pipeline turns a short network drop (Media Node restart, Wi-Fi hiccup, a Range cut by
 * the proxy, an expired stream token) into a fatal «error» — the viewer used to land on the error
 * screen 10–15 minutes into a film. The controller watches the film and, on an engine error, a
 * premature «ended» or a stall without progress, reopens the stream at the last good position with
 * backoff. From the second attempt on it asks for a FRESH stream URL (new ticket / session), which
 * also covers an expired token. Only after the attempt budget is spent does the error screen show.
 *
 * 0.4.9: the controller itself is shared with the web players (@/lib/streamRecovery); the TV app
 * keeps its own, faster tuning (TV engines report a cut stream sooner and the viewer has no other UI).
 */
import { StreamRecovery as SharedRecovery, type RecoveryAttempt, type RecoveryOptions, type RecoveryResult } from '@/lib/streamRecovery'

export { EARLY_END_MARGIN_S, isEarlyEnd, isFinalRecoveryError } from '@/lib/streamRecovery'
export type { RecoveryAttempt, RecoveryOptions, RecoveryReason, RecoveryResult } from '@/lib/streamRecovery'

export const TV_RECOVERY_DEFAULTS = {
  backoffMs: [700, 2000, 4000, 7000, 10000, 15000],
  maxAttempts: 6,
  windowMs: 10 * 60_000,
  stallMs: 30_000,
  healthyMs: 90_000,
  refreshFrom: 2,
}

export class StreamRecovery extends SharedRecovery {
  constructor(run: (attempt: RecoveryAttempt) => Promise<RecoveryResult>, options: RecoveryOptions = {}) {
    super(run, { ...TV_RECOVERY_DEFAULTS, ...options })
  }
}
