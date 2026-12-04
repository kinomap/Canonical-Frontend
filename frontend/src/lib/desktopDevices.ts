/** 0.4.3: the KINOSOTA Player computers bound to the account (one slot, same for every plan). */
import { accountApi } from '@/accountApi'

export const DESKTOP_DEVICE_LIMIT = 1

export interface DesktopDevice {
  id: string
  name: string
  kind: 'desktop' | string
  created_at: string | null
  last_seen_at: string | null
  expires_at: string | null
  current: boolean
}

export interface DesktopDeviceList { limit: number; active_count: number; devices: DesktopDevice[] }

export const desktopDevicesApi = {
  list: (): Promise<DesktopDeviceList> => accountApi('/account/desktop-devices'),
  revoke: (id: string): Promise<{ ok: true }> => accountApi(`/account/desktop-devices/${encodeURIComponent(id)}`, 'DELETE'),
}
