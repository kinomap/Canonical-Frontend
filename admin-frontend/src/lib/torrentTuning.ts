/**
 * 0.4.9 — elastic NVMe/RAM cache of a torrent node (kinomap-node >= 2.0.0,
 * embedded libtorrent). Presentation helpers only: every number (presets,
 * limits, notes, apply state) is computed by the backend
 * (application/torrent_node_tuning.py) for THIS node's hardware; the client
 * never re-derives a profile, it only explains and formats it.
 */

export type TuningMode = 'min' | 'mid' | 'max' | 'custom'
export type PresetMode = 'min' | 'mid' | 'max'

export interface TuningParams {
  cache_quota_gb: number
  ram_budget_mb: number
  max_active: number
  connections_limit: number
  idle_keep_seconds: number
  warm_start_mb: number
  warm_tail_mb: number
  warm_next_episode: boolean
  warm_next_mb: number
  warm_concurrency: number
}

export type NumericKey = Exclude<keyof TuningParams, 'warm_next_episode'>

export interface Limit { min: number; max: number; step: number; unit: string }

export interface TuningHardware {
  cpu_cores: number
  ram_total_mb: number
  ram_available_mb: number | null
  worker_limit_mb: number
  ceiling_mb: number
  cache_ok: boolean
  disk_total_gb: number
  disk_free_gb: number
  cache_used_gb: number
  disk_kind: 'nvme' | 'ssd' | 'hdd' | 'unknown'
  read_iops: number | null
  os_reserve_mb: number
  services_reserve_mb: number
  worker_runtime_mb: number
  fs_reserve_gb: number
  cache_room_gb: number
  recommended_worker_limit_mb: number
}

export interface TuningView {
  node_id: string
  profile: string
  engine: string
  supported: boolean
  min_node_version: string
  node_version: string | null
  worker_version?: string | null
  hardware: TuningHardware | null
  cache: Record<string, any> | null
  streams: Record<string, any> | null
  presets: Record<PresetMode, { params: TuningParams; readahead_mb: number }> | null
  limits: Record<NumericKey, Limit> | null
  notes: string[]
  desired: { mode: TuningMode; origin?: string; params: TuningParams; revision: number; purge_generation?: number; updated_at?: string; updated_by?: string } | null
  reported: { revision: number | null; mode: string | null; state: string | null; error?: string | null; applied?: Record<string, any>; clamped?: Record<string, { requested: number | null; applied: number | null; reason: string | null }>; restart_required?: string[]; purge_generation?: number | null } | null
  status: { state: string; purge_pending: boolean; heartbeat_age_seconds: number | null }
  redeploy_required: boolean
  recommendations_changed?: boolean
}

export const PRESET_MODES: PresetMode[] = ['min', 'mid', 'max']

export const PARAM_KEYS: (keyof TuningParams)[] = [
  'cache_quota_gb', 'ram_budget_mb', 'max_active', 'connections_limit', 'idle_keep_seconds',
  'warm_start_mb', 'warm_tail_mb', 'warm_next_episode', 'warm_next_mb', 'warm_concurrency',
]

export const NUMERIC_KEYS = PARAM_KEYS.filter(k => k !== 'warm_next_episode') as NumericKey[]

