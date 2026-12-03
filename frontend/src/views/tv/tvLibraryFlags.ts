/**
 * Kinoteka (bookmark) flags on TV posters: one shared reactive set of `movie:<tmdb>` / `tv:<tmdb>` keys,
 * a batched membership read (chunks of 80) and an optimistic toggle used by the click on the flag and
 * by the yellow remote key. The set is reset when the signed-in state changes.
 */
import { reactive } from 'vue'
import type { Router } from 'vue-router'
import { libraryApi } from '@/api/library'
import { useAuthStore } from '@/stores/auth'
import type { TvCard } from './tvCards'

const CHUNK = 80
const saved = reactive(new Set<string>())
const known = new Set<string>()
let lastAuth: boolean | null = null

function syncAuth(): boolean {
  const authed = useAuthStore().isAuthenticated.value
  if (lastAuth !== null && lastAuth !== authed) resetLibraryFlags()
  lastAuth = authed
  return authed
}

export function resetLibraryFlags() {
  saved.clear()
  known.clear()
}

export function cardLibraryKey(card: Pick<TvCard, 'tmdbId' | 'libraryKind'> | null | undefined): string | null {
  return card && card.tmdbId && card.libraryKind ? `${card.libraryKind}:${card.tmdbId}` : null
}

export function isCardSaved(card: TvCard | null | undefined): boolean {
  const key = cardLibraryKey(card)
  return !!key && saved.has(key)
}

/** Keep the poster flags in step with a bookmark changed elsewhere (title card, library). */
export function setLibraryKeySaved(key: string, value: boolean) {
  known.add(key)
  if (value) saved.add(key)
  else saved.delete(key)
}

/** One batched membership read for every not-yet-known card (guests make no request). */
export async function ensureLibraryMembership(cards: TvCard[]): Promise<void> {
  if (!syncAuth()) return
  const keys = [...new Set(cards.map(cardLibraryKey).filter((key): key is string => !!key && !known.has(key)))]
  for (const key of keys) known.add(key)
  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK)
    try {
      const result = await libraryApi.membership(chunk)
      for (const key of result.saved ?? []) saved.add(key)
    } catch {
      for (const key of chunk) known.delete(key)
    }
  }
}

export type FlagResult = 'guest' | 'added' | 'removed' | 'error' | 'none'

export async function toggleCardFlag(card: TvCard | null | undefined): Promise<FlagResult> {
  const key = cardLibraryKey(card)
  if (!card || !key || !card.libraryKind || !card.tmdbId) return 'none'
  if (!syncAuth()) return 'guest'
  const next = !saved.has(key)
  setLibraryKeySaved(key, next)
  try {
    const result = await libraryApi.set(card.libraryKind, card.tmdbId, next)
    setLibraryKeySaved(key, result.saved)
    return result.saved ? 'added' : 'removed'
  } catch {
    setLibraryKeySaved(key, !next)
    return 'error'
  }
}

/** Toggle + user message; a guest is sent to the TV sign-in. */
export async function toggleCardFlagWithNotice(card: TvCard | null | undefined, notify: (text: string) => void, router: Router): Promise<void> {
  const result = await toggleCardFlag(card)
  if (result === 'guest') { notify('Войдите, чтобы добавлять в Кинотеку'); void router.push('/tv/auth') }
  else if (result === 'added') notify('Добавлено в Кинотеку')
  else if (result === 'removed') notify('Убрано из Кинотеки')
  else if (result === 'error') notify('Не удалось обновить Кинотеку')
}

/** Yellow colour key of Samsung / Tizen remotes (405), or its named forms. */
export function isYellowKey(event: Pick<KeyboardEvent, 'key' | 'keyCode'>): boolean {
  return event.keyCode === 405 || event.key === 'ColorF2Yellow' || event.key === 'Yellow' || event.key === 'F9'
}
