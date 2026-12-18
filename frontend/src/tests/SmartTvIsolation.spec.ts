/**
 * TZ-mobile-player-redesign-continue §2 (Smart TV regression): the phone redesign (black veil, ad breaks under the
 * veil, one Play control, phone layout fixes) must not reach /tv. The TV layer (every route under /tv, /tv/lite
 * redirecting to /tv) is walked as a static import graph from its route components; none of the modules this
 * change touches may be part of it, and the TV-only ad engine keeps its own module (views/tv/tvAds.ts).
 */
import { describe, it, expect } from 'vitest'

const sources = import.meta.glob('/src/**/*.{ts,vue}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const files = new Set(Object.keys(sources))
/** Modules changed / added by the mobile player redesign + ads branch. */
const CHANGED = [
  '/src/lib/stageVeil.ts',
  '/src/components/AdPlaybackContainer.vue',
  '/src/components/VideoPlayer.vue',
  '/src/components/TorrentPlayer.vue',
  '/src/components/TorrentWatchPanel.vue',
  '/src/components/LibraryButton.vue',
  '/src/components/CommentsBlock.vue',
  '/src/components/PlaybackCompatibility.vue',
  '/src/composables/useTorrentWatch.ts',
  '/src/views/TorrentCatalogView.vue',
]

function resolve(from: string, spec: string): string | null {
  let base: string
  if (spec.startsWith('@/')) base = '/src/' + spec.slice(2)
  else if (spec.startsWith('.')) {
    const parts = from.split('/').slice(0, -1)
    for (const seg of spec.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg) }
    base = parts.join('/')
  } else return null // a package
  for (const candidate of [base, base + '.ts', base + '.vue', base + '/index.ts']) if (files.has(candidate)) return candidate
  return null
}
function graph(entries: string[]): Set<string> {
  const seen = new Set<string>()
  const queue = [...entries]
  while (queue.length) {
    const file = queue.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    const text = sources[file] || ''
    for (const m of text.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
      const next = resolve(file, m[1])
      if (next && !seen.has(next)) queue.push(next)
    }
  }
  return seen
}
const router = sources['/src/router/index.ts']
const tvRouteComponents = [...router.matchAll(/path:\s*'\/tv[^']*'[^\n]*?import\('([^']+)'\)/g)].map((m) => resolve('/src/router/index.ts', m[1]) as string)

describe('Smart TV /tv, /tv/lite: isolated from the phone redesign', () => {
  it('the router still sends /tv/lite (and any sub-path) to /tv and every /tv route loads a views/tv component', () => {
    expect(router).toMatch(/\{ path: '\/tv\/lite', redirect: '\/tv' \}/)
    expect(router).toMatch(/\{ path: '\/tv\/lite\/:pathMatch\(\.\*\)\*', redirect: '\/tv' \}/)
    expect(tvRouteComponents.length).toBeGreaterThanOrEqual(6)
    for (const c of tvRouteComponents) expect(c).toMatch(/^\/src\/views\/tv\//)
  })
  it('no module touched by the phone redesign is reachable from any /tv route', () => {
    const tv = graph(tvRouteComponents)
    expect(tv.has('/src/views/tv/TvPlayerView.vue')).toBe(true)
    expect(tv.has('/src/views/tv/tvAds.ts')).toBe(true) // the TV ad engine stays its own
    const leaked = CHANGED.filter((f) => tv.has(f))
    expect(leaked).toEqual([])
  })
  it('the TV player never uses the phone veil, the browser ad container or the phone media players', () => {
    // code only: a doc comment may mention the browser container it mirrors (tvAds.ts does)
    const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1').replace(/<!--[\s\S]*?-->/g, '')
    for (const f of graph(tvRouteComponents)) {
      expect(code(sources[f]), f).not.toMatch(/stageVeil|AdPlaybackContainer|exitFilmFullscreen|stage-veil|createStageVeil/)
    }
  })
})
