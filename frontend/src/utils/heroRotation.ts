/**
 * 0.5.7.14: the hero of BOTH catalogues changes every 4 hours on the same UTC boundaries (00, 04, 08 … UTC).
 * The torrent hero gets its title and `refresh_at` from the server (`collection=spotlight`, rotation `4h_utc_daily`);
 * the Telegram hero picks one of its own home titles for the current slot, the same title for every viewer.
 */
export const HERO_SLOT_MS = 4 * 3600 * 1000

export function heroSlot(now = Date.now()): number {
  return Math.floor(now / HERO_SLOT_MS)
}

/** Milliseconds until the next 4-hour boundary (at least 1 s, so a timer never spins). */
export function msUntilNextSlot(now = Date.now()): number {
  return Math.max(1000, (heroSlot(now) + 1) * HERO_SLOT_MS - now)
}

/** The ISO time of the next boundary: what the torrent API returns as `refresh_at`. */
export function nextSlotAt(now = Date.now()): string {
  return new Date((heroSlot(now) + 1) * HERO_SLOT_MS).toISOString()
}

/**
 * Deterministic pick for a slot: the pool is ordered by id (API order changes between refreshes must not move
 * the hero), then a multiplicative step walks it so neighbouring slots show different titles.
 */
export function pickForSlot<T extends { id: string }>(pool: readonly T[], slot = heroSlot()): T | null {
  const unique = [...new Map(pool.map(item => [item.id, item])).values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (!unique.length) return null
  const index = ((slot * 7919) % unique.length + unique.length) % unique.length
  return unique[index] ?? null
}
