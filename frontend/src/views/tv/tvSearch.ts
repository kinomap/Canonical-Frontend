/** Helpers of the TV search screen (TvSearchView.vue). */

/** Pause after the last typed character before the request starts (the request itself starts from the 1st character). */
export const SEARCH_DEBOUNCE_MS = 220

/** Movies and series interleaved so neither kind buries the other. */
export function interleave<T>(a: T[], b: T[]): T[] {
  const out: T[] = []
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i])
    if (i < b.length) out.push(b[i])
  }
  return out
}
