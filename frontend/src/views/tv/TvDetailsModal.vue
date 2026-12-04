<script setup lang="ts">
/**
 * Title card of the TV layer (/tv/details, same query as /tv/player): backdrop with a cinema gradient,
 * poster, facts and the actions «Смотреть» (default focus) / «В закладки / Кинотеку» (torrent titles:
 * the account library API). Series: seasons strip + episodes carousel, OK on an episode plays exactly it.
 * Torrent releases: the list of sources (quality, size, voices, seeders); the chosen one goes to the player.
 * Data: apiClient.getMovie / getSeriesDetail, torrentsApi.detail, torrentPlaybackApi.sources, libraryApi.
 * «Трейлер» is not shown: no API returns a trailer.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { apiClient } from '@/api/client'
import { torrentPlaybackApi, torrentsApi, type ContainerAudioTrack, type TorrentRebuildOutcome, type TorrentSource, type TorrentSourcesView, type TorrentItem } from '@/api/torrents'
import { PREP_POLL_MS, PREP_PROGRESS, isActiveStage, rebuildStageLabel, stageLabel, stageOf, type PrepStatusItem } from '@/api/preparation'
import { plural } from '@/utils/ruFormat'
import { libraryApi } from '@/api/library'
import { posterUrl } from '@/utils/poster'
import { markTvSelectKey, resolveTvKey, useTvNavigation, type TvRow, type TvSelectTarget } from '@/composables/useTvNavigation'
import type { AudioTrack } from '@/types/movie'
import { parseTvPlayTarget, tvPlayerLocation, type TvPlayTarget } from './tvPlayback'
import { setLibraryKeySaved } from './tvLibraryFlags'
import TvFlag from './TvFlag.vue'
import { episodeProgressKey, readEpisodeProgress, seriesProgressKey, type EpisodeProgress } from './tvEpisodeProgress'
import TvIcon from './TvIcon.vue'
import type { TvIconName } from './tvIcons'

interface DetailsEpisode { key: string; season: number; number: number; title: string; episodeId?: string; sizeBytes?: number }
interface DetailsAction { id: 'watch' | 'bookmark' | 'rebuild'; label: string; icon?: TvIconName; title?: string }
interface AudioOption { id: string; label: string; meta: string; active: boolean; sourceId?: string; track?: ContainerAudioTrack }

const route = useRoute()
const router = useRouter()
const root = ref<HTMLElement | null>(null)

const target = ref<TvPlayTarget | null>(parseTvPlayTarget(route.query))
const status = ref<'loading' | 'ready' | 'error'>('loading')

const title = ref('')
const originalTitle = ref('')
const poster = ref('')
const backdrop = ref('')
const year = ref<number | null>(null)
const rating = ref<number | null>(null)
const genres = ref<string[]>([])
const runtime = ref<number | null>(null)
const director = ref('')
const overview = ref('')

const episodes = ref<DetailsEpisode[]>([])
const seasonIndex = ref(0)
const sources = ref<TorrentSource[]>([])
const selectedSourceId = ref<string | null>(null)
const saved = ref<boolean | null>(null)
// Telegram catalogue: one file per title, so the card shows what is really there (no quality / language choice).
const catalogQuality = ref('')
const catalogSize = ref(0)
// Torrent preparation (the «Смотреть» auto-prepare): live status, polling, the viewer's audio pick.
const sourcesKnown = ref(false)
const viewInLibrary = ref<boolean | null>(null)
const prep = ref<PrepStatusItem | null>(null)
const preparing = ref(false)
/** True while the running preparation is a rebuild (drives the «Пересобираем…» label). */
const prepRebuildActive = ref(false)
// Telegram catalogue (0.4.2): the real audio tracks of the file (GET /movies/{id}/audio); null = not loaded / none known.
const catalogTracks = ref<AudioTrack[] | null>(null)
// Description card (0.4.2): 3-line preview, an arrow to expand it, then ↓ scrolls it to the very end.
const overviewExpanded = ref(false)
const OVERVIEW_PREVIEW_CHARS = 220
// The arrow shows for a long text, a multi-line text (> 3 line breaks) or a REAL overflow of the 3-line preview.
const overviewOverflows = ref(false)
const canToggleOverview = computed(() => {
  const text = overview.value.trim()
  return text.length > OVERVIEW_PREVIEW_CHARS || (text.match(/\n/g) ?? []).length > 3 || overviewOverflows.value
})
const audioOpen = ref(false)
const audioIndex = ref(0)
const audioTrack = ref<number | null>(null)
const audioLang = ref<string | null>(null)
const progress = ref<EpisodeProgress>({ watched: new Set(), last: null })

const isTorrent = computed(() => target.value?.src === 'torrent')
const isSeries = computed(() => target.value?.kind === 'tv' || target.value?.kind === 'series')
const ratingLabel = computed(() => (isTorrent.value ? 'TMDB' : 'Рейтинг'))

const seasons = computed(() => [...new Set(episodes.value.map(item => item.season))].sort((a, b) => a - b))
const activeSeason = computed(() => seasons.value[seasonIndex.value] ?? seasons.value[0] ?? null)
const seasonEpisodes = computed(() => episodes.value.filter(item => item.season === activeSeason.value))

/**
 * The Kinoteka record of this title. Torrent titles: the TMDB Kinoteka (`movie|tv:<tmdb>`). Telegram-catalogue
 * titles: the isolated catalogue Kinoteka by the catalogue UUID (`catalog:movie|series:<uuid>`), so the bookmark
 * works even when the title has no tmdb_id and always matches the flag on the poster.
 */
interface LibraryRef { source: 'torrent' | 'catalog'; kind: 'movie' | 'tv' | 'series'; id: number | string; wire: string; key: string }
const libraryRef = computed<LibraryRef | null>(() => {
  const current = target.value
  if (!current) return null
  if (current.src === 'torrent') return { source: 'torrent', kind: current.kind, id: Number(current.id), wire: `${current.kind}:${current.id}`, key: `${current.kind}:${current.id}` }
  const kind = current.kind === 'movie' ? 'movie' : 'series'
  return { source: 'catalog', kind, id: current.id, wire: `${kind}:${current.id}`, key: `catalog:${kind}:${current.id}` }
})

const actions = computed<DetailsAction[]>(() => [
  { id: 'watch', label: isSeries.value ? 'Смотреть' : 'Смотреть фильм', icon: 'play' },
  ...(libraryRef.value
    ? [{ id: 'bookmark' as const, label: saved.value ? 'В Кинотеке' : 'В Кинотеку', icon: (saved.value ? 'check' : 'bookmark') as TvIconName }]
    : []),
  ...(isTorrent.value ? [{ id: 'rebuild' as const, label: preparing.value && prepRebuildActive.value ? 'Пересобираем…' : 'Пересобрать источник', icon: 'refresh' as TvIconName, title: 'Пересобрать источник' }] : []),
])

function qualityRank(source: TorrentSource): number {
  const value = `${source.quality ?? ''} ${source.title}`.toLowerCase()
  if (/2160|4k|uhd/.test(value)) return 4
  if (/1080/.test(value)) return 3
  if (/720/.test(value)) return 2
  return 1
}

function sortSources(list: TorrentSource[]): TorrentSource[] {
  return [...list].sort((a, b) => qualityRank(b) - qualityRank(a) || (b.seeders ?? 0) - (a.seeders ?? 0))
}

const focusedEpisode = ref<DetailsEpisode | null>(null)

// ── Series progress: grey = watched, yellow = new, highlighted = where the viewer stopped (localStorage) ──
const pk = (episode: DetailsEpisode) => episodeProgressKey(episode.season, episode.number)
const isWatched = (episode: DetailsEpisode) => progress.value.watched.has(pk(episode))
const continueEpisode = computed<DetailsEpisode | null>(() => {
  if (!isSeries.value) return null
  const last = progress.value.last
  if (!last) return null
  const list = episodes.value
  const at = list.findIndex(item => pk(item) === last)
  if (at < 0) return null
  // A finished episode hands the highlight to the next one.
  return progress.value.watched.has(last) && list[at + 1] ? list[at + 1] : list[at]
})
const isCurrent = (episode: DetailsEpisode) => !!continueEpisode.value && pk(continueEpisode.value) === pk(episode)

/** Sources that hold the chosen episode (all of them for a film). */
const visibleSources = computed(() => {
  const episode = focusedEpisode.value ?? continueEpisode.value ?? seasonEpisodes.value[0] ?? null
  const list = target.value?.kind === 'tv' && episode
    ? sources.value.filter(source => !source.episodes?.length || source.episodes.some(item => item.season === episode.season && item.episode === episode.number))
    : sources.value
  return sortSources(list.filter(source => source.source_id))
})

