import { describe, it, expect } from 'vitest'
import { containsEmoji } from '@/views/tv/tvIcons'
// vitest does not serve stylesheets (css: false gives an empty string even for ?raw): read the file itself
// @ts-expect-error node builtin, no @types/node in this project
import { readFileSync } from 'node:fs'

/**
 * ToR 0.4.1 §1: the geometry is CSS, jsdom does not lay it out, so the invariants are asserted on the sources:
 * one gutter / rail / gap / column count for every TV screen, whole 6 posters in the shelf window, a bleed around
 * every scrolling strip (focus scale + glow never clipped), and no emoji in any TV screen.
 */
const files = import.meta.glob('../views/tv/*.{vue,css,ts}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
const read = (name: string): string => {
  const src = files[`../views/tv/${name}`]
  if (typeof src !== 'string') throw new Error(`missing source ${name}`)
  return src
}
const style = (src: string) => src.slice(src.indexOf('<style'))

const geometry: string = readFileSync('src/views/tv/tvGeometry.css', 'utf8')
const varOf = (name: string) => new RegExp(`${name}:\s*([^;]+);`).exec(geometry)?.[1]?.trim()

describe('TV geometry (tvGeometry.css)', () => {
  it('defines one rail, one symmetric gutter, one gap, 6 columns and a bleed larger than the glow room needs', () => {
    expect(varOf('--tv-rail')).toBe('96px')
    expect(varOf('--tv-gutter')).toBe('clamp(48px, 4vw, 96px)')
    expect(varOf('--tv-gap')).toBe('1.4vw')
    expect(varOf('--tv-cols')).toBe('6')
    expect(Number.parseInt(varOf('--tv-bleed-top')!, 10)).toBeGreaterThanOrEqual(24)
    expect(Number.parseInt(varOf('--tv-bleed-bottom')!, 10)).toBeGreaterThanOrEqual(28)
    // the side bleed is smaller than the gap, so the 7th poster never peeks into the window
    expect(varOf('--tv-bleed-x')).toContain('var(--tv-gap) - ')
  })

  it('every TV screen is wired to it (the menu, rendered by all of them, loads the stylesheet)', () => {
    expect(read('TvSideMenu.vue')).toContain('tvGeometry.css')
  })
})

describe('TvShelf: exactly 6 whole posters in a symmetric window', () => {
  const css = style(read('TvShelf.vue'))
  it('sizes a card as (window - 5 gaps) / 6 with border-box, no arbitrary clamp width', () => {
    expect(css).toContain('flex: 0 0 calc((100% - (var(--tv-cols, 6) - 1) * var(--tv-gap, 1.4vw)) / var(--tv-cols, 6))')
    expect(css).toContain('box-sizing: border-box')
    expect(css).not.toContain('clamp(150px')
  })
  it('has the same left and right gutter and a compensated bleed inside the scroller', () => {
    expect(css).toMatch(/\.tv-shelf \{\s*padding: 2\.4vh var\(--tv-gutter, 4vw\) 1vh;/)
    expect(css).toContain('padding: var(--bleed-top) var(--bleed-x) var(--bleed-bottom);')
    expect(css).toMatch(/margin: calc\(2\.2vh - var\(--bleed-top\)\) calc\(-1 \* var\(--bleed-x\)\)/)
    expect(css).toContain('scroll-padding-inline: var(--bleed-x)')
  })
})

describe('TvQuickCategories: the first chip starts on the gutter line, glow never clipped', () => {
  const css = style(read('TvQuickCategories.vue'))
  it('uses the bleed on every side of the scroller and the gutter minus the bleed as the outer margin', () => {
    expect(css).toContain('padding: var(--bleed-top) var(--bleed-x) var(--bleed-bottom);')
    expect(css).toMatch(/margin: calc\(1\.4vh - var\(--bleed-top\)\) calc\(var\(--tv-gutter, 4vw\) - var\(--bleed-x\)\)/)
    expect(css).not.toMatch(/padding:\s*2vh 4vw/)
  })
})

describe('content columns of all screens share the gutter and the rail', () => {
  it.each(['TvHomeView.vue', 'TvShowcaseView.vue', 'TvLibraryView.vue', 'TvSearchView.vue', 'TvGenresView.vue'])('%s', (file) => {
    const css = style(read(file))
    expect(css).toContain('var(--tv-rail, 96px)')
    expect(css).not.toMatch(/\.tv-content[^}]*margin-left:\s*96px/)
    expect(css).not.toMatch(/\.tv-content[^}]*padding:[^;}]*(?<!,\s)\b4vw\b/)
  })
  it.each(['TvLibraryView.vue', 'TvSearchView.vue'])('%s grid is the 6-column shelf geometry', (file) => {
    expect(style(read(file))).toContain('grid-template-columns: repeat(var(--tv-cols, 6), minmax(0, 1fr)); gap: var(--tv-gap, 1.4vw);')
  })
})

describe('no emoji on any TV screen', () => {
  it.each(['TvHomeView', 'TvShowcaseView', 'TvLibraryView', 'TvSearchView', 'TvGenresView', 'TvDetailsModal', 'TvShelf', 'TvQuickCategories', 'TvSideMenu', 'TvFlag'])('%s.vue', (name) => {
    expect(containsEmoji(read(`${name}.vue`))).toBe(false)
  })
})
