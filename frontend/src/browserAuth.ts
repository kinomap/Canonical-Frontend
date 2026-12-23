// Browser sessions are HttpOnly host-only cookies. Stored marker is NOT a credential.
const marker = 'cookie-session'
for (const key of ['admin_token', 'tg_stream_access_token']) {
  const old = localStorage.getItem(key)
  if (old && old !== marker) localStorage.removeItem(key)
}
export function csrfToken(): string {
  return document.cookie.split('; ').find(x => x.startsWith('kinosota_csrf='))?.slice('kinosota_csrf='.length) || ''
}
const nativeFetch = window.fetch.bind(window)
/**
 * 0.5.8 (sign-in loop on phones): the outcome of one renewal.
 * - 'renewed': a fresh access cookie;
 * - 'signed_out': the server refused the session (401 / 403): only now is the viewer really signed out;
 * - 'unavailable': network / 5xx: never a reason to show the sign-in window.
 */
export type RenewOutcome = 'renewed' | 'signed_out' | 'unavailable'
let renewing: Promise<RenewOutcome> | null = null
export function renewBrowserSessionOutcome(): Promise<RenewOutcome> {
  if (!renewing) renewing = nativeFetch('/api/v1/auth/refresh', {
    method:'POST', credentials:'same-origin', headers:{'X-Session-Mode':'cookie','X-CSRF-Token':csrfToken()}
  }).then((r): RenewOutcome => r.ok ? 'renewed' : (r.status === 401 || r.status === 403) ? 'signed_out' : 'unavailable')
    .catch((): RenewOutcome => 'unavailable').finally(() => {renewing=null})
  return renewing
}
export function renewBrowserSession(): Promise<boolean> {
  return renewBrowserSessionOutcome().then(outcome => outcome === 'renewed')
}
/** The account itself answers (never an endpoint-specific 401): true only for a live session. */
export async function sessionIsLive(): Promise<boolean | null> {
  try {
    const r = await nativeFetch('/api/v1/auth/me', {credentials:'same-origin', cache:'no-store', headers:{'X-Session-Mode':'cookie'}})
    if (r.ok) return true
    if (r.status !== 401) return null
    const outcome = await renewBrowserSessionOutcome()
    if (outcome === 'unavailable') return null
    if (outcome === 'signed_out') return false
    const again = await nativeFetch('/api/v1/auth/me', {credentials:'same-origin', cache:'no-store', headers:{'X-Session-Mode':'cookie'}})
    return again.ok ? true : again.status === 401 ? false : null
  } catch {
    return null
  }
}
let expiredSignalled = false
/** One auth:expired per expiry, however many requests failed at once (cleared by auth:restored). */
function signalExpired() {
  if (expiredSignalled) return
  expiredSignalled = true
  window.dispatchEvent(new CustomEvent('auth:expired'))
}
window.addEventListener('auth:restored', () => { expiredSignalled = false })
export function resetExpirySignal() { expiredSignalled = false }
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin)
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/v1/')) return nativeFetch(input, init)
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init?.headers).forEach((v,k) => headers.set(k,v))
  if (headers.get('Authorization') === `Bearer ${marker}`) headers.delete('Authorization')
  headers.set('X-Session-Mode', 'cookie')
  const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
  if (!['GET','HEAD','OPTIONS'].includes(method) && csrfToken()) headers.set('X-CSRF-Token', csrfToken())
  const options = {...init, credentials:'same-origin' as RequestCredentials, headers}
  // Clone before consuming a Request body so a single retry remains safe.
  const retryInput = input instanceof Request ? input.clone() : input
  let response = await nativeFetch(input, options)
  const authAction = /^\/api\/v1\/auth\/(login|register|refresh|mfa|social|email)(?:\/|$)/.test(url.pathname)
  const signedIn = localStorage.getItem('tg_stream_access_token') === marker
  if (response.status === 401 && signedIn && !authAction) {
    const outcome = await renewBrowserSessionOutcome()
    if (outcome === 'renewed') {
      if (!['GET','HEAD','OPTIONS'].includes(method)) headers.set('X-CSRF-Token', csrfToken())
      response = await nativeFetch(retryInput, options)
    }
    // Only a session the server really refused asks to sign in again; a network blip never does.
    if (response.status === 401 && outcome !== 'unavailable') signalExpired()
  }
  return response
}