// ── The site's watch panel (TorrentWatchPanel): quality chips, language chips, «Аудио», the chosen release line ──
interface Chip { id: string; label: string; available: boolean; active: boolean }
const QUALITY_BY_RANK: Record<number, string> = { 4: '2160p', 3: '1080p', 2: '720p', 1: '480p' }
type LanguageCode = 'ru' | 'uk' | 'en' | 'und'
const LANGUAGES: { code: LanguageCode; label: string }[] = [{ code: 'ru', label: 'RU' }, { code: 'uk', label: 'UA' }, { code: 'en', label: 'EN' }]
const UND_LANGUAGE: { code: LanguageCode; label: string } = { code: 'und', label: 'UND' }
/** «und» stands for a release whose audio language is not named. */
const speaks = (source: TorrentSource, code: string) => (code === 'und' ? !source.languages?.length : !!source.languages?.includes(code as never))

const selectedSource = computed(() => visibleSources.value.find(source => source.source_id === selectedSourceId.value) ?? null)
const selectedRank = computed(() => (selectedSource.value ? qualityRank(selectedSource.value) : 0))

function withRank(rank: number): TorrentSource[] {
  return visibleSources.value.filter(source => qualityRank(source) === rank)
}

const qualityChips = computed<Chip[]>(() => [4, 3, 2, 1].map((rank) => {
  const pool = withRank(rank)
  const sample = rank === selectedRank.value ? selectedSource.value : pool[0]
  const kind = sample?.source_type ?? ''
  return { id: `q:${rank}`, label: pool.length && kind ? `${QUALITY_BY_RANK[rank]} ${kind}` : QUALITY_BY_RANK[rank], available: pool.length > 0, active: rank === selectedRank.value }
}))

const languageChips = computed<Chip[]>(() => [...LANGUAGES, ...(visibleSources.value.some(source => speaks(source, 'und')) ? [UND_LANGUAGE] : [])].map(language => ({
  id: `l:${language.code}`,
  label: language.label,
  available: visibleSources.value.some(source => speaks(source, language.code)),
  active: !!selectedSource.value && speaks(selectedSource.value, language.code),
})))

/** The best release for a quality / language wish: ready first, then seeders; a missing wish is relaxed (language first). */
function pickSource(rank: number | null, language: string | null): TorrentSource | null {
  const fits = (source: TorrentSource, wantRank: number | null, wantLanguage: string | null) =>
    (!wantRank || qualityRank(source) === wantRank) && (!wantLanguage || speaks(source, wantLanguage))
  const best = (list: TorrentSource[]) => [...list].sort((a, b) => Number(b.state === 'ready') - Number(a.state === 'ready') || (b.seeders ?? 0) - (a.seeders ?? 0))[0] ?? null
  return best(visibleSources.value.filter(source => fits(source, rank, language)))
    ?? best(visibleSources.value.filter(source => fits(source, null, language)))
    ?? best(visibleSources.value.filter(source => fits(source, rank, null)))
}

function choose(source: TorrentSource | null, notice?: string) {
  if (!source?.source_id) return
  if (selectedSourceId.value !== source.source_id) { audioTrack.value = null; audioLang.value = null }
  selectedSourceId.value = source.source_id
  // 0.4.2: a running (non-rebuild) preparation belongs to ONE release. Another quality / voice stops it, so the
  // finished 2160p can never start the player in place of the chosen 1080p.
  if (preparing.value && !prepRebuild && prepTargetSourceId !== source.source_id) { stopPrep(); prep.value = null }
  // 0.4.3: a running rebuild has priority over following one release: picking a quality never
  // replaces the rebuild bar (and a rebuild already running on the server is resumed instead).
  if (!preparing.value && openedView?.rebuilding) resumeActivePrep()
  else if (!preparing.value && (source.state === 'queued' || source.state === 'loading')) followSource(source)
  showNotice(notice ?? `Выбрано: ${qualityLabel(source)}`)
}

// ── «Выбор аудиодорожки»: the tracks of the chosen release plus the other voice-overs of the same quality ──
const LANGUAGE_NAMES: Record<string, string> = { ru: 'Русский', uk: 'Украинский', en: 'Английский', und: 'Язык не указан' }

function trackName(track: ContainerAudioTrack): string {
  return track.title || LANGUAGE_NAMES[track.language] || `Аудио ${track.index}`
}

function channelsLabel(channels?: number | null): string {
  if (!channels) return ''
  return channels === 6 ? '5.1' : channels === 8 ? '7.1' : channels === 2 ? '2.0' : channels === 1 ? '1.0' : `${channels} кан.`
}

const CATALOG_LANGS: Record<string, 'ru' | 'uk' | 'en'> = { ru: 'ru', rus: 'ru', uk: 'uk', ukr: 'uk', ua: 'uk', en: 'en', eng: 'en' }

const audioOptions = computed<AudioOption[]>(() => {
  if (!isTorrent.value) {
    // Telegram catalogue: the real tracks of the file, or one honest default track (nothing invented).
    const tracks = catalogTracks.value ?? []
    if (!tracks.length) return [{ id: 'c:default', label: 'Дорожка по умолчанию', meta: 'Встроенная звуковая дорожка · другие дорожки — в плеере', active: true }]
    return tracks.map((item, position) => {
      const lang = CATALOG_LANGS[String(item.language ?? '').toLowerCase()]
      const track: ContainerAudioTrack = { index: item.track_index, language: lang ?? 'und', title: item.title, codec: item.codec, channels: item.channels }
      return {
        id: `c:${item.track_index}`,
        label: item.title || (lang ? LANGUAGE_NAMES[lang] : '') || `Дорожка ${position + 1}`,
        meta: [String(item.language ?? '').toUpperCase(), item.codec?.toUpperCase(), channelsLabel(item.channels)].filter(Boolean).join(' · '),
        active: audioTrack.value === null ? (item.is_default || (position === 0 && !tracks.some(other => other.is_default))) : audioTrack.value === item.track_index,
        track,
      }
    })
  }
  const current = selectedSource.value
  if (!current) return []
  const list: AudioOption[] = []
  const tracks = current.audio_tracks ?? []
  if (tracks.length) {
    tracks.forEach((track, position) => list.push({
      id: `t:${track.index}`,
      label: trackName(track),
      meta: [(LANGUAGES.find(item => item.code === track.language)?.label ?? track.language.toUpperCase()), track.codec?.toUpperCase(), channelsLabel(track.channels)].filter(Boolean).join(' · '),
      active: audioTrack.value === null ? position === 0 : audioTrack.value === track.index,
      track,
    }))
  } else {
    list.push({ id: `s:${current.source_id}`, label: voicesLabel(current) || 'Оригинал', meta: [`▲ ${current.seeders ?? 0} ${plural(current.seeders ?? 0, 'сид', 'сида', 'сидов')}`, sizeLabel(current.size_bytes)].filter(Boolean).join(' · '), active: true, sourceId: current.source_id ?? undefined })
  }
  for (const other of withRank(selectedRank.value)) {
    if (other.source_id === current.source_id) continue
    list.push({
      id: `s:${other.source_id}`,
      label: voicesLabel(other) || 'Оригинал',
      meta: [(other.languages ?? []).map(code => LANGUAGES.find(item => item.code === code)?.label ?? code).join(' '), `▲ ${other.seeders ?? 0} ${plural(other.seeders ?? 0, 'сид', 'сида', 'сидов')}`, sizeLabel(other.size_bytes)].filter(Boolean).join(' · '),
      active: false,
      sourceId: other.source_id ?? undefined,
    })
  }
  return list
})

function openAudio() {
  if (!audioOptions.value.length) { showNotice('Других звуковых дорожек нет'); return }
  audioIndex.value = Math.max(0, audioOptions.value.findIndex(option => option.active))
  audioOpen.value = true
  void scrollAudioIntoView()
}

async function loadCatalogAudio(id: string) {
  try {
    const list = await apiClient.getAudioTracks(id)
    catalogTracks.value = Array.isArray(list) ? list : []
  } catch { catalogTracks.value = [] }
}

function closeAudio() {
  audioOpen.value = false
  void nav.syncDom()
}

function pickAudio(index: number) {
  const option = audioOptions.value[index]
  if (!option) return
  if (option.track) {
    audioTrack.value = option.track.index
    audioLang.value = option.track.language === 'ru' || option.track.language === 'uk' || option.track.language === 'en' ? option.track.language : null
    showNotice(`Озвучка: ${option.label}`)
  } else if (option.sourceId && option.sourceId !== selectedSourceId.value) {
    const next = sources.value.find(source => source.source_id === option.sourceId)
    choose(next ?? null, `Озвучка: ${option.label}`)
  }
  closeAudio()
}