export const MODE_META: Record<TuningMode, { title: string; subtitle: string; help: string }> = {
  min: {
    title: 'Min', subtitle: 'Безопасный',
    help: 'Базовый режим, включается автоматически сразу после установки ноды. Небольшая квота NVMe (≤ 25 % доступного места, не больше 16 ГиБ), 60 % потолка памяти движка, без префетча следующей серии. Работает даже на VPS с 3–4 ГиБ RAM без риска OOM и переполнения диска.',
  },
  mid: {
    title: 'Mid', subtitle: 'Комфортный',
    help: 'Рекомендуемый режим для постоянной работы: настоящий NVMe-кэш (≤ 50 % доступного места), 75 % потолка памяти, шире окно чтения, прогрев следующей серии. Запас для ОС, Docker и всплесков нагрузки остаётся большим.',
  },
  max: {
    title: 'Max', subtitle: 'Максимум с резервом',
    help: 'Максимум, который даёт это железо, но всегда с защитным резервом: бюджет движка не больше 85 % потолка памяти, квота кэша не больше 80 % от (свободно + уже в кэше − резерв ФС). Никогда 100 % RAM или диска.',
  },
  custom: {
    title: 'Custom', subtitle: 'Свои значения',
    help: 'Ручная настройка каждого параметра. Сервер проверяет значения по пределам, рассчитанным для железа этой ноды (верхняя граница ресурсов — режим Max), и не даст сохранить опасную конфигурацию.',
  },
}

export const PARAM_META: Record<keyof TuningParams, { label: string; help: string }> = {
  cache_quota_gb: {
    label: 'Квота NVMe-кэша',
    help: 'Сколько места на томе кэша могут занимать скачанные релизы. При превышении удаляются самые давно просмотренные (LRU); то, что смотрят прямо сейчас, не удаляется. 0 — без долгого кэша: файлы держатся только пока идёт просмотр. Верхняя граница всегда оставляет резерв ФС max(5 ГиБ, 10 % тома).',
  },
  ram_budget_mb: {
    label: 'RAM-бюджет движка',
    help: 'Память, которую libtorrent может использовать под буферы и окна чтения. Всегда меньше потолка контейнера: 192 МиБ остаются самому worker (Python, FastAPI), а резерв ОС и сервисов (nginx, реклама) находится вне контейнера и не трогается.',
  },
  max_active: {
    label: 'Макс. активных торрентов',
    help: 'Сколько релизов одновременно загружено в сессию libtorrent (просмотр, прогрев, префетч). Каждому нужно не меньше 48 МиБ бюджета; лишние выгружаются по простою, кэш на NVMe при этом остаётся.',
  },
  connections_limit: {
    label: 'Пиры на торрент',
    help: 'Максимум соединений с пирами у одного торрента. Больше пиров — быстрее холодный старт на редких раздачах, но больше нагрузка на CPU и сеть VPS.',
  },
  idle_keep_seconds: {
    label: 'Держать загруженным после просмотра',
    help: 'Сколько секунд торрент остаётся в памяти после окончания просмотра: повторный старт и перемотка в этот период мгновенные. Потом он выгружается из RAM, данные остаются на NVMe (в пределах квоты).',
  },
  warm_start_mb: {
    label: 'Прогрев старта / индекса',
    help: 'Сколько МиБ от начала файла скачивается заранее при открытии карточки, чтобы плеер стартовал без ожидания. Без NVMe-квоты ограничено 64 МиБ: большой прогрев всё равно удалился бы после простоя.',
  },
  warm_tail_mb: {
    label: 'Прогрев хвоста (индекс MKV/MP4)',
    help: 'Сколько МиБ с конца файла скачивается заранее: там часто лежит индекс (moov / Cues), без которого плеер не может перематывать.',
  },
  warm_next_episode: {
    label: 'Префетч следующей серии',
    help: 'Пока идёт серия, заранее скачивается начало следующей — переход к ней мгновенный. Требует NVMe-квоты больше 0.',
  },
  warm_next_mb: {
    label: 'Объём префетча следующей серии',
    help: 'Сколько МиБ начала следующей серии скачивается заранее. Скачиваются только эти куски — остальные серии сезона не трогаются.',
  },
  warm_concurrency: {
    label: 'Параллельных прогревов',
    help: 'Сколько прогревов (старт, хвост, следующая серия) идёт одновременно. На HDD ограничено: случайное чтение шпинделя медленное.',
  },
}

