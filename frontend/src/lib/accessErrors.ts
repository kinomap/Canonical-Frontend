import { ApiError } from '@/api/client'
/**
 * 0.5.8 (false «PRO only» screen): a 403 means «buy PRO» only when the server says so with its code.
 * A CSRF / Origin / TV-slot / 2FA 403 is a temporary or different problem and never opens the PRO checkout.
 */
export const PRO_CODES = new Set(['TORRENT_PRO_REQUIRED', 'PLAYER_SUBSCRIPTION_REQUIRED', 'paid_required'])
export function isProRequired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403 && PRO_CODES.has(String(error.detail?.code || ''))
}
