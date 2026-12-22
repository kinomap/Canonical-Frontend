/**
 * Tests for the JWT expiry fix:
 * - isTokenExpired() short-circuit (no network call when exp already passed)
 * - Centralized 401 interceptor → auth:expired event
 * - LoginView session_expired banner
 *
 * NOTE: This file does NOT use vi.mock('@/api/client'), so the real client
 * module is exercised. fetch is swapped via globalThis.fetch spy.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import LoginView from '@/views/LoginView.vue'
import { createRouter, createMemoryHistory } from 'vue-router'

// ── Helper: build a JWT-shaped string with controllable exp ───────────────────
function buildJwt(exp: number): string {
  const b64u = (obj: object) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
  return `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ sub: 'u-1', role: 'user', type: 'access', exp })}.fakesig`
}

// ── Suite 1: Real apiClient – token expiry logic ──────────────────────────────
describe('apiClient – expired token handling (real module)', () => {
  const TOKEN_KEY = 'tg_stream_access_token'
  let apiClient: typeof import('@/api/client').apiClient
  const savedFetch = globalThis.fetch

  beforeEach(async () => {
    vi.resetModules()
    const mod = await import('@/api/client')
    apiClient = mod.apiClient
    globalThis.fetch = vi.fn()
    localStorage.clear()
  })

  afterEach(() => {
    globalThis.fetch = savedFetch
    localStorage.clear()
  })

  it('dispatches auth:expired AND short-circuits (no fetch) when token is expired', async () => {
    localStorage.setItem(TOKEN_KEY, buildJwt(Math.floor(Date.now() / 1000) - 3600))

    const onExpired = vi.fn()
    window.addEventListener('auth:expired', onExpired)

    await expect(apiClient.getMovie('m')).rejects.toMatchObject({ status: 401 })

    expect(onExpired).toHaveBeenCalledTimes(1)
    expect(globalThis.fetch).not.toHaveBeenCalled()   // ← short-circuit confirmed

    window.removeEventListener('auth:expired', onExpired)
  })

  it('does NOT dispatch auth:expired when token is valid', async () => {
    localStorage.setItem(TOKEN_KEY, buildJwt(Math.floor(Date.now() / 1000) + 7200))
    vi.mocked(globalThis.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: 'm', title: 'T', original_title: '', status: 'available', genres: [] })
    } as Response)

    const onExpired = vi.fn()
    window.addEventListener('auth:expired', onExpired)

    await apiClient.getMovie('m')

    expect(onExpired).not.toHaveBeenCalled()
    expect(globalThis.fetch).toHaveBeenCalledOnce()

    window.removeEventListener('auth:expired', onExpired)
  })

  it('0.5.8: a backend 401 is left to the browser transport (renew first, one signal)', async () => {
    // +60s — passes client-side check but backend rejects (clock skew)
    localStorage.setItem(TOKEN_KEY, buildJwt(Math.floor(Date.now() / 1000) + 60))
    vi.mocked(globalThis.fetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ detail: 'Invalid token: Signature has expired.' })
    } as Response)

    const onExpired = vi.fn()
    window.addEventListener('auth:expired', onExpired)

    await expect(apiClient.getMovie('m')).rejects.toMatchObject({
      status: 401,
      message: 'Invalid token: Signature has expired.'
    })

    // 0.5.8: the api client never signals by itself; the browser transport (browserAuth.ts) renews first and
    // signals ONE auth:expired only when the renewal was refused (BrowserSession.spec.ts).
    expect(onExpired).not.toHaveBeenCalled()
    window.removeEventListener('auth:expired', onExpired)
  })

  it('does NOT dispatch auth:expired for non-401 backend errors', async () => {
    localStorage.setItem(TOKEN_KEY, buildJwt(Math.floor(Date.now() / 1000) + 7200))
    vi.mocked(globalThis.fetch).mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: async () => ({ detail: 'No nodes available' })
    } as Response)

    const onExpired = vi.fn()
    window.addEventListener('auth:expired', onExpired)

    await expect(apiClient.startPlayback('m')).rejects.toMatchObject({ status: 503 })

    expect(onExpired).not.toHaveBeenCalled()
    window.removeEventListener('auth:expired', onExpired)
  })
})

// ── Suite 2: LoginView banner (mocked client, no network) ─────────────────────
// Separate describe so vi.mock doesn't bleed into Suite 1
describe('LoginView – session_expired query-param banner', () => {
  function makeRouter(path: string) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/login',    component: LoginView },
        { path: '/register', component: { template: '<div />' } },
        { path: '/profile',  component: { template: '<div />' } }
      ]
    })
    router.push(path)
    return router
  }

  it('shows amber notice when ?reason=session_expired', async () => {
    const router = makeRouter('/login?reason=session_expired')
    await router.isReady()
    const wrapper = mount(LoginView, { global: { plugins: [router] } })
    await flushPromises()
    expect(wrapper.find('.auth-session-alert').exists()).toBe(true)
    expect(wrapper.text()).toContain('session has expired')
  })

  it('hides session notice when no reason param', async () => {
    const router = makeRouter('/login')
    await router.isReady()
    const wrapper = mount(LoginView, { global: { plugins: [router] } })
    await flushPromises()
    expect(wrapper.find('.auth-session-alert').exists()).toBe(false)
  })
})

// ── Suite 3 (0.5.8): the AuthModal replaces SessionExpiredModal ──
import AuthModal from '@/components/AuthModal.vue'
import { openAuthModal, useAuthModal, closeAuthModal } from '@/composables/useAuthModal'
import { useAuthStore as useAuthStoreStatic } from '@/stores/auth'
const authStubs={teleport:true,SignInForm:{template:`<button class="restored" @click="$emit('success')">Sign in</button>`},SignUpForm:{template:'<form class="signup-stub" />'},EmailVerifyPanel:{template:'<div class="verify-stub" />'}}
describe('AuthModal (expired session and guest actions)',()=>{
 afterEach(()=>{closeAuthModal();localStorage.clear()})
 it('renders the sign-in form for an expired session with the «Войдите, чтобы продолжить» title',async()=>{openAuthModal({expired:true});const w=mount(AuthModal,{global:{stubs:authStubs}});await flushPromises();expect(w.find('[data-testid="auth-modal"]').exists()).toBe(true);expect(w.find('.restored').exists()).toBe(true);expect(w.text()).toContain('Войдите, чтобы продолжить');w.unmount()})
 it('is hidden until opened',()=>{const w=mount(AuthModal,{global:{stubs:authStubs}});expect(w.find('[data-testid="auth-modal"]').exists()).toBe(false);w.unmount()})
 it('continues the interrupted action only after a confirmed sign-in',async()=>{const then=vi.fn();openAuthModal({then});const w=mount(AuthModal,{global:{stubs:authStubs}});localStorage.setItem('tg_stream_user',JSON.stringify({id:'u',username:'u'}));const auth=useAuthStoreStatic();auth.user.value={id:'u',username:'u'} as any;await w.get('.restored').trigger('click');await flushPromises();expect(then).toHaveBeenCalledTimes(1);expect(useAuthModal().state.value.open).toBe(false);w.unmount()})
 it('× closes it, keeps the page and never runs the action',async()=>{const then=vi.fn(),dismiss=vi.fn();openAuthModal({then,onDismiss:dismiss});const w=mount(AuthModal,{global:{stubs:authStubs}});await w.get('[data-testid="auth-modal-close"]').trigger('click');expect(useAuthModal().state.value.open).toBe(false);expect(then).not.toHaveBeenCalled();expect(dismiss).toHaveBeenCalledTimes(1);w.unmount()})
 it('switches between «Вход» and «Регистрация»',async()=>{openAuthModal();const w=mount(AuthModal,{global:{stubs:authStubs}});await w.get('[data-testid="auth-tab-register"]').trigger('click');expect(w.find('.signup-stub').exists()).toBe(true);await w.get('[data-testid="auth-tab-login"]').trigger('click');expect(w.find('.restored').exists()).toBe(true);w.unmount()})
 it('Esc closes it',async()=>{openAuthModal();const w=mount(AuthModal,{global:{stubs:authStubs},attachTo:document.body});await flushPromises();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));await flushPromises();expect(useAuthModal().state.value.open).toBe(false);w.unmount()})
 it('a new e-mail account goes to the 6-digit code step before continuing',async()=>{const then=vi.fn();openAuthModal({then});const w=mount(AuthModal,{global:{stubs:authStubs}});const auth=useAuthStoreStatic();auth.setToken('cookie-session');auth.user.value={id:'u',username:'u',email_verified:false,email_verification_required:true} as any;await w.get('.restored').trigger('click');await flushPromises();expect(w.find('.verify-stub').exists()).toBe(true);expect(then).not.toHaveBeenCalled();auth.setToken(null);w.unmount()})
})