export const NOTE_TEXT: Record<string, { title: string; text: string; level: 'info' | 'warn' | 'crit'; redeploy?: boolean }> = {
  cache_dir_unavailable: {
    level: 'crit', title: 'Том кэша недоступен',
    text: 'Worker не может писать в каталог кэша (том torrent-engine не смонтирован или только для чтения). Долгий кэш отключён, квота 0. Выполните Redeploy; если не помогло — проверьте диск VPS.',
  },
  disk_too_small_for_cache: {
    level: 'warn', title: 'Мало места под кэш',
    text: 'После резерва файловой системы max(5 ГиБ, 10 % тома) места под долгий кэш почти нет (< 1 ГиБ). Нода работает, но каждый просмотр качается из сети заново. Расширьте диск VPS — квота пересчитается автоматически.',
  },
  hdd_low_iops: {
    level: 'warn', title: 'Диск — HDD (мало IOPS)',
    text: 'Том кэша на вращающемся диске: случайное чтение медленное, перемотка и параллельные просмотры будут тормозить. Параллельные прогревы ограничены. Для торрент-ноды рекомендуется NVMe (или хотя бы SSD).',
  },
  disk_kind_unknown: {
    level: 'info', title: 'Класс диска не определён',
    text: 'Виртуализация VPS не сообщает тип диска. Рекомендации посчитаны как для SSD; реальную скорость показывает read IOPS ниже.',
  },
  ram_below_recommended: {
    level: 'warn', title: 'RAM меньше рекомендуемой',
    text: 'Меньше ~3.5 ГиБ RAM: работает только безопасный профиль с малым числом одновременных торрентов. Для комфортной работы нужно 4–8 ГиБ.',
  },
  ceiling_below_host_ram_redeploy: {
    level: 'warn', redeploy: true, title: 'RAM увеличена — нужен Redeploy',
    text: 'Железо выросло: на VPS теперь больше памяти, чем учтено в лимите контейнера движка. Лимит задаётся при развёртывании — выполните Redeploy, и Min/Mid/Max пересчитаются под новую RAM. Кэш и настройки сохранятся.',
  },
  ceiling_above_host_ram_redeploy: {
    level: 'crit', redeploy: true, title: 'RAM уменьшена — нужен Redeploy',
    text: 'Лимит контейнера больше, чем допускает текущая память VPS: при нагрузке возможен OOM. Выполните Redeploy — лимит будет снижен до безопасного.',
  },
}

export const STATE_TEXT: Record<string, { label: string; hint: string; tone: 'ok' | 'warn' | 'crit' | 'muted' }> = {
  applied: { label: 'Применено', tone: 'ok', hint: 'Нода подтвердила текущий профиль в heartbeat.' },
  pending: { label: 'Ожидает ноду', tone: 'warn', hint: 'Профиль сохранён; нода получит его в ближайшем heartbeat (до 15 с) и применит без SSH и рестарта.' },
  partial: { label: 'Применено частично', tone: 'warn', hint: 'Нода применила профиль, но часть значений ограничила (не хватает ресурсов) или ждёт Redeploy.' },
  offline: { label: 'Нода офлайн', tone: 'crit', hint: 'Нет heartbeat больше 90 с: изменения применятся, когда нода вернётся.' },
  unsupported: { label: 'Не поддерживается', tone: 'muted', hint: 'Нода на версии до 2.0.0 (TorrServer) не сообщает железо и не принимает профили. Нужен Redeploy на kinomap-node ≥ 2.0.0.' },
  waiting_hardware: { label: 'Ждём данные о железе', tone: 'muted', hint: 'Нода на 2.0.0, но ещё не прислала замер железа; профиль Min будет создан автоматически.' },
  error: { label: 'Ошибка применения', tone: 'crit', hint: 'Нода сообщила об ошибке при применении профиля — подробности ниже.' },
}

export const CLAMP_REASON_TEXT: Record<string, string> = {
  container_ceiling: 'больше потолка памяти контейнера — поднимется после Redeploy, если RAM VPS выросла',
  ram_budget: 'не хватает RAM-бюджета на столько торрентов (≥ 48 МиБ на каждый)',
  disk_reserve: 'не хватает места на диске с учётом резерва ФС',
}

