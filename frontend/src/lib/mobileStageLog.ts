/**
 * Phones only (TZ «unified mobile player», Блок Б / gate 2): per-joint timing, volume and opacity markers of
 * the mobile stage (Prestart → Intro → Ad → Film) so a live / emulated run can record them.
 *
 * Every marker goes to `window.__kinosotaStageLog` (a bounded array) and to `console.debug('[stage]', …)`.
 * Nothing is written on desktop browsers or on the Smart TV portal (`isMobileBrowser() && !isSmartTvClient()`),
 * and no URL (it carries the stream token) is ever logged.
 */
import { isMobileBrowser } from '@/lib/browserCodecs'
import { isSmartTvClient } from '@/lib/tvClient'

export type StageLogEntry = { event: string; at: number; t: number } & Record<string, unknown>
/** Keep the newest entries only: a long viewing never grows the array without bound. */
export const STAGE_LOG_LIMIT = 400

export function mobileStageEnabled(): boolean {
  try { return isMobileBrowser() && !isSmartTvClient() } catch { return false }
}

function clock(): number {
  try { return Math.round(typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()) } catch { return Date.now() }
}

/** The markers recorded so far (tests, emulation). */
export function stageLogEntries(): StageLogEntry[] {
  if (typeof window === 'undefined') return []
  return ((window as unknown as { __kinosotaStageLog?: StageLogEntry[] }).__kinosotaStageLog ?? []).slice()
}

export function clearStageLog(): void {
  if (typeof window === 'undefined') return
  const scope = window as unknown as { __kinosotaStageLog?: StageLogEntry[] }
  if (scope.__kinosotaStageLog) scope.__kinosotaStageLog.length = 0
}

/** Records one marker (phones only). Never throws. */
export function stageLog(event: string, detail: Record<string, unknown> = {}): void {
  if (typeof window === 'undefined' || !mobileStageEnabled()) return
  try {
    const scope = window as unknown as { __kinosotaStageLog?: StageLogEntry[] }
    const list = scope.__kinosotaStageLog ?? (scope.__kinosotaStageLog = [])
    const entry = { ...detail, event, at: Date.now(), t: clock() } as StageLogEntry
    list.push(entry)
    if (list.length > STAGE_LOG_LIMIT) list.splice(0, list.length - STAGE_LOG_LIMIT)
    if (import.meta.env?.MODE !== 'test') console.debug('[stage]', event, detail)
  } catch { /* diagnostics never break playback */ }
}
