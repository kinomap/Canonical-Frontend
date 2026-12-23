/**
 * Phones only (`isMobileBrowser() && !isSmartTvClient()`, TZ «unified mobile player» Блоки Б / В / Г):
 * the shared prestart / transition orchestrator of the torrent player (TorrentPlayer) and the Telegram
 * player (VideoPlayer) on a phone, modelled on Desktop Player `kinosota_player/cinema.py`:
 *
 * - the intro starts in the ▶ tap and plays at least MIN_INTRO_MS (5 s);
 * - at t >= 5 s it leaves as soon as the film's first bytes / readiness are there (TG: probeFilmBytes,
 *   torrent HLS: a light playlist + init probe of the Media Node); with a prepared pre-roll it goes
 *   Intro → Ad while the film keeps buffering under the ad, without one Intro → Film on the first frame;
 * - a stream still cold at 5 s: the clip plays to its natural end and yields on first bytes / error / timeout;
 * - a FATAL problem (415 hls_unsupported_codec, 404 / 410, 422 on iOS, media error 3 / 4) aborts the
 *   intro at once, whatever MIN_INTRO_MS says, and the honest notice is shown;
 * - a release the phone can never show (Блок Г п.1) never starts the intro nor `/ads/prepare`.
 *
 * Pure helpers (testable without a media engine) plus `createStageFlow`, the per-start state both players
 * share (first bytes, fatal reason, timing markers). Desktop and Smart TV never use this module.
 */
import { browserDecodes, containerRisk, unsupportedCodecs } from '@/lib/browserCodecs'
import { introClock } from '@/lib/cinemaIntro'
import { parseMediaPlaylist, segmentIndexAt } from '@/lib/hlsPrewarm'
import type { MobilePlatform } from '@/lib/mobilePlaybackPath'
import { stageLog } from '@/lib/mobileStageLog'

export { mobileStageEnabled, stageLog } from '@/lib/mobileStageLog'

/** cinema.py MIN_INTRO_MS: the intro never gives way earlier (unless the start is fatal). */
export const MOBILE_MIN_INTRO_MS = 5000
/** cinema.py INTRO_GATE_GRACE_MS: the stream answers but its first frame is still being decoded. */
export const INTRO_GATE_GRACE_MS = 800
/** 0.6.0: max wait after MIN_INTRO_MS while a torrent pre-roll plan/prepare is still 'pending' (never 15 s). */
export const INTRO_AD_PENDING_MAX_MS = 2000
/** «Загрузка фрагмента…» shows only after this long of waiting / seeking. */
export const SEEK_INDICATOR_DELAY_MS = 600
/** 0.6.0: post-seek grace window silencing frozen-frame failover and ticket-killing recovery refreshes. */
export const SEEK_GRACE_MS = 10_000

// ── Video codecs of this phone (Блок Г п.2.3: `vc=` of the HLS playlist) ─────────────────────────────────────────

export type VideoCodec = 'h264' | 'hevc' | 'av1' | 'vp9' | 'vp8' | 'vc1' | 'mpeg2' | 'mpeg4'
export const HLS_VIDEO_CODECS = ['h264', 'hevc', 'av1', 'vp9'] as const
const VIDEO_MIME: Readonly<Record<(typeof HLS_VIDEO_CODECS)[number], readonly string[]>> = {
  h264: ['video/mp4; codecs="avc1.640028"', 'video/mp4; codecs="avc1.42E01E"'],
  hevc: ['video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hev1.1.6.L120.90"'],
  av1: ['video/mp4; codecs="av01.0.08M.08"'],
  vp9: ['video/mp4; codecs="vp09.00.40.08"', 'video/webm; codecs="vp9"'],
}

/**
 * The video codecs this phone decodes, asked of the browser (MediaSource.isTypeSupported / canPlayType).
 * H.264 is the baseline of every phone browser and is always listed (an engine that answers nothing must
 * never make the node refuse every release).
 */
export function decodableVideoCodecs(decodes: (mime: readonly string[]) => boolean = browserDecodes): string[] {
  const list: string[] = ['h264']
  for (const codec of HLS_VIDEO_CODECS) {
    if (codec === 'h264') continue
    try { if (decodes(VIDEO_MIME[codec])) list.push(codec) } catch { /* engine without the API */ }
  }
  return list
}

