/**
 * Phones, torrent HLS (TZ «mobile Safari playback / ads / seek», Block 4 п.3): while the intro and the
 * pre-roll play, the Media Node is asked to prepare the first segment the film will need (the one at the
 * resume second, or segment 0), so it already lies on the node's NVMe when the veil lifts.
 *
 * Only the node is contacted (the playlist URL of the viewer's own ticket, `https://<node>/hls/...`):
 * nothing goes through VPS 1 / VPS 2. The segment request is dropped as soon as the node answers with
 * its headers (the node answers only once the segment is assembled), so the phone downloads a few
 * kilobytes, never the 20–30 MB segment twice. Not used by the desktop or the Smart TV players.
 */
export type PrewarmResult = 'warm' | 'skipped' | 'failed'

function attr(line: string, name: string): string | null {
  const match = new RegExp(`${name}=("([^"]*)"|[^,]*)`).exec(line)
  if (!match) return null
  return match[2] ?? match[1]
}

/** The playlist's init segment, its segment URIs with durations and the EXT-X-START offset. */
export function parseMediaPlaylist(text: string): { init: string | null; segments: { uri: string; duration: number }[]; start: number | null } {
  let init: string | null = null
  let start: number | null = null
  let pending: number | null = null
  const segments: { uri: string; duration: number }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#EXT-X-MAP:')) { init = attr(line, 'URI'); continue }
    if (line.startsWith('#EXT-X-START:')) { const offset = Number(attr(line, 'TIME-OFFSET')); if (Number.isFinite(offset)) start = offset; continue }
    if (line.startsWith('#EXTINF:')) { const d = parseFloat(line.slice(8)); pending = Number.isFinite(d) ? d : 0; continue }
    if (line.startsWith('#')) continue
    segments.push({ uri: line, duration: pending ?? 0 })
    pending = null
  }
  return { init, segments, start }
}

/** Index of the segment that contains `seconds` (0 for the start, the last one past the end). */
export function segmentIndexAt(segments: { duration: number }[], seconds: number): number {
  let t = 0
  for (let i = 0; i < segments.length; i++) {
    t += segments[i].duration
    if (seconds < t) return i
  }
  return Math.max(0, segments.length - 1)
}

async function headersOnly(url: string, signal: AbortSignal, fetcher: typeof fetch): Promise<boolean> {
  if (typeof AbortController !== 'function') return false
  const controller = new AbortController()
  const stop = () => controller.abort()
  signal.addEventListener('abort', stop, { once: true })
  try {
    const response = await fetcher(url, { credentials: 'omit', cache: 'no-store', signal: controller.signal })
    return response.ok
  } catch {
    return false
  } finally {
    signal.removeEventListener('abort', stop)
    controller.abort() // the body is not needed: the node has the segment ready now
  }
}

/**
 * Warms the node for the playlist `url` (its `start=` query wins over EXT-X-START). Never throws.
 */
export async function hlsPrewarm(url: string, signal: AbortSignal, fetcher: typeof fetch | null = typeof fetch === 'function' ? fetch.bind(globalThis) : null): Promise<PrewarmResult> {
  if (!fetcher || signal.aborted) return 'skipped'
  try {
    const base = new URL(url, typeof window === 'undefined' ? 'https://localhost/' : window.location.href)
    const response = await fetcher(base.toString(), { credentials: 'omit', cache: 'no-store', signal })
    if (!response.ok) return 'failed'
    const playlist = parseMediaPlaylist(await response.text())
    if (!playlist.segments.length || signal.aborted) return 'skipped'
    const asked = Number(base.searchParams.get('start'))
    const at = Number.isFinite(asked) && asked > 0 ? asked : playlist.start ?? 0
    if (playlist.init) {
      const init = await fetcher(new URL(playlist.init, base).toString(), { credentials: 'omit', cache: 'no-store', signal })
      if (!init.ok) return 'failed'
      await init.arrayBuffer()
    }
    const segment = playlist.segments[segmentIndexAt(playlist.segments, at)]
    return (await headersOnly(new URL(segment.uri, base).toString(), signal, fetcher)) ? 'warm' : 'failed'
  } catch {
    return signal.aborted ? 'skipped' : 'failed'
  }
}