export function clampText(reason: string | null | undefined): string {
  return (reason && CLAMP_REASON_TEXT[reason]) || 'ограничено нодой'
}

const DISK_LABEL: Record<string, string> = { nvme: 'NVMe', ssd: 'SSD', hdd: 'HDD', unknown: 'не определён' }

export function diskLabel(kind: string | null | undefined): string {
  return DISK_LABEL[kind || 'unknown'] || DISK_LABEL.unknown
}

export function noteInfo(code: string) {
  return NOTE_TEXT[code] || { level: 'info' as const, title: code, text: 'Неизвестная подсказка ноды.' }
}

export function stateInfo(state: string | null | undefined) {
  return STATE_TEXT[state || 'unsupported'] || { label: state || '—', tone: 'muted' as const, hint: '' }
}

/** Semantic-ish compare of dotted versions ("2.0.0" >= "2.0.0"); unknown -> false. */
export function versionAtLeast(version: string | null | undefined, min: string): boolean {
  if (!version) return false
  const parse = (v: string) => v.replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map(x => Number.parseInt(x, 10))
  const a = parse(version), b = parse(min)
  if (a.length < 1 || a.some(x => !Number.isFinite(x))) return false
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

/** A node runs the built-in libtorrent engine (2.0.0+) rather than TorrServer (1.x). */
export function isLibtorrentNode(nodeVersion: string | null | undefined, services?: Record<string, unknown> | null): boolean {
  if (services && typeof services === 'object' && 'libtorrent' in services) return true
  if (services && typeof services === 'object' && 'torrserver' in services) return false
  return versionAtLeast(nodeVersion, '2.0.0')
}

export function fmtMb(mb: number | null | undefined): string {
  if (mb === null || mb === undefined || !Number.isFinite(mb)) return '—'
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} ГиБ` : `${Math.round(mb)} МиБ`
}

export function fmtGb(gb: number | null | undefined): string {
  if (gb === null || gb === undefined || !Number.isFinite(gb)) return '—'
  return `${gb >= 100 ? Math.round(gb) : Number(gb.toFixed(1))} ГиБ`
}

export function fmtSeconds(s: number): string {
  if (s >= 3600) return `${(s / 3600).toFixed(s % 3600 === 0 ? 0 : 1)} ч`
  if (s >= 60) return `${Math.round(s / 6) / 10} мин`
  return `${s} с`
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} с` : `${Math.round(ms)} мс`
}

export function fmtPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—'
  return `${Math.round(ratio * 100)} %`
}

/** One parameter value as the operator reads it. */
export function formatParam(key: keyof TuningParams, value: unknown, params?: Partial<TuningParams>): string {
  if (key === 'warm_next_episode') return value ? 'вкл.' : 'выкл.'
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  switch (key) {
    case 'cache_quota_gb': return value > 0 ? fmtGb(value) : 'без долгого кэша'
    case 'ram_budget_mb': return fmtMb(value)
    case 'idle_keep_seconds': return fmtSeconds(value)
    case 'warm_start_mb': case 'warm_tail_mb': return `${value} МиБ`
    case 'warm_next_mb': return params && params.warm_next_episode === false ? 'выкл.' : `${value} МиБ`
    default: return String(value)
  }
}

