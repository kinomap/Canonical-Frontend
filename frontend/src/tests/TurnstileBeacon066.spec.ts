// 0.6.6 C2: TurnstileWidget sends ONE anonymous beacon per component life on script error /
// 10 s load timeout / widget error-callback, shows a quiet hint and never breaks the form.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TurnstileWidget from '@/components/TurnstileWidget.vue'

const beaconCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter(([url]) => String(url) === '/api/v1/auth/turnstile-beacon')

describe('TurnstileWidget beacon (0.6.6)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete (window as any).turnstile
    document.head.querySelectorAll('script[src*="challenges.cloudflare.com"]').forEach(s => s.remove())
  })

  it('error-callback sends exactly one widget_error beacon and clears the token', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    let options: Record<string, any> = {}
    ;(window as any).turnstile = { render: vi.fn((_el: HTMLElement, o: Record<string, any>) => { options = o; return 'w-1' }), reset: vi.fn(), remove: vi.fn() }
    const wrapper = mount(TurnstileWidget, { props: { siteKey: '0x4AAAAAA_TEST_KEY', action: 'login' } })
    await flushPromises()
    options['error-callback']()
    options['error-callback']()
    const calls = beaconCalls(fetchMock)
    expect(calls).toHaveLength(1)
    expect(calls[0][1]).toMatchObject({ method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' } })
    expect(JSON.parse(calls[0][1].body)).toEqual({ reason: 'widget_error', action: 'login' })
    expect(wrapper.emitted('token')?.at(-1)).toEqual([''])
    wrapper.unmount()
  })

  it('script onerror sends one script_error beacon, shows the hint and a rejected fetch never throws', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('offline') })
    vi.stubGlobal('fetch', fetchMock)
    const append = document.head.appendChild.bind(document.head)
    vi.spyOn(document.head, 'appendChild').mockImplementation((node: any) => {
      const out = append(node)
      if (node?.tagName === 'SCRIPT') queueMicrotask(() => node.onerror?.(new Event('error')))
      return out
    })
    const wrapper = mount(TurnstileWidget, { props: { siteKey: '0x4AAAAAA_TEST_KEY', action: 'register' } })
    await flushPromises()
    expect(beaconCalls(fetchMock)).toHaveLength(1)
    expect(JSON.parse(beaconCalls(fetchMock)[0][1].body)).toEqual({ reason: 'script_error', action: 'register' })
    expect(wrapper.find('[data-testid="turnstile-hint"]').text()).toContain('Проверка безопасности не загрузилась')
    expect(wrapper.find('[data-testid="turnstile"]').exists()).toBe(true)
    await wrapper.setProps({ siteKey: '0x4AAAAAA_OTHER_KEY' })
    await flushPromises()
    expect(beaconCalls(fetchMock)).toHaveLength(1)
    wrapper.unmount()
  })

  it('a script that never loads triggers one load_timeout beacon after 10 s', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(document.head, 'appendChild').mockImplementation((node: any) => node)
    const wrapper = mount(TurnstileWidget, { props: { siteKey: '0x4AAAAAA_TEST_KEY', action: 'email-resend' } })
    await vi.advanceTimersByTimeAsync(9000)
    expect(beaconCalls(fetchMock)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1500)
    expect(beaconCalls(fetchMock)).toHaveLength(1)
    expect(JSON.parse(beaconCalls(fetchMock)[0][1].body)).toEqual({ reason: 'load_timeout', action: 'email-resend' })
    expect(wrapper.find('[data-testid="turnstile-hint"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('no site key: nothing rendered and no beacon', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(TurnstileWidget, { props: { siteKey: null } })
    await flushPromises()
    expect(wrapper.html()).not.toContain('turnstile')
    expect(fetchMock).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