async function scrollAudioIntoView() {
  await nextTick()
  const focused = root.value?.querySelector<HTMLElement>('.tv-audio-option.is-focus')
  // The DOM focus moves into the popup too, so the first OK can never reach the button behind it.
  focused?.focus?.({ preventScroll: true })
  focused?.scrollIntoView?.({ block: 'nearest' })
}

function onAudioKey(event: KeyboardEvent) {
  const action = resolveTvKey(event)
  if (!action) return
  event.preventDefault()
  event.stopPropagation()
  const last = audioOptions.value.length - 1
  if (action === 'select') markTvSelectKey()
  if (action === 'up') audioIndex.value = Math.max(0, audioIndex.value - 1)
  else if (action === 'down') audioIndex.value = Math.min(last, audioIndex.value + 1)
  else if (action === 'select') pickAudio(audioIndex.value)
  else if (action === 'back') closeAudio()
  if (action === 'up' || action === 'down') void scrollAudioIntoView()
}

const selectedLine = computed(() => {
  const source = selectedSource.value
  if (!source) return ''
  const kind = source.source_type ? ` ${source.source_type}` : ''
  const size = sizeLabel(source.size_bytes)
  const seeds = source.seeders ?? 0
  return `✓ Выбрано: ${qualityLabel(source)}${kind} · ▲ ${seeds} ${plural(seeds, 'сид', 'сида', 'сидов')}${size ? ` · ${size}` : ''}`
})

/** Green while the swarm is healthy, amber under 5 seeders or when the release is degraded. */
const seedsLow = computed(() => {
  const source = selectedSource.value
  return !!source && ((source.seeders ?? 0) < 5 || source.health === 'degraded' || source.health === 'dead')
})

const readyLine = computed(() => {
  const source = selectedSource.value
  if (!source) return ''
  if (typeof source.start_ms === 'number') return `Готово: старт ${source.start_ms} мс`
  if (source.state === 'ready') return 'Готово к просмотру'
  if (source.state === 'loading') return `Готовится: ${Math.round((source.progress || 0) * (source.progress > 1 ? 1 : 100))}%`
  return 'Источник найден'
})

/** Under the poster: the live progress of a preparing torrent, otherwise the readiness line. */
const prepPercent = computed(() => {
  const item = prep.value
  if (!item) return 0
  // A release of the chosen quality / voice that is queued or loading reports its own live progress.
  const live = resolveSource(prepEpisode)
  const own = live && (live.state === 'queued' || live.state === 'loading') && typeof live.progress === 'number' && live.progress > 0 && live.progress < 100 && live.progress !== 1 ? live.progress : null
  const value = own ?? (typeof item.progress === 'number' ? item.progress : (PREP_PROGRESS[item.status] ?? 0))
  return Math.max(0, Math.min(100, Math.round(value > 0 && value <= 1 ? value * 100 : value)))
})
// 0.4.3: a rebuild names its steps «Ищем новую раздачу…» -> «Проверяем раздачу…» -> «Сохраняем на сервер…».
const prepText = computed(() => (prep.value ? (prepRebuildActive.value ? rebuildStageLabel(prep.value, prepPercent.value) : stageLabel(prep.value)) : '') || 'Подготовка…')

const catalogEpisode = computed(() => (isSeries.value ? (focusedEpisode.value ?? seasonEpisodes.value[0] ?? null) : null))
const catalogLine = computed(() => {
  const episode = catalogEpisode.value
  const bytes = episode ? (episode.sizeBytes ?? 0) : catalogSize.value
  const parts = ['✓ Источник: каталог KINOSOTA']
  if (episode) parts.push(`S${episode.season} · Серия ${episode.number}`)
  else if (catalogQuality.value) parts.push(catalogQuality.value)
  if (sizeLabel(bytes)) parts.push(sizeLabel(bytes))
  return parts.join(' · ')
})

// The order of the rows is the visual order from top to bottom: ↑ / ↓ never jump over a block.
const rows = computed<TvRow[]>(() => [
  { id: 'actions', size: status.value === 'ready' ? actions.value.length : 0 },
  ...(isTorrent.value && visibleSources.value.length
    ? [{ id: 'quality', size: qualityChips.value.length }, { id: 'language', size: languageChips.value.length + 1 }]
    : []),
  ...(!isTorrent.value && status.value === 'ready' ? [{ id: 'audio', size: 1 }] : []),
  { id: 'overview', size: status.value === 'ready' && canToggleOverview.value ? 1 : 0 },
  ...(isSeries.value ? [{ id: 'seasons', size: seasons.value.length }, { id: 'episodes', size: seasonEpisodes.value.length }] : []),
])

const notice = ref('')
let noticeTimer: ReturnType<typeof setTimeout> | undefined
function showNotice(text: string) {
  notice.value = text
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.value = '' }, 3500)
}

// ── Formatting ──
function qualityLabel(source: TorrentSource): string {
  const rank = qualityRank(source)
  const base = rank === 4 ? '4K' : rank === 3 ? '1080p' : rank === 2 ? '720p' : (source.quality || 'SD')
  return /hdr|dolby ?vision|\bdv\b/i.test(`${source.title} ${source.file_name ?? ''}`) ? `${base} HDR` : base
}

function sizeLabel(bytes: number): string {
  if (!(bytes > 0)) return ''
  const gb = bytes / 1024 ** 3
  return gb >= 1 ? `${gb.toFixed(1)} ГБ` : `${Math.round(bytes / 1024 ** 2)} МБ`
}

function voicesLabel(source: TorrentSource): string {
  if (source.voices?.length) return source.voices.slice(0, 3).join(', ')
  const names: Record<string, string> = { ru: 'Русский', uk: 'Украинский', en: 'Английский' }
  return (source.languages ?? []).map(lang => names[lang] ?? lang).join(', ')
}

const runtimeLabel = computed(() => {
  const minutes = runtime.value ?? 0
  if (!(minutes > 0)) return ''
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return h ? `${h} ч ${m} мин` : `${m} мин`
})

// ── Actions ──
function fitsEpisode(source: TorrentSource, episode?: DetailsEpisode | null): boolean {
  return !episode || !source.episodes?.length || source.episodes.some(item => item.season === episode.season && item.episode === episode.number)
}

/** The release that will play: the chosen one when it holds the episode, otherwise the best ready one. */
function resolveSource(episode?: DetailsEpisode | null): TorrentSource | null {
  const fit = sources.value.filter(source => source.source_id && fitsEpisode(source, episode))
  return fit.find(source => source.source_id === selectedSourceId.value)
    ?? sortSources(fit.filter(source => source.state === 'ready'))[0]
    ?? sortSources(fit.filter(source => source.state !== 'failed'))[0]
    ?? null
}

function pushPlayer(source: TorrentSource | null, episode?: DetailsEpisode | null) {
  const current = target.value
  if (!current || current.src !== 'torrent') return
  const withAudio = !!source?.source_id && source.source_id === selectedSourceId.value
  void router.push(tvPlayerLocation({
    src: 'torrent',
    kind: current.kind,
    id: current.id,
    ...(episode ? { season: episode.season, episode: episode.number } : {}),
    ...(source?.source_id ? { sourceId: source.source_id } : {}),
    ...(withAudio && audioLang.value ? { audioLang: audioLang.value } : {}),
    ...(withAudio && audioTrack.value !== null ? { audioTrack: audioTrack.value } : {}),
  }))
}

function play(choice: { episode?: DetailsEpisode } = {}) {
  const current = target.value
  if (!current) return
  if (current.src === 'catalog') {
    // Telegram catalogue: the file is ready, so it starts at once.
    if (current.kind === 'movie') {
      void router.push(tvPlayerLocation({
        src: 'catalog', kind: 'movie', id: current.id,
        ...(audioLang.value ? { audioLang: audioLang.value } : {}),
        ...(audioTrack.value !== null ? { audioTrack: audioTrack.value } : {}),
      }))
      return
    }
    const episode = choice.episode ?? continueEpisode.value ?? seasonEpisodes.value[0] ?? episodes.value[0]
    if (!episode?.episodeId) { showNotice('Серии ещё готовятся. Попробуйте чуть позже.'); return }
    void router.push(tvPlayerLocation({ src: 'catalog', kind: 'series', id: current.id, episodeId: episode.episodeId }))
    return
  }
  const episode = current.kind === 'tv' ? (choice.episode ?? focusedEpisode.value ?? continueEpisode.value ?? seasonEpisodes.value[0] ?? episodes.value[0]) : undefined
  const chosen = resolveSource(episode)
  if (preparing.value) {
    // A rebuild is left alone. A preparation of the SAME release and episode just gets the autoplay flag;
    // anything else (another quality / voice / episode) is stopped and the chosen release is prepared instead.
    if (prepRebuild) return
    const sameEpisode = (prepEpisode ? pk(prepEpisode) : '') === (episode ? pk(episode) : '')
    if (chosen?.source_id && chosen.source_id === prepTargetSourceId && sameEpisode) { prepAutoplay = true; showNotice('Готовим раздачу, запустим автоматически'); return }
    stopPrep()
  }
  // A release that is not ready yet is prepared first (the site's flow); the player opens by itself when it is.
  if (sourcesKnown.value && chosen?.state !== 'ready') { void startPrepare(episode); return }
  pushPlayer(chosen, episode)
}

