/**
 * Detail-page watch state: live preparation progress, quality / voice / episode
 * choice and the KINOSOTA Player hand-off. Server data is authoritative; the
 * page only remembers what the user picked.
 */
import { isProRequired } from '@/lib/accessErrors'
import { computed, onBeforeUnmount, reactive, ref, watch, type Ref } from 'vue'
import { cleanTrackTitle } from '@/lib/audioTrackLabel'
import { ApiError } from '@/api/client'
import {
  torrentPlaybackApi,
  type DesktopLaunch,
  type StreamChoice,
  type TorrentEpisode,
  type TorrentItem,
  type TorrentLanguage,
  type TorrentRebuildOutcome,
  type TorrentSource,
  type TorrentSourcesView,
} from '@/api/torrents'
import { ACTIVE_STAGES, PREP_POLL_MS, PREP_PROGRESS, stageLabel, stageOf, type PrepStage, type PrepStatus } from '@/api/preparation'
import { useLibrary } from '@/stores/library'
import { LAUNCH_PHASE_TEXT, driveLaunch, openDeepLink, reusableLaunch } from '@/lib/desktopLaunch'
import { hideCinemaPrestart, isCinemaPrestartCompact, showCinemaPrestart } from '@/composables/useCinemaPrestart'
import { audioCodecLabel, audioCodecPlayable, codecList, containerRisk, isMobileBrowser, markCodecSilent, matroskaPlayable, unsupportedCodecs } from '@/lib/browserCodecs'
import { chooseMobilePlaybackPath, detectMobilePlatform, hlsServesAudio, type MobilePlaybackSelection } from '@/lib/mobilePlaybackPath'
import { isSmartTvClient } from '@/lib/tvClient'
import { libraryClientHint } from '@/lib/libraryClient'

/** Live refresh while something moves (the reference re-reads every 2–3 s). */
export const POLL_MS = PREP_POLL_MS
/** The server scheduled a retry (nothing found yet / tracker error): look again now and then. */
export const RETRY_POLL_MS = 30000
/** 0.4.5: «Готово», later seasons / alternatives load quietly — a slow refresh, never a spinner. */
export const BACKGROUND_POLL_MS = 60000
/** The access check never hangs the button: after this the viewer gets a clickable «Повторить». */
export const ACCESS_TIMEOUT_MS = 5000
/** Preparation that shows no progress this long offers a forced restart instead of a dead button. */
export const WAIT_STALL_MS = 60000
/** Language pill: flag + code; «UND» stands for sources whose audio language is not named. */
export type LanguagePill = TorrentLanguage | 'und'
export const LANGUAGE_ORDER: readonly LanguagePill[] = ['ru', 'uk', 'en', 'und']
export const LANGUAGE_LABELS: Record<LanguagePill, string> = { ru: 'RU', uk: 'UA', en: 'EN', und: 'UND' }
export const LANGUAGE_FLAGS: Record<LanguagePill, boolean> = { ru: true, uk: true, en: true, und: false }
export const LANGUAGE_NAMES: Record<LanguagePill, string> = {
  ru: 'Русская озвучка', uk: 'Украинская озвучка', en: 'Английская дорожка', und: 'Язык дорожки не указан',
}

export type ProgressView = { status: PrepStatus; stage: PrepStage; progress: number; startMs: number | null; label?: string; quality?: string | null }
export type QualityOption = {
  value: string; label: string; available: boolean; active: boolean
  /** 0.5.7.12 phones: a click plays at once (a prepared release) or starts a preparation first (a candidate). */
  ready?: boolean
}
export type SeasonOption = { value: number; label: string; episodes: number; available: boolean }
export type EpisodeOption = { value: number; available: boolean; sizeMb: number | null; sourceId: string | null }
/**
 * One audio track of the chosen release (the quality pill picks the release; its file is the only
 * source of tracks): «best» when it is the file's first track, «sourceId» the chosen release,
 * «browserCompatible» (the 🌐 badge) only when picking it and pressing play sounds exactly this voice
 * in this browser: it is the first track of the chosen release (the browser plays only that one) and
 * that release sounds here (the file opens, its video codec and the track's codec decode), or it is
 * the first track of a ready release of the same quality that sounds here — the pick switches to it.
 * «active» (the ✓) never lies about the browser: when the release sounds in the browser it is the
 * first track — the one really heard there; when the file is known but the browser drops its sound
 * no track is checked; only a release whose tracks are unknown checks the chosen voice.
 * «desktopOnly»: the chosen voice has no 🌐 — it is heard only in KINOSOTA Player (a later track
 * with no release of this quality leading with it, or a release the browser plays without sound).
 */
export type VoiceOption = {
  value: string
  language: TorrentLanguage | 'und'
  languageLabel: string
  active: boolean
  best: boolean
  sourceId: string | null
  browserCompatible: boolean
  desktopOnly: boolean
}
export type SourceTrack = { value: string; language: TorrentLanguage | 'und'; languageLabel: string; best: boolean }
/**
 * What «Смотреть в браузере» plays: the chosen release, whose first audio track is the only one a
 * browser plays (a voice picked in «Аудио» switches to a ready release of the same quality where it
 * leads, when there is one). «voiceMatches» false: the chosen voice is a later track — the browser
 * plays «playing» (the first track) and says so; the chosen voice is in KINOSOTA Player.
 * «audioRisk»: '' sound proven, codec label (DTS…) when the browser drops the track, null unknown.
 */
export type BrowserPlan = {
  source: TorrentSource | null
  wanted: string | null
  playing: string | null
  voiceMatches: boolean
  audioRisk: string | null
  compatible: boolean
  note: string
  /**
   * Mobile only: the 1-based audio track the stream asks the node for with `?a=N` (the node moves it
   * first in MKV / enables it in MP4), so a later voice whose codec the phone decodes really sounds.
   * null: the stream URL is left as is (PC and Smart TV always get null here).
   */
  audioOrdinal: number | null
}
/** The R2 transport choice plus the selected file track's 1-based ordinal (also for transcodes). */
export type TorrentMobilePlayback = MobilePlaybackSelection
export type WatchAction =
  | 'checking' | 'subscribe' | 'loading' | 'retry' | 'library' | 'discover'
  | 'prepare' | 'wait' | 'stalled' | 'missing' | 'launch'
/** The access check of the page: a failure or a hang becomes a clickable retry, never a dead button. */
export type WatchAccessOptions = { accessError?: Ref<boolean>; retryAccess?: () => void }
/**
 * `episodeBytes` (phones): the size of the chosen episode's file in a release (the episode grid knows it),
 * null when unknown — phoneWeight then divides a season pack by its episode count.
 */
type Prefs = { quality?: string | null; language?: LanguagePill | null; episode?: TorrentEpisode | null; episodeBytes?: ((s: TorrentSource) => number | null) | null }

/** Titles already re-searched in this tab (the server also enforces a cooldown). */
const autoDiscovered = new Set<string>()

export const hasEpisode = (source: TorrentSource, e: TorrentEpisode) =>
  source.episodes.some((x) => x.season === e.season && x.episode === e.episode)
export const speaks = (source: TorrentSource, lang: LanguagePill) =>
  lang === 'und' ? !source.languages.length : source.languages.includes(lang)

function rank(s: TorrentSource, p: Prefs): number[] {
  return [
    s.state === 'failed' ? 1 : 0,
    p.quality && s.quality !== p.quality ? 1 : 0,
    p.language && !speaks(s, p.language) ? 1 : 0,
    p.episode && !hasEpisode(s, p.episode) ? 1 : 0,
    s.state === 'ready' ? 0 : 1,
    // Server viewer rank: 1080p > 2160p > 720p, ru/en/uk voices, more voices, seeders.
    s.rank ?? Number.MAX_SAFE_INTEGER,
    -s.seeders,
    -s.size_bytes,
  ]
}

