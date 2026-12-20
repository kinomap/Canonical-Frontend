/**
 * Phones only (0.5.7.9b): a tab opened before a deploy keeps running the bundle it was opened with — its in-site (SPA)
 * links never fetch the new code (the lazy chunks they need are usually already loaded), so a phone could keep playing
 * with an old player for hours. While visible, the tab asks for the live index.html (at most once a minute: after every
 * route change and when it comes back to the foreground); once the live entry bundle differs from the one this page
 * runs, the next in-site navigation is a full page load of its target. Desktop browsers and the Smart TV portal never
 * install it. Nothing of the media path is touched (index.html is the light SPA shell of the public site).
 */
const ENTRY = /\/assets\/index-[\w-]+\.js/
export const BUILD_CHECK_MIN_MS = 60_000

let stale = false
let lastCheck = 0
let inflight: Promise<boolean> | null = null

export function runningEntry(doc: Pick<Document, 'querySelector'> | null = typeof document === 'undefined' ? null : document): string | null {
  const src = doc?.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]')?.getAttribute('src') || ''
  return ENTRY.exec(src)?.[0] ?? null
}

export function liveEntry(html: string): string | null {
  return ENTRY.exec(html)?.[0] ?? null
}

export function buildIsStale(): boolean {
  return stale
}

/** Tests only. */
export function resetBuildFreshnessForTests(): void {
  stale = false; lastCheck = 0; inflight = null
}

/** Compares the live entry bundle with the running one (throttled). True once a newer build is live. */
export function checkBuild(fetcher: typeof fetch | undefined = typeof fetch === 'function' ? fetch : undefined, now = Date.now()): Promise<boolean> {
  if (stale || !fetcher) return Promise.resolve(stale)
  if (inflight) return inflight
  if (now - lastCheck < BUILD_CHECK_MIN_MS) return Promise.resolve(stale)
  lastCheck = now
  const running = runningEntry()
  if (!running) return Promise.resolve(false) // dev server / tests: no hashed entry to compare
  inflight = fetcher('/', { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'text/html' } })
    .then((r) => (r.ok ? r.text() : ''))
    .then((html) => {
      const live = liveEntry(html)
      if (live && live !== running) stale = true
      return stale
    })
    .catch(() => stale)
    .finally(() => { inflight = null })
  return inflight
}
