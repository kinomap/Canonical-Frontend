/**
 * Selects the torrent transport for phone browsers. This module is deliberately pure apart from
 * its default capability probes so the DESIGN 2.1 matrix can be tested without a media engine.
 */
export type MobilePlatform = 'ios' | 'android' | 'desktop' | 'tv'
export type MobilePlaybackMode = 'progressive' | 'hls'
export type MobilePlaybackPath = { mode: MobilePlaybackMode; caps: string; needsTranscode: boolean }
export type MobilePlaybackSelection = MobilePlaybackPath & { audioOrdinal: number }
export type MobilePlaybackProbes = {
  mediaSourceAvailable?: boolean
  mediaSourceSupportsType?: (mime: string) => boolean
  canPlayType?: (mime: string) => string
}
export type MobilePlaybackPathInput = {
  platform: MobilePlatform
  fileName?: string | null
  audioCodec?: string | null
  probes?: MobilePlaybackProbes
}

type MediaSourceLike = { isTypeSupported?: (mime: string) => boolean }

/**
 * Audio codecs the node serves over HLS (kinomap/node 2.4.0): copied when the phone decodes them
 * (AAC / MP3, AC-3 / E-AC-3 advertised in `caps`), otherwise transcoded to AAC. Anything else (an
 * unknown codec, rows cached before the codec parser) is no proof of sound. MPEG-1 Layer II (`mp2`,
 * DVB / TS rips) is transcoded to AAC like DTS (TZ «unified mobile player» Блок Г п.2.3).
 */
export const HLS_AUDIO_CODECS: ReadonlySet<string> = new Set(['aac', 'mp3', 'mp2', 'ac3', 'eac3', 'dts', 'truehd', 'pcm', 'opus', 'flac', 'vorbis'])

/** Normalize parser aliases and release labels to the short names used by browserCodecs. */
export function normalizeAudioCodec(codec: string | null | undefined): string | null {
  const value = String(codec ?? '').trim().toLowerCase()
  if (!value) return null
  const compact = value.replace(/[ _]/g, '').replace(/\./g, '')
  if (/^(?:eac3|ec3|ddp|dolbydigitalplus|aeac3)$/.test(compact) || /(?:e-?ac-?3|dolby digital plus|ddp)/.test(value)) return 'eac3'
  if (/^(?:ac3|aac3|dd|dolbydigital)$/.test(compact) || /(?:^|[^a-z])ac-?3(?:$|[^a-z])|dolby digital/.test(value)) return 'ac3'
  if (/^(?:dts|adts|dtshd|dtsma)$/.test(compact) || /\bdts(?:[- ]|$)/.test(value)) return 'dts'
  if (/^(?:truehd|atruehd|mlp)$/.test(compact) || /truehd|dolby truehd/.test(value)) return 'truehd'
  if (/^(?:pcm|apcm|lpcm|alpcm)$/.test(compact) || /\bpcm\b/.test(value)) return 'pcm'
  if (/^(?:aac|aaac|mp4a)$/.test(compact) || /\baac\b|mp4a/.test(value)) return 'aac'
  // MPEG-1 Layer II is its own codec: WebKit plays MP3 in MP4, never MP2 (it went progressive and silent).
  if (/^(?:mp2|amp2|mp2a)$/.test(compact) || /mpeg audio layer (?:ii|2)(?!i)|\blayer ?ii\b(?!i)/.test(value)) return 'mp2'
  if (/^(?:mp3|amp3|mpga|mpeg1audio|mpeg2audio)$/.test(compact) || /\bmp3\b|mpeg audio layer iii/.test(value)) return 'mp3'
  if (/\bopus\b/.test(value) || compact === 'aopus') return 'opus'
  if (/\bvorbis\b/.test(value) || compact === 'avorbis') return 'vorbis'
  if (/\bflac\b/.test(value) || compact === 'aflac') return 'flac'
  return compact || null
}

/** iPadOS desktop user agents are iOS when the browser exposes a touch screen. */
export function detectMobilePlatform(): MobilePlatform {
  const nav = (globalThis as { navigator?: { userAgent?: string; maxTouchPoints?: number } }).navigator
  const ua = String(nav?.userAgent ?? '')
  if (/Android/i.test(ua)) return 'android'
  if (/iP(?:hone|ad|od)/i.test(ua) || (/Macintosh/i.test(ua) && (nav?.maxTouchPoints ?? 0) > 1)) return 'ios'
  return 'desktop'
}