// ── Torrent preparation: library → discover / prepare → poll every 2.5 s → the player ──
let prepGen = 0
let pollTimer: ReturnType<typeof setTimeout> | undefined
let prepEpisode: DetailsEpisode | null = null
let prepAutoplay = true
let prepRebuild = false
/** The release the running (non-rebuild) preparation is for: its completion never plays another one. */
let prepTargetSourceId: string | null = null
let prepPolls = 0
let prepDead = 0
const PREP_MAX_POLLS = 240
const prepared = new Set<string>()

/** Strict cancel: closing, leaving, another episode or a new run drop the poll and any late answer. */
function stopPrep() {
  prepGen++
  clearTimeout(pollTimer)
  pollTimer = undefined
  preparing.value = false
  prepRebuild = false
  prepTargetSourceId = null
  prepRebuildActive.value = false
}

/** The chosen release is already queued / loading on the server: show its live bar, never start the player by itself. */
function followSource(source: TorrentSource) {
  if (!source.source_id) return
  const gen = ++prepGen
  preparing.value = true
  prepEpisode = null
  prepAutoplay = false
  prepRebuild = false
  prepTargetSourceId = source.source_id
  prepRebuildActive.value = false
  prepPolls = 0
  prepDead = 0
  prep.value = { status: source.state === 'queued' ? 'queued' : 'loading', playable: false, progress: PREP_PROGRESS[source.state === 'queued' ? 'queued' : 'loading'] ?? 0 }
  clearTimeout(pollTimer)
  pollTimer = setTimeout(() => { void pollPrep(gen) }, PREP_POLL_MS)
}

/** 0.4.3: while a rebuild runs the old release may still report «ready»: the bar follows the rebuild, never 100%. */
function rebuildStatus(view: Pick<TorrentSourcesView, 'sources' | 'status'>): PrepStatusItem {
  if (view.status && isActiveStage(view.status)) return view.status
  const list = view.sources ?? []
  const moving = list.find(source => source.state === 'loading') ?? list.find(source => source.state === 'queued')
  const status = moving?.state === 'loading' ? 'loading' as const : 'queued' as const
  const own = typeof moving?.progress === 'number' && moving.progress > 0 && moving.progress < 100 ? moving.progress : null
  const progress = own === null ? PREP_PROGRESS[status] : Math.round(own <= 1 ? own * 100 : own)
  return { status, playable: false, progress }
}

/** The server is already preparing / rebuilding this title (also when somebody else started it). */
function serverBusy(view: Pick<TorrentSourcesView, 'sources' | 'status' | 'rebuilding' | 'discovering'> | null | undefined): boolean {
  if (!view) return false
  return !!view.rebuilding || !!view.discovering || isActiveStage(view.status)
    || (view.sources ?? []).some(source => source.state === 'queued' || source.state === 'loading')
}

function applySources(view: TorrentSourcesView) {
  sources.value = view.sources ?? []
  if (typeof view.in_library === 'boolean') viewInLibrary.value = view.in_library
  if (!sources.value.some(source => source.source_id === selectedSourceId.value)) {
    selectedSourceId.value = view.selected_source_id ?? sortSources(sources.value)[0]?.source_id ?? null
    audioTrack.value = null
    audioLang.value = null
  }
}

async function startPrepare(episode?: DetailsEpisode) {
  const current = target.value
  if (!current || current.src !== 'torrent') return
  const wanted = resolveSource(episode)
  if (preparing.value) {
    if (prepRebuild) return
    if (wanted?.source_id && wanted.source_id === prepTargetSourceId) { prepAutoplay = true; return }
    stopPrep()
  }
  const gen = ++prepGen
  preparing.value = true
  prepEpisode = episode ?? null
  prepAutoplay = true
  prepRebuild = false
  prepTargetSourceId = wanted?.source_id ?? null
  prepPolls = 0
  prepDead = 0
  prep.value = { status: 'queued', playable: false, progress: PREP_PROGRESS.queued }
  try {
    if (viewInLibrary.value === false && saved.value !== true) {
      const result = await libraryApi.set(current.kind, Number(current.id), true)
      if (gen !== prepGen) return
      saved.value = result.saved
      viewInLibrary.value = result.saved
      setLibraryKeySaved(`${current.kind}:${current.id}`, result.saved)
    }
    const chosen = resolveSource(episode)
    if (chosen?.source_id) { prepared.add(chosen.source_id); await torrentPlaybackApi.prepareSource(chosen.source_id) }
    else await torrentPlaybackApi.discover(current.kind, Number(current.id))
  } catch (error) {
    if (gen !== prepGen) return
    stopPrep()
    showNotice((error as { status?: number } | null)?.status === 401 ? 'Войдите в аккаунт: «Профиль» в меню ТВ.' : 'Не удалось запустить подготовку. Попробуйте ещё раз.')
    return
  }
  void pollPrep(gen)
}

async function pollPrep(gen: number) {
  const current = target.value
  if (gen !== prepGen || !current || current.src !== 'torrent') return
  try {
    const view = await torrentPlaybackApi.sources(current.kind, Number(current.id))
    if (gen !== prepGen) return
    applySources(view)
    if (prepRebuild && view.rebuilding) prep.value = rebuildStatus(view)
    else if (view.status) prep.value = view.status
    // A preparation bound to a release only ever completes THAT release (a finished 2160p must not start instead of 1080p).
    const bound = prepTargetSourceId ? sources.value.find(source => source.source_id === prepTargetSourceId && fitsEpisode(source, prepEpisode)) ?? null : null
    const found = prepTargetSourceId ? bound : resolveSource(prepEpisode)
    if (found?.state === 'ready' && !(prepRebuild && view.rebuilding)) { finishPrep(found); return }
    if (found?.source_id && !prepared.has(found.source_id) && (found.state === 'candidate' || found.state === 'failed')) {
      prepared.add(found.source_id)
      await torrentPlaybackApi.prepareSource(found.source_id).catch(() => undefined)
      if (gen !== prepGen) return
    }
    const stage = stageOf(view.status)
    prepDead = (stage === 'not_found' || stage === 'failed') && !found && !view.rebuilding ? prepDead + 1 : 0
  } catch { /* a missed poll is retried */ }
  prepPolls++
  if (prepDead >= 4 || prepPolls >= PREP_MAX_POLLS) {
    const label = prep.value ? stageLabel(prep.value) : ''
    stopPrep()
    showNotice(label || 'Источники пока не найдены. Попробуйте позже.')
    return
  }
  pollTimer = setTimeout(() => { void pollPrep(gen) }, PREP_POLL_MS)
}

function finishPrep(source: TorrentSource) {
  const autoplay = prepAutoplay
  const episode = prepEpisode
  if (source.source_id && source.source_id !== selectedSourceId.value) { selectedSourceId.value = source.source_id; audioTrack.value = null; audioLang.value = null }
  stopPrep()
  if (autoplay) pushPlayer(source, episode)
  else showNotice('Подобран новый источник: ' + [qualityLabel(source), source.source_type, voicesLabel(source)].filter(Boolean).join(', '))
}

const REBUILD_MESSAGES: Record<TorrentRebuildOutcome, string> = {
  rebuilding: 'Ищем и собираем лучший источник…',
  cooldown: 'Пересборка уже запущена, подождите несколько секунд',
  busy: 'Источник уже собирается, подождите немного',
  no_source: 'Источник пока не найден — попробуйте пересобрать чуть позже',
}