/** The HLS playlist URL with `vc=h264,hevc,…` (the node answers 415 hls_unsupported_codec for anything else). */
export function withVideoCodecs(url: string, codecs: readonly string[] = decodableVideoCodecs()): string {
  let parsed: URL
  try { parsed = new URL(url, typeof window === 'undefined' ? 'https://localhost/' : window.location.href) } catch { return url }
  parsed.searchParams.delete('vc')
  if (codecs.length) parsed.searchParams.set('vc', codecs.join(','))
  return parsed.toString()
}

/** Server / parser spellings of a video codec (`V_MPEG4/ISO/AVC`, `avc1`, `x265`, `V_MS/VFW/WVC1`…). */
export function normalizeVideoCodec(value: string | null | undefined): VideoCodec | null {
  const v = String(value ?? '').trim().toLowerCase()
  if (!v) return null
  if (/hevc|h\.?265|x265|hvc1|hev1|mpegh/.test(v)) return 'hevc'
  if (/(?:^|[^a-z])av0?1(?:$|[^a-z0-9])|av01/.test(v)) return 'av1'
  if (/vp0?9/.test(v)) return 'vp9'
  if (/vp0?8/.test(v)) return 'vp8'
  if (/vc-?1|wvc1|wmv3|wmv/.test(v)) return 'vc1'
  if (/mpeg-?2|mpeg2video|mp2v|v_mpeg2/.test(v)) return 'mpeg2'
  if (/xvid|divx|mpeg-?4 ?(?:part ?2|visual|asp)|mp4v|v_mpeg4\/iso\/(?:asp|sp)|^mpeg4$/.test(v)) return 'mpeg4'
  if (/avc|h\.?264|x264|avc1|v_mpeg4\/iso\/avc/.test(v)) return 'h264'
  return null
}

// ── Блок Г п.1: HLS-solvable vs fatal on this phone ───────────────────────────────────────────────────────

/**
 * Fields of a torrent source / file the backend may send (added in this release; every one nullable — an
 * absent field is «unknown» and the release-name heuristics decide).
 */
export type ReleaseMedia = {
  file_name?: string | null
  video_codec?: string | null
  video_bit_depth?: number | null
  video_width?: number | null
  video_height?: number | null
  video_hdr?: boolean | string | null
}
export type FatalReason = 'container' | 'video-codec' | 'bit-depth' | 'unavailable'
export type ReleaseVerdict = { fatal: boolean; reason: FatalReason | null; label: string }

