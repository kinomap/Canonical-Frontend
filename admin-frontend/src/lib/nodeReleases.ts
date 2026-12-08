// 0.5.0 — kinomap-node / libtorrent release updates (contract:
// Canonical-Backend application/node_release_updates.py, VPS 1 host updater).
//   GET  /api/v1/admin/media/node-updates          -> NodeUpdatesView
//   POST /api/v1/admin/media/node-updates/check    -> {check_pending: true}
//   POST /api/v1/admin/media/node-updates/install  {version} -> {install_pending}
// A release is offered only when CI (node-release.yml) passed unit + engine
// integrity tests, merged it to main and signed the node-v<version> tag; VPS 1
// verifies the signature with the pinned key before anything is downloaded.
// The client only explains the server facts; it never decides what is safe.

export type NodeRelease = {
  version: string; commit: string; tree?: string; libtorrent: string; created_at?: string | null
  node_contract?: number; tests?: { unit?: string; integrity?: string; run_url?: string }
  installed: boolean; newer: boolean; compatible: boolean; reason?: string | null
}
export type FailedAttempt = { libtorrent: string; step?: string; at?: string; run_url?: string }
export type NodeFact = { node_id: string; profile: string; version: string | null; commit: string | null; libtorrent: string | null }
export type InstallResult = { version: string; outcome: 'installed' | 'failed'; error?: string; commit?: string; at?: string }
export type NodeUpdatesView = {
  installed: string[]; current: string | null; current_commit: string | null
  current_libtorrent: string | null; current_libtorrent_source: 'release' | 'heartbeat' | null
  upstream_libtorrent: string | null; checked_at: string | null; check_ok: boolean | null
  check_error: string | null; verified_at: string | null
  releases: NodeRelease[]; failed: FailedAttempt[]
  check_pending: boolean; install_pending: string | null; install_result: InstallResult | null
  nodes: NodeFact[]; redeploy_pending: string[]
}
export type Tone = 'ok' | 'warn' | 'crit' | 'muted'
export type Summary = { tone: Tone; title: string; text: string; release?: NodeRelease | null }

const VERSION = /^\d+(\.\d+){1,3}$/

/** Numeric comparison of dotted versions (2.0.11 < 2.1.3); unknown sorts first. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const pa = a && VERSION.test(a) ? a.split('.').map(Number) : null
  const pb = b && VERSION.test(b) ? b.split('.').map(Number) : null
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

/** Verified, compatible releases newer than VPS 1 has, newest first. */
export function readyReleases(view: NodeUpdatesView | null): NodeRelease[] {
  return (view?.releases || []).filter(r => r.newer && r.compatible && !r.installed)
    .sort((a, b) => compareVersions(b.version, a.version))
}

export function incompatibleReleases(view: NodeUpdatesView | null): NodeRelease[] {
  return (view?.releases || []).filter(r => r.newer && !r.compatible)
    .sort((a, b) => compareVersions(b.version, a.version))
}

/** CI attempt that failed for the newest upstream libtorrent (manual review needed). */
export function upstreamFailure(view: NodeUpdatesView | null): FailedAttempt | null {
  const up = view?.upstream_libtorrent
  if (!up) return null
  return (view?.failed || []).find(f => f.libtorrent === up) || null
}

export const STEP_TEXT: Record<string, string> = {
  wheels: 'нет подходящих wheel-файлов на PyPI',
  test_image: 'сборка тестового образа',
  unit: 'unit-тесты ноды',
  engine_integrity: 'тест целостности движка (SHA-1, seek, ZERO MEDIA)',
  publish: 'публикация релиза',
}
export function stepText(step?: string | null): string {
  return step ? STEP_TEXT[step] || step : 'шаг не указан'
}

export const ERROR_TEXT: Record<string, string> = {
  // API
  install_in_progress: 'Скачивание другого релиза уже идёт.',
  release_unknown: 'Релиз не найден среди проверенных — нажмите «Проверить обновления».',
  release_incompatible: 'Релиз несовместим с контрактом ноды — нужен ручной разбор.',
  already_installed: 'Этот релиз уже есть на VPS 1.',
  // VPS 1 host updater
  github_unreachable: 'VPS 1 не достучался до GitHub.',
  pypi_unreachable: 'VPS 1 не достучался до PyPI.',
  pypi_invalid: 'PyPI вернул некорректный ответ.',
  git_failed: 'Ошибка git на VPS 1.',
  keygen_failed: 'Не удалось создать deploy-ключ VPS 1.',
  deploy_key_missing: 'На VPS 1 нет deploy-ключа для репозитория ноды.',
  deploy_key_unsafe: 'Права deploy-ключа на VPS 1 небезопасны.',
  trust_missing: 'На VPS 1 нет закреплённого ключа подписи релизов.',
  trust_unsafe: 'Права файлов доверия на VPS 1 небезопасны.',
  tag_not_annotated: 'Тег релиза не подписан.',
  signature_invalid: 'Подпись тега не прошла проверку закреплённым ключом.',
  manifest_invalid: 'Манифест релиза некорректен.',
  manifest_mismatch: 'Манифест не совпадает с git-объектами релиза.',
  not_on_main: 'Коммит релиза не входит в main.',
  invalid_version: 'Некорректная версия релиза.',
  node_source_missing: 'Нет исходников ноды на VPS 1.',
  node_source_dirty: 'В исходниках ноды на VPS 1 есть локальные изменения.',
  node_source_not_main: 'Исходники ноды на VPS 1 не на ветке main.',
  node_source_diverged: 'Исходники ноды на VPS 1 разошлись с main (нужен разбор).',
  node_source_mismatch: 'Исходники ноды на VPS 1 не совпали с релизом.',
  release_dir_invalid: 'Каталог релиза на VPS 1 некорректен.',
  release_dir_conflict: 'Каталог этой версии на VPS 1 уже существует с другим содержимым.',
  profiles_invalid: 'В релизе нет корректного профиля ноды.',
  archive_failed: 'Не удалось собрать архив релиза.',
  archive_invalid: 'Архив релиза не прошёл проверку.',
  timeout: 'VPS 1 не ответил вовремя.',
}
export function errorText(code?: string | null): string {
  return code ? ERROR_TEXT[code] || `Ошибка: ${code}` : 'Неизвестная ошибка'
}

