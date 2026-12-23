/**
 * 0.5.8: where a sign-in may send the viewer afterwards. Only an in-site path; never back to the sign-in pages
 * themselves (the /login?redirect=/login loop), never a protocol-relative or backslash trick (//evil, /\evil).
 */
const AUTH_PAGES = /^\/(?:login|register)(?:[/?#]|$)/i
export function safeRedirect(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback
  const value = raw.trim()
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\u0000-\u001f]/.test(value)) return fallback
  if (AUTH_PAGES.test(value)) return fallback
  return value
}