/** Formats no phone plays progressively and the node cannot index for HLS. */
const FATAL_CONTAINERS = new Set(['avi', 'wmv', 'flv', 'vob', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts'])
const CODEC_LABEL: Readonly<Record<VideoCodec, string>> = {
  h264: 'H.264', hevc: 'HEVC (H.265)', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', vc1: 'VC-1', mpeg2: 'MPEG-2', mpeg4: 'XviD/DivX',
}
const OK: ReleaseVerdict = Object.freeze({ fatal: false, reason: null, label: '' })
const fatal = (reason: FatalReason, label: string): ReleaseVerdict => ({ fatal: true, reason, label })

function extensionOf(name: string | null | undefined): string | null {
  const m = /\.([a-z0-9]{2,5})\s*$/i.exec(String(name ?? '').slice(-400))
  return m ? m[1].toLowerCase() : null
}
/** 10-bit H.264 (Hi10P) named by the release: never decoded by a phone. */
const HI10P = /(?:^|[^a-z0-9])(?:hi10p?|10[ -]?bit)(?![a-z0-9])/i
const H264_NAME = /(?:^|[^a-z0-9])(?:avc|[xh][ .]?264)(?![a-z0-9])/i
const HEVC_NAME = /(?:^|[^a-z0-9])(?:hevc|[xh][ .]?265)(?![a-z0-9])/i

/**
 * Can this phone show the picture of the release at all?
 * - HLS-solvable (no warning): MKV / M4V / MP4 with H.264 / HEVC that the node serves over HLS (any audio of
 *   HLS_AUDIO_CODECS gets a voice there);
 * - fatal: AVI / WMV / FLV / VOB / MPG / MPEG / TS / M2TS, MKV without the HLS path on a WebKit phone,
 *   VC-1 / MPEG-2 / XviD / DivX, AV1 / HEVC / VP9 the phone does not decode, 10-bit H.264, an unavailable source.
 * `media.video_codec` / `video_bit_depth` from the server win over the name; absent = unknown.
 */
export function phoneReleaseVerdict(input: {
  name?: string | null
  media?: ReleaseMedia | null
  hlsPath?: boolean
  unavailable?: boolean
  decodable?: readonly string[]
}): ReleaseVerdict {
  if (input.unavailable) return fatal('unavailable', 'раздача недоступна')
  const media = input.media ?? null
  const file = String(media?.file_name ?? '').trim()
  const name = String(input.name ?? '')
  const ext = extensionOf(file) ?? extensionOf(name)
  if (ext && FATAL_CONTAINERS.has(ext)) return fatal('container', `формат файла ${ext.toUpperCase()}`)
  if (!input.hlsPath) {
    const risk = containerRisk(file || name)
    if (risk) return fatal('container', risk.label)
  }
  const decodable = input.decodable ?? decodableVideoCodecs()
  const server = normalizeVideoCodec(media?.video_codec)
  const depth = Number(media?.video_bit_depth ?? 0)
  if (server) {
    if (server === 'vc1' || server === 'mpeg2' || server === 'mpeg4') return fatal('video-codec', CODEC_LABEL[server])
    if (server === 'h264') return depth >= 10 ? fatal('bit-depth', 'H.264 10 бит (Hi10P)') : OK
    if (server === 'vp8') return OK
    return decodable.includes(server) ? OK : fatal('video-codec', CODEC_LABEL[server])
  }
  // No server codec: the names of the release and its file decide (browserDecodes per codec).
  const both = `${name} ${file}`
  const named = unsupportedCodecs(both).filter((risk) => risk.kind === 'video')
  if (named.length) return fatal('video-codec', named.map((r) => r.label).join(', '))
  if ((depth >= 10 || HI10P.test(both)) && H264_NAME.test(both) && !HEVC_NAME.test(both)) return fatal('bit-depth', 'H.264 10 бит (Hi10P)')
  return OK
}

// ── HLS start probe under the intro (torrent HLS: first bytes, or a fatal answer) ─────────────────────────────────

export type HlsFailure = 'codec' | 'unavailable' | 'no-index' | 'busy' | 'other'
/** The meaning of an HTTP status of the node's HLS playlist / init segment. */
export function hlsFailureKind(status: number): HlsFailure {
  if (status === 415) return 'codec'
  if (status === 404 || status === 410) return 'unavailable'
  if (status === 422) return 'no-index'
  if (status === 503 || status === 504 || status === 429) return 'busy'
  return 'other'
}
/**
 * A failure the phone can never get past: 415 always; 404 / 410 always; 422 hls_no_index when the phone
 * cannot fall back to the progressive file (iOS / WebKit with an MKV / TS / AVI — `progressivePlayable`).
 */
export function hlsFailureFatal(status: number, progressivePlayable: boolean): boolean {
  const kind = hlsFailureKind(status)
  return kind === 'codec' || kind === 'unavailable' || (kind === 'no-index' && !progressivePlayable)
}

export type HlsProbe = { state: 'ready' | 'failed' | 'skipped'; status: number }

/**
 * 0.5.7.12 (mobile torrents): which honest screen a refused HLS start gets. 'busy' only for a really loaded node
 * (503 hls_capacity / hls_busy, 429, the ticket's hls_reason capacity / transcode_busy); everything else (504, 502,
 * a network drop, a stale node heartbeat, HLS off) is 'timeout' — never a false «занято».
 */
export function hlsStartIssue(status: number, reason?: string | null): 'busy' | 'timeout' {
  if (reason === 'capacity' || reason === 'transcode_busy') return 'busy'
  if (reason) return 'timeout'
  return status === 503 || status === 429 ? 'busy' : 'timeout'
}
/** 0.5.7.12: a start failure the phone cannot get past without a progressive file (iOS / WebKit with MKV / TS / AVI). */
export function hlsStartFails(status: number): boolean {
  return status === 429 || status >= 500
}

async function headers(url: string, signal: AbortSignal, fetcher: typeof fetch): Promise<number> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const stop = () => controller?.abort()
  signal.addEventListener('abort', stop, { once: true })
  try {
    const response = await fetcher(url, { credentials: 'omit', cache: 'no-store', signal: controller?.signal ?? signal })
    return response.ok ? 0 : response.status || -1
  } finally {
    signal.removeEventListener('abort', stop)
    controller?.abort() // only the status is needed: the engine fetches the init segment itself
  }
}

/**
 * A light probe of the node's HLS start (playlist + the status of its init segment, the body is dropped),
 * run while the intro plays: 'ready' = the first bytes are there; 'failed' + status = the node refused
 * (415 / 404 / 410 / 422 / 503…). Never throws; nothing but the node is contacted. 0.5.7.13: it starts at the ticket
 * (no pause) and only detects a fatal start / warms the node — `/ads/prepare` never waits for it (plain fetch, no decoder).
 */
export async function probeHlsStart(url: string, signal: AbortSignal, fetcher: typeof fetch | null = typeof fetch === 'function' ? fetch.bind(globalThis) : null): Promise<HlsProbe> {
  if (!fetcher || !url || signal.aborted) return { state: 'skipped', status: 0 }
  try {
    const base = new URL(url, typeof window === 'undefined' ? 'https://localhost/' : window.location.href)
    const response = await fetcher(base.toString(), { credentials: 'omit', cache: 'no-store', signal })
    if (!response.ok) return { state: 'failed', status: response.status || -1 }
    const text = typeof response.text === 'function' ? await response.text().catch(() => '') : ''
    const playlist = parseMediaPlaylist(String(text ?? ''))
    if (playlist.init && !signal.aborted) {
      const status = await headers(new URL(playlist.init, base).toString(), signal, fetcher)
      if (status) return { state: 'failed', status }
    }
    // 0.5.7.12: the first media segment the player asks for (EXT-X-START or 0) — a node that serves the playlist and
    // the init but no media (502 hls_segment_missing / hls_transcode_failed, 504) is a failed start, found under the
    // intro and before any /ads/prepare. Only the status is read: the node keeps the segment for the player.
    const first = playlist.segments.length
      ? playlist.segments[playlist.start !== null ? segmentIndexAt(playlist.segments, playlist.start) : 0]
      : null
    if (first && !signal.aborted) {
      const status = await headers(new URL(first.uri, base).toString(), signal, fetcher)
      if (status) return { state: 'failed', status }
    }
    return { state: 'ready', status: 200 }
  } catch {
    return { state: signal.aborted ? 'skipped' : 'failed', status: 0 }
  }
}

// ── Блок Б п.1: when the intro may leave ──────────────────────────────────────────────────────────────────────────

export type IntroExit = 'abort' | 'wait' | 'to-ad' | 'to-film'
export type IntroExitInput = {
  elapsedMs: number
  /** The film's first bytes arrived (probe) or its element has data. */
  bytesReady: boolean
  /** The film decoded moving frames. */
  framesReady: boolean
  /** A prepared pre-roll waits; 'none' = no ad for this start; 'pending' = still being resolved. */
  preroll: 'ready' | 'none' | 'pending'
  clipEnded: boolean
  /** The stream was not ready at the 5 s mark: the clip plays to its natural end first. */
  fullClip: boolean
  fatal: boolean
  /**
   * 0.5.7.13 torrent phones (TZ «zero-delay startup» п.3.1): a pre-roll ready at the 5 s mark starts then, without the
   * film's first bytes (the film keeps warming under the 10 s ad). Absent / false: the 0.5.7.12 rule (Telegram).
   */
  adWithoutBytes?: boolean
}
/**
 * cinema.py `evaluate_intro_handoff` for the phone stage: fatal → abort at once; never before 5 s; a stream
 * cold at the mark plays the whole clip; then Intro → Ad as soon as a pre-roll is ready (the film buffers
 * under it), else Intro → Film on its first decoded frame (bytes there but no frame: the intro holds on).
 */
export function introExitDecision(s: IntroExitInput): IntroExit {
  if (s.fatal) return 'abort'
  if (s.elapsedMs < MOBILE_MIN_INTRO_MS) return 'wait'
  if (s.adWithoutBytes && s.preroll === 'ready') return 'to-ad'
  // 0.6.0: on a mobile torrent stage never wait past MIN_INTRO_MS + 2 s for a 'pending' ad plan/prepare.
  if (s.adWithoutBytes && s.preroll === 'pending' && s.elapsedMs >= MOBILE_MIN_INTRO_MS + INTRO_AD_PENDING_MAX_MS) {
    return 'to-film'
  }
  const ready = s.bytesReady || s.framesReady
  if (!ready) return 'wait'
  if (s.fullClip && !s.clipEnded) return 'wait'
  if (s.preroll === 'ready') return 'to-ad'
  if (s.preroll === 'pending') return s.elapsedMs >= MOBILE_MIN_INTRO_MS + INTRO_GATE_GRACE_MS && s.framesReady ? 'to-film' : 'wait'
  return s.framesReady ? 'to-film' : 'wait'
}

export type PhoneIntroInput = {
  bytesReady: boolean
  framesReady: boolean
  preroll: 'ready' | 'none' | 'pending'
  clipEnded: boolean
  fatal: boolean
  /**
   * Intro → Film needs a decoded frame (torrent: the film warms up muted under the intro). false (Telegram: the
   * film is held paused under the intro and never decodes there): the first bytes are enough.
   */
  needFrames: boolean
  /** See IntroExitInput.adWithoutBytes (TorrentPlayer only). */
  adWithoutBytes?: boolean
}
/**
 * The ONE intro-exit decision point of both phone players (TorrentPlayer and the phone VideoPlayer): it latches
 * «cold at the 5 s mark → the whole clip» on the first evaluation past MOBILE_MIN_INTRO_MS (cinema.py
 * `_intro_gate_open`) and then defers to `introExitDecision`. Uses the shared intro clock (tests seam).
 */
export function createPhoneIntroGate(startedAt: number = introClock.now(), now: () => number = () => introClock.now()) {
  let fullClip: boolean | null = null
  let last: IntroExit | null = null
  return {
    startedAt,
    get fullClip() { return fullClip === true },
    decide(s: PhoneIntroInput): IntroExit {
      const elapsedMs = Math.max(0, now() - startedAt)
      const ready = s.bytesReady || s.framesReady
      if (!s.fatal && elapsedMs >= MOBILE_MIN_INTRO_MS && fullClip === null) fullClip = !ready
      const decision = introExitDecision({
        elapsedMs,
        bytesReady: s.bytesReady,
        framesReady: s.needFrames ? s.framesReady : ready,
        preroll: s.preroll,
        clipEnded: s.clipEnded,
        fullClip: fullClip === true,
        fatal: s.fatal,
        adWithoutBytes: s.adWithoutBytes,
      })
      if (decision !== last) { last = decision; stageLog('intro:decision', { decision, ms: elapsedMs, bytes: s.bytesReady, frames: s.framesReady, preroll: s.preroll, fullClip: fullClip === true }) }
      return decision
    },
  }
}
export type PhoneIntroGate = ReturnType<typeof createPhoneIntroGate>

// ── Блок Г п.2.4: the Telegram film / episode known unplayable before the intro ──────────────────────────────────

/** MIME types of Telegram sources → the container they carry (no phone plays these progressively). */
const MIME_CONTAINER: Readonly<Record<string, string>> = {
  'video/x-msvideo': 'avi', 'video/avi': 'avi', 'video/x-ms-wmv': 'wmv', 'video/x-flv': 'flv', 'video/mp2t': 'ts',
  'video/mpeg': 'mpg', 'video/x-matroska': 'mkv', 'video/quicktime': 'mov', 'video/mp4': 'mp4', 'video/webm': 'webm',
}
/**
 * Telegram (MovieDetailsView / SeriesDetailsView, phones): the catalogue already says the film cannot play here —
 * `status: 'unavailable'` (no live source) or a source MIME no phone browser opens (image/*, AVI / WMV / TS…, MKV on
 * WebKit) — so the notice shows on ▶ at once: no intro, no playback session, no `/ads/prepare`.
 */
export function telegramPhoneVerdict(input: { status?: string | null; mime?: string | null }): ReleaseVerdict {
  if (String(input.status ?? '').toLowerCase() === 'unavailable') return fatal('unavailable', 'фильм недоступен')
  const mime = String(input.mime ?? '').split(';')[0].trim().toLowerCase()
  if (!mime) return OK
  if (!mime.startsWith('video/')) return fatal('container', `формат файла ${mime}`)
  const ext = MIME_CONTAINER[mime]
  return ext ? phoneReleaseVerdict({ name: `source.${ext}`, hlsPath: false }) : OK
}

// ── Per-start state shared by TorrentPlayer and the phone VideoPlayer ──────────────────────────────────────────────

export type StageSurface = 'torrent' | 'telegram'
export interface StageFlow {
  readonly surface: StageSurface
  readonly active: boolean
  readonly bytesReady: boolean
  readonly fatalReason: string | null
  /** The instant pre-check passed and the stream was not refused: `/ads/prepare` may run. */
  readonly prepareAllowed: boolean
  begin(): void
  allowPrepare(): void
  firstBytes(source: string): void
  fatal(reason: string): void
  elapsed(): number
  mark(event: string, detail?: Record<string, unknown>): void
  end(reason: string): void
}
export function createStageFlow(surface: StageSurface, now: () => number = () => Date.now()): StageFlow {
  let startedAt = 0
  let active = false
  let bytesAt = 0
  let fatalReason: string | null = null
  let prepare = false
  const elapsed = () => (startedAt ? Math.max(0, now() - startedAt) : 0)
  const mark = (event: string, detail: Record<string, unknown> = {}) => stageLog(event, { surface, ms: elapsed(), ...detail })
  return {
    surface,
    get active() { return active },
    get bytesReady() { return bytesAt > 0 },
    get fatalReason() { return fatalReason },
    get prepareAllowed() { return prepare },
    begin() { startedAt = now(); active = true; bytesAt = 0; fatalReason = null; prepare = false; mark('flow:begin') },
    allowPrepare() { if (!active || prepare || fatalReason) return; prepare = true; mark('flow:prepare-allowed') },
    firstBytes(source: string) { if (!active || bytesAt) return; bytesAt = now(); mark('flow:first-bytes', { source }) },
    fatal(reason: string) { if (fatalReason) return; fatalReason = reason; mark('flow:fatal', { reason }) },
    elapsed,
    mark,
    end(reason: string) { if (!active) return; mark('flow:end', { reason }); active = false; prepare = false },
  }
}

// ── Блок В п.3: «Загрузка фрагмента…» after ~600 ms of waiting / seeking ───────────────────────────────

export function createSeekIndicator(onChange: (shown: boolean) => void, delayMs = SEEK_INDICATOR_DELAY_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let shown = false
  let startedAt = 0
  return {
    get shown() { return shown },
    /** `waiting` / `seeking`: the indicator comes after `delayMs` unless the film moves on first. */
    wait() {
      if (timer || shown) return
      startedAt = Date.now()
      timer = setTimeout(() => { timer = undefined; shown = true; stageLog('seek:indicator', { shown: true }); onChange(true) }, delayMs)
    },
    /** `playing` / `seeked` (or the stage leaves the film): gone at once. */
    clear() {
      clearTimeout(timer); timer = undefined
      if (!shown) return
      shown = false
      stageLog('seek:indicator', { shown: false, ms: Date.now() - startedAt })
      onChange(false)
    },
    dispose() { clearTimeout(timer); timer = undefined; shown = false },
  }
}

// ── 0.5.9 (TZ torrent liveness / failover): real frame motion, frozen picture, one failover funnel ──────────
// Phones show the film's own controls only once its frames really move; a frozen picture (frames stand still
// while currentTime runs) and a film that never starts after the ad go to ONE funnel: at most FAILOVER_ATTEMPTS
// other releases (the backend leaves `failover_from` out and only re-checks it), then an honest «unavailable».

/** After the ad: the film must move within this, else the next release (the 120 s launch limit is gone by then). */
export const AFTER_AD_FILM_LIMIT_MS = 15_000
/** Frames that stand still this long while currentTime runs: a frozen picture. */
export const FROZEN_PICTURE_MS = 3_000
/** Other releases tried after a failed start / frozen picture before the honest «unavailable». */
export const FAILOVER_ATTEMPTS = 2
const FRAME_TICK_MS = 250

/** How frames are counted: rVFC (iOS 15.4+), else WebKit's decoded counter (iOS 15.0–15.3 / iPhone 8 Plus), else time. */
export type FrameSource = 'rvfc' | 'decoded' | 'time'

type FrameVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
  webkitDecodedFrameCount?: number
  webkitDisplayingFullscreen?: boolean
}