/** Status line of the card (design 0.5.0 §5): ready / incompatible / up to date. */
export function summary(view: NodeUpdatesView | null): Summary {
  if (!view) return { tone: 'muted', title: 'Нет данных', text: 'Состояние обновлений ещё не получено.' }
  if (view.install_pending) {
    return { tone: 'warn', title: `Скачивание ${view.install_pending} на VPS 1…`, text: 'VPS 1 проверяет подпись и собирает релиз (обычно до минуты).' }
  }
  const ready = readyReleases(view)[0]
  if (ready) {
    return { tone: 'warn', release: ready, title: `Готов проверенный релиз ${ready.version}`,
      text: `libtorrent ${ready.libtorrent}: unit и тест целостности движка пройдены, тег подписан. Скачайте на VPS 1, затем Redeploy нод.` }
  }
  const failure = upstreamFailure(view)
  if (failure && compareVersions(failure.libtorrent, view.current_libtorrent) > 0) {
    return { tone: 'crit', title: `libtorrent ${failure.libtorrent} несовместим, нужен ручной разбор`,
      text: `CI не выпустил релиз: ${stepText(failure.step)}. Ноды остаются на текущем проверенном релизе.` }
  }
  const bad = incompatibleReleases(view)[0]
  if (bad) {
    return { tone: 'crit', title: `Релиз ${bad.version} несовместим, нужен ручной разбор`, text: 'Контракт ноды изменился: автоматическое скачивание запрещено.' }
  }
  if (view.redeploy_pending.length) {
    return { tone: 'warn', title: `Релиз ${view.current ?? '—'} на VPS 1, нужен Redeploy`,
      text: `Ноды на старой сборке: ${view.redeploy_pending.join(', ')}. До Redeploy Security Center (SC-015) показывает предупреждение.` }
  }
  // A failed check keeps the last verified data (shown with a warning line);
  // only a check that never succeeded is the status itself.
  if (view.check_ok === false && !view.verified_at) {
    return { tone: 'crit', title: 'Проверка не удалась', text: errorText(view.check_error) }
  }
  if (view.upstream_libtorrent && view.current_libtorrent && compareVersions(view.upstream_libtorrent, view.current_libtorrent) > 0) {
    return { tone: 'muted', title: `Вышел libtorrent ${view.upstream_libtorrent}`, text: 'CI проверяет его ежедневно; релиз появится здесь только после всех тестов.' }
  }
  if (!view.checked_at) return { tone: 'muted', title: 'Ещё не проверялось', text: 'Нажмите «Проверить обновления».' }
  return { tone: 'ok', title: 'Актуально', text: `На VPS 1 последний проверенный релиз ${view.current ?? '—'}.` }
}

export function libtorrentSourceText(source: NodeUpdatesView['current_libtorrent_source']): string {
  return source === 'release' ? 'из подписанного манифеста' : source === 'heartbeat' ? 'по heartbeat нод' : 'неизвестно'
}

export function installResultText(result: InstallResult | null): { tone: Tone; text: string } | null {
  if (!result) return null
  return result.outcome === 'installed'
    ? { tone: 'ok', text: `Релиз ${result.version} скачан на VPS 1${result.commit ? ` (${result.commit.slice(0, 12)})` : ''}. Теперь Redeploy нод.` }
    : { tone: 'crit', text: `Релиз ${result.version} не скачан: ${errorText(result.error)}` }
}

export function profileText(profile: string): string {
  return profile === 'torrent' ? 'Торренты' : profile === 'telegram' ? 'Telegram' : profile
}

export function shortCommit(commit?: string | null): string {
  return commit ? commit.slice(0, 12) : '—'
}

export function fmtTime(iso?: string | null): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  return Number.isFinite(t) ? new Date(t).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '—'
}

/** Only CI runs of kinomap/node are rendered as links (same rule as the server). */
export function safeRunUrl(url?: string | null): string | null {
  return url && /^https:\/\/github\.com\/kinomap\/node\/actions\/runs\/[0-9]{1,20}$/.test(url) ? url : null
}