/** «Rebuild source»: the watched release looks dead, so the server buries it and assembles a new one; the card polls until it is ready. */
async function rebuildSource() {
  const current = target.value
  if (!current || current.src !== 'torrent' || preparing.value) return
  const gen = ++prepGen
  preparing.value = true
  prepEpisode = current.kind === 'tv' ? (focusedEpisode.value ?? continueEpisode.value ?? seasonEpisodes.value[0] ?? null) : null
  prepAutoplay = false
  prepRebuild = true
  prepRebuildActive.value = true
  prepPolls = 0
  prepDead = 0
  prep.value = { status: 'searching', playable: false, progress: PREP_PROGRESS.searching, label: REBUILD_MESSAGES.rebuilding }
  try {
    const { rebuild: outcome, ...fresh } = await torrentPlaybackApi.rebuild(current.kind, Number(current.id), selectedSourceId.value)
    if (gen !== prepGen) return
    applySources(fresh as TorrentSourcesView)
    if ((fresh as TorrentSourcesView).rebuilding) prep.value = rebuildStatus(fresh as TorrentSourcesView)
    else if ((fresh as TorrentSourcesView).status) prep.value = (fresh as TorrentSourcesView).status
    // `busy` / `cooldown` with a build already running on the server keeps the live bar going.
    if (outcome !== 'rebuilding' && !serverBusy(fresh as TorrentSourcesView)) {
      stopPrep()
      showNotice(REBUILD_MESSAGES[outcome] ?? REBUILD_MESSAGES.rebuilding)
      return
    }
    if (outcome === 'busy' || outcome === 'cooldown') showNotice(REBUILD_MESSAGES[outcome])
  } catch (error) {
    if (gen !== prepGen) return
    stopPrep()
    showNotice((error as { status?: number } | null)?.status === 401 ? 'Войдите в аккаунт: «Профиль» в меню ТВ.' : 'Не удалось пересобрать источник. Попробуйте ещё раз.')
    return
  }
  pollTimer = setTimeout(() => { void pollPrep(gen) }, PREP_POLL_MS)
}

async function toggleBookmark() {
  const record = libraryRef.value
  if (!record) return
  const next = !saved.value
  try {
    const result = record.source === 'catalog'
      ? await libraryApi.set(record.kind as 'movie' | 'series', record.id, next, 'catalog')
      : await libraryApi.set(record.kind as 'movie' | 'tv', record.id, next)
    saved.value = result.saved
    setLibraryKeySaved(record.key, result.saved)
    showNotice(result.saved ? 'Добавлено в Кинотеку' : 'Убрано из Кинотеки')
  } catch (error) {
    const code = (error as { status?: number } | null)?.status
    showNotice(code === 401 ? 'Войдите в аккаунт: «Профиль» в меню ТВ.' : 'Не удалось обновить Кинотеку. Попробуйте ещё раз.')
  }
}

function onSelect(selected: TvSelectTarget) {
  if (selected.area !== 'content') return
  if (selected.rowId === 'actions') {
    const action = actions.value[selected.index]
    if (action?.id === 'watch') play()
    else if (action?.id === 'bookmark') void toggleBookmark()
    else if (action?.id === 'rebuild') void rebuildSource()
    return
  }
  if (selected.rowId === 'audio') { openAudio(); return }
  if (selected.rowId === 'overview') { void toggleOverview(); return }
  if (selected.rowId === 'seasons') { seasonIndex.value = selected.index; return }
  if (selected.rowId === 'episodes') { const episode = seasonEpisodes.value[selected.index]; if (episode) play({ episode }); return }
  if (selected.rowId === 'quality') {
    const chip = qualityChips.value[selected.index]
    if (!chip?.available) { showNotice('Такого качества нет'); return }
    const language = LANGUAGES.find(item => selectedSource.value && speaks(selectedSource.value, item.code))?.code ?? null
    choose(pickSource(Number(chip.id.slice(2)), language))
    return
  }
  if (selected.rowId === 'language') {
    if (selected.index >= languageChips.value.length) { openAudio(); return }
    const chip = languageChips.value[selected.index]
    if (!chip?.available) { showNotice('Озвучка на этом языке не найдена'); return }
    choose(pickSource(selectedRank.value || null, chip.id.slice(2)))
    return
  }
}

function leave() {
  const back = (router.options.history.state as { back?: unknown } | undefined)?.back
  if (typeof back === 'string' && back.startsWith('/tv') && !back.startsWith('/tv/player') && !back.startsWith('/tv/details')) router.back()
  else void router.replace('/tv')
}

/** Measured while collapsed only: an expanded text always fits its own height. */
async function measureOverview() {
  await nextTick()
  if (overviewExpanded.value) return
  const el = root.value?.querySelector<HTMLElement>('[data-testid="tv-details-overview"]')
  overviewOverflows.value = !!el && el.scrollHeight > el.clientHeight + 1
}

async function toggleOverview() {
  if (!canToggleOverview.value) return
  overviewExpanded.value = !overviewExpanded.value
  await nav.syncDom()
  // A text taller than the screen is read from its first line: the card start stays in view, down pages on.
  if (overviewExpanded.value) root.value?.querySelector<HTMLElement>('[data-testid="tv-details-overview-card"]')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
}

/**
 * ↓ / ↑ on an expanded description page the card through in steps of ~40% of the screen until the very last line
 * is visible; only then (or at the top) the focus moves on. Returns true when the key was used for scrolling.
 */
function scrollOverview(action: 'up' | 'down'): boolean {
  if (!overviewExpanded.value || nav.currentRow.value?.id !== 'overview' || nav.area.value !== 'content') return false
  const box = root.value
  if (!box) return false
  const max = box.scrollHeight - box.clientHeight
  const step = Math.max(80, Math.round(box.clientHeight * 0.4))
  const move = (top: number) => {
    if (typeof box.scrollTo === 'function') box.scrollTo({ top, behavior: 'smooth' })
    else box.scrollTop = top
  }
  if (action === 'down' && box.scrollTop < max - 1) { move(Math.min(max, box.scrollTop + step)); return true }
  if (action === 'up') {
    const card = box.querySelector<HTMLElement>('[data-testid="tv-details-overview-card"]')
    const cardTop = card?.getBoundingClientRect().top ?? 0
    if (box.scrollTop > 0 && cardTop < 0) { move(Math.max(0, box.scrollTop - step)); return true }
  }
  return false
}

function onBack(): boolean {
  if (audioOpen.value) { closeAudio(); return true }
  if (preparing.value) { stopPrep(); showNotice('Подготовка остановлена'); return true }
  if (nav.currentRow.value && nav.currentRow.value.id !== 'actions') { nav.focusRow('actions', 0); return true }
  leave()
  return true
}

// Keys go to the audio popup while it is open, to the card otherwise (one listener, no leaks through the popup).
const nav = useTvNavigation({ rows, root, onSelect, onBack, listen: false })
function onKey(event: KeyboardEvent) {
  if (audioOpen.value) { onAudioKey(event); return }
  const action = resolveTvKey(event)
  if ((action === 'up' || action === 'down') && scrollOverview(action)) { event.preventDefault(); return }
  nav.onKeydown(event)
}

/** Moving along the seasons strip switches the episodes carousel; the focused episode filters the sources. */
watch(() => nav.focusKey.value, (key) => {
  if (!key) return
  if (key.startsWith('seasons:')) seasonIndex.value = Number(key.slice(8))
  if (key.startsWith('episodes:')) focusedEpisode.value = seasonEpisodes.value[Number(key.slice(9))] ?? null
  // Another season / episode than the one being prepared: cancel the poll.
  if (preparing.value && !prepRebuild && prepEpisode && (key.startsWith('seasons:') || (focusedEpisode.value && pk(focusedEpisode.value) !== pk(prepEpisode)))) stopPrep()
})

function focusedIndexOf(rowId: string): number {
  const row = nav.currentRow.value
  if (!row || row.id !== rowId) return -1
  const key = nav.focusKey.value ?? ''
  return Number(key.slice(key.lastIndexOf(':') + 1))
}

// ── Loading ──
function applyTorrent(detail: TorrentItem) {
  title.value = detail.title
  originalTitle.value = detail.original_title && detail.original_title !== detail.title ? detail.original_title : ''
  poster.value = detail.poster ?? ''
  backdrop.value = detail.backdrop ?? ''
  year.value = detail.year ?? null
  rating.value = detail.rating > 0 ? detail.rating : null
  genres.value = (detail.genres ?? []).map(g => g.name.slice(0, 1).toLocaleUpperCase('ru-RU') + g.name.slice(1))
  runtime.value = detail.runtime ?? null
  director.value = detail.director_list?.[0]?.name ?? detail.directors?.[0] ?? ''
  overview.value = detail.overview ?? ''
}

function torrentEpisodes(view: TorrentSourcesView | null, detail: TorrentItem | null): DetailsEpisode[] {
  const make = (season: number, number: number): DetailsEpisode => ({ key: `${season}-${number}`, season, number, title: `Серия ${number}` })
  if (view?.seasons?.length) return view.seasons.flatMap(season => season.episodes.map(item => make(season.season, item.episode)))
  if (view?.episodes?.length) return view.episodes.map(item => make(item.season, item.episode))
  return (detail?.season_list ?? []).filter(s => s.season > 0).flatMap(s => Array.from({ length: s.episodes }, (_, i) => make(s.season, i + 1)))
}

