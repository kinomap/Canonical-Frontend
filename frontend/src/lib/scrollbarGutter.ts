/**
 * `100vw` includes the classic (space-taking) vertical scrollbar, the page frame does not: `html` reserves it with
 * `scrollbar-gutter: stable`. Rails size their posters from the viewport (`--poster-width` in showcase.css) while
 * catalog grids use `1fr` of the frame, so on a desktop with classic scrollbars rail posters came out wider than
 * grid posters and a 320 px viewport overflowed. `--scrollbar-gutter-w` on <html> is that gutter (0 with overlay
 * scrollbars: phones, TVs, macOS by default), subtracted from `100vw` wherever the frame width is meant.
 */
export const SCROLLBAR_GUTTER_VAR = '--scrollbar-gutter-w'

export function measureScrollbarGutter(win: Window = window): number {
  const root = win.document.documentElement
  const gutter = Math.round(win.innerWidth - root.clientWidth)
  // A zoomed / pinch state can report odd values: a real scrollbar is never wider than ~40 CSS px.
  return gutter > 0 && gutter <= 40 ? gutter : 0
}

export function installScrollbarGutterVar(win: Window = window): () => void {
  const root = win.document.documentElement
  let last = -1
  const sync = () => {
    const gutter = measureScrollbarGutter(win)
    if (gutter === last) return
    last = gutter
    root.style.setProperty(SCROLLBAR_GUTTER_VAR, `${gutter}px`)
  }
  sync()
  win.addEventListener('resize', sync, { passive: true })
  // The gutter is only known once the stylesheet / first layout applied (module scripts can run before it), and a
  // browser without `scrollbar-gutter` shows the scrollbar only when content overflows: <html> changes width then.
  const Observer = (win as Window & { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
  const observer = Observer ? new Observer(sync) : null
  observer?.observe(root)
  win.addEventListener('load', sync, { once: true })
  const frame = typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame(sync) : 0
  return () => {
    win.removeEventListener('resize', sync)
    win.removeEventListener('load', sync)
    observer?.disconnect()
    if (frame && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(frame)
  }
}
