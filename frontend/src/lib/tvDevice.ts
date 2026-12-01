import { accountApi } from '@/accountApi'

/** One of the account's TV slots (server: GET /api/v1/account/tv-devices). */
export interface TvDevice { id: string; kind: 'tv_web' | 'msx' | 'tv_bridge' | string; name: string; created_at: string | null; last_seen_at: string | null; current: boolean }
export interface TvDeviceList { limit: number; active_count: number; devices: TvDevice[] }

const DEVICE_KEY = 'kinosota_tv_device_id'
let memoryId = ''

function randomHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2))
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').slice(0, length)
}

/** Stable id of this TV: the same TV re-uses its slot after a re-login instead of taking a second one. */
export function tvDeviceId(): string {
  try {
    const saved = localStorage.getItem(DEVICE_KEY) || ''
    if (/^[A-Za-z0-9_.:-]{8,128}$/.test(saved)) return saved
  } catch { /* storage may be blocked: fall back to memory */ }
  memoryId = memoryId || `tv-${randomHex(28)}`
  try { localStorage.setItem(DEVICE_KEY, memoryId) } catch { /* memory only */ }
  return memoryId
}

export function tvDeviceName(userAgent = typeof navigator !== 'undefined' ? navigator.userAgent || '' : ''): string {
  const ua = userAgent.toLowerCase()
  if (ua.includes('tizen')) return 'Samsung Tizen TV'
  if (ua.includes('webos') || ua.includes('web0s')) return 'LG webOS TV'
  if (ua.includes('vidaa')) return 'Hisense VIDAA TV'
  if (/android tv|googletv|google tv|bravia|\baft[a-z0-9]{1,6}\b|mibox|mitv|shield/.test(ua)) return 'Android TV'
  return 'Smart TV'
}

export function tvPairingIdentity() {
  return { client_kind: 'tv' as const, device_id: tvDeviceId(), device_name: tvDeviceName() }
}

export const tvDevicesApi = {
  list: (): Promise<TvDeviceList> => accountApi('/account/tv-devices'),
  revoke: (id: string): Promise<{ ok: true }> => accountApi(`/account/tv-devices/${encodeURIComponent(id)}`, 'DELETE'),
}
