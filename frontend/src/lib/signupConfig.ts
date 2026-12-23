/**
 * 0.5.8 (Block 5): anti-bot / e-mail confirmation settings come from the server (env on VPS1), never from the build:
 * a new domain or new keys need no rebuild. Cached for the page's lifetime.
 */
export interface SignupConfig {
  /** Cloudflare Turnstile public site key; null = not configured (the widget is not shown). */
  turnstile_site_key: string | null
  /** New e-mail accounts must confirm a 6-digit code (only when a mail provider is active). */
  email_verification: boolean
}
const FALLBACK: SignupConfig = { turnstile_site_key: null, email_verification: false }
let cached: Promise<SignupConfig> | null = null
export function signupConfig(): Promise<SignupConfig> {
  if (!cached) cached = fetch('/api/v1/auth/signup-config', { cache: 'no-store' })
    .then(async r => (r.ok ? { ...FALLBACK, ...(await r.json()) } : FALLBACK))
    .catch(() => { cached = null; return FALLBACK })
  return cached
}
export function resetSignupConfig() { cached = null }
