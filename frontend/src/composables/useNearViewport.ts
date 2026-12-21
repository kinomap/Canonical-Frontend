import { inject, onMounted, onUnmounted, provide, ref, watch, type InjectionKey, type Ref } from 'vue'

// One observer per margin for all cards/rails, not one observer per poster. Native lazy
// images start several viewports early; gate their URLs to avoid a rail stampede.
type Show = () => void
interface Gate { observe(element: Element, show: Show): () => void }

/** Cards in vertical grids: 200 px around the viewport (unchanged). */
export const CARD_MARGIN = '200px'
/** Whole rails: mount the track about one screen before it scrolls in, never the hidden shelves further down. */
export const RAIL_MARGIN = '100% 0px'
/**
 * Cards inside a horizontal rail: the track itself is the IntersectionObserver root, so cards up to
 * 1.5 track widths beyond the visible window get their poster before the swipe reaches them. With
 * the viewport as root the track's overflow clips every off-screen card and no margin helps: only
 * the 2 visible phone cards loaded and the rest stayed black during a swipe.
 */
export const TRACK_MARGIN = '0px 150% 0px 150%'
/** The same window as TRACK_MARGIN in track widths, for the geometric sweep below. */
export const TRACK_SWEEP_WIDTHS = 1.5

const viewportGates = new Map<string, Gate>()
function viewportGate(rootMargin: string): Gate {
  let gate = viewportGates.get(rootMargin)
  if (gate) return gate
  const waiting = new Map<Element, Show>()
  let observer: IntersectionObserver | undefined
  gate = {
    observe(element, show) {
      if (typeof IntersectionObserver === 'undefined') { show(); return () => {} }
      observer ||= new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) {
          const done = waiting.get(entry.target)
          waiting.delete(entry.target)
          observer?.unobserve(entry.target)
          done?.()
        }
      }, { rootMargin })
      waiting.set(element, show)
      observer.observe(element)
      return () => {
        waiting.delete(element)
        observer?.unobserve(element)
        if (!waiting.size) { observer?.disconnect(); observer = undefined }
      }
    },
  }
  viewportGates.set(rootMargin, gate)
  return gate
}

const SCROLL_ROOT: InjectionKey<Gate> = Symbol('near-viewport-scroll-root')

/**
 * Makes `root` (a horizontal scroll container) the visibility root for every useNearViewport()
 * below it. Elements registered before the root element exists wait for it.
 *
 * 0.5.7.14: the IntersectionObserver is only the fast path. A geometric sweep (the track's own rect widened by
 * TRACK_SWEEP_WIDTHS on both sides) runs when the track appears, on every track scroll / resize (rAF-throttled,
 * passive) and after new cards register, so a poster never waits on how an engine (iOS WebKit) resolves a
 * percentage rootMargin on an explicit scroll root, or on an observer callback that never comes.
 */
export function provideScrollRoot(root: Ref<HTMLElement | null>, rootMargin = TRACK_MARGIN) {
  const waiting = new Map<Element, Show>()
  let observer: IntersectionObserver | undefined
  let observed: HTMLElement | null = null
  let frame = 0
  const reveal = (target: Element) => {
    const done = waiting.get(target)
    if (!done) return
    waiting.delete(target)
    observer?.unobserve(target)
    done()
  }
  const sweep = () => {
    frame = 0
    const element = observed ?? root.value
    if (!element || !waiting.size) return
    const box = element.getBoundingClientRect()
    const reach = Math.max(box.width, 1) * TRACK_SWEEP_WIDTHS
    for (const target of [...waiting.keys()]) {
      const rect = target.getBoundingClientRect()
      if (rect.right >= box.left - reach && rect.left <= box.right + reach) reveal(target)
    }
  }
  const schedule = () => {
    if (frame) return
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(sweep) : (setTimeout(sweep, 16) as unknown as number)
  }
  const unlisten = (element: HTMLElement | null) => {
    element?.removeEventListener('scroll', schedule)
    if (typeof window !== 'undefined') window.removeEventListener('resize', schedule)
  }
  const start = (element: HTMLElement) => {
    observed = element
    element.addEventListener('scroll', schedule, { passive: true })
    if (typeof window !== 'undefined') window.addEventListener('resize', schedule, { passive: true })
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) reveal(entry.target)
      }, { root: element, rootMargin })
      for (const target of waiting.keys()) observer.observe(target)
    }
    schedule()
  }
  watch(root, (element) => {
    if (element === observed && observer) return
    unlisten(observed)
    observer?.disconnect()
    observer = undefined
    observed = null
    if (element) start(element)
  }, { flush: 'post' })
  onUnmounted(() => {
    unlisten(observed)
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    frame = 0
    observer?.disconnect(); observer = undefined; observed = null; waiting.clear()
  })
  provide(SCROLL_ROOT, {
    observe(element, show) {
      if (typeof IntersectionObserver === 'undefined') { show(); return () => {} }
      waiting.set(element, show)
      if (!observed && root.value) start(root.value)
      else observer?.observe(element)
      if (observed) schedule()
      return () => { waiting.delete(element); observer?.unobserve(element) }
    },
  })
}

export function useNearViewport(element: Ref<HTMLElement | null>, eager = false, rootMargin = CARD_MARGIN) {
  const visible = ref(eager)
  const scrollRoot = inject(SCROLL_ROOT, null)
  let stop: (() => void) | undefined
  onMounted(() => {
    if (visible.value || !element.value) return
    stop = (scrollRoot ?? viewportGate(rootMargin)).observe(element.value, () => { visible.value = true })
  })
  onUnmounted(() => stop?.())
  return visible
}

/** True inside a rail: the card's poster is already gated by the track observer, so it loads eagerly. */
export function useInScrollRoot(): boolean {
  return inject(SCROLL_ROOT, null) !== null
}
