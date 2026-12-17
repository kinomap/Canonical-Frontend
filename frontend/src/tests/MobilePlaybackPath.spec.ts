import { describe, expect, it } from 'vitest'
import { chooseMobilePlaybackPath, normalizeAudioCodec, type MobilePlaybackProbes } from '@/lib/mobilePlaybackPath'

const androidProbes = (supported: string[] = ['ac-3', 'ec-3']): MobilePlaybackProbes => ({
  mediaSourceAvailable: true,
  mediaSourceSupportsType: (mime) => supported.some((codec) => mime.includes(`"${codec}"`)),
})
const iosProbes = (supported: string[] = ['ac-3', 'ec-3'], hls = true): MobilePlaybackProbes => ({
  mediaSourceAvailable: false,
  canPlayType: (mime) => {
    if (mime === 'application/vnd.apple.mpegurl') return hls ? 'maybe' : ''
    return supported.some((codec) => mime.includes(`"${codec}"`)) ? 'probably' : ''
  },
})

describe('DESIGN 2.1 mobile playback path', () => {
  it.each(['aac', 'mp3', 'opus', 'flac', 'vorbis'])('Android %s keeps progressive playback', (audioCodec) => {
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'movie.mkv', audioCodec, probes: androidProbes() }))
      .toEqual({ mode: 'progressive', caps: 'ac3,eac3', needsTranscode: false })
  })

  it.each([
    ['ac3', 'AC-3', false],
    ['eac3', 'E-AC-3', false],
    ['dts', 'DTS', true],
    ['truehd', 'A_TRUEHD', true],
    ['pcm', 'PCM', true],
  ] as const)('Android %s selects HLS with MSE Dolby caps', (_name, audioCodec, needsTranscode) => {
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'movie.mp4', audioCodec, probes: androidProbes() }))
      .toEqual({ mode: 'hls', caps: 'ac3,eac3', needsTranscode })
  })

  it('Android transcodes AC-3 when MSE does not advertise the codec', () => {
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'movie.mkv', audioCodec: 'ac3', probes: androidProbes([]) }))
      .toEqual({ mode: 'hls', caps: '', needsTranscode: true })
  })

  it('Android without MediaSource or ManagedMediaSource keeps progressive playback', () => {
    expect(chooseMobilePlaybackPath({ platform: 'android', fileName: 'movie.mkv', audioCodec: 'dts', probes: { mediaSourceAvailable: false } }))
      .toEqual({ mode: 'progressive', caps: '', needsTranscode: false })
  })

  it.each(['aac', 'ac3', 'eac3', 'mp3'])('iOS MP4 + %s keeps progressive playback', (audioCodec) => {
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'movie.MOV', audioCodec, probes: iosProbes() }))
      .toEqual({ mode: 'progressive', caps: 'ac3,eac3', needsTranscode: false })
  })

  it.each([
    ['mkv', 'aac', false],
    ['mkv', 'ac3', false],
    ['mkv', 'eac3', false],
    ['webm', 'mp3', false],
    ['unknown', 'aac', false],
  ] as const)('iOS %s + %s uses HLS and advertises native Dolby caps', (container, audioCodec, needsTranscode) => {
    const fileName = container === 'unknown' ? 'movie.bin' : `movie.${container}`
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName, audioCodec, probes: iosProbes() }))
      .toEqual({ mode: 'hls', caps: 'ac3,eac3', needsTranscode })
  })

  it.each(['dts', 'truehd', 'pcm', 'opus', 'flac', 'vorbis'])('iOS MP4 + %s uses HLS with AAC transcode', (audioCodec) => {
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'movie.mp4', audioCodec, probes: iosProbes() }))
      .toEqual({ mode: 'hls', caps: 'ac3,eac3', needsTranscode: true })
  })

  it('iOS DTS in MKV uses HLS and transcodes', () => {
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'movie.mkv', audioCodec: 'DTS-HD MA', probes: iosProbes() }))
      .toEqual({ mode: 'hls', caps: 'ac3,eac3', needsTranscode: true })
  })

  it('iOS without native HLS falls back to progressive even when the container requires HLS', () => {
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'movie.mkv', audioCodec: 'ac3', probes: iosProbes([], false) }))
      .toEqual({ mode: 'progressive', caps: '', needsTranscode: false })
  })

  it('unknown audio stays progressive unless an iOS container forces HLS', () => {
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'movie.mp4', audioCodec: 'mystery-codec', probes: iosProbes() }))
      .toEqual({ mode: 'progressive', caps: 'ac3,eac3', needsTranscode: false })
    expect(chooseMobilePlaybackPath({ platform: 'ios', fileName: 'movie.mkv', audioCodec: 'mystery-codec', probes: iosProbes() }))
      .toEqual({ mode: 'hls', caps: 'ac3,eac3', needsTranscode: true })
  })

  it.each(['desktop', 'tv'] as const)('%s is defensively progressive', (platform) => {
    expect(chooseMobilePlaybackPath({ platform, fileName: 'movie.mkv', audioCodec: 'dts' }))
      .toEqual({ mode: 'progressive', caps: '', needsTranscode: false })
  })
})

describe('audio codec normalization', () => {
  it.each([
    ['A_AAC', 'aac'], ['MP4A', 'aac'], ['MP3', 'mp3'], ['A_AC3', 'ac3'], ['E-AC-3', 'eac3'],
    ['A_DTS', 'dts'], ['DTS-HD MA', 'dts'], ['A_TRUEHD', 'truehd'], ['A_PCM', 'pcm'], ['LPCM', 'pcm'], ['A_OPUS', 'opus'], ['A_VORBIS', 'vorbis'],
  ])('%s normalizes to %s', (value, expected) => expect(normalizeAudioCodec(value)).toBe(expected))
})