export function frameSourceOf(v: HTMLVideoElement): FrameSource {
  const fv = v as FrameVideo
  if (typeof fv.requestVideoFrameCallback === 'function') return 'rvfc'
  if (typeof fv.webkitDecodedFrameCount === 'number') return 'decoded'
  return 'time'
}

export interface FrameSample {
  frames: number | null          // presented / decoded frames so far; null = not countable (time source)
  time: number                   // currentTime
  paused: boolean
  readyState: number
  width: number                  // videoWidth
  hidden?: boolean               // page hidden / native fullscreen / PiP: frame counters may stop, never «frozen»
}

/**
 * Pure state machine over periodic samples: `moving` once frames really move (rVFC / decoded counter grew
 * by >= 2 with the film playing and currentTime advancing; the time source: videoWidth > 0 && readyState >= 2
 * && !paused && currentTime advancing), then `frozen` when the counter stands still >= frozenMs while
 * currentTime runs on. Seeks (time jumps), stalls (time stands), pauses and hidden pages reset the window.
 */
export function createFrameMotion(opts: { frozenMs?: number } = {}) {
  const frozenMs = opts.frozenMs ?? FROZEN_PICTURE_MS
  let moving = false
  let base: FrameSample | null = null
  let still: { frames: number; at: number; time: number } | null = null
  let prevTime: number | null = null
  return {
    get moving() { return moving },
    reset() { moving = false; base = null; still = null; prevTime = null },
    sample(s: FrameSample, now: number): 'idle' | 'moving' | 'frozen' {
      const step = prevTime === null ? 0 : s.time - prevTime
      prevTime = s.time
      const playing = !s.paused && s.readyState >= 2
      if (!moving) {
        if (!playing || s.width <= 0) { base = null; return 'idle' }
        if (!base) { base = s; return 'idle' }
        const advanced = s.time - base.time > 0.04
        const framed = s.frames === null || base.frames === null || s.frames - base.frames >= 2
        if (advanced && framed) { moving = true; still = null; return 'moving' }
        return 'idle'
      }
      if (s.frames === null || !playing || s.hidden || step <= 0 || step > 1.5) { still = null; return 'moving' }
      if (!still || s.frames !== still.frames) { still = { frames: s.frames, at: now, time: s.time }; return 'moving' }
      if (now - still.at >= frozenMs && s.time - still.time >= (frozenMs / 1000) * 0.6) { still = null; return 'frozen' }
      return 'moving'
    },
  }
}