/** Rows of a Min/Mid/Max card: concrete numbers for this node. */
export function presetRows(params: TuningParams, readaheadMb?: number): { key: string; label: string; value: string }[] {
  const rows = [
    { key: 'cache_quota_gb', label: 'Квота NVMe', value: formatParam('cache_quota_gb', params.cache_quota_gb) },
    { key: 'ram_budget_mb', label: 'RAM движка', value: formatParam('ram_budget_mb', params.ram_budget_mb) },
    { key: 'max_active', label: 'Активных торрентов', value: String(params.max_active) },
    { key: 'connections_limit', label: 'Пиры', value: String(params.connections_limit) },
    { key: 'warm_start_mb', label: 'Прогрев старта / хвоста', value: `${params.warm_start_mb} / ${params.warm_tail_mb} МиБ` },
    { key: 'warm_next_mb', label: 'Следующая серия', value: params.warm_next_episode ? `${params.warm_next_mb} МиБ` : 'выкл.' },
    { key: 'warm_concurrency', label: 'Параллельных прогревов', value: String(params.warm_concurrency) },
    { key: 'idle_keep_seconds', label: 'Держать после просмотра', value: fmtSeconds(params.idle_keep_seconds) },
  ]
  if (typeof readaheadMb === 'number') rows.push({ key: 'readahead_mb', label: 'Окно чтения на поток', value: `${readaheadMb} МиБ` })
  return rows
}

/** Client-side pre-check against the SERVER limits (the server validates again). */
export function customErrors(params: Partial<TuningParams>, limits: Record<string, Limit> | null): Record<string, string> {
  const errors: Record<string, string> = {}
  if (!limits) return errors
  for (const key of NUMERIC_KEYS) {
    const rule = limits[key]
    if (!rule) continue
    const value = params[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) { errors[key] = 'Введите число'; continue }
    if (key !== 'cache_quota_gb' && !Number.isInteger(value)) { errors[key] = 'Только целое число'; continue }
    if (value < rule.min || value > rule.max) {
      errors[key] = `Допустимо ${rule.min}–${rule.max}${rule.unit ? ' ' + unitText(rule.unit) : ''} для этой ноды`
    }
  }
  if (typeof params.warm_next_episode !== 'boolean') errors.warm_next_episode = 'Включите или выключите'
  return errors
}

export function unitText(unit: string): string {
  return ({ GiB: 'ГиБ', MiB: 'МиБ', s: 'с' } as Record<string, string>)[unit] ?? unit
}

/** Messages of a 422 ``invalid_profile`` reply, per field. */
export function serverErrors(detail: any): Record<string, string> {
  const out: Record<string, string> = {}
  const errors = detail && Array.isArray(detail.errors) ? detail.errors : []
  for (const e of errors) {
    const key = e && typeof e.field === 'string' ? e.field : '_'
    const range = e && typeof e.min === 'number' && typeof e.max === 'number' ? ` (${e.min}–${e.max})` : ''
    out[key] = e?.message === 'out of the safe range for this node' ? `Вне безопасного диапазона${range}`
      : e?.message === 'must be a number' ? 'Введите число'
      : e?.message === 'unknown parameter' ? 'Неизвестный параметр'
      : String(e?.message || 'Ошибка')
  }
  return out
}

/** Why a Redeploy is suggested (empty when it is not). */
export function redeployReasons(view: TuningView | null, nodeVersion: string | null | undefined): string[] {
  const reasons: string[] = []
  const version = view?.node_version ?? nodeVersion
  if (!versionAtLeast(version, '2.0.0')) {
    reasons.push(`Нода на версии ${version || 'неизвестно'}: встроенный libtorrent, замер железа и профили кэша появляются с kinomap-node 2.0.0. Redeploy заменит TorrServer на встроенный движок и удалит его контейнер, образ и тома.`)
  }
  for (const code of view?.notes || []) {
    if (NOTE_TEXT[code]?.redeploy) reasons.push(NOTE_TEXT[code].text)
  }
  const restart = view?.reported?.restart_required || []
  if (restart.length) {
    reasons.push(`Нода применит после Redeploy: ${restart.map(k => PARAM_META[k as keyof TuningParams]?.label || k).join(', ')}.`)
  }
  return reasons
}

/** The mode highlighted as active (the stored desired profile). */
export function activeMode(view: TuningView | null): TuningMode | null {
  const mode = view?.desired?.mode
  return mode === 'min' || mode === 'mid' || mode === 'max' || mode === 'custom' ? mode : null
}
