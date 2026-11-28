// Browser sessions are HttpOnly host-only cookies. Stored marker is NOT a credential.
const marker = 'cookie-session'
for (const key of ['admin_token', 'tg_stream_access_token']) {
  const old = localStorage.getItem(key)
  if (old && old !== marker) localStorage.removeItem(key)
}
export function csrfToken(): string {
  return document.cookie.split('; ').find(x => x.startsWith('kinosota_csrf='))?.slice('kinosota_csrf='.length) || ''
}
const SESSION_BYPASS = /^\/api\/v1\/auth\/(login|register|mfa|refresh|logout)(\/|$)/
const nativeRefreshFetch = window.fetch.bind(window)
let refreshing: Promise<boolean> | null = null
// One refresh at a time: parallel 401s (e.g. several job polls) share a single request.
export function refreshSession(): Promise<boolean> {
  if (refreshing) return refreshing
  const headers: Record<string, string> = { 'X-Session-Mode': 'cookie' }
  if (csrfToken()) headers['X-CSRF-Token'] = csrfToken()
  refreshing = nativeRefreshFetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'same-origin', headers })
    .then(r => r.ok, () => false)
    .finally(() => { setTimeout(() => { refreshing = null }, 0) })
  return refreshing
}
// Only read-only requests are replayed after a refresh; mutations are never repeated automatically.
export const isSafeMethod = (method?: string) => ['GET', 'HEAD', 'OPTIONS'].includes((method || 'GET').toUpperCase())
export function needsRefresh(status: number, input: string): boolean {
  const url = new URL(input, window.location.origin)
  return status === 401 && url.origin === window.location.origin && url.pathname.startsWith('/api/v1/') && !SESSION_BYPASS.test(url.pathname)
}
export function handleSessionFailure(status: number, input: string): void {
  const url = new URL(input, window.location.origin)
  if (status !== 401 || url.origin !== window.location.origin || !url.pathname.startsWith('/api/v1/')) return
  // Incorrect login credentials are not an expired protected session.
  if (/^\/api\/v1\/auth\/(login|register|mfa)(\/|$)/.test(url.pathname)) return
  localStorage.removeItem('admin_token')
  window.dispatchEvent(new Event('admin-session-expired'))
}
const nativeFetch = window.fetch.bind(window)
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin)
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/v1/')) return nativeFetch(input, init)
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init?.headers).forEach((v,k) => headers.set(k,v))
  if (headers.get('Authorization') === `Bearer ${marker}`) headers.delete('Authorization')
  headers.set('X-Session-Mode', 'cookie')
  const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
  if (!['GET','HEAD','OPTIONS'].includes(method) && csrfToken()) headers.set('X-CSRF-Token', csrfToken())
  const response = await nativeFetch(input, {...init, credentials:'same-origin', headers})
  if (needsRefresh(response.status, url.href)) {
    if (await refreshSession()) {
      if (isSafeMethod(method)) {
        const retryHeaders = new Headers(headers)
        if (csrfToken() && !['GET','HEAD','OPTIONS'].includes(method)) retryHeaders.set('X-CSRF-Token', csrfToken())
        const retry = await nativeFetch(input, {...init, credentials:'same-origin', headers: retryHeaders})
        handleSessionFailure(retry.status, url.href)
        return retry
      }
      return response  // session renewed; the mutation is not repeated automatically
    }
  }
  handleSessionFailure(response.status, url.href)
  return response
}