/** Binds createFrameMotion to a <video>: `onMoving` once, `onFrozen` per frozen window. Returns the stop. */
export function watchFrameMotion(
  v: HTMLVideoElement,
  handlers: { onMoving?: (source: FrameSource) => void; onFrozen?: (source: FrameSource) => void },
  opts: { frozenMs?: number; tickMs?: number } = {},
): () => void {
  const fv = v as FrameVideo
  const source = frameSourceOf(v)
  const motion = createFrameMotion({ frozenMs: opts.frozenMs })
  let presented = 0
  let handle: number | undefined
  let stopped = false
  let wasMoving = false
  if (source === 'rvfc' && fv.requestVideoFrameCallback) {
    const tick = () => { if (stopped) return; presented += 1; handle = fv.requestVideoFrameCallback!(tick) }
    handle = fv.requestVideoFrameCallback(tick)
  }
  const frames = () => (source === 'rvfc' ? presented : source === 'decoded' ? (fv.webkitDecodedFrameCount ?? 0) : null)
  const hidden = () => (typeof document !== 'undefined' && (document.visibilityState === 'hidden'
    || !!(document as Document & { pictureInPictureElement?: Element | null }).pictureInPictureElement))
    || !!fv.webkitDisplayingFullscreen
  const timer = setInterval(() => {
    if (stopped) return
    const verdict = motion.sample({ frames: frames(), time: v.currentTime || 0, paused: v.paused, readyState: v.readyState,
      width: v.videoWidth || 0, hidden: hidden() }, Date.now())
    if (verdict === 'moving' && !wasMoving) { wasMoving = true; stageLog('film:frames', { moving: true, source }); handlers.onMoving?.(source) }
    if (verdict === 'frozen') { stageLog('film:frames', { frozen: true, source }); handlers.onFrozen?.(source) }
  }, opts.tickMs ?? FRAME_TICK_MS)
  return () => {
    stopped = true
    clearInterval(timer)
    if (handle !== undefined) { try { fv.cancelVideoFrameCallback?.(handle) } catch { /* gone */ } }
  }
}

