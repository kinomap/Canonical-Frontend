// 0.6.6 Domain Center hub: pure view helpers (no I/O, no secrets) shared by the hub,
// the sidebar badge and the tests.

export type HubStatus = 'ok' | 'warning' | 'error' | 'paused'
export type HubLevel = 'ok' | 'warning' | 'error'

export interface HubCounts { ok: number; warning: number; error: number; total: number }

export const STATUS_META: Record<HubStatus, { label: string; icon: string; cls: string }> = {
  ok: { label: 'В норме', icon: '●', cls: 'hub-ok' },
  warning: { label: 'Замечание', icon: '●', cls: 'hub-warning' },
  error: { label: 'Ошибка', icon: '●', cls: 'hub-error' },
  paused: { label: 'Пауза', icon: '❚❚', cls: 'hub-paused' },
}

export function statusMeta(status: string | null | undefined) {
  return STATUS_META[(status as HubStatus)] || STATUS_META.warning
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10, m100 = n % 100
  if (m10 === 1 && m100 !== 11) return one
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few
  return many
}

export function countsText(counts: HubCounts | null | undefined): string {
  if (!counts) return 'Проверка ещё не выполнялась'
  const parts = [`${counts.ok} в норме`]
  if (counts.warning) parts.push(`${counts.warning} ${plural(counts.warning, 'замечание', 'замечания', 'замечаний')}`)
  if (counts.error) parts.push(`${counts.error} ${plural(counts.error, 'ошибка', 'ошибки', 'ошибок')}`)
  return `${counts.total} ${plural(counts.total, 'служба', 'службы', 'служб')}: ${parts.join(', ')}`
}

export function bannerLevel(overall: string | null | undefined): HubLevel {
  return overall === 'error' || overall === 'warning' ? overall : 'ok'
}

export function stepIcon(done: boolean | null | undefined): string {
  return done === true ? '✓' : done === false ? '✗' : '?'
}

export function boolBadge(ok: boolean | null | undefined): { text: string; cls: string } {
  if (ok === true) return { text: '✓', cls: 'hub-ok' }
  if (ok === false) return { text: '✗', cls: 'hub-error' }
  return { text: '?', cls: 'hub-unknown' }
}

export function domainStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'verified': return 'Verified ✓'
    case 'pending': return 'Pending'
    case 'failed': return 'Failed'
    case 'not_found': return 'Домен не добавлен в Resend'
    default: return 'нет данных'
  }
}

export function pauseText(until: string | null | undefined, now: Date = new Date()): string {
  if (!until) return 'до ручного включения'
  const end = new Date(until)
  if (Number.isNaN(end.getTime())) return 'до ручного включения'
  const minutes = Math.max(0, Math.round((end.getTime() - now.getTime()) / 60000))
  const left = minutes >= 60 ? `${Math.floor(minutes / 60)} ч ${minutes % 60} мин` : `${minutes} мин`
  return `до ${end.toLocaleString('ru-RU')} (осталось ${left})`
}

export function badgeClass(level: string | null | undefined): string {
  return level === 'error' ? 'hub-badge-error' : level === 'warning' ? 'hub-badge-warning' : 'hub-badge-ok'
}

// Card -> anchor inside Domain Center (target_card of checklist steps)
export const CARD_TAB: Record<string, 'hub' | 'domains'> = {
  cloudflare_dns: 'hub', showcase: 'hub', media_nodes: 'hub', turnstile: 'hub', email_resend: 'hub', telegram_bot: 'hub',
}

export function isSecretFree(payload: unknown): boolean {
  // Defensive UI check: the hub API never returns these field names.
  const text = JSON.stringify(payload ?? {})
  return !/"(secret_key|api_key|token|bot_token)"\s*:/.test(text)
}
