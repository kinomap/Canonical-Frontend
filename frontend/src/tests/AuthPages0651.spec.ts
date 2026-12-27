import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import TurnstileWidget from '@/components/TurnstileWidget.vue'
import SignUpForm from '@/components/SignUpForm.vue'
import RegisterView from '@/views/RegisterView.vue'
import LoginView from '@/views/LoginView.vue'
import regSrc from '@/views/RegisterView.vue?raw'
import loginSrc from '@/views/LoginView.vue?raw'
import EmailVerifyPanel from '@/components/EmailVerifyPanel.vue'
import { apiClient, ApiError } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { resetSignupConfig } from '@/lib/signupConfig'

vi.mock('@/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/api/client')>('@/api/client')
  return {
    ...actual,
    apiClient: {
      login: vi.fn(),
      register: vi.fn(),
      getCurrentUser: vi.fn(),
      verifyEmail: vi.fn(),
      resendEmailCode: vi.fn(),
      changeEmail: vi.fn(),
    },
  }
})

describe('0.6.5.1 Auth pages layout, Turnstile async mount & e-mail verification', () => {
  let router: ReturnType<typeof createRouter>
  let renderMock: ReturnType<typeof vi.fn>
  let resetMock: ReturnType<typeof vi.fn>
  let removeMock: ReturnType<typeof vi.fn>
  let lastCallback: ((token: string) => void) | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    resetSignupConfig()
    localStorage.clear()
    useAuthStore().setToken(null)
    lastCallback = undefined
    renderMock = vi.fn((_el: HTMLElement, opts: Record<string, any>) => {
      lastCallback = opts.callback
      return 'widget-1'
    })
    resetMock = vi.fn()
    removeMock = vi.fn()
    ;(window as any).turnstile = { render: renderMock, reset: resetMock, remove: removeMock }
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div>Home</div>' } },
        { path: '/login', component: LoginView },
        { path: '/register', component: RegisterView },
      ],
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete (window as any).turnstile
  })

  it('keeps auth-card max-width bounded (440px / 420px) and never overrides with max-width:100%', () => {
    expect(regSrc).toMatch(/\.auth-card\s*\{[^}]*max-width:\s*440px/s)
    expect(loginSrc).toMatch(/\.auth-card\s*\{[^}]*max-width:\s*420px/s)
    expect(regSrc).not.toMatch(/\.auth-card\s*\{[^}]*max-width:\s*100%/s)
    expect(loginSrc).not.toMatch(/\.auth-card\s*\{[^}]*max-width:\s*100%/s)
  })

  it('TurnstileWidget mounts after siteKey arrives asynchronously (null -> key) and does not double-render', async () => {
    const wrapper = mount(TurnstileWidget, { props: { siteKey: null, action: 'signup' } })
    await flushPromises()
    expect(renderMock).not.toHaveBeenCalled()

    await wrapper.setProps({ siteKey: '0x4AAAAAA_TEST_KEY' })
    await flushPromises()
    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="turnstile"]').exists()).toBe(true)

    lastCallback?.('cf-token-123')
    expect(wrapper.emitted('token')?.[0]).toEqual(['cf-token-123'])

    wrapper.unmount()
    expect(removeMock).toHaveBeenCalledWith('widget-1')
  })

  it('RegisterView runs Turnstile, passes token to register, and opens 6-digit EmailVerifyPanel', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: any) => ({
      ok: true,
      json: async () => String(url).includes('/signup-config')
        ? { turnstile_site_key: '0x4AAAAAA_TEST_KEY', email_verification: true }
        : { providers: { telegram: false } },
    })))
    vi.mocked(apiClient.register).mockResolvedValueOnce({
      access_token: 'cookie-session',
      token_type: 'bearer',
      user: {
        id: 'u-9',
        username: 'freshuser',
        email: 'fresh@example.test',
        role: 'user',
        status: 'active',
        email_verified: false,
        email_verification_required: true,
      } as any,
    })
    vi.mocked(apiClient.verifyEmail).mockResolvedValueOnce({ ok: true } as any)
    vi.mocked(apiClient.getCurrentUser).mockResolvedValueOnce({
      id: 'u-9',
      username: 'freshuser',
      email: 'fresh@example.test',
      role: 'user',
      status: 'active',
      email_verified: true,
      email_verification_required: false,
    } as any)

    await router.push('/register')
    const wrapper = mount(RegisterView, { global: { plugins: [router] } })
    await flushPromises()

    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock.mock.calls[0][1].action).toBe('register')

    const inputs = wrapper.findAll('.form-input')
    await inputs[0].setValue('freshuser')
    await inputs[1].setValue('fresh@example.test')
    await inputs[2].setValue('very-long-safe-passphrase-123')
    await inputs[3].setValue('very-long-safe-passphrase-123')

    // Before token arrives, submit waits politely instead of hitting 400 TURNSTILE_REQUIRED.
    await wrapper.get('form.auth-form').trigger('submit.prevent')
    await flushPromises()
    expect(apiClient.register).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('вы не робот')

    // Once Turnstile emits token, registration succeeds and opens EmailVerifyPanel.
    lastCallback?.('cf-signup-token')
    await flushPromises()
    await wrapper.get('form.auth-form').trigger('submit.prevent')
    await flushPromises()

    expect(apiClient.register).toHaveBeenCalledWith(
      'freshuser',
      'fresh@example.test',
      'very-long-safe-passphrase-123',
      'cf-signup-token',
    )
    expect(wrapper.find('[data-testid="email-verify"]').exists()).toBe(true)

    await wrapper.get('input[name="email-code"]').setValue('654321')
    await wrapper.get('[data-testid="email-verify"] form').trigger('submit.prevent')
    await flushPromises()
    expect(apiClient.verifyEmail).toHaveBeenCalledWith('654321')
    expect(router.currentRoute.value.path).toBe('/')
    wrapper.unmount()
  })

  it('LoginView activates Turnstile on TURNSTILE_REQUIRED and retries with token', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: any) => ({
      ok: true,
      json: async () => String(url).includes('/signup-config')
        ? { turnstile_site_key: '0x4AAAAAA_TEST_KEY', email_verification: true }
        : { providers: { telegram: false } },
    })))
    vi.mocked(apiClient.login)
      .mockRejectedValueOnce(new ApiError(400, 'Подтвердите, что вы не робот.', { code: 'TURNSTILE_REQUIRED', message: 'Подтвердите, что вы не робот.' }))
      .mockResolvedValueOnce({
        access_token: 'cookie-session',
        token_type: 'bearer',
        user: { id: 'u-1', username: 'viewer', role: 'user', status: 'active' } as any,
      })

    await router.push('/login')
    const wrapper = mount(LoginView, { global: { plugins: [router] } })
    await flushPromises()
    expect(renderMock).not.toHaveBeenCalled()

    await wrapper.get('input[autocomplete="username"]').setValue('viewer')
    await wrapper.get('input[type="password"]').setValue('some-password-12345')
    await wrapper.get('form.auth-form').trigger('submit.prevent')
    await flushPromises()

    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock.mock.calls[0][1].action).toBe('login')
    expect(wrapper.text()).toContain('Подтвердите, что вы не робот')

    lastCallback?.('cf-login-token')
    await flushPromises()
    await wrapper.get('form.auth-form').trigger('submit.prevent')
    await flushPromises()

    expect(apiClient.login).toHaveBeenLastCalledWith('viewer', 'some-password-12345', '', 'cf-login-token')
    expect(router.currentRoute.value.path).toBe('/')
    wrapper.unmount()
  })

  it('EmailVerifyPanel resets Turnstile widget after resend so single-use tokens refresh', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ turnstile_site_key: '0x4AAAAAA_TEST_KEY', email_verification: true }),
    })))
    vi.mocked(apiClient.resendEmailCode).mockResolvedValueOnce({ ok: true, resend_after: 60 })
    const auth = useAuthStore()
    auth.user.value = { id: 'u-9', username: 'u', email: 'u@example.test', role: 'user', status: 'active' } as any

    const wrapper = mount(EmailVerifyPanel)
    await flushPromises()
    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock.mock.calls[0][1].action).toBe('email-resend')
    lastCallback?.('cf-resend-1')
    vi.advanceTimersByTime(61000)
    await flushPromises()

    await wrapper.get('[data-testid="email-resend"]').trigger('click')
    await flushPromises()
    expect(apiClient.resendEmailCode).toHaveBeenCalledWith('cf-resend-1')
    expect(resetMock).toHaveBeenCalledWith('widget-1')

    const changeToggle = wrapper.findAll('.auth-text-btn')[1]
    await changeToggle.trigger('click')
    await flushPromises()
    expect(renderMock).toHaveBeenCalledTimes(2)
    expect(renderMock.mock.calls[1][1].action).toBe('email-change')

    wrapper.unmount()
    vi.useRealTimers()
  })

  it('SignUpForm also passes action="register" matching backend /auth/register', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ turnstile_site_key: '0x4AAAAAA_TEST_KEY', email_verification: true }),
    })))
    const wrapper = mount(SignUpForm)
    await flushPromises()
    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock.mock.calls[0][1].action).toBe('register')
    wrapper.unmount()
  })
})
