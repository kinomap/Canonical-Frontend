/**
 * Presentation helpers for Media Sessions (0.5.6 exclusive session leases).
 *
 * The backend owns the lease state machine, the re-authorization rule and the
 * pool distribution. These helpers only read and format those fields; they
 * never derive health or ownership on the client.
 */

export type LeaseState = 'FREE' | 'ASSIGNED' | 'RELEASING'

export interface SessionLeaseFields {
  status: string
  health_status: string
  telemetry_status?: string | null
  reauth_available?: boolean | null
  enabled?: boolean | null
  node_id?: string | null
  node_name?: string | null
  lease_state?: string | null
  lease_epoch?: number | null
  lease_target_node_id?: string | null
  lease_fence_until?: string | null
  active_streams?: number | null
}

/** Pool entry of GET /admin/media/sessions/distribution (one per node + "_pool"). */
export interface DistributionEntry {
  node_id: string
  node_name: string
  status: string
  health: string
  session_count: number
  releasing_count: number
  session_slots: number
  total_max_streams: number
  active_streams: number
  accepts_sessions?: boolean
  fenced_count?: number
}

export const POOL_RESERVE_ID = '_pool'

const LEASE_STATES: readonly LeaseState[] = ['FREE', 'ASSIGNED', 'RELEASING']

export function leaseState(s: Pick<SessionLeaseFields, 'lease_state'>): LeaseState {
  const v = (s.lease_state || 'FREE') as LeaseState
  return LEASE_STATES.includes(v) ? v : 'FREE'
}

/**
 * ``Authorize`` button rule. The backend computes ``reauth_available`` with the
 * same rule as the request-code guard (anything but a provably healthy ACTIVE
 * session with LIVE telemetry). The fallback only covers an older backend that
 * does not send the field yet.
 */
export function canAuthorize(s: SessionLeaseFields): boolean {
  return s.reauth_available ?? !(s.status === 'ACTIVE' && s.health_status === 'HEALTHY' && s.telemetry_status === 'LIVE')
}

/**
 * The code/QR replacement flow (``MasterReplacement`` purpose=worker) only
 * accepts a Worker that is out of the pool: no lease owner, lease FREE, no
 * active streams and not ACTIVE (backend ``master_replacement.py`` returns 409
 * otherwise). Every other re-authorizable session uses the direct
 * ``/sessions/{id}/auth/request-code`` + ``submit-code`` flow, which keeps the
 * owner and re-keys the lease (new ``lease_epoch``).
 */
export function replacementAllowed(s: SessionLeaseFields | null | undefined): boolean {
  if (!s) return false
  return !s.node_id && leaseState(s) === 'FREE' && !(s.active_streams || 0) && s.status !== 'ACTIVE'
}

/** Why the QR/replacement flow is unavailable; '' when it is allowed. */
export function replacementBlockedReason(s: SessionLeaseFields | null | undefined): string {
  if (!s) return 'Состояние аренды сессии неизвестно: используйте вход по коду.'
  if (s.node_id) {
    return `Сессия закреплена за нодой ${s.node_name || s.node_id} (аренда ${leaseState(s)}). `
      + 'Вход по QR с заменой доступен только после Disable или Drain: снимите Worker с ноды и дождитесь аренды FREE.'
  }
  if (leaseState(s) !== 'FREE') return `Аренда в состоянии ${leaseState(s)}: дождитесь FREE, затем используйте вход по QR.`
  if (s.active_streams) return 'У сессии есть активные потоки: дождитесь их завершения (Drain), затем используйте вход по QR.'
  if (s.status === 'ACTIVE') return 'Сессия в статусе ACTIVE: для входа по QR сначала отключите её (Disable).'
  return ''
}

/** Remaining fencing pause in whole seconds (0 when none or already passed). */
export function fenceRemainingSeconds(s: Pick<SessionLeaseFields, 'lease_fence_until'>, now: number = Date.now()): number {
  if (!s.lease_fence_until) return 0
  const until = new Date(s.lease_fence_until).getTime()
  if (!Number.isFinite(until)) return 0
  return Math.max(0, Math.ceil((until - now) / 1000))
}

export function leaseClass(state: LeaseState): string {
  return state === 'ASSIGNED' ? 'st-h' : state === 'RELEASING' ? 'st-w' : 'st-u'
}

/** One-line lease summary, e.g. "ASSIGNED · epoch 3 · node-a". */
export function leaseLabel(s: SessionLeaseFields): string {
  const state = leaseState(s)
  const parts: string[] = [state]
  if (s.lease_epoch) parts.push(`epoch ${s.lease_epoch}`)
  if (state !== 'FREE' && s.node_name) parts.push(s.node_name)
  return parts.join(' · ')
}

export function leaseHint(s: SessionLeaseFields, now: number = Date.now()): string {
  const state = leaseState(s)
  const fence = fenceRemainingSeconds(s, now)
  if (state === 'RELEASING') {
    return s.lease_target_node_id
      ? 'Освобождается: нода отключает клиент, затем сессия перейдёт на запланированную ноду.'
      : 'Освобождается: нода отключает клиент, затем сессия вернётся в свободный пул.'
  }
  if (state === 'FREE' && fence > 0) return `В пуле, fencing-пауза ещё ${fence} с: выдача ноде заблокирована до её окончания.`
  if (state === 'FREE') return s.enabled === false ? 'В пуле, но отключена: балансировщик её не выдаёт.' : 'Свободна: балансировщик может выдать её ноде.'
  return 'Закреплена за одной нодой: только она может открыть клиент Telegram.'
}

export function poolReserve(entries: DistributionEntry[]): DistributionEntry | null {
  return entries.find(e => e.node_id === POOL_RESERVE_ID) || null
}

export function distributionNodes(entries: DistributionEntry[]): DistributionEntry[] {
  return entries.filter(e => e.node_id !== POOL_RESERVE_ID)
}
