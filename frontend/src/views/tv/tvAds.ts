/**
 * Ad Studio plan of the Smart TV player (/tv/player), WITHOUT any <video>: the plan and the prepared creative are
 * plain JSON requests; the creative itself (an https://<media node>/ads/... URL) is played by the one TV
 * PlayerAdapter, in turn with the intro and the film, on the same hardware decoder. Nothing here warms a creative in
 * a background element, and nothing is served by VPS1/VPS2 (ZERO MEDIA ON VPS1/VPS2).
 *
 * Reporting keeps the contract of AdPlaybackContainer: impression on the first real picture, completion / skip when
 * the ad ended or was skipped, nothing for an error. A telemetry failure never interrupts the film.
 */
import { adRequest } from '@/api/client'
import { pendingCues, resolvedCues, type Cue } from '@/utils/adTimeline'

export type TvAdSurface = 'tv_telegram' | 'tv_torrent'

export interface TvAdTarget {
  targetId?: string
  targetType?: 'movie' | 'episode'
  torrentKind?: 'movie' | 'tv'
  tmdbId?: number
  season?: number
  episode?: number
}

export interface TvAd {
  cache_ttl_ms?: number
  delivery_id: string
  media_url: string
  duration_sec: number
  skip_after: number | null
  cta_url: string
  cta_text: string
}

/** The ad service must never hold the film: a pre-roll that is not prepared this long after the intro let go is dropped. */
export const AD_PREPARE_WAIT_MS = 2500
/** An ad that shows no progress for this long is over (a stalled creative never freezes the TV). */
export const AD_WATCHDOG_MS = 20_000
const PLAN_TIMEOUT_MS = 5000
const PREPARE_TIMEOUT_MS = 6000
const EVENT_TIMEOUT_MS = 5000
/** A mid-roll is prepared this many seconds before it is due, so it starts without a gap. */
export const MID_ROLL_LEAD_S = 15

export function adPlanPath(target: TvAdTarget | null, surface: TvAdSurface): string {
  if (!target) return ''
  const query = `surface=${encodeURIComponent(surface)}`
  if (target.torrentKind && target.tmdbId) {
    const extra = target.season != null && target.episode != null ? `&season=${target.season}&episode=${target.episode}` : ''
    return `/ads/plan/torrent/${target.torrentKind}/${target.tmdbId}?${query}${extra}`
  }
  return target.targetId ? `/ads/plan/${target.targetType || 'movie'}/${target.targetId}?${query}` : ''
}

/** Only a Media Node creative is ever played: https, a real host, no credentials. */
export function safeAdUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('https://')) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : null
  } catch { return null }
}

export interface TvAdPlan {
  /** Resolves once the plan answered: every cue and the plan token ([] / '' when there is none or it failed). */
  ready: Promise<void>
  /** The pre-roll creative as JSON (null: none planned, none prepared in time, or the service failed). */
  preroll: Promise<TvAd | null>
  state: () => 'pending' | 'ready' | 'none'
  /** Prepares one creative for a cue (cached for its own TTL). */
  prepare: (cue: Cue) => Promise<TvAd | null>
  /** Mid-rolls whose time has been crossed (also by a forward seek), oldest first. */
  due: (time: number, duration: number) => Cue[]
  /** The next mid-roll that is close enough to be prepared now. */
  upcoming: (time: number, duration: number) => Cue | null
  /** The post-rolls (and any mid-roll left behind) to play when the film ended. */
  rest: (duration: number) => Cue[]
  markPlayed: (cue: Cue) => void
  report: (ad: TvAd, kind: 'impression' | 'completion' | 'skip') => void
  cancel: () => void
}

export function createTvAdPlan(path: string, options: { preroll?: boolean } = {}): TvAdPlan {
  let cues: Cue[] = []
  let token = ''
  let cancelled = false
  let status: 'pending' | 'ready' | 'none' = path ? 'pending' : 'none'
  const played = new Set<string>()
  let prepared: { id: string; at: number; maxAge: number; value: Promise<TvAd | null> } | null = null
  let telemetry: Promise<void> = Promise.resolve()

  function prepare(cue: Cue): Promise<TvAd | null> {
    if (!prepared || prepared.id !== cue.id || Date.now() - prepared.at >= prepared.maxAge) {
      const entry = {
        id: cue.id,
        at: Date.now(),
        maxAge: 30_000,
        value: adRequest<{ ad: TvAd | null }>('/ads/prepare', {
          method: 'POST',
          body: JSON.stringify({ plan_token: token, cue_id: cue.id }),
          signal: AbortSignal.timeout(PREPARE_TIMEOUT_MS),
        }).then((answer) => {
          if (prepared === entry) entry.maxAge = Math.max(1, Math.min(30_000, answer.ad?.cache_ttl_ms ?? 30_000))
          const ad = answer.ad
          return ad && safeAdUrl(ad.media_url) ? ad : null
        }).catch(() => null),
      }
      prepared = entry
    }
    return prepared.value
  }

  const ready: Promise<void> = (async () => {
    if (!path) return
    try {
      const plan = await adRequest<{ cue_points: Cue[]; plan_token: string | null }>(path, { signal: AbortSignal.timeout(PLAN_TIMEOUT_MS) })
      if (cancelled) return
      cues = Array.isArray(plan.cue_points) ? plan.cue_points : []
      token = plan.plan_token || ''
    } catch { /* The ad service never takes the film down. */ }
  })()

  const preroll: Promise<TvAd | null> = ready.then(async () => {
    const first = cues.find((cue) => cue.kind === 'pre')
    if (first) played.add(first.id)
    // preroll: false (another episode of the same session): the pre-roll was shown once, never prepared again.
    if (cancelled || !token || !first || options.preroll === false) { status = 'none'; return null }
    const ad = await prepare(first)
    if (cancelled) return null
    status = ad ? 'ready' : 'none'
    return ad
  })

  return {
    ready,
    preroll,
    state: () => status,
    prepare,
    due: (time, duration) => pendingCues(cues, played, time, duration),
    upcoming: (time, duration) => resolvedCues(cues, duration)
      .filter((cue) => cue.kind === 'mid' && !played.has(cue.id) && cue.at_sec > time && cue.at_sec - time <= MID_ROLL_LEAD_S
        && (!Number.isFinite(duration) || cue.at_sec < duration))
      .sort((a, b) => a.at_sec - b.at_sec)[0] ?? null,
    rest: (duration) => [
      ...pendingCues(cues, played, duration, duration),
      ...cues.filter((cue) => cue.kind === 'post' && !played.has(cue.id)),
    ],
    markPlayed: (cue) => { played.add(cue.id) },
    report(ad, kind) {
      telemetry = telemetry.then(async () => {
        try {
          await adRequest('/ads/events/' + ad.delivery_id, { method: 'POST', body: JSON.stringify({ event: kind }), signal: AbortSignal.timeout(EVENT_TIMEOUT_MS) })
        } catch { /* Never fake completion or interrupt the film on a telemetry failure. */ }
      })
    },
    cancel() { cancelled = true },
  }
}