function defaultProbes(): Required<MobilePlaybackProbes> {
  const globals = globalThis as {
    MediaSource?: MediaSourceLike
    ManagedMediaSource?: MediaSourceLike
  }
  const mediaSource = globals.MediaSource ?? globals.ManagedMediaSource
  const video = typeof document === 'undefined' ? null : document.createElement('video')
  return {
    mediaSourceAvailable: !!mediaSource,
    mediaSourceSupportsType: (mime) => {
      try { return !!mediaSource?.isTypeSupported?.(mime) } catch { return false }
    },
    canPlayType: (mime) => {
      try { return video?.canPlayType(mime) ?? '' } catch { return '' }
    },
  }
}

/**
 * The container of the file: the node builds its HLS index only from Matroska Cues and MP4 moov,
 * so 'unknown' (AVI, TS, no extension…) never takes the HLS path (it would end in 422 hls_no_index).
 */
function containerOf(fileName: string | null | undefined): 'mp4' | 'matroska' | 'unknown' {
  const match = /\.([a-z0-9]{2,5})\s*$/i.exec(String(fileName ?? '').slice(-400))
  const extension = match?.[1]?.toLowerCase()
  if (extension === 'mp4' || extension === 'm4v' || extension === 'mov') return 'mp4'
  if (extension === 'mkv' || extension === 'webm') return 'matroska'
  return 'unknown'
}

/**
 * DESIGN 2.1. Desktop and TV return the defensive progressive answer. Callers still gate the new
 * path with isMobileBrowser() && !isSmartTvClient() before constructing this decision.
 */
export function chooseMobilePlaybackPath(input: MobilePlaybackPathInput): MobilePlaybackPath {
  const { platform } = input
  if (platform !== 'ios' && platform !== 'android') return { mode: 'progressive', caps: '', needsTranscode: false }

  const probes = { ...defaultProbes(), ...input.probes }
  const codec = normalizeAudioCodec(input.audioCodec)
  const container = containerOf(input.fileName)
  const caps: string[] = []
  const canPlay = (mime: string) => {
    try { return (probes.canPlayType(mime) ?? '') !== '' } catch { return false }
  }
  const mseSupports = (mime: string) => {
    if (!probes.mediaSourceAvailable) return false
    try { return !!probes.mediaSourceSupportsType(mime) } catch { return false }
  }

  if (platform === 'android') {
    if (mseSupports('audio/mp4; codecs="ac-3"')) caps.push('ac3')
    if (mseSupports('audio/mp4; codecs="ec-3"')) caps.push('eac3')
    const hlsAudio = new Set(['ac3', 'eac3', 'dts', 'truehd', 'pcm'])
    const hlsAvailable = probes.mediaSourceAvailable
    // TZ «mobile Safari» Block 3 п.2: a Matroska file whose tracks are unknown (`audio_tracks` null / [] in the DB)
    // goes over HLS too — the node reads the real track from the file header and copies AAC or transcodes
    // AC-3 / DTS…, so a first track Chrome cannot decode never plays silently. Unknown MP4 stays progressive.
    const audioWantsHls = codec === null ? container === 'matroska' : hlsAudio.has(codec)
    const mode = hlsAvailable && container !== 'unknown' && audioWantsHls ? 'hls' : 'progressive'
    return {
      mode,
      caps: caps.join(','),
      needsTranscode: mode === 'hls' && codec !== 'aac' && codec !== 'mp3' && !caps.includes(codec ?? ''),
    }
  }

  if (canPlay('audio/mp4; codecs="ac-3"')) caps.push('ac3')
  if (canPlay('audio/mp4; codecs="ec-3"')) caps.push('eac3')
  const nativeHls = canPlay('application/vnd.apple.mpegurl')
  // WebKit never opens Matroska (HLS remuxes it), and MP4 goes over HLS only for a codec iOS cannot decode.
  const hlsAudio = new Set(['dts', 'truehd', 'pcm', 'opus', 'flac', 'vorbis', 'mp2'])
  const mode: MobilePlaybackMode = nativeHls && (container === 'matroska' || (container === 'mp4' && hlsAudio.has(codec ?? '')))
    ? 'hls'
    : 'progressive'
  return {
    mode,
    caps: caps.join(','),
    needsTranscode: mode === 'hls' && codec !== 'aac' && codec !== 'mp3' && !caps.includes(codec ?? ''),
  }
}

/** The phone plays this audio codec over the node's HLS path with sound (copy or AAC transcode). */
export function hlsServesAudio(codec: string | null | undefined): boolean {
  return HLS_AUDIO_CODECS.has(normalizeAudioCodec(codec) ?? '')
}