/** The single failover funnel of one viewing: the releases tried so far, at most `max` switches. */
export function createFailoverFunnel(max = FAILOVER_ATTEMPTS) {
  let tried: string[] = []
  let used = 0
  return {
    get used() { return used },
    get tried() { return [...tried] },
    /** The failed release -> the `failover_from` list for the next ticket, or null: no attempts left. */
    next(failed: string | null | undefined): string[] | null {
      if (used >= max) return null
      used += 1
      if (failed && !tried.includes(failed)) tried = [...tried, failed].slice(-max)
      return [...tried]
    },
    reset() { tried = []; used = 0 },
  }
}

/**
 * 0.6.0 (TZ torrent-player-overhaul-060): isolates mobile HLS seeking from startup failover and ticket-killing
 * session refreshes (`viewer_replaced`). While seeking or within `graceMs` after landing (or while `readyState < 3`),
 * frozen-frame failover is silenced and recovery performs at most one gentle in-place retry at the same position.
 */
export function createSeekGuard(graceMs = SEEK_GRACE_MS, now: () => number = () => Date.now()) {
  let seeking = false
  let postSeekBuffer = false
  let graceUntil = 0
  let retriedAt: number | null = null
  return {
    get seeking() { return seeking },
    get active() { return seeking || postSeekBuffer || now() < graceUntil },
    start(target: number) {
      seeking = true
      postSeekBuffer = true
      graceUntil = now() + graceMs
      if (retriedAt !== null && Math.abs(retriedAt - target) >= 2) retriedAt = null
      stageLog('seek:guard-start', { at: Math.round(target) })
    },
    landed() {
      if (!seeking) return
      seeking = false
      graceUntil = now() + graceMs
    },
    isSeeking(v?: { seeking?: boolean } | null): boolean {
      return seeking || !!v?.seeking || now() < graceUntil
    },
    suppressFrozen(v?: { seeking?: boolean; readyState?: number } | null): boolean {
      if (v?.seeking) { seeking = true; postSeekBuffer = true; graceUntil = Math.max(graceUntil, now() + graceMs); return true }
      if (postSeekBuffer && (v?.readyState ?? 0) >= 3) postSeekBuffer = false
      return seeking || postSeekBuffer || now() < graceUntil
    },
    allowRetry(target: number): boolean {
      if (retriedAt !== null && Math.abs(retriedAt - target) < 2) return false
      retriedAt = target
      graceUntil = now() + graceMs
      return true
    },
    reset() { seeking = false; postSeekBuffer = false; graceUntil = 0; retriedAt = null },
  }
}
