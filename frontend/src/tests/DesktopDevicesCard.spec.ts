import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

const api = vi.hoisted(() => ({ list: vi.fn(), revoke: vi.fn() }))
vi.mock('@/lib/desktopDevices', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/desktopDevices')>()
  return { ...actual, desktopDevicesApi: api }
})

import DesktopDevicesCard from '@/components/DesktopDevicesCard.vue'
import { language } from '@/i18n'

const row = (id: string, name: string, current = false) => ({ id, kind: 'desktop', name, created_at: '2026-12-01T10:00:00Z', last_seen_at: '2026-12-02T11:00:00Z', expires_at: '2027-12-01T10:00:00Z', current })

describe('DesktopDevicesCard (Profile -> Security -> Компьютеры)', () => {
  beforeEach(() => {
    language.value = 'ru'
    api.list.mockReset().mockResolvedValue({ limit: 1, active_count: 1, devices: [row('pc-1', 'Home PC')] })
    api.revoke.mockReset().mockResolvedValue({ ok: true })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })

  it('shows the bound computer with the 1-of-1 limit', async () => {
    const wrapper = mount(DesktopDevicesCard)
    await flushPromises()
    expect(wrapper.get('[data-testid="desktop-devices-title"]').text()).toMatch(/Компьютеры \(1 из 1\)/)
    const rows = wrapper.findAll('[data-testid="desktop-device-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].text()).toContain('Home PC')
    expect(rows[0].text()).toContain('Последняя активность')
  })

  it('marks the computer the request came from', async () => {
    api.list.mockResolvedValue({ limit: 1, active_count: 1, devices: [row('pc-1', 'Home PC', true)] })
    const wrapper = mount(DesktopDevicesCard)
    await flushPromises()
    expect(wrapper.get('[data-testid="desktop-device-row"]').text()).toContain('этот компьютер')
  })

  it('unlinks the computer after confirmation, frees the slot and reloads', async () => {
    const wrapper = mount(DesktopDevicesCard)
    await flushPromises()
    api.list.mockResolvedValue({ limit: 1, active_count: 0, devices: [] })
    await wrapper.get('[data-testid="desktop-device-unlink"]').trigger('click')
    await flushPromises()
    expect(api.revoke).toHaveBeenCalledWith('pc-1')
    expect(wrapper.get('[data-testid="desktop-devices-title"]').text()).toMatch(/\(0 из 1\)/)
    expect(wrapper.get('[data-testid="desktop-devices-message"]').text()).toContain('другом компьютере')
    expect(wrapper.find('[data-testid="desktop-devices-empty"]').exists()).toBe(true)
  })

  it('does nothing when the confirmation is declined', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const wrapper = mount(DesktopDevicesCard)
    await flushPromises()
    await wrapper.get('[data-testid="desktop-device-unlink"]').trigger('click')
    await flushPromises()
    expect(api.revoke).not.toHaveBeenCalled()
  })

  it('shows the server error when the list cannot load', async () => {
    api.list.mockRejectedValue(new Error('Сервер недоступен'))
    const wrapper = mount(DesktopDevicesCard)
    await flushPromises()
    expect(wrapper.get('[data-testid="desktop-devices-error"]').text()).toBe('Сервер недоступен')
  })

  it('speaks English', async () => {
    language.value = 'en'
    const wrapper = mount(DesktopDevicesCard)
    await flushPromises()
    expect(wrapper.get('[data-testid="desktop-devices-title"]').text()).toMatch(/Computers \(1 of 1\)/)
  })
})
