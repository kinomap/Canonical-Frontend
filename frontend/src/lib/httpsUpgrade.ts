/**
 * 0.6.2: session cookies are `Secure`, so a page opened over plain http can never keep a sign-in.
 * VPS2 answers 301 on :80; this covers a page that is already open or cached over http.
 */
type PageLocation = Pick<Location, 'protocol' | 'hostname' | 'port' | 'pathname' | 'search' | 'hash'>

const LOCAL_SUFFIX = /\.(?:localhost|local|lan|internal|home\.arpa)$/

/** A DNS name on the internet: never localhost, a single-label LAN name or an IP literal. */
function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (!host.includes('.') || host.includes(':')) return false
  return !/^[\d.]+$/.test(host) && !LOCAL_SUFFIX.test(host)
}

/** The https address of this page, or null when it must stay as it is (https, /tv, local, custom port). */
export function httpsUpgradeTarget(page: PageLocation): string | null {
  if (page.protocol !== 'http:' || page.port !== '' || !isPublicHost(page.hostname)) return null
  if (page.pathname === '/tv' || page.pathname.startsWith('/tv/')) return null
  return `https://${page.hostname}${page.pathname}${page.search}${page.hash}`
}

/** Returns true when the browser is leaving for https: the caller must not mount the app. */
export function upgradeToHttps(page: PageLocation & Pick<Location, 'replace'> = window.location): boolean {
  const target = httpsUpgradeTarget(page)
  if (target === null) return false
  page.replace(target)
  return true
}