/** Opening a title that is already queued / loading / rebuilding on the server: the bar and the poll start by themselves. */
let openedView: TorrentSourcesView | null = null
function resumeActivePrep() {
  const view = openedView
  if (!view || preparing.value || !serverBusy(view)) return
  const gen = ++prepGen
  preparing.value = true
  prepEpisode = null
  prepAutoplay = false
  prepRebuild = !!view.rebuilding
  prepRebuildActive.value = prepRebuild
  const busyChosen = (view.sources ?? []).find(source => source.source_id === selectedSourceId.value && (source.state === 'queued' || source.state === 'loading'))
  prepTargetSourceId = !prepRebuild && busyChosen?.source_id ? busyChosen.source_id : null
  prepPolls = 0
  prepDead = 0
  prep.value = prepRebuild ? rebuildStatus(view) : (view.status ?? { status: 'searching', playable: false, progress: PREP_PROGRESS.searching })
  pollTimer = setTimeout(() => { void pollPrep(gen) }, PREP_POLL_MS)
}

async function load() {
  const current = target.value
  if (!current) { status.value = 'error'; return }
  status.value = 'loading'
  try {
    if (current.src === 'torrent') {
      const [detail, view, membership] = await Promise.allSettled([
        torrentsApi.detail(current.kind, current.id),
        torrentPlaybackApi.sources(current.kind, Number(current.id)),
        libraryApi.membership([`${current.kind}:${current.id}`]),
      ])
      if (detail.status !== 'fulfilled') throw detail.reason
      applyTorrent(detail.value)
      const sourcesView = view.status === 'fulfilled' ? view.value : null
      sources.value = sourcesView?.sources ?? []
      openedView = sourcesView
      sourcesKnown.value = !!sourcesView
      viewInLibrary.value = typeof sourcesView?.in_library === 'boolean' ? sourcesView.in_library : null
      selectedSourceId.value = sourcesView?.selected_source_id ?? sortSources(sources.value)[0]?.source_id ?? null
      if (current.kind === 'tv') episodes.value = torrentEpisodes(sourcesView, detail.value)
      saved.value = membership.status === 'fulfilled' ? membership.value.saved.includes(`${current.kind}:${current.id}`) : null
      if (saved.value !== null) setLibraryKeySaved(`${current.kind}:${current.id}`, saved.value)
    } else if (current.kind === 'movie') {
      const movie = await apiClient.getMovie(current.id)
      title.value = movie.title
      originalTitle.value = movie.original_title && movie.original_title !== movie.title ? movie.original_title : ''
      poster.value = posterUrl(movie.poster) ?? ''
      backdrop.value = movie.backdrop || ''
      year.value = movie.year ?? null
      rating.value = movie.rating && movie.rating > 0 ? movie.rating : null
      genres.value = (movie.genres ?? []).map(g => g.name)
      runtime.value = movie.runtime ?? null
      overview.value = movie.overview ?? ''
      catalogQuality.value = movie.quality ?? ''
      catalogSize.value = movie.file_size ?? 0
      void loadCatalogAudio(current.id)
    } else {
      const series = await apiClient.getSeriesDetail(current.id)
      title.value = series.title
      originalTitle.value = series.original_title && series.original_title !== series.title ? series.original_title : ''
      poster.value = posterUrl(series.poster_url) ?? ''
      backdrop.value = series.backdrop_url || ''
      year.value = series.year ?? null
      rating.value = series.rating && series.rating > 0 ? series.rating : null
      genres.value = (series.genres ?? []).map(g => g.name)
      overview.value = series.overview ?? ''
      episodes.value = [...series.seasons]
        .sort((a, b) => a.season_number - b.season_number)
        .flatMap(season => [...season.episodes]
          .filter(item => item.is_playable !== false)
          .sort((a, b) => a.episode_number - b.episode_number)
          .map(item => ({ key: item.id, season: season.season_number, number: item.episode_number, title: item.title || `Серия ${item.episode_number}`, episodeId: item.id, sizeBytes: item.file_size ?? 0 })))
    }
    const record = libraryRef.value
    if (current.src === 'catalog' && record) {
      try {
        const membership = await libraryApi.membership([record.wire], 'catalog')
        saved.value = membership.saved.includes(record.wire)
        setLibraryKeySaved(record.key, saved.value)
      } catch { saved.value = null }
    }
    if (isSeries.value) progress.value = readEpisodeProgress(seriesProgressKey(current))
    status.value = 'ready'
    void measureOverview()
    if (current.src === 'torrent') resumeActivePrep()
    const resume = continueEpisode.value
    if (resume) {
      const season = seasons.value.indexOf(resume.season)
      if (season >= 0) seasonIndex.value = season
      focusedEpisode.value = resume
      // Open on the episode to continue: its season is shown and the carousel scrolls to it.
      nav.focusRow('episodes', Math.max(0, seasonEpisodes.value.findIndex(item => pk(item) === pk(resume))))
    } else {
      nav.focusRow('actions', 0)
    }
    // The first OK must land on the card, not on a stale layer: the DOM focus follows the model at once.
    void nav.syncDom()
  } catch {
    status.value = 'error'
  }
}

watch(overview, () => { void measureOverview() })

onMounted(() => {
  document.documentElement.classList.add('tv-mode')
  window.addEventListener('keydown', onKey)
  void load()
})

onBeforeUnmount(() => {
  stopPrep()
  window.removeEventListener('keydown', onKey)
  clearTimeout(noticeTimer)
  document.documentElement.classList.remove('tv-mode')
})

defineExpose({ load, play })
</script>