function compareRank(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

type AudioTrack = NonNullable<TorrentSource['audio_tracks']>[number]
export { cleanTrackTitle }

/** Name of a container track as the audio list shows it (and KINOSOTA Player is asked for). */
export const audioTrackName = (t: AudioTrack) => cleanTrackTitle(t.title, t.language, t.index)
/**
 * The track the browser really sounds: the Chromium Matroska demuxer skips the tracks whose codec
 * it cannot decode (AC-3, DTS…) and plays the FIRST track of a codec it decodes, whatever its
 * position in the file. null: no such track (the browser plays the film without sound), or a track
 * of unknown codec comes first (rows cached before the codec parser: no proof), or no file tracks.
 */
export function browserTrack(source: Pick<TorrentSource, 'audio_tracks'>): AudioTrack | null {
  for (const t of source.audio_tracks ?? []) {
    const ok = audioCodecPlayable(t.codec)
    if (ok === true) return t
    if (ok === null) return null
  }
  return null
}
/** Release title plus the file name: «…WEB-DL [H.264/1080p]» rarely names the sound, «….DDP5.1.H.264.mkv» does. */
export function releaseName(source: Pick<TorrentSource, 'title' | 'file_name'> | null | undefined): string {
  return [source?.title, source?.file_name].filter(Boolean).join(' ')
}
/**
 * Releases this tab already heard play silently (soundWatcher): the browser badge never lights on
 * them again, whatever the stored codec says.
 */
const silentSources = reactive(new Set<string>())
export function markBrowserSilent(sourceId: string | null | undefined, codec?: string | null): void {
  if (sourceId) silentSources.add(sourceId)
  markCodecSilent(codec)
}
export const browserSilent = (sourceId: string | null | undefined) => !!sourceId && silentSources.has(sourceId)
/** Tests: forget the releases this tab heard play silently. */
export function resetBrowserSilence(): void {
  silentSources.clear()
}
/**
 * The browser plays the release with picture and sound — proven, never assumed:
 * - the file is in a format this browser opens (no MKV in Safari / iOS, no AVI / TS anywhere);
 * - neither the title nor the file name names a video codec this browser lacks (HEVC, AV1…);
 * - some audio track of the file has a codec this very browser decodes (browserTrack: AAC / MP3 /
 *   Opus / Vorbis / FLAC everywhere; AC-3, E-AC-3, DTS, TrueHD… only where the browser itself says
 *   so). It outranks the names (a title listing AC-3 for another track). An unknown codec (rows
 *   cached before the codec parser) is no proof;
 * - the release did not already play silently in this tab.
 */
export function releaseBrowserCompatible(
  source: Pick<TorrentSource, 'title' | 'audio_tracks'> & Partial<Pick<TorrentSource, 'source_id' | 'file_name'>>,
): boolean {
  if (browserSilent(source.source_id)) return false
  const name = releaseName(source)
  if (unsupportedCodecs(name).some((r) => r.kind === 'video')) return false
  if (!containerRisk(name) && browserTrack(source)) return true
  // Release 2 (phones outside /tv): the node's HLS remuxes MKV for iOS and gives AC-3 / DTS… a voice.
  return hlsSounds(source)
}
/**
 * Release 2 (DESIGN §2.1), phones outside /tv only: this file track takes the node's HLS path on
 * this phone (the transport decision for its codec and the file's container is HLS) and the node
 * serves its codec with sound — remuxed, or transcoded to AAC. Always false on PC and on /tv, where
 * every rule above stays exactly as it was.
 */
export function hlsTrack(source: Partial<Pick<TorrentSource, 'file_name'>>, track: Pick<AudioTrack, 'codec'>): boolean {
  if (!isMobileBrowser() || isSmartTvClient() || !hlsServesAudio(track.codec)) return false
  return chooseMobilePlaybackPath({ platform: detectMobilePlatform(), fileName: source.file_name, audioCodec: track.codec }).mode === 'hls'
}
/** Phone + HLS: a file track of the release sounds over HLS, and this tab did not hear it play silently. */
function hlsSounds(source: Pick<TorrentSource, 'audio_tracks'> & Partial<Pick<TorrentSource, 'source_id' | 'file_name'>>): boolean {
  if (browserSilent(source.source_id)) return false
  const tracks = source.audio_tracks ?? []
  // TZ «mobile Safari» Block 3 п.2: no tracks in the DB (`audio_tracks` null / [], e.g. Breaking Bad) — a phone
  // whose transport for this file is HLS gets its sound from the node, which reads the tracks from the file
  // header itself (copy or AAC transcode).
  if (!tracks.length) return unknownTracksHls(source)
  return tracks.some((t) => hlsTrack(source, t))
}
/** Phones outside /tv: a file without known tracks takes the node's HLS path here (Matroska). */
function unknownTracksHls(source: Partial<Pick<TorrentSource, 'file_name'>>): boolean {
  if (!isMobileBrowser() || isSmartTvClient()) return false
  return chooseMobilePlaybackPath({ platform: detectMobilePlatform(), fileName: source.file_name, audioCodec: null }).mode === 'hls'
}
/** Phone + HLS: the file track with this voice key goes over HLS here (hlsTrack). */
export function hlsVoice(s: Pick<TorrentSource, 'audio_tracks'> & Partial<Pick<TorrentSource, 'source_id' | 'file_name'>>, key: string): boolean {
  if (browserSilent(s.source_id)) return false
  const track = (s.audio_tracks ?? []).find((t) => trackKey({ value: audioTrackName(t), language: t.language }) === key)
  return !!track && hlsTrack(s, track)
}
/** Phone + HLS: the voice key of the first file track the node serves over HLS (null: none, PC, /tv). */
function hlsLeadKey(s: Pick<TorrentSource, 'audio_tracks'> & Partial<Pick<TorrentSource, 'source_id' | 'file_name'>>): string | null {
  if (browserSilent(s.source_id)) return null
  const t = (s.audio_tracks ?? []).find((track) => hlsTrack(s, track))
  return t ? trackKey({ value: audioTrackName(t), language: t.language }) : null
}
/**
 * Sound of the release in the browser: '' a track sounds (browserTrack); the codec labels
 * («Dolby Digital (AC-3) и DTS») when no track of the file has a codec this browser decodes — known
 * before play, the film would play silently — or when this tab already heard the release play
 * silently (the codecs it cannot trust); null unknown (no file tracks, or an unknown codec).
 */
export function browserAudioRisk(source: Pick<TorrentSource, 'audio_tracks'> & Partial<Pick<TorrentSource, 'source_id' | 'file_name'>>): string | null {
  const tracks = source.audio_tracks ?? []
  if (!tracks.length) return null
  const heardSilent = browserSilent(source.source_id)
  if (!heardSilent && browserTrack(source)) return ''
  // Release 2: the node's HLS gives this phone a voice it sounds (AAC transcode / Dolby copy).
  if (!heardSilent && hlsSounds(source)) return ''
  if (!heardSilent && tracks.some((t) => audioCodecPlayable(t.codec) === null)) return null
  const dropped = tracks.filter((t) => audioCodecPlayable(t.codec) !== true)
  const labels = [...new Set((dropped.length ? dropped : tracks).map((t) => audioCodecLabel(t.codec)).filter(Boolean))]
  if (!labels.length) return null
  return codecList(labels.map((label) => ({ label, kind: 'audio' as const })))
}
/** One voice across releases: its language plus the case-insensitive name. */
const trackKey = (t: Pick<SourceTrack, 'value' | 'language'>) => `${t.language}:${t.value.toLowerCase()}`
/**
 * `?a=N` for a voice: the 1-based ordinal of the file track with this key when the browser decodes
 * its codec — or, Release 2 on a phone, when the node serves that track over HLS (hlsTrack) — null
 * otherwise (single-track file, unknown or undecodable codec, a release this tab heard play
 * silently). Used on mobile only, see BrowserPlan.audioOrdinal.
 */
export function audioOrdinal(s: Pick<TorrentSource, 'audio_tracks' | 'source_id'> & Partial<Pick<TorrentSource, 'file_name'>>, key: string): number | null {
  const tracks = s.audio_tracks ?? []
  if (tracks.length < 2 || browserSilent(s.source_id)) return null
  const index = tracks.findIndex((t) => trackKey({ value: audioTrackName(t), language: t.language }) === key)
  const track = index >= 0 ? tracks[index] : null
  return track && (audioCodecPlayable(track.codec) === true || hlsTrack(s, track)) ? index + 1 : null
}

/** Track list of one release: container tracks when available, otherwise studios and language tracks. */
export function sourceTracks(s: TorrentSource): SourceTrack[] {
  const tracks: SourceTrack[] = []
  const seen = new Set<string>()

  const add = (val: string, lang: TorrentLanguage | 'und', best = false) => {
    const key = `${lang}:${val.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    const languageLabel = LANGUAGE_LABELS[lang] ?? (lang === 'und' ? 'UND' : String(lang).toUpperCase())
    tracks.push({ value: val, language: lang, languageLabel, best })
  }

  // 1. Container tracks directly parsed from MKV stream header
  if (s.audio_tracks && s.audio_tracks.length > 0) {
    s.audio_tracks.forEach((t, idx) => add(audioTrackName(t), t.language, idx === 0))
    return tracks
  }

  // 2. Voice studios parsed from release title
  const voices = s.voices ?? []
  if (!voices.length) return []

  const langs = s.languages ?? []
  voices.forEach((v, idx) => add(v, 'ru', idx === 0))

  if (langs.includes('uk')) {
    add(LANGUAGE_NAMES.uk, 'uk', false)
  }
  if (langs.includes('en')) {
    add(LANGUAGE_NAMES.en, 'en', false)
  }
  for (const l of langs) {
    if (l !== 'ru' && l !== 'uk' && l !== 'en') {
      add(LANGUAGE_NAMES[l] ?? String(l).toUpperCase(), l, false)
    }
  }

  return tracks
}

/** 0.6.3 paired sources: the phone hint of «Смотреть» (0.6.3.1: shared with the bookmark and the guest save). */
export { libraryClientHint }

/** The voice key of the track the browser sounds in this release (browserTrack; null: none / unknown). */
export function leadVoiceKey(s: TorrentSource): string | null {
  const t = browserTrack(s)
  return t ? trackKey({ value: audioTrackName(t), language: t.language }) : null
}
/**
 * The voice preselected for a language: the track the browser sounds when the release plays here
 * and it speaks that language (WinMedia AAC after an AC-3 dub), the first track of it otherwise.
 */
function preferredTrack(s: TorrentSource, lang: TorrentLanguage | 'und'): SourceTrack | undefined {
  const tracks = sourceTracks(s)
  const key = releaseBrowserCompatible(s) ? leadVoiceKey(s) : null
  const sounding = key ? tracks.find((t) => trackKey(t) === key) : undefined
  return sounding && sounding.language === lang ? sounding : tracks.find((t) => t.language === lang)
}

/**
 * iPhone / iPad, Release 1 (DESIGN §1.5): WebKit cannot open MKV. An automatically picked MKV release
 * yields to a ready release of the same quality (and episode) that this browser plays with picture and
 * sound (MP4 + a decodable track); without one the pick stays and the player says so honestly.
 * Browsers that open MKV (desktop, Android) and an explicit pick of the viewer are never changed.
 * Release 2: where the node's HLS plays the MKV pick on this phone (picture and sound), it stays.
 */
export function phonePlayablePick(
  auto: TorrentSource | null, list: TorrentSource[], prefs: Prefs = {}, mobile = isMobileBrowser(),
): TorrentSource | null {
  if (!auto || !mobile) return auto
  const pick = phoneDecodablePick(auto, list, prefs)
  return lighterPhoneRelease(pick, list, prefs) ?? pick
}
/**
 * 0.6.1 SEL-1a: a phone start the viewer did not choose goes to the server as `selection: 'auto'` and the SERVER
 * picks the compatible release with the fastest first frame (one ranker: torrent_mobile_select). The page keeps only
 * what the device alone knows: a video this phone decodes (phoneDecodablePick) and a release it can never open (a
 * dead end: .ts / .avi …). The weight / speed re-sort of phonePlayablePick is no longer repeated here — except where
 * the node's HLS does not serve the release on this phone: no `mobile_hls`, no server pick, the old rule stays.
 */
export function phoneAutoAnchor(
  auto: TorrentSource | null, list: TorrentSource[], prefs: Prefs = {}, mobile = isMobileBrowser(),
): TorrentSource | null {
  if (!auto || !mobile) return auto
  const pick = phoneDecodablePick(auto, list, prefs)
  if (phoneNoIndex(pick) || !hlsSounds(pick)) return lighterPhoneRelease(pick, list, prefs) ?? pick
  return pick
}
const videoRisk = (s: TorrentSource) => unsupportedCodecs(releaseName(s)).some((r) => r.kind === 'video')
function phoneDecodablePick(auto: TorrentSource, list: TorrentSource[], prefs: Prefs): TorrentSource {
  // TZ «mobile player redesign» Block Б: a video codec this phone cannot decode (e.g. HEVC without a decoder)
  // is swapped for a ready release of the SAME quality whose picture plays; the container rule stays as it was.
  if (!videoRisk(auto) && (matroskaPlayable() || !containerRisk(releaseName(auto)))) return auto
  if (!videoRisk(auto) && releaseBrowserCompatible(auto)) return auto
  const alternatives = list.filter((s) => s.source_id !== auto.source_id && s.state === 'ready' && s.quality === auto.quality
    && (!prefs.episode || hasEpisode(s, prefs.episode)) && releaseBrowserCompatible(s) && !videoRisk(s))
  return bestSource(alternatives, { language: prefs.language }) ?? auto
}

/**
 * TZ «mobile Safari playback» Block 3 п.1 (phones outside /tv only). A phone streams over a mobile network
 * from a small torrent node: a 48–55 GB BDRemux (20–30 MB per 10 s HLS segment) or an MPEG-TS / AVI file
 * the node cannot index for HLS (422 hls_no_index, Safari does not open it progressively) must not be the
 * default when a ready, indexable, normal-sized release exists.
 */
const GIB = 1024 ** 3
/** Above this a release is heavy for a phone (a normal 1080p WEB-DL / BDRip is 4–18 GB). */
export const PHONE_HEAVY_BYTES = 20 * GIB
/** Above this a release is a giant remux: a lighter release of another quality (1080p, then 720p) wins. */
export const PHONE_GIANT_BYTES = 25 * GIB
/** File formats without an HLS index on the node and without progressive playback in a phone browser. */
const PHONE_NO_INDEX = /\.(?:ts|m2ts|mts|avi|mpg|mpeg|vob|wmv|flv)\s*$/i
const REMUX = /(?:^|[^a-z])(?:bd|uhd|hd)?-?remux(?:$|[^a-z])/i
function phoneNoIndex(s: TorrentSource): boolean {
  const file = String(s.file_name || '').trim()
  return PHONE_NO_INDEX.test(file || releaseName(s))
}
/**
 * TZ «unified mobile player» Блок В п.2: what a phone really streams of a release — for a series pack ONE
 * episode (the chosen episode's file when its size is known, else the pack size / its episode count), never
 * the 55–891 GB of the whole pack; a film is its own size.
 */
export function phoneStreamBytes(s: TorrentSource, episodeBytes?: number | null): number {
  if (episodeBytes && episodeBytes > 0) return episodeBytes
  const episodes = Array.isArray(s.episodes) ? s.episodes.length : 0
  return episodes > 1 ? s.size_bytes / Math.max(1, episodes) : s.size_bytes
}
/** 0 normal, 1 heavy (a remux, or > 20 GB per film / episode), 2 giant (> 25 GB). */
export function phoneWeight(s: TorrentSource, p: Prefs = {}): number {
  const bytes = phoneStreamBytes(s, p.episodeBytes?.(s) ?? null)
  if (bytes > PHONE_GIANT_BYTES) return 2
  if (bytes > PHONE_HEAVY_BYTES || REMUX.test(s.source_type || '') || REMUX.test(s.title || '')) return 1
  return 0
}
/**
 * 0.5.7.12 (TZ «mobile torrent unified» Блок В): an MP4 / M4V whose sound is AAC plays on a phone without the node's
 * ffmpeg (no HLS session slot, no AAC transcode slot) — among equal releases it is the lightest start.
 */
export function phoneLightRelease(s: Pick<TorrentSource, 'audio_tracks'> & Partial<Pick<TorrentSource, 'file_name'>>): boolean {
  if (!/\.(?:mp4|m4v)\s*$/i.test(String(s.file_name || ''))) return false
  const tracks = s.audio_tracks ?? []
  return tracks.length > 0 && String(tracks[0]?.codec || '').toLowerCase() === 'aac'
}
/** 0.5.7.12 phones: a release the phone can never show (AVI / TS / WMV… file, VC-1 / MPEG-2 / XviD named). */
export function phoneDeadEnd(s: TorrentSource): boolean {
  return phoneNoIndex(s) || videoRisk(s)
}
/** What a phone pays for a release, compared element by element (lower wins). */
export function phoneCost(s: TorrentSource, p: Prefs = {}): number[] {
  return [phoneNoIndex(s) ? 1 : 0, videoRisk(s) ? 1 : 0, phoneWeight(s, p), phoneLightRelease(s) ? 0 : 1]
}
/** The phone opens this release with picture (the same rule as phoneDecodablePick). */
function phoneOpens(s: TorrentSource): boolean {
  if (videoRisk(s) || phoneNoIndex(s)) return false
  return matroskaPlayable() || !containerRisk(releaseName(s)) || releaseBrowserCompatible(s)
}
/** The phone rank: readiness and the page's wishes first, then the phone cost, then the server rank. */
function phoneRank(s: TorrentSource, p: Prefs): number[] {
  const base = rank(s, p)
  return [...base.slice(0, 5), ...phoneCost(s, p), ...base.slice(5)]
}
/** bestSource for a phone: among equally ready releases the lighter, indexable one wins. */
export function phoneBestSource(list: TorrentSource[], prefs: Prefs = {}): TorrentSource | null {
  let best: TorrentSource | null = null
  let bestRank: number[] = []
  for (const source of list) {
    const r = phoneRank(source, prefs)
    if (!best || compareRank(r, bestRank) < 0) { best = source; bestRank = r }
  }
  return best
}
const PHONE_QUALITY_ORDER = ['1080p', '720p']
function lighterPhoneRelease(pick: TorrentSource, list: TorrentSource[], prefs: Prefs): TorrentSource | null {
  const cost = phoneCost(pick, prefs)
  // The light-release mark alone (MP4 + AAC) only ever swaps within the same quality and voice (below).
  if (cost.slice(0, 3).every((c) => c === 0) && !list.some((s) => s.source_id !== pick.source_id && phoneLightRelease(s))) return null
  const voice = prefs.language && prefs.language !== 'und' ? prefs.language : pick.languages.includes('ru') ? 'ru' : null
  const lighter = list.filter((s) => s.source_id !== pick.source_id && s.state === 'ready'
    && (!prefs.episode || hasEpisode(s, prefs.episode)) && (!voice || s.languages.includes(voice))
    && phoneOpens(s) && compareRank(phoneCost(s, prefs), cost) < 0)
  const same = lighter.filter((s) => s.quality === pick.quality)
  if (same.length) return phoneBestSource(same, { language: prefs.language, episodeBytes: prefs.episodeBytes })
  // A giant remux or a file the phone cannot open: a normal release of another quality is better than it.
  if (!(cost[0] || cost[2] === 2)) return null
  for (const quality of PHONE_QUALITY_ORDER) {
    const hit = phoneBestSource(lighter.filter((s) => s.quality === quality && phoneWeight(s, prefs) === 0), { language: prefs.language, episodeBytes: prefs.episodeBytes })
    if (hit) return hit
  }
  if (!cost[0]) return null
  const any = phoneBestSource(lighter, { language: prefs.language, episodeBytes: prefs.episodeBytes })
  if (any) return any
  // 0.5.7.12 (Блок А п.3): the pick can never open on this phone (UFC 324: a lone 1080p .ts) — any ready release the phone
  // plays wins, in another voice too, before the honest notice; the PC / TV choice is not touched.
  const anyVoice = list.filter((s) => s.source_id !== pick.source_id && s.state === 'ready'
    && (!prefs.episode || hasEpisode(s, prefs.episode)) && phoneOpens(s))
  return phoneBestSource(anyVoice, { language: prefs.language, episodeBytes: prefs.episodeBytes })
}

/** 0.5.7.12 phones: tries of one quality pick before the honest «Не удалось подготовить 480p». */
export const PHONE_QUALITY_ATTEMPTS = 4
/**
 * 0.5.7.12 phones (Блок Б): the releases one quality pick tries, in order — never one that already failed for this
 * click; a file the phone can never open (.avi / .ts…) only when nothing else of the quality is left; ready first,
 * then the wanted voice / episode, MP4 + AAC, the most seeders.
 */
export function phoneQualityCandidates(list: TorrentSource[], quality: string, tried: ReadonlySet<string>, prefs: Prefs = {}): TorrentSource[] {
  const left = list.filter((s) => s.quality === quality && s.state !== 'failed' && !!s.source_id && !tried.has(s.source_id))
  const openable = left.filter((s) => !phoneDeadEnd(s))
  const pool = openable.length ? openable : left
  const key = (s: TorrentSource) => [
    s.state === 'ready' ? 0 : s.state === 'loading' || s.state === 'queued' ? 1 : 2,
    prefs.episode && !hasEpisode(s, prefs.episode) ? 1 : 0,
    prefs.language && !speaks(s, prefs.language) ? 1 : 0,
    phoneLightRelease(s) ? 0 : 1,
    phoneWeight(s, prefs),
    -s.seeders,
    s.rank ?? Number.MAX_SAFE_INTEGER,
  ]
  return [...pool].sort((a, b) => compareRank(key(a), key(b)))
}

/** Prefer working, matching, already prepared, then best-seeded sources. */
export function bestSource(list: TorrentSource[], prefs: Prefs = {}): TorrentSource | null {
  let best: TorrentSource | null = null
  let bestRank: number[] = []
  for (const source of list) {
    const r = rank(source, prefs)
    if (!best || compareRank(r, bestRank) < 0) { best = source; bestRank = r }
  }
  return best
}

/** Something the server is working on right now (stage or a queued / checked source). */
const moving = (v: TorrentSourcesView) =>
  ACTIVE_STAGES.includes(stageOf(v.status)) || v.sources.some((s) => s.state === 'queued' || s.state === 'loading')
/** Final for now: nothing found on the trackers / the attempt failed. */
const settled = (stage: PrepStage) => stage === 'not_found' || stage === 'failed'

/**
 * Next live refresh of the card, or null when nothing can change by itself (0.4.5).
 * A server that reports `activity` decides: once the title plays ('idle') the card stops the
 * fast poll even while later seasons / alternatives load behind «Готово» (slow refresh only),
 * unless the viewer waits for a release they picked themselves.
 */
export function nextPollDelay(
  v: TorrentSourcesView | null,
  state: { rebuildPending?: boolean; loadError?: boolean; selected?: TorrentSource | null } = {},
): number | null {
  if (state.rebuildPending) return REBUILD_POLL_MS
  if (!v) return state.loadError ? POLL_MS * 2 : null
  const fast = state.loadError ? POLL_MS * 2 : POLL_MS
  if (v.activity !== undefined && !v.rebuilding) {
    const picked = state.selected
    if (picked && !picked.default && (picked.state === 'queued' || picked.state === 'loading')) return fast
    if (v.activity === 'idle') return v.background ? BACKGROUND_POLL_MS : (v.discovering ? RETRY_POLL_MS : null)
    return fast
  }
  if (moving(v) || v.rebuilding || (v.discovering && !settled(stageOf(v.status)))) return fast
  return v.discovering ? RETRY_POLL_MS : null
}

/**
 * One background look for alternatives, only for a title prepared before releases were tracked
 * (its list holds nothing but the legacy entry). 0.4.4+ remembers every searched candidate, so a
 * ready title with a single release never starts a search behind «Готово» (0.4.5).
 */
export function wantsAutoDiscover(v: TorrentSourcesView): boolean {
  if (!v.allowed || !v.in_library || v.discovering || v.rebuilding) return false
  if (stageOf(v.status) !== 'ready') return false
  const live = v.sources.filter((s) => s.state !== 'failed')
  return live.length <= 1 && live.every((s) => !s.source_id)
}

function discoverMessage(result: string, scope: 'title' | 'episodes', stage: PrepStage): string {
  if (result === 'cooldown') return scope === 'episodes' ? 'Новые серии можно будет проверить чуть позже' : 'Повторный поиск станет доступен чуть позже'
  if (result === 'no_demand') return 'Добавьте запись в кинотеку, чтобы начать поиск'
  if (result === 'active') return settled(stage) ? 'Повторный поиск уже запланирован' : 'Поиск уже идёт'
  return scope === 'episodes' ? 'Проверяем новые серии…' : 'Ищем раздачи…'
}

/** Live refresh while a rebuild searches the trackers and assembles the new source. */
export const REBUILD_POLL_MS = 2000
export const REBUILD_PROGRESS = 'Ищем и собираем лучший источник…'
/** What the viewer reads after «Пересобрать источник», per server outcome. */
export const REBUILD_MESSAGES: Record<TorrentRebuildOutcome, string> = {
  rebuilding: REBUILD_PROGRESS,
  cooldown: 'Пересборка уже запущена — подождите несколько секунд',
  busy: 'Источник уже собирается — подождите немного',
  no_source: 'Источник пока не найден — попробуйте пересобрать чуть позже',
}
/** «Подобран новый источник: 2160p WEB-DL, Пифагор, LostFilm, Оригинал» — what the rebuild assembled. */
export function rebuiltSummary(source: TorrentSource | null): string {
  if (!source) return 'Подобран новый источник'
  const quality = [source.quality, source.source_type].filter(Boolean).join(' ')
  const voices = sourceTracks(source).map((t) => t.value)
  const shown = voices.slice(0, 4).join(', ') + (voices.length > 4 ? ` и ещё ${voices.length - 4}` : '')
  return `Подобран новый источник: ${[quality, shown].filter(Boolean).join(', ') || 'готов к просмотру'}`
}

export function useTorrentWatch(item: Ref<TorrentItem | null>, access: Ref<boolean | null>, options: WatchAccessOptions = {}) {
  /** Phone/tablet: «Смотреть» plays on the page, never `kinosota://`; a later decodable voice plays via `?a=N`. */
  const mobile = isMobileBrowser()
  /** Phones (Блок В п.2): the chosen episode's file size in a release, from the episode grid of the view. */
  const episodeBytesOf = (ep: TorrentEpisode | null | undefined) => (ep ? (s: TorrentSource) => {
    const cell = (view.value?.seasons ?? []).find((x) => x.season === ep.season)?.episodes.find((e) => e.episode === ep.episode)
    return cell && cell.source_id === s.source_id && cell.size_bytes > 0 ? cell.size_bytes : null
  } : null)
  /** An explicit quality pick on a phone still prefers the light, indexable release of it (never PC / TV). */
  const pickBest = (list: TorrentSource[], prefs: Prefs = {}) => (mobile && !isSmartTvClient() ? phoneBestSource(list, { ...prefs, episodeBytes: episodeBytesOf(prefs.episode) }) : bestSource(list, prefs))
  const library = useLibrary()
  /** The access check took longer than ACCESS_TIMEOUT_MS (or failed): offer «Повторить». */
  const accessStalled = ref(false)
  /** Preparation showed no progress for WAIT_STALL_MS: offer a forced restart. */
  const waitStalled = ref(false)
  /** The server refused a torrent stream for this account (PRO only): the page opens the PRO checkout. */
  const proRequired = ref(false)
  /** A rebuild the server is still running: poll every REBUILD_POLL_MS until the new source is ready. */
  const rebuildPending = ref(false)
  /** One-shot notice when the rebuild finished (the panel shows it as a toast). */
  const toast = ref('')
  let accessTimer: ReturnType<typeof setTimeout> | undefined
  let waitTimer: ReturnType<typeof setTimeout> | undefined
  const view = ref<TorrentSourcesView | null>(null)
  const loadError = ref(false)
  const selectedId = ref<string | null | undefined>(undefined)
  /** 0.6.1 SEL-1a: the release the page itself re-picked for the episode (not the viewer's choice). */
  const autoSelectedId = ref<string | null>(null)
  /** 0.5.7.12: the phone stage (never desktop, never the Smart TV portal) — the rules below apply only there. */
  const phone = mobile && !isSmartTvClient()
  /**
   * 0.5.7.12 phones (Блок Б): the quality the viewer picked. It is kept when its release fails and leaves the list (the
   * next live release of the same quality is tried, never a silent jump back to the 1080p default), and after a
   * rebuild (a ready release of it wins over the server's new pick).
   */
  const selectedQuality = ref<string | null>(null)
  /** 0.4.17: explicit quality click on desktop/TV too, so an episode fallback (e.g. E10 only in 1080p) restores 2160p on E9. */
  const preferredQuality = ref<string | null>(null)
  /** Releases of the current quality pick that failed (one click = one set). */
  const triedSources = new Set<string>()
  let qualityAttempts = 0
  /** «Пробуем другую раздачу 480p… (2/4)» while an automatic retry of the pick runs; '' otherwise. */
  let attemptNote = ''
  /** A quality / release clicked while a preparation request was still running: prepared right after it. */
  let queuedPrepare: TorrentSource | null = null
  const language = ref<LanguagePill | null>(null)
  const season = ref<number | null>(null)
  const episode = ref<number | null>(null)
  const busy = ref<'' | 'prepare' | 'discover' | 'library' | 'launch' | 'rebuild'>('')
  const message = ref('')
  const error = ref('')
  const installPrompt = ref(false)
  /** KINOSOTA Player answered on this PC before but not now: retry / reinstall instead of the install modal. */
  const playerSilent = ref(false)
  /** The last launch and its request: «Смотреть» again re-opens the same unused link (cold retry). */
  let lastLaunch: { signature: string; launch: DesktopLaunch } | null = null
  const selectedVoice = ref<string | null>(null)
  /** The viewer picked a studio in «Аудио» (not only a language pill): the browser must play exactly it. */
  const voicePicked = ref(false)
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let viewSignature = ''
  let controller: AbortController | undefined
  let launchController: AbortController | undefined

  const key = computed(() => (item.value ? `${item.value.kind}:${item.value.tmdb_id}` : ''))
  const isTv = computed(() => item.value?.kind === 'tv')
  const sources = computed(() => view.value?.sources ?? [])
  const offered = computed(() => sources.value.filter((s) => s.state !== 'failed'))
  const stage = computed<PrepStage>(() => stageOf(view.value?.status))
  const selected = computed<TorrentSource | null>(() => {
    const list = sources.value
    if (!list.length) return null
    if (selectedId.value !== undefined) {
      const hit = list.find((s) => s.source_id === selectedId.value)
      if (hit) return hit
    }
    // 0.5.7.12 phones: the picked quality stays (its release failed and left the list / a rebuild reset the pick).
    if (phone && selectedQuality.value) {
      const ep = season.value !== null && episode.value !== null ? { season: season.value, episode: episode.value } : null
      const next = phoneQualityCandidates(list, selectedQuality.value, triedSources, { language: language.value, episode: ep })
      // After a rebuild (no explicit pick): a ready release of the kept quality; after a failed pick: the next try.
      const pick = selectedId.value === undefined ? next.find((s) => s.state === 'ready') : next[0]
      if (pick) return pick
    }
    // The server recommends the best-ranked ready source; the manifest default otherwise.
    const recommended = view.value?.selected_source_id
    const auto = (recommended ? list.find((s) => s.source_id === recommended) : undefined) ?? list.find((s) => s.default) ?? bestSource(list)
    if (!mobile) return auto
    const ep = season.value !== null && episode.value !== null ? { season: season.value, episode: episode.value } : null
    return phoneAutoAnchor(auto, list, { language: language.value, episode: ep, episodeBytes: episodeBytesOf(ep) }, mobile)
  })
  /**
   * 0.6.1 SEL-1a: 'manual' once the viewer picked a release, a quality or a voice; 'auto' otherwise (the page
   * recommendation, also when the page itself re-picked a release holding the episode).
   */
  const selection = computed<'auto' | 'manual'>(() =>
    (selectedId.value !== undefined && selectedId.value !== autoSelectedId.value) || selectedQuality.value !== null || voicePicked.value
      ? 'manual' : 'auto')
  /** Voice sent to the player: the user's pick when the source has it, Russian first otherwise. */
  const audioLanguage = computed<TorrentLanguage | null>(() => {
    const langs = selected.value?.languages ?? []
    const pick = language.value
    if (pick && pick !== 'und' && (langs.includes(pick) || !langs.length)) return pick
    return langs.includes('ru') ? 'ru' : (langs[0] ?? null)
  })
  /** The highlighted language pill; «UND» when the chosen source names no language. */
  const activeLanguage = computed<LanguagePill | null>(() => {
    const s = selected.value
    if (!s) return null
    return s.languages.length ? audioLanguage.value : 'und'
  })
  /** Only the voices some offered source carries (no dead pills, like the reference). */
  const languageOptions = computed<LanguagePill[]>(() => {
    const present = new Set<LanguagePill>()
    for (const s of offered.value) {
      if (!s.languages.length) present.add('und')
      for (const l of s.languages) present.add(l)
    }
    return LANGUAGE_ORDER.filter((l) => present.has(l))
  })
  const audioButtonLabel = computed<string>(() => 'Аудио')

  function syncVoice(src: TorrentSource) {
    const tracks = sourceTracks(src)
    if (!tracks.length) {
      selectedVoice.value = null
      return
    }
    const current = tracks.find((t) => t.value === selectedVoice.value)
    // A track of unnamed language never contradicts the language preference: keep the viewer's pick.
    if (current && (!language.value || language.value === 'und' || current.language === 'und' || language.value === current.language)) {
      return
    }
    const byLang = language.value ? preferredTrack(src, language.value) : undefined
    if (byLang) {
      selectedVoice.value = byLang.value
      return
    }
    const defLang = (src.languages ?? []).includes('ru') ? 'ru' : (src.languages?.[0] ?? 'und')
    const preferred = preferredTrack(src, defLang) ?? tracks[0]
    selectedVoice.value = preferred.value
  }


  const seasonFiles = computed(() => view.value?.seasons ?? [])
  const knownEpisodes = computed<TorrentEpisode[]>(() => {
    const seen = new Map<string, TorrentEpisode>()
    const add = (s: number, e: number) => seen.set(`${s}:${e}`, { season: s, episode: e })
    for (const e of view.value?.episodes ?? []) add(e.season, e.episode)
    for (const e of selected.value?.episodes ?? []) add(e.season, e.episode)
    for (const s of seasonFiles.value) for (const e of s.episodes) add(s.season, e.episode)
    return [...seen.values()].sort((a, b) => a.season - b.season || a.episode - b.episode)
  })
  const showEpisodes = computed(() => isTv.value && knownEpisodes.value.length > 0)
  const seasonOptions = computed<SeasonOption[]>(() => {
    const available = new Set(knownEpisodes.value.map((e) => e.season))
    const options = new Map<number, SeasonOption>()
    for (const s of item.value?.season_list ?? []) {
      if (s.season > 0 || available.has(s.season)) options.set(s.season, { value: s.season, label: s.season ? `${s.season} сезон` : 'Спецвыпуски', episodes: s.episodes, available: available.has(s.season) })
    }
    for (const n of available) if (!options.has(n)) options.set(n, { value: n, label: n ? `${n} сезон` : 'Спецвыпуски', episodes: 0, available: true })
    return [...options.values()].sort((a, b) => a.value - b.value)
  })
  /**
   * Episode grid of the chosen season: 1..TMDB count (upcoming ones disabled) plus every real
   * episode beyond it, one cell each. A release number is never stretched into a range: an
   * inflated or compact number (`516` of a 16-episode season) adds one cell, not 500 (0.4.4).
   */
  const episodeOptions = computed<EpisodeOption[]>(() => {
    if (season.value === null) return []
    const files = new Map((seasonFiles.value.find((s) => s.season === season.value)?.episodes ?? []).map((e) => [e.episode, e]))
    const available = new Set(knownEpisodes.value.filter((e) => e.season === season.value).map((e) => e.episode))
    const hasZero = available.has(0) || files.has(0)
    const tmdbCount = Math.min(2000, Math.max(0, seasonOptions.value.find((s) => s.value === season.value)?.episodes ?? 0))
    const numbers = new Set<number>()
    for (let i = 1; i <= tmdbCount; i++) numbers.add(i)
    for (const n of available) if (n > 0 && n <= 9999) numbers.add(n)
    const ordered = [...numbers].sort((a, b) => a - b).slice(0, 2000)
    const list: EpisodeOption[] = []
    if (hasZero) {
      const file0 = files.get(0)
      list.push({
        value: 0,
        available: available.has(0),
        sizeMb: file0 && file0.size_bytes > 0 ? Math.round(file0.size_bytes / 1048576) : null,
        sourceId: file0?.source_id ?? null,
      })
    }
    for (const i of ordered) {
      const file = files.get(i)
      list.push({
        value: i,
        available: available.has(i),
        sizeMb: file && file.size_bytes > 0 ? Math.round(file.size_bytes / 1048576) : null,
        sourceId: file?.source_id ?? null,
      })
    }
    return list
  })
  const currentEpisode = computed<TorrentEpisode | null>(() =>
    showEpisodes.value && season.value !== null && episode.value !== null ? { season: season.value, episode: episode.value } : null)
  const episodeReady = computed(() => !currentEpisode.value || (!!selected.value && hasEpisode(selected.value, currentEpisode.value)))
  /**
   * «Выбор аудиодорожки»: exactly the tracks of the chosen release's file, in file order — never
   * a voice of another quality or another release of the same quality. Switching quality switches
   * the release, so the list follows at once.
   */
  const voiceOptions = computed<VoiceOption[]>(() => {
    const current = selected.value
    if (!current) return []
    const tracks = sourceTracks(current)
    const fileTracks = !!current.audio_tracks?.length
    // Only a track read from the file can be guaranteed: title-derived voices never get the badge.
    const fits = fileTracks && releaseBrowserCompatible(current)
    // The voice the browser really sounds here: the first track of a codec it decodes (WinMedia AAC
    // after an AC-3 track), not necessarily the file's first track.
    const playing = tracks.find((t) => t.value === selectedVoice.value)
    const activeKey = playing ? trackKey(playing) : null
    // Mobile `?a=N`: a picked voice of a decodable codec is the one the phone sounds.
    const pickedOrdinal = mobile && fits && activeKey ? audioOrdinal(current, activeKey) : null
    // Release 2: a picked voice the node serves over HLS sounds itself (a single-track file included).
    const pickedHls = mobile && fits && !!activeKey && hlsVoice(current, activeKey)
    const soundingKey = fits ? (pickedOrdinal || pickedHls ? activeKey : (leadVoiceKey(current) ?? hlsLeadKey(current))) : null
    return tracks.map((track) => {
      const key = trackKey(track)
      const picked = key === activeKey
      // 🌐: the browser sounds this very voice — the sounding track here, or the sounding track of a
      // ready release of this quality that the pick switches to (smart switch, see pickVoice).
      const browserCompatible = fileTracks && ((!!soundingKey && key === soundingKey) || !!switchTarget(key, current)
        || (mobile && fits && (!!audioOrdinal(current, key) || hlsVoice(current, key))))
      return {
        ...track,
        sourceId: current.source_id,
        browserCompatible,
        // The ✓ marks what the browser really sounds: the sounding track, never a skipped or a silent one.
        active: fits ? key === soundingKey : !fileTracks && picked,
        desktopOnly: picked && fileTracks && !browserCompatible,
      }
    })
  })
  /**
   * What the browser stream really plays, see BrowserPlan: always the chosen release and always its
   * first track. When the chosen voice is a later track the plan says which track the browser
   * sounds instead, and the chosen voice is offered in KINOSOTA Player.
   */
  const browserPlan = computed<BrowserPlan>(() => {
    const cur = selected.value
    const plain: BrowserPlan = {
      source: cur, wanted: selectedVoice.value, playing: null, voiceMatches: true,
      audioRisk: cur ? browserAudioRisk(cur) : null, compatible: !!cur && releaseBrowserCompatible(cur), note: '', audioOrdinal: null,
    }
    if (!cur) return plain
    const tracks = sourceTracks(cur)
    const wanted = tracks.find((t) => t.value === selectedVoice.value)
    const fileTracks = !!cur.audio_tracks?.length
    // The voice the browser sounds: the first track of a codec it decodes. A file with no such track
    // (or one this tab heard play silently) has no sounding voice — the codec notice says so before play.
    const soundingKey = leadVoiceKey(cur) ?? (mobile ? hlsLeadKey(cur) : null)
    const sounding = soundingKey ? tracks.find((t) => trackKey(t) === soundingKey) : undefined
    if (fileTracks && plain.audioRisk) return { ...plain, playing: null, voiceMatches: true }
    if (!wanted) return { ...plain, playing: (sounding ?? tracks[0])?.value ?? null }
    // A release known only by its title leads with the voice its title names first: that language plays as is.
    if (!fileTracks && wanted.language === tracks[0].language) return plain
    // Codecs unknown (no proof either way): the file's first track, as before the codec parser.
    const lead = fileTracks ? (sounding ?? tracks[0]) : undefined
    const key = trackKey(wanted)
    // A studio picked in «Аудио» must lead as such; a language pill accepts any voice of that language.
    const hit = !!lead && (trackKey(lead) === key || (!voicePicked.value && wanted.language !== 'und' && lead.language === wanted.language))
    if (!hit) {
      // Mobile: the node can lead with the chosen voice (`?a=N`) when the phone decodes its codec.
      const ordinal = mobile && fileTracks ? audioOrdinal(cur, key) : null
      if (ordinal) return { ...plain, playing: wanted.value, voiceMatches: true, audioOrdinal: ordinal }
      // The chosen voice is not the file's first track: the browser sounds the first one, and says so.
      const playing = (lead ?? tracks[0])?.value ?? null
      return { ...plain, playing, voiceMatches: false }
    }
    const playing = lead.value
    const note = playing !== wanted.value ? `В браузере прозвучит «${playing}» — основная дорожка раздачи.` : ''
    return { ...plain, playing, voiceMatches: true, note }
  })
  /** Only phones outside the Smart TV portal get the R2 transport decision. */
  const mobilePlaybackPath = computed<TorrentMobilePlayback | null>(() => {
    if (!(isMobileBrowser() && !isSmartTvClient())) return null
    const source = browserPlan.value.source
    if (!source) return null
    const sourceTracksList = source.audio_tracks ?? []
    // The transport follows the voice that really sounds (BrowserPlan.playing: the picked voice, or
    // the release's own lead the plan settles on), so HLS never plays a voice the plan does not name.
    const voice = browserPlan.value.playing ?? browserPlan.value.wanted
    const wanted = sourceTracks(source).find((track) => track.value === voice)
    const wantedKey = wanted ? trackKey(wanted) : null
    const trackIndex = wantedKey
      ? sourceTracksList.findIndex((track) => trackKey({ value: audioTrackName(track), language: track.language }) === wantedKey)
      : -1
    const audioOrdinal = trackIndex >= 0 ? trackIndex + 1 : 1
    const path = chooseMobilePlaybackPath({
      platform: detectMobilePlatform(),
      fileName: source.file_name,
      audioCodec: sourceTracksList[audioOrdinal - 1]?.codec,
    })
    return { ...path, audioOrdinal }
  })
  // Initialize selectedVoice when selected source changes (page load or quality switch).
  watch(selected, (src) => {
    if (!src) return
    syncVoice(src)
  }, { immediate: true })
  watch(knownEpisodes, (list) => {
    if (!isTv.value || !list.length || (season.value !== null && episode.value !== null)) return
    const s1e1 = list.find((e) => e.season === 1 && e.episode === 1)
    const s1 = list.find((e) => e.season === 1)
    const reg = list.find((e) => e.season > 0)
    const first = s1e1 ?? s1 ?? reg ?? selected.value?.episodes[0] ?? list[0]
    season.value = first.season
    episode.value = first.episode
  }, { immediate: true })

  /** Quality pills: «1080p WEB-DL» names the source a click would pick; missing ones are struck through. */
  const qualityOptions = computed<QualityOption[]>(() => (view.value?.qualities ?? []).map((q) => {
    const current = selected.value?.quality === q.value ? selected.value : null
    const best = current ?? pickBest(offered.value.filter((s) => s.quality === q.value), { language: language.value, episode: currentEpisode.value })
    const option: QualityOption = { value: q.value, label: best?.source_type ? `${q.value} ${best.source_type}` : q.value, available: !!best, active: !!current }
    // 0.5.7.12 phones: a prepared release of this quality the phone can play — the pill says «готово».
    if (phone && best) option.ready = offered.value.some((s) => s.quality === q.value && s.state === 'ready' && !phoneDeadEnd(s))
    return option
  }))
  /**
   * 0.5.7.12 phones: what the list offers instead of the selected release (the stage notice never promises an
   * alternative that is not there): 'ready' a prepared release the phone plays, 'candidate' only ones that still
   * need a preparation, 'none' nothing. null off the phone.
   */
  const phoneAlternative = computed<'ready' | 'candidate' | 'none' | null>(() => {
    if (!phone) return null
    const current = selected.value?.source_id ?? null
    const others = offered.value.filter((s) => s.source_id !== current && !phoneDeadEnd(s))
    if (others.some((s) => s.state === 'ready')) return 'ready'
    return others.length ? 'candidate' : 'none'
  })
  /**
   * 0.5.7.12 phones (Блок В п.3): the selected release looks at risk — a prepared, healthy release of another quality
   * (or another release of this one) the phone plays: switching to it costs nothing, a rebuild is the last resort.
   */
  const readyAlternative = computed<TorrentSource | null>(() => {
    if (!phone) return null
    const cur = selected.value
    if (!cur || (cur.health !== 'degraded' && cur.health !== 'dead')) return null
    const e = currentEpisode.value
    const healthy = offered.value.filter((s) => s.source_id !== cur.source_id && s.state === 'ready' && !phoneDeadEnd(s)
      && s.health !== 'degraded' && s.health !== 'dead' && (!e || hasEpisode(s, e)))
    return pickBest(healthy, { quality: cur.quality, language: language.value, episode: e })
  })
  function switchToReady() {
    const alt = readyAlternative.value
    if (!alt) return
    if (alt.quality) selectedQuality.value = alt.quality
    choose(alt)
  }

  const progress = computed<ProgressView | null>(() => {
    const v = view.value
    if (access.value !== true || !v?.allowed) return null
    const s = selected.value
    // A rebuild runs for the whole title: its bar follows the server's rebuild
    // status (search -> rank -> load) and never hides behind an older ready /
    // candidate release the viewer happens to have selected.
    if (rebuildPending.value || v.rebuilding) {
      const st = v.status
      const current = stageOf(st)
      const moving = ACTIVE_STAGES.includes(current)
      const stage: PrepStage = moving ? current : 'queued'
      return {
        status: moving ? st.status : 'queued', stage,
        progress: moving ? (st.progress ?? PREP_PROGRESS[st.status] ?? 10) : PREP_PROGRESS.queued,
        startMs: null,
        label: moving ? stageLabel(st) : REBUILD_PROGRESS,
        quality: s?.quality ?? null,
      }
    }
    if (s && !s.default) {
      if (s.state === 'failed') return { status: 'unavailable', stage: 'failed', progress: 0, startMs: null, label: 'Раздача не отвечает' }
      if (s.state === 'candidate') return { status: 'not_queued', stage: 'idle', progress: 0, startMs: null, label: 'Раздача не подготовлена' }
      if (s.state === 'ready') return { status: 'playable', stage: 'ready', progress: 100, startMs: s.start_ms, quality: s.quality }
      const checking = s.state === 'loading'
      return { status: checking ? 'loading' : 'queued', stage: checking ? 'checking' : 'queued', progress: s.progress, startMs: null }
    }
    const st = v.status
    const current = stageOf(st)
    if (current === 'idle' || current === 'locked') return null
    return {
      status: st.status, stage: current,
      progress: st.progress ?? PREP_PROGRESS[st.status] ?? 0,
      startMs: st.start_ms ?? s?.start_ms ?? null,
      label: current === 'ready' ? undefined : stageLabel(st),
      quality: s?.quality ?? null,
    }
  })

  /** The chosen episode exists in some offered release (ready or not). */
  const episodeOffered = computed(() => {
    const e = currentEpisode.value
    return !e || offered.value.some((s) => hasEpisode(s, e))
  })
  const baseAction = computed<WatchAction>(() => {
    if (access.value === null) return accessStalled.value || options.accessError?.value ? 'retry' : 'checking'
    if (access.value === false) return 'subscribe'
    const v = view.value
    if (!v) return loadError.value ? 'retry' : 'loading'
    if (!v.allowed) return 'subscribe'
    if (rebuildPending.value) return 'wait'
    const s = selected.value
    // A series episode that no release carries: never a dead button, look for releases with it.
    if (currentEpisode.value && !episodeReady.value && !episodeOffered.value) return 'missing'
    if (s?.state === 'ready') return episodeReady.value ? 'launch' : 'missing'
    if (s && s.source_id && (s.state === 'candidate' || s.state === 'failed')) return 'prepare'
    if (s && (s.state === 'queued' || s.state === 'loading')) return 'wait'
    const current = stage.value
    if (ACTIVE_STAGES.includes(current) || (v.discovering && !settled(current))) return 'wait'
    if (current === 'idle') return v.in_library ? 'discover' : 'library'
    return 'discover'
  })
  const action = computed<WatchAction>(() => baseAction.value === 'wait' && waitStalled.value && !rebuildPending.value ? 'stalled' : baseAction.value)
  // «checking» never lasts: after ACCESS_TIMEOUT_MS the button turns into «Повторить».
  watch(() => access.value, (value) => {
    clearTimeout(accessTimer)
    accessStalled.value = false
    if (value === null) accessTimer = setTimeout(() => { accessStalled.value = true }, ACCESS_TIMEOUT_MS)
  }, { immediate: true })
  /** What changes while preparation really moves: stage, progress and the chosen release state. */
  const waitFingerprint = computed(() => {
    const v = view.value
    const s = selected.value
    return [baseAction.value, v?.status.status, v?.status.progress, s?.source_id, s?.state, s?.progress].join('|')
  })
  watch(waitFingerprint, () => {
    clearTimeout(waitTimer)
    waitStalled.value = false
    if (baseAction.value === 'wait') waitTimer = setTimeout(() => { waitStalled.value = true }, WAIT_STALL_MS)
  }, { immediate: true })
  /**
   * 0.4.17: best offered release for episode `e` in the viewer's quality/language.
   * Never stays stuck on a weaker fallback pack (e.g. 1080p WEBRip chosen only for E10) once the
   * viewer switches to an episode covered by a higher-ranked release (1080p WEB-DL on E9).
   * Preserves an explicit studio voice pick (`voicePicked`) and the initial server/phone auto-anchor
   * (`selectedId === undefined`) while that release still carries the episode.
   */
  function episodeSwitchTarget(e: TorrentEpisode, cur: TorrentSource, fromWatch = false): TorrentSource | null {
    if (fromWatch && (cur.state === 'queued' || cur.state === 'loading')) return null
    const hasCur = hasEpisode(cur, e)
    if (hasCur) {
      if (voicePicked.value) return null
      if (selectedId.value === undefined) return null
      if (phone && selectedQuality.value && cur.quality === selectedQuality.value && cur.state !== 'failed') return null
    }
    const matching = offered.value.filter((s) => hasEpisode(s, e))
    if (!matching.length) return null
    const prefs: Prefs = { quality: preferredQuality.value ?? cur.quality, language: language.value, episode: e }
    const alt = phone ? pickBest(matching, prefs) : bestSource(matching, prefs)
    return alt && alt.source_id !== cur.source_id ? alt : null
  }
  /**
   * Series: the current release lacks the chosen episode, or a better-ranked release covers it after
   * an episode fallback / refresh — switch to the best offered release for it (no request is sent;
   * a release that is not prepared yet offers «Подготовить раздачу»).
   */
  watch([currentEpisode, offered], () => {
    const e = currentEpisode.value
    const cur = selected.value
    if (!e || !cur) return
    const alt = episodeSwitchTarget(e, cur, true)
    if (alt && alt.source_id !== cur.source_id) {
      if (!hasEpisode(cur, e)) voicePicked.value = false
      const keepAuto = selectedId.value === undefined || selectedId.value === autoSelectedId.value
      selectedId.value = alt.source_id
      if (keepAuto) autoSelectedId.value = alt.source_id
      syncVoice(alt)
    }
  })
  const choice = computed<StreamChoice>(() => ({
    source_id: selected.value?.source_id ?? null,
    season: currentEpisode.value?.season ?? null,
    episode: currentEpisode.value?.episode ?? null,
  }))
  /** The browser stream: the release of browserPlan (where the chosen voice is the first track). */
  const browserChoice = computed<StreamChoice>(() => ({
    source_id: browserPlan.value.source?.source_id ?? null,
    season: currentEpisode.value?.season ?? null,
    episode: currentEpisode.value?.episode ?? null,
  }))

  /** Next live refresh, or null when nothing can change by itself. */
  function pollDelay(): number | null {
    return nextPollDelay(view.value, { rebuildPending: rebuildPending.value, loadError: loadError.value, selected: selected.value })
  }

  function schedule() {
    clearTimeout(timer)
    const delay = pollDelay()
    if (delay === null) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    timer = setTimeout(() => { void refresh() }, delay)
  }

  async function refresh() {
    const target = item.value
    if (target && access.value !== true && (accessStalled.value || options.accessError?.value)) {
      // «Повторить» on a hung or failed access check: ask again, a fresh timeout starts.
      accessStalled.value = false
      clearTimeout(accessTimer)
      accessTimer = setTimeout(() => { accessStalled.value = true }, ACCESS_TIMEOUT_MS)
      options.retryAccess?.()
      return
    }
    if (!target || access.value !== true) return
    const version = generation
    clearTimeout(timer)
    controller?.abort()
    controller = new AbortController()
    try {
      const result = await torrentPlaybackApi.sources(target.kind, target.tmdb_id, controller.signal)
      if (version !== generation) return
      // 0.4.5: an unchanged answer re-renders nothing (the quiet card behind «Готово»).
      const signature = JSON.stringify(result)
      if (signature !== viewSignature || !view.value) {
        viewSignature = signature
        view.value = result
      }
      loadError.value = false
      if (rebuildPending.value) settleRebuild(result)
      autoDiscover(result)
    } catch (e) {
      if (version !== generation || (e instanceof Error && e.name === 'AbortError')) return
      loadError.value = true
    }
    if (version === generation) schedule()
  }

  /**
   * The rebuild finished on the server: the new release is ready (the quality pills, the languages
   * and the «Аудио» list follow the fresh view and a toast names it) or nothing could be assembled.
   */
  function settleRebuild(v: TorrentSourcesView) {
    if (!v.allowed) {
      rebuildPending.value = false
      return
    }
    const current = stageOf(v.status)
    if (v.rebuilding || ACTIVE_STAGES.includes(current)) return
    rebuildPending.value = false
    message.value = ''
    if (current === 'ready') {
      selectedId.value = undefined
      preferredQuality.value = null
      voicePicked.value = false
      selectedVoice.value = null
      const fresh = selected.value
      if (fresh) syncVoice(fresh)
      toast.value = rebuiltSummary(fresh)
    } else {
      error.value = v.status.reason_label
        ? `${v.status.reason_label} — новый источник пока не подобран`
        : 'Не удалось подобрать новый источник. Попробуйте позже.'
    }
  }
  function clearToast() {
    toast.value = ''
  }

  /** A title prepared before alternatives were tracked: look once for other qualities/voices. */
  function autoDiscover(v: TorrentSourcesView) {
    const target = item.value
    if (!target || !wantsAutoDiscover(v)) return
    const k = `${target.kind}:${target.tmdb_id}`
    if (autoDiscovered.has(k)) return
    autoDiscovered.add(k)
    torrentPlaybackApi.discover(target.kind, target.tmdb_id)
      .then((r) => { if (r.result === 'queued' && key.value === k) void refresh() })
      .catch(() => { /* optional refresh */ })
  }

  function choose(source: TorrentSource | null) {
    if (!source) return
    selectedId.value = source.source_id
    autoSelectedId.value = null
    error.value = ''
    syncVoice(source)
    if (source.source_id && (source.state === 'candidate' || source.state === 'failed')) void prepare(source)
  }
  /**
   * 0.5.7.12 phones (Блок Б п.1): the picked release failed (state 'failed' or gone from the list) — the next live release
   * of the SAME quality is tried (at most PHONE_QUALITY_ATTEMPTS per click), then the honest message; never 1080p.
   */
  function advanceQuality() {
    const q = selectedQuality.value
    if (!q) return
    const ep = currentEpisode.value
    const next = phoneQualityCandidates(sources.value, q, triedSources, { language: language.value, episode: ep })[0]
    if (!next || qualityAttempts >= PHONE_QUALITY_ATTEMPTS) {
      attemptNote = ''
      message.value = ''
      error.value = `Не удалось подготовить ${q} — выберите другое качество`
      return
    }
    qualityAttempts++
    attemptNote = `Пробуем другую раздачу ${q}… (${qualityAttempts}/${PHONE_QUALITY_ATTEMPTS})`
    choose(next)
    message.value = attemptNote
  }
  watch(view, (v) => {
    if (!phone || !v || !selectedQuality.value) return
    const id = selectedId.value
    if (!id) return
    const row = v.sources.find((s) => s.source_id === id)
    if (row && row.state !== 'failed') {
      if (row.state === 'ready' && attemptNote) { attemptNote = ''; if (!busy.value) message.value = '' }
      return
    }
    if (triedSources.has(id)) return
    triedSources.add(id)
    advanceQuality()
  })
  function pickQuality(q: string) {
    preferredQuality.value = q
    if (phone) {
      // A new click on a quality pill: a fresh set of tries for it.
      selectedQuality.value = q
      triedSources.clear()
      qualityAttempts = 1
      attemptNote = ''
      if (selected.value?.quality === q && selected.value.state !== 'failed') return
      const ep = currentEpisode.value
      const ranked = phoneQualityCandidates(offered.value, q, triedSources, { language: language.value, episode: ep })
      const first = ranked[0] ?? null
      if (first) {
        if (ep && !hasEpisode(first, ep) && first.episodes.length > 0) {
          season.value = first.episodes[0].season
          episode.value = first.episodes[0].episode
        }
        choose(first)
        return
      }
    }
    if (selected.value?.quality === q) return
    const options = offered.value.filter((s) => s.quality === q)
    let chosen = pickBest(options, { language: language.value, episode: currentEpisode.value })
    if (!chosen) chosen = pickBest(options, { language: language.value })
    if (!chosen) chosen = pickBest(options)
    if (chosen) {
      if (currentEpisode.value && !hasEpisode(chosen, currentEpisode.value) && chosen.episodes.length > 0) {
        const ep = chosen.episodes[0]
        season.value = ep.season
        episode.value = ep.episode
      }
      choose(chosen)
    }
  }
  function pickLanguage(lang: LanguagePill) {
    language.value = lang
    voicePicked.value = false
    if (selected.value && speaks(selected.value, lang)) {
      const match = preferredTrack(selected.value, lang)
      if (match) selectedVoice.value = match.value
      return
    }
    const options = offered.value.filter((s) => speaks(s, lang))
    const chosen = bestSource(options, { quality: selected.value?.quality, episode: currentEpisode.value })
    if (chosen) {
      choose(chosen)
      const match = preferredTrack(chosen, lang)
      if (match) selectedVoice.value = match.value
    }
  }
  /**
   * A ready release of the chosen quality (and episode) that the browser plays and whose first track
   * is this voice: there the browser sounds exactly the voice the viewer picked.
   */
  function voiceLeadRelease(key: string, current: TorrentSource): TorrentSource | null {
    const e = currentEpisode.value
    const options = offered.value.filter((s) =>
      s.state === 'ready' && s.quality === current.quality && (!e || hasEpisode(s, e))
      && leadVoiceKey(s) === key && releaseBrowserCompatible(s))
    return bestSource(options, { quality: current.quality, episode: e })
  }
  /** The release a pick of this voice switches to (never the chosen one itself; null: none). */
  function switchTarget(key: string, current: TorrentSource): TorrentSource | null {
    const alt = voiceLeadRelease(key, current)
    return alt && alt.source_id !== current.source_id ? alt : null
  }
  /**
   * A voice from the audio list (a track of the chosen release). Smart voice switch: unless the
   * chosen release already sounds it in the browser (its first track, a codec this browser decodes),
   * a ready release of the same quality that leads with it and sounds here takes over; without one
   * the release stays and the modal and the player say honestly what the browser plays.
   */
  function pickVoice(voice: string) {
    const found = voiceOptions.value.find((o) => o.value === voice)
    if (!found) {
      selectedVoice.value = voice
      return
    }
    selectedVoice.value = found.value
    voicePicked.value = true
    if (found.language !== 'und') language.value = found.language
    const current = selected.value
    if (!current?.audio_tracks?.length) return
    const key = trackKey(found)
    if (leadVoiceKey(current) === key && releaseBrowserCompatible(current)) return
    const alt = switchTarget(key, current)
    if (alt) choose(alt)
  }
  function followEpisode() {
    const e = currentEpisode.value
    const cur = selected.value
    if (!e || !cur) return
    const alt = episodeSwitchTarget(e, cur)
    if (!alt) return
    if (!hasEpisode(cur, e)) voicePicked.value = false
    const keepAuto = selectedId.value === undefined || selectedId.value === autoSelectedId.value
    choose(alt)
    if (keepAuto) autoSelectedId.value = alt.source_id
  }
  function pickSeason(value: number) {
    if (!Number.isInteger(value)) return
    season.value = value
    const inSeason = knownEpisodes.value.filter((e) => e.season === value)
    const fromSelected = selected.value?.episodes.find((e) => e.season === value)
    const defaultEp = (value === 1 ? inSeason.find((e) => e.episode === 1) : null) ?? fromSelected ?? inSeason[0]
    episode.value = defaultEp?.episode ?? (value === 0 ? 0 : 1)
    followEpisode()
  }
  function pickEpisode(value: number) {
    if (!Number.isInteger(value) || value < 0) return
    episode.value = value
    followEpisode()
  }

  async function prepare(source: TorrentSource | null = selected.value) {
    if (!source?.source_id) return
    if (busy.value) {
      // 0.5.7.12 phones (Блок Б п.2): a pick during a running preparation request is never lost — it runs right after.
      if (phone && busy.value === 'prepare') queuedPrepare = source
      return
    }
    busy.value = 'prepare'
    error.value = ''
    try {
      await torrentPlaybackApi.prepareSource(source.source_id)
      message.value = (phone && attemptNote) || 'Раздача поставлена в очередь на проверку'
    } catch (e) {
      if (isProRequired(e)) proRequired.value = true
      error.value = e instanceof ApiError && (e.status === 429 || e.status === 404 || e.status === 403) ? e.message : 'Не удалось поставить раздачу в очередь. Повторите попытку.'
    } finally {
      busy.value = ''
    }
    await refresh()
    const queued = queuedPrepare
    queuedPrepare = null
    if (phone && queued && queued.source_id !== source.source_id && selectedId.value === queued.source_id) await prepare(queued)
  }

  /** «Запустить подготовку заново»: preparation stopped moving — prepare the release again, or search again. */
  async function restart() {
    waitStalled.value = false
    const source = selected.value
    if (source?.source_id) await prepare(source)
    else await discover()
  }

  /** «↻ Искать раздачи» / «⟳ Обновить» (new episodes): one more tracker search for this title. */
  async function discover(scope: 'title' | 'episodes' = 'title') {
    const target = item.value
    if (!target || busy.value) return
    busy.value = 'discover'
    error.value = ''
    message.value = ''
    const before = stage.value
    try {
      const { result } = await torrentPlaybackApi.discover(target.kind, target.tmdb_id)
      message.value = discoverMessage(result, scope, before)
    } catch (e) {
      error.value = e instanceof ApiError && e.status < 500 ? e.message : 'Не удалось запустить поиск. Повторите попытку.'
    } finally {
      busy.value = ''
    }
    await refresh()
    if (scope === 'episodes') followEpisode()
  }

  /**
   * «🔄 Пересобрать источник»: the watched release looks dead (endless buffering) — the server buries it
   * (tombstone, TorrServer cleanup) and rebuilds the title from a fresh tracker search. The card polls
   * every REBUILD_POLL_MS until the new source is ready, then names it in a toast.
   */
  async function rebuild() {
    const target = item.value
    if (!target || busy.value) return
    const version = generation
    busy.value = 'rebuild'
    error.value = ''
    message.value = ''
    clearTimeout(timer)
    controller?.abort()
    try {
      const { rebuild: outcome, ...fresh } = await torrentPlaybackApi.rebuild(target.kind, target.tmdb_id, selected.value?.source_id ?? null)
      if (version !== generation) return
      view.value = fresh as TorrentSourcesView
      loadError.value = false
      // Follow the server's new recommendation: the card and the player get the rebuilt release.
      selectedId.value = undefined
      preferredQuality.value = null
      voicePicked.value = false
      waitStalled.value = false
      toast.value = ''
      // The worker searches the trackers and assembles the best release: poll until it is ready.
      rebuildPending.value = !!fresh.rebuilding && !!fresh.allowed
      message.value = rebuildPending.value ? REBUILD_PROGRESS : (REBUILD_MESSAGES[outcome] ?? '')
    } catch (e) {
      if (version !== generation) return
      // Never the PRO checkout from here: the viewer already watches (view.allowed). A refused rebuild
      // only says why; lost access shows up as view.allowed === false on the next refresh.
      error.value = e instanceof ApiError && e.status < 500 ? e.message : 'Не удалось пересобрать источник. Повторите попытку.'
    } finally {
      if (version === generation) busy.value = ''
    }
    if (version === generation) schedule()
  }

  /** «Смотреть» on a title nobody asked for yet: save it, the server starts the search (0.6.3: a phone says so — libraryClientHint). */
  async function addToLibrary() {
    const target = item.value
    if (!target || busy.value) return
    const row = library.entry(target)
    if (row.saved || view.value?.in_library) { await discover(); return }
    if (!row.known) { library.ensure(target); message.value = 'Проверяем кинотеку… Нажмите ещё раз'; return }
    busy.value = 'library'
    error.value = ''
    try {
      const client = libraryClientHint()
      await (client ? library.toggle(target, client) : library.toggle(target))
      const after = library.entry(target)
      if (after.saved) message.value = 'Добавлено в кинотеку — ищем раздачи'
      else if (after.error) error.value = after.error
    } finally {
      busy.value = ''
    }
  }

  async function launch() {
    const target = item.value
    const source = selected.value
    // A phone has no desktop player: never `kinosota://`, never the 15–45 s hand-off wait or its modal.
    if (mobile) return
    if (!target || !source || busy.value) return
    launchController?.abort()
    const ctl = new AbortController()
    launchController = ctl
    busy.value = 'launch'
    error.value = ''
    message.value = 'Открываем KINOSOTA Player…'
    installPrompt.value = false
    playerSilent.value = false
    try {
      let chosenTrackIndex: number | null = null
      let chosenTrackLang: TorrentLanguage | null = audioLanguage.value
      if (selectedVoice.value && source.audio_tracks) {
        const matched = source.audio_tracks.find((track) => audioTrackName(track) === selectedVoice.value)
        if (matched) {
          chosenTrackIndex = matched.index
          if (matched.language === 'ru' || matched.language === 'uk' || matched.language === 'en') {
            chosenTrackLang = matched.language
          }
        }
      }
      const request = {
        kind: target.kind, tmdb_id: target.tmdb_id, source_id: source.source_id,
        season: currentEpisode.value?.season ?? null, episode: currentEpisode.value?.episode ?? null,
        audio_lang: chosenTrackLang, audio_track: chosenTrackIndex,
      }
      const signature = JSON.stringify(request)
      let res: DesktopLaunch | null = null
      let since = 0
      if (lastLaunch?.signature === signature) {
        const base = await reusableLaunch(lastLaunch.launch.launch_id, lastLaunch.launch.expires_at, ctl.signal)
        if (ctl.signal.aborted) return
        if (base !== null) { res = lastLaunch.launch; since = base }
      }
      if (!res) res = await torrentPlaybackApi.desktopLaunch(request)
      if (ctl.signal.aborted) return
      lastLaunch = { signature, launch: res }
      let link = res.deep_link
      if (isCinemaPrestartCompact()) {
        link += (link.includes('?') ? '&' : '?') + 'mode=compact'
      }
      openDeepLink(link)
      const opened = res
      await driveLaunch(res.launch_id, {
        phase: (phase) => { if (!ctl.signal.aborted) message.value = LAUNCH_PHASE_TEXT[phase] },
        opened: () => {
          hideCinemaPrestart()
          installPrompt.value = false
          playerSilent.value = false
          error.value = ''
          message.value = 'Открыто в KINOSOTA Player'
          if (lastLaunch?.launch === opened) lastLaunch = null
        },
        failed: (code, text) => {
          hideCinemaPrestart()
          message.value = ''
          if (code === 'paid_required') proRequired.value = true
          error.value = text
        },
        missing: () => { hideCinemaPrestart(); message.value = ''; installPrompt.value = true },
        silent: () => { hideCinemaPrestart(); message.value = ''; playerSilent.value = true },
        dismiss: () => { installPrompt.value = false; playerSilent.value = false },
      }, { signal: ctl.signal, sinceAttempts: since })
    } catch (e) {
      hideCinemaPrestart()
      if (!ctl.signal.aborted && isProRequired(e)) proRequired.value = true
      if (!ctl.signal.aborted) error.value = e instanceof ApiError && e.status < 500 ? e.message : 'Не удалось открыть KINOSOTA Player. Повторите попытку.'
    } finally {
      if (launchController === ctl) busy.value = ''
    }
  }
  function closeInstall() {
    installPrompt.value = false
    playerSilent.value = false
  }
  /** «Повторить» in the "не ответил" dialog: the same unused link when possible. */
  function retryLaunch() {
    closeInstall()
    return launch()
  }
  function cancelLaunch() {
    const ctl = launchController
    launchController = undefined
    ctl?.abort()
    busy.value = ''
    installPrompt.value = false
    playerSilent.value = false
    error.value = ''
    message.value = ''
    hideCinemaPrestart()
  }

  function onVisible() {
    if (document.visibilityState === 'visible' && pollDelay() !== null) void refresh()
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)

  watch([key, () => access.value], () => {
    generation++
    clearTimeout(timer)
    controller?.abort()
    launchController?.abort()
    hideCinemaPrestart()
    view.value = null
    loadError.value = false
    selectedId.value = undefined
    selectedQuality.value = null
    preferredQuality.value = null
    triedSources.clear()
    qualityAttempts = 0
    attemptNote = ''
    queuedPrepare = null
    language.value = null
    season.value = null
    episode.value = null
    busy.value = ''
    error.value = ''
    message.value = ''
    installPrompt.value = false
    playerSilent.value = false
    lastLaunch = null
    selectedVoice.value = null
    voicePicked.value = false
    proRequired.value = false
    waitStalled.value = false
    rebuildPending.value = false
    toast.value = ''
    if (item.value && access.value === true) void refresh()
  }, { immediate: true })
  watch(() => library.revision.value, () => { if (item.value && access.value === true) void refresh() })
  onBeforeUnmount(() => {
    generation++
    clearTimeout(timer)
    clearTimeout(accessTimer)
    clearTimeout(waitTimer)
    controller?.abort()
    launchController?.abort()
    hideCinemaPrestart()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
  })

  return reactive({
    view, loadError, selected, sources, stage, audioLanguage, activeLanguage, language, season, episode,
    qualityOptions, languageOptions, voiceOptions, seasonOptions, episodeOptions, showEpisodes, currentEpisode, progress, action, choice, browserPlan, browserChoice, mobilePlaybackPath, selection,
    busy, message, error, installPrompt, playerSilent, selectedVoice, audioButtonLabel, proRequired, rebuildPending, toast, clearToast, mobile,
    phone, selectedQuality, phoneAlternative, readyAlternative, switchToReady,
    refresh, pickQuality, pickLanguage, pickVoice, pickSeason, pickEpisode, prepare, discover, restart, rebuild, addToLibrary, launch, retryLaunch, closeInstall, cancelLaunch,
  })
}

export type TorrentWatch = ReturnType<typeof useTorrentWatch>
