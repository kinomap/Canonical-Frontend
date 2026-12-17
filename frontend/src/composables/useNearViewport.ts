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
 */
export function provideScrollRoot(root: Ref<HTMLElement | null>, rootMargin = TRACK_MARGIN) {
  const waiting = new Map<Element, Show>()
  let observer: IntersectionObserver | undefined
  let observed: HTMLElement | null = null
  const start = (element: HTMLElement) => {
    observed = element
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) {
        const done = waiting.get(entry.target)
        waiting.delete(entry.target)
        observer?.unobserve(entry.target)
        done?.()
      }
    }, { root: element, rootMargin })
    for (const target of waiting.keys()) observer.observe(target)
  }
  watch(root, (element) => {
    if (element === observed && observer) return
    observer?.disconnect()
    observer = undefined
    observed = null
    if (element && typeof IntersectionObserver !== 'undefined') start(element)
  }, { flush: 'post' })
  onUnmounted(() => { observer?.disconnect(); observer = undefined; observed = null; waiting.clear() })
  provide(SCROLL_ROOT, {
    observe(element, show) {
      if (typeof IntersectionObserver === 'undefined') { show(); return () => {} }
      waiting.set(element, show)
      if (!observer && root.value) start(root.value)
      else observer?.observe(element)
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