<template>
  <div ref="root" class="tv-details" data-testid="tv-details">
    <img v-if="backdrop || poster" class="tv-details-bg" :class="{ blur: !backdrop }" :src="backdrop || poster" alt="" />
    <div class="tv-details-shade" aria-hidden="true" />

    <p v-if="status === 'loading'" class="tv-details-status" data-testid="tv-details-loading">Загружаем…</p>
    <section v-else-if="status === 'error'" class="tv-details-status" role="alert" data-testid="tv-details-error">
      <h2>Не удалось загрузить карточку</h2>
      <p>Нажмите «Назад», чтобы вернуться в каталог.</p>
    </section>

    <div v-else class="tv-details-body">
      <div class="tv-details-top">
        <div class="tv-details-poster-col">
          <img v-if="poster" class="tv-details-poster" :src="poster" alt="" />
          <!-- Under the poster: live preparation progress (torrents) or the readiness line. -->
          <div v-if="isTorrent && preparing" class="tv-details-prep" role="progressbar" :aria-valuenow="prepPercent" aria-valuemin="0" aria-valuemax="100" data-testid="tv-details-progress">
            <div class="tv-details-prep-head"><span data-testid="tv-details-progress-label">{{ prepText }}</span><span data-testid="tv-details-progress-percent">{{ prepPercent }}%</span></div>
            <div class="tv-details-prep-track" aria-hidden="true"><div class="tv-details-prep-fill" :style="{ width: `${prepPercent}%` }" /></div>
          </div>
          <p v-else-if="isTorrent && readyLine" class="tv-details-ready" data-testid="tv-details-ready">{{ readyLine }}</p>
          <p v-else-if="!isTorrent" class="tv-details-ready" data-testid="tv-details-catalog-ready">Готово к просмотру</p>
        </div>
        <div class="tv-details-info">
          <h1 data-testid="tv-details-title">{{ title }}</h1>
          <p v-if="originalTitle" class="tv-details-original">{{ originalTitle }}</p>
          <p class="tv-details-facts" data-testid="tv-details-facts">
            <span v-if="rating" class="tv-details-rating">★ {{ rating.toFixed(1) }} <small>{{ ratingLabel }}</small></span>
            <span v-if="year">{{ year }}</span>
            <span v-if="runtimeLabel">{{ runtimeLabel }}</span>
            <span v-if="genres.length">{{ genres.slice(0, 3).join(', ') }}</span>
          </p>
          <p v-if="director" class="tv-details-director">Режиссёр: {{ director }}</p>
          <div class="tv-details-actions">
            <button
              v-for="(action, index) in actions"
              :key="action.id"
              type="button"
              class="tv-details-btn"
              :class="{ primary: action.id === 'watch', busy: action.id === 'rebuild' && preparing, 'tv-focused': nav.isFocused('actions', index) }"
              :title="action.title"
              :aria-label="action.title ?? action.label"
              :data-tv-key="`actions:${index}`"
              :data-testid="`tv-details-${action.id}`"
              @click="onSelect({ area: 'content', rowId: 'actions', index })"
            >
              <TvIcon v-if="action.icon" class="tv-details-btn-icon" :name="action.icon" size="1.2em" />
              <span class="tv-details-btn-label">{{ action.label }}</span>
            </button>
          </div>
          <div v-if="isTorrent" class="tv-details-panel" data-testid="tv-details-panel">
            <p v-if="selectedLine" class="tv-details-selected" :class="seedsLow ? 'low' : 'ok'" data-testid="tv-details-selected">{{ selectedLine }}</p>
            <p v-else class="tv-details-muted" data-testid="tv-details-no-sources">Раздачи ещё подбираются: «Смотреть» запустит лучшую доступную.</p>
            <template v-if="visibleSources.length">
              <div class="tv-details-pillrow" data-testid="tv-details-quality">
                <span class="tv-details-pill-label">КАЧЕСТВО</span>
                <button
                  v-for="(chip, index) in qualityChips"
                  :key="chip.id"
                  type="button"
                  class="tv-details-pill"
                  :class="{ active: chip.active, off: !chip.available, 'tv-focused': nav.isFocused('quality', index) }"
                  :data-tv-key="`quality:${index}`"
                  :data-testid="`tv-details-${chip.id.replace(':', '-')}`"
                  @click="onSelect({ area: 'content', rowId: 'quality', index })"
                >{{ chip.label }}</button>
              </div>
              <div class="tv-details-pillrow" data-testid="tv-details-language">
                <span class="tv-details-pill-label">ЯЗЫК</span>
                <button
                  v-for="(chip, index) in languageChips"
                  :key="chip.id"
                  type="button"
                  class="tv-details-pill"
                  :class="{ active: chip.active, off: !chip.available, 'tv-focused': nav.isFocused('language', index) }"
                  :data-tv-key="`language:${index}`"
                  :data-testid="`tv-details-${chip.id.replace(':', '-')}`"
                  @click="onSelect({ area: 'content', rowId: 'language', index })"
                ><TvFlag :code="chip.id.slice(2)" />{{ chip.label }}</button>
                <button
                  type="button"
                  class="tv-details-pill"
                  :class="{ 'tv-focused': nav.isFocused('language', languageChips.length) }"
                  :data-tv-key="`language:${languageChips.length}`"
                  data-testid="tv-details-audio"
                  @click="onSelect({ area: 'content', rowId: 'language', index: languageChips.length })"
                ><TvIcon name="audio" size="1.1em" /> <span>Аудио</span></button>
              </div>
            </template>
          </div>
          <div v-else class="tv-details-panel" data-testid="tv-details-catalog-panel">
            <p class="tv-details-selected" data-testid="tv-details-catalog-selected">{{ catalogLine }}</p>
            <!-- Same panel as the torrent card: the button opens the same popup with the real tracks of the file (0.4.2). -->
            <div class="tv-details-pillrow">
              <span class="tv-details-pill-label">ЗВУК</span>
              <button
                type="button"
                class="tv-details-pill"
                :class="{ active: audioTrack !== null, 'tv-focused': nav.isFocused('audio', 0) }"
                data-tv-key="audio:0"
                data-testid="tv-details-catalog-audio"
                @click="onSelect({ area: 'content', rowId: 'audio', index: 0 })"
              ><TvIcon name="audio" size="1.1em" /> <span>Аудио</span></button>
            </div>
          </div>
          <div v-if="overview" class="tv-details-overview-card" data-testid="tv-details-overview-card">
            <p class="tv-details-overview" :class="{ expanded: overviewExpanded }" data-testid="tv-details-overview">{{ overview }}</p>
            <button
              v-if="canToggleOverview"
              type="button"
              class="tv-details-pill tv-details-overview-toggle"
              :class="{ 'tv-focused': nav.isFocused('overview', 0) }"
              data-tv-key="overview:0"
              data-testid="tv-details-overview-toggle"
              :aria-expanded="overviewExpanded"
              @click="onSelect({ area: 'content', rowId: 'overview', index: 0 })"
            ><TvIcon :name="overviewExpanded ? 'chevron-up' : 'chevron-down'" size="1.2em" /> <span>{{ overviewExpanded ? 'Свернуть' : 'Развернуть описание' }}</span></button>
          </div>
        </div>
      </div>

      <section v-if="isSeries && seasons.length" class="tv-details-strip" aria-label="Сезоны" data-testid="tv-details-seasons">
        <button
          v-for="(season, index) in seasons"
          :key="season"
          type="button"
          class="tv-details-chip"
          :class="{ active: index === seasonIndex, 'tv-focused': nav.isFocused('seasons', index) }"
          :data-tv-key="`seasons:${index}`"
          :data-testid="`tv-details-season-${season}`"
          @click="seasonIndex = index"
        >
          Сезон {{ season }}
        </button>
      </section>

      <section v-if="isSeries" class="tv-details-carousel" aria-label="Серии" data-testid="tv-details-episodes">
        <p v-if="!seasonEpisodes.length" class="tv-details-muted">Серии этого сезона ещё готовятся.</p>
        <button
          v-for="(episode, index) in seasonEpisodes"
          :key="episode.key"
          type="button"
          class="tv-details-episode"
          :class="{ watched: isWatched(episode), current: isCurrent(episode), fresh: !isWatched(episode) && !isCurrent(episode), 'tv-focused': nav.isFocused('episodes', index) }"
          :data-tv-key="`episodes:${index}`"
          :data-testid="`tv-details-episode-${episode.season}-${episode.number}`"
          @click="play({ episode })"
        >
          <span class="tv-details-frame" :style="backdrop ? { backgroundImage: `url('${backdrop}')` } : undefined">
            <span v-if="isCurrent(episode)" class="tv-details-ep-play" aria-hidden="true"><TvIcon name="play" size="1em" /></span>
            <span class="tv-details-ep-num">{{ episode.number }}</span>
          </span>
          <span class="tv-details-ep-title">{{ episode.title }}</span>
        </button>
      </section>

    </div>

    <div v-if="audioOpen" class="tv-audio-modal" role="dialog" aria-modal="true" aria-label="Выбор аудиодорожки" data-testid="tv-audio-modal" @click.self="closeAudio">
      <div class="tv-audio-card">
        <h2>Выбор аудиодорожки</h2>
        <ul class="tv-audio-list">
          <li v-for="(option, index) in audioOptions" :key="option.id">
            <button
              type="button"
              class="tv-audio-option"
              :class="{ active: option.active, 'is-focus': index === audioIndex }"
              data-testid="tv-audio-option"
              @click="pickAudio(index)"
            >
              <span class="tv-audio-mark" aria-hidden="true">{{ option.active ? '✓' : '' }}</span>
              <span class="tv-audio-name">{{ option.label }}</span>
              <span v-if="option.meta" class="tv-audio-meta">{{ option.meta }}</span>
            </button>
          </li>
        </ul>
        <p class="tv-audio-hint">↑/↓ — выбрать · OK — применить · Назад — закрыть</p>
      </div>
    </div>

    <p v-if="notice" class="tv-details-notice" role="status" aria-live="polite" data-testid="tv-notice">{{ notice }}</p>
    <p class="tv-details-hint">OK — выбрать · ↑/↓ — разделы · Назад — в каталог</p>
  </div>
</template>

<style scoped>
.tv-details {
  position: fixed;
  inset: 0;
  z-index: 250;
  overflow-x: hidden;
  overflow-y: auto;
  background: #07080b;
  color: #f5f5f7;
  scrollbar-width: none;
}

.tv-details::-webkit-scrollbar { display: none; }

