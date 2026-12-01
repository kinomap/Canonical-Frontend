import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

const api = vi.hoisted(() => ({ list: vi.fn(), revoke: vi.fn() }))
vi.mock('@/lib/tvDevice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tvDevice')>()
  return { ...actual, tvDevicesApi: api }
})

import TvDevicesCard from '@/components/TvDevicesCard.vue'
import { PairingError } from '@/lib/tvPairing'
import { tvDeviceId, tvDeviceName, tvPairingIdentity } from '@/lib/tvDevice'
import { TV_DEVICE_LIMIT, MSX_START_PARAMETER } from '@/lib/tvConnect'
import { language } from '@/i18n'

const row = (id: string, name: string, kind = 'tv_web') => ({ id, kind, name, created_at: '2026-12-01T10:00:00Z', last_seen_at: '2026-12-01T11:00:00Z', current: false })

describe('TvDevicesCard (Profile -> Security)', () => {
  beforeEach(() => {
    language.value = 'ru'
    api.list.mockReset().mockResolvedValue({ limit: 2, active_count: 2, devices: [row('a', 'LG webOS TV'), row('b', 'Samsung Orsay TV', 'tv_bridge')] })
    api.revoke.mockReset().mockResolvedValue({ ok: true })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })

  it('lists the bound TVs with the real count and the shared limit', async () => {
    const wrapper = mount(TvDevicesCard)
    await flushPromises()
    expect(wrapper.get('[data-testid="tv-devices-title"]').text()).toMatch(/\(2 из 2\)/)
    const rows = wrapper.findAll('[data-testid="tv-device-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('LG webOS TV')
    expect(rows[1].text()).toContain('Старый ТВ через ПК-мост')
  })

  it('unlinks one TV after confirmation and reloads the list', async () => {
    const wrapper = mount(TvDevicesCard)
    await flushPromises()
    api.list.mockResolvedValue({ limit: 2, active_count: 1, devices: [row('b', 'Samsung Orsay TV', 'tv_bridge')] })
    await wrapper.findAll('[data-testid="tv-device-unlink"]')[0].trigger('click')
    await flushPromises()
    expect(api.revoke).toHaveBeenCalledWith('a')
    expect(wrapper.findAll('[data-testid="tv-device-row"]')).toHaveLength(1)
    expect(wrapper.get('[data-testid="tv-devices-title"]').text()).toMatch(/\(1 из 2\)/)
  })

  it('does nothing when the confirmation is declined', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const wrapper = mount(TvDevicesCard)
    await flushPromises()
    await wrapper.findAll('[data-testid="tv-device-unlink"]')[0].trigger('click')
    expect(api.revoke).not.toHaveBeenCalled()
  })

  it('shows an empty state and a load error without breaking the page', async () => {
    api.list.mockResolvedValueOnce({ limit: 2, active_count: 0, devices: [] })
    const empty = mount(TvDevicesCard)
    await flushPromises()
    expect(empty.find('[data-testid="tv-devices-empty"]').exists()).toBe(true)
    api.list.mockRejectedValueOnce(new Error('offline'))
    const failed = mount(TvDevicesCard)
    await flushPromises()
    expect(failed.get('[data-testid="tv-devices-error"]').text()).toBe('offline')
  })
})

describe('TV device identity', () => {
  beforeEach(() => localStorage.clear())

  it('is stable across calls and restarts', () => {
    const first = tvDeviceId()
    expect(first).toMatch(/^tv-[0-9a-f]{28}$/)
    expect(tvDeviceId()).toBe(first)
    expect(localStorage.getItem('kinosota_tv_device_id')).toBe(first)
  })

  it('names the platform from the user agent', () => {
    expect(tvDeviceName('Mozilla/5.0 (SMART-TV; LINUX; Tizen 5.0) AppleWebKit/537.36')).toBe('Samsung Tizen TV')
    expect(tvDeviceName('Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/79')).toBe('LG webOS TV')
    expect(tvDeviceName('Mozilla/5.0 (Linux; Android 11; BRAVIA 4K) Chrome/100')).toBe('Android TV')
    expect(tvDeviceName('Mozilla/5.0 (Linux; NetCast; Hisense; VIDAA 4.0)')).toBe('Hisense VIDAA TV')
    expect(tvDeviceName('something else')).toBe('Smart TV')
    expect(tvPairingIdentity()).toMatchObject({ client_kind: 'tv', device_id: tvDeviceId() })
  })

  it('uses one short start parameter and the shared limit', () => {
    expect(MSX_START_PARAMETER).toBe('www.kinosota.devs.surf')
    expect(MSX_START_PARAMETER).not.toMatch(/[/:]/)
    expect(TV_DEVICE_LIMIT).toBe(2)
  })

  it('reads the error code of a structured server error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ detail: { code: 'TV_DEVICE_LIMIT_REACHED', message: 'limit' } }) })
    vi.stubGlobal('fetch', fetchMock)
    const { tvPairingApi } = await import('@/lib/tvPairing')
    await expect(tvPairingApi.start(tvPairingIdentity())).rejects.toMatchObject({ status: 409, code: 'TV_DEVICE_LIMIT_REACHED' })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ client_kind: 'tv' })
    await expect(tvPairingApi.start(tvPairingIdentity())).rejects.toBeInstanceOf(PairingError)
    vi.unstubAllGlobals()
  })
})