.tv-details-bg {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.tv-details-bg.blur { filter: blur(30px) brightness(0.6); transform: scale(1.15); }

.tv-details-shade {
  position: fixed;
  inset: 0;
  background:
    linear-gradient(90deg, rgba(7, 8, 11, 0.97) 0%, rgba(7, 8, 11, 0.75) 45%, rgba(7, 8, 11, 0.25) 100%),
    linear-gradient(0deg, rgba(7, 8, 11, 0.95) 0%, rgba(7, 8, 11, 0) 60%);
}

.tv-details-body, .tv-details-status { position: relative; padding: 8vh 5vw 14vh; }
.tv-details-top { display: flex; gap: 3vw; align-items: flex-start; }
.tv-details-poster { width: 16vw; max-width: 340px; aspect-ratio: 2 / 3; object-fit: cover; border-radius: 18px; box-shadow: 0 30px 80px rgba(0, 0, 0, 0.6); }
.tv-details-poster-col { display: flex; flex: none; flex-direction: column; gap: 1.2vh; width: 16vw; max-width: 340px; }
.tv-details-poster-col .tv-details-poster { width: 100%; }
.tv-details-poster-col .tv-details-ready { margin: 0; text-align: center; }
.tv-details-prep { display: flex; flex-direction: column; gap: 0.8vh; color: #cbd5e1; font-size: clamp(13px, 0.85vw, 22px); font-weight: 700; }
.tv-details-prep-head { display: flex; justify-content: space-between; gap: 0.8vw; }
.tv-details-prep-track { height: clamp(6px, 0.6vh, 12px); overflow: hidden; border-radius: 999px; background: rgba(255, 255, 255, 0.14); }
.tv-details-prep-fill { height: 100%; border-radius: inherit; background: linear-gradient(90deg, #4caf7d, #e8a030); transition: width 0.4s ease; }
.tv-details-info { max-width: 56vw; }
.tv-details-info h1 { margin: 0; font-size: clamp(34px, 3.2vw, 86px); font-weight: 900; line-height: 1.05; }
.tv-details-original { margin: 0.8vh 0 0; color: #9ca3af; font-size: clamp(16px, 1.1vw, 28px); }
.tv-details-facts { display: flex; flex-wrap: wrap; gap: 1.4vw; margin: 2vh 0 1vh; color: #e5e7eb; font-size: clamp(16px, 1.1vw, 28px); font-weight: 700; }
.tv-details-rating { color: #f4d45e; }
.tv-details-rating small { color: #9ca3af; font-weight: 600; }
.tv-details-director { margin: 0 0 1.4vh; color: #cbd5e1; font-size: clamp(15px, 1vw, 26px); }
/* 0.4.2: the description sits on a calm glass plate: readable over any backdrop frame, 3-line preview + arrow. */
.tv-details-overview-card {
  margin-top: 2.4vh;
  padding: 1.8vh 1.4vw;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 16px;
  background: rgba(10, 14, 22, 0.78);
  -webkit-backdrop-filter: blur(18px) saturate(135%);
  backdrop-filter: blur(18px) saturate(135%);
}
.tv-details-overview { display: -webkit-box; margin: 0; overflow: hidden; color: #eef2f7; font-size: clamp(16px, 1.05vw, 27px); line-height: 1.55; white-space: pre-line; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.tv-details-overview.expanded { display: block; overflow: visible; -webkit-line-clamp: unset; }
.tv-details-overview-toggle { margin-top: 1.4vh; }
.tv-details-actions { display: flex; gap: 1.2vw; }

.tv-details-btn, .tv-details-chip, .tv-details-pill {
  border: 3px solid transparent;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.09);
  color: #e5e7eb;
  font: inherit;
  font-weight: 800;
  cursor: pointer;
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}

.tv-details-btn { padding: 1.4vh 2vw; font-size: clamp(17px, 1.2vw, 30px); }
.tv-details-btn.primary { background: #f4d45e; color: #0d0e12; }
.tv-details-chip { padding: 1vh 1.6vw; font-size: clamp(15px, 1vw, 26px); }
.tv-details-chip.active { background: rgba(244, 212, 94, 0.18); color: #f4d45e; }

.tv-focused {
  border-color: #00d2ff !important;
  box-shadow: 0 0 0 4px rgba(0, 210, 255, 0.25), 0 0 32px rgba(0, 210, 255, 0.6);
  transform: scale(1.05);
}

.tv-details-strip { display: flex; gap: 1vw; margin-top: 5vh; overflow-x: auto; scrollbar-width: none; padding: 1vh 0.4vw; }
.tv-details-carousel { display: flex; gap: 1.4vw; margin-top: 2vh; padding: 1.6vh 0.4vw; overflow-x: auto; scrollbar-width: none; }
.tv-details-episode { flex: none; width: 18vw; padding: 0; border: 3px solid transparent; border-radius: 16px; background: transparent; color: #e5e7eb; font: inherit; text-align: left; cursor: pointer; transition: transform 0.15s ease, box-shadow 0.15s ease; }
.tv-details-frame { position: relative; display: block; aspect-ratio: 16 / 9; border-radius: 13px; background: #1a1f2e center/cover no-repeat; overflow: hidden; }
.tv-details-ep-num { position: absolute; left: 12px; bottom: 8px; font-size: clamp(26px, 2vw, 54px); font-weight: 900; text-shadow: 0 4px 18px rgba(0, 0, 0, 0.8); }
.tv-details-ep-title { display: block; padding: 1vh 0.4vw 0; font-size: clamp(14px, 0.95vw, 24px); font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.tv-details-panel { margin-top: 2.4vh; }
.tv-details-selected.ok { color: #4ade80; }
.tv-details-selected.low { color: #f59e0b; }
.tv-details-selected { margin: 0 0 0.6vh; color: #f4d45e; font-size: clamp(15px, 1vw, 26px); font-weight: 700; }
.tv-details-ready { margin: 0 0 1.2vh; color: #4ade80; font-size: clamp(13px, 0.85vw, 22px); font-weight: 700; }
.tv-details-pillrow { display: flex; align-items: center; flex-wrap: wrap; gap: 0.8vw; margin-top: 1.2vh; }
.tv-details-pill-label { min-width: 7vw; color: #94a3b8; font-size: clamp(12px, 0.8vw, 20px); font-weight: 800; letter-spacing: 0.12em; }
.tv-details-pill { padding: 0.8vh 1.3vw; font-size: clamp(14px, 0.95vw, 24px); }
.tv-details-pill.active { background: rgba(244, 212, 94, 0.18); color: #f4d45e; }
.tv-details-pill.off { opacity: 0.4; text-decoration: line-through; }
.tv-details-pill.off-static { opacity: 0.4; cursor: default; }
.tv-details-pill { display: inline-flex; align-items: center; gap: 0.4em; }
.tv-details-btn.busy { opacity: 0.7; }
/* Three text buttons (+ optional HD) must wrap, never run past the right edge of the screen. */
.tv-details-actions { flex-wrap: wrap; }

/* Episodes: grey = watched, yellow = new, framed + play mark = where to continue. */
.tv-details-episode.watched { opacity: 0.55; }
.tv-details-episode.watched .tv-details-frame { filter: grayscale(1); }
.tv-details-episode.fresh .tv-details-frame { box-shadow: inset 0 0 0 100vmax rgba(244, 212, 94, 0.14), inset 0 0 0 2px rgba(244, 212, 94, 0.5); }
.tv-details-episode.fresh .tv-details-ep-num { color: #f4d45e; }
.tv-details-episode.current { border-color: #f4d45e; background: rgba(244, 212, 94, 0.16); }
.tv-details-episode.current .tv-details-frame { box-shadow: inset 0 0 0 3px #f4d45e; }
.tv-details-ep-play { position: absolute; top: 8px; left: 10px; color: #f4d45e; font-size: clamp(16px, 1.2vw, 30px); text-shadow: 0 2px 10px rgba(0, 0, 0, 0.9); }

.tv-audio-modal { position: fixed; z-index: 400; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(4, 5, 8, 0.78); }
.tv-audio-card { width: min(46vw, 900px); max-height: 80vh; display: flex; flex-direction: column; padding: 3vh 2.4vw; border: 2px solid rgba(255, 255, 255, 0.14); border-radius: 22px; background: #11131a; box-shadow: 0 30px 90px rgba(0, 0, 0, 0.7); }
.tv-audio-card h2 { margin: 0 0 2vh; font-size: clamp(22px, 1.8vw, 48px); font-weight: 900; }
.tv-audio-list { margin: 0; padding: 0.4vh 0.3vw; overflow-y: auto; list-style: none; scrollbar-width: none; }
.tv-audio-option { display: flex; align-items: baseline; gap: 1vw; width: 100%; margin-bottom: 1vh; padding: 1.2vh 1.2vw; border: 3px solid transparent; border-radius: 14px; background: rgba(255, 255, 255, 0.07); color: #e5e7eb; font: inherit; font-size: clamp(16px, 1.15vw, 30px); font-weight: 700; text-align: left; cursor: pointer; }
.tv-audio-option.active { color: #f4d45e; }
.tv-audio-option.is-focus { border-color: #00d2ff; box-shadow: 0 0 0 4px rgba(0, 210, 255, 0.25), 0 0 28px rgba(0, 210, 255, 0.5); }
.tv-audio-mark { width: 1.4em; flex: none; color: #4ade80; }
.tv-audio-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tv-audio-meta { flex: none; color: #9ca3af; font-size: 0.8em; font-weight: 600; }
.tv-audio-hint { margin: 1.6vh 0 0; color: #6b7280; font-size: clamp(12px, 0.8vw, 20px); }

.tv-details-muted { color: #9ca3af; font-size: clamp(15px, 1vw, 26px); }

.tv-details-notice { position: fixed; z-index: 30; right: 4vw; bottom: 8vh; margin: 0; padding: 1.4vh 1.6vw; border-radius: 14px; background: rgba(17, 19, 26, 0.95); color: #fff; font-size: clamp(16px, 1.1vw, 28px); font-weight: 700; }
.tv-details-hint { position: fixed; left: 5vw; bottom: 3vh; margin: 0; color: #6b7280; font-size: clamp(13px, 0.85vw, 22px); }

.tv-details-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.6em;
}

.tv-details-btn.tv-focused .tv-details-btn-icon {
  filter: drop-shadow(0 0 6px rgba(0, 210, 255, 0.9));
}
</style>
