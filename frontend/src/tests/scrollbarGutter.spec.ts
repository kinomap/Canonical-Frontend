import { afterEach, describe, expect, it } from 'vitest'
import { SCROLLBAR_GUTTER_VAR, installScrollbarGutterVar, measureScrollbarGutter } from '@/lib/scrollbarGutter'

function setWidths(inner: number, client: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: inner })
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: client })
}

describe('scrollbar gutter variable (rail posters = grid posters)', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty(SCROLLBAR_GUTTER_VAR)
    delete (document.documentElement as unknown as { clientWidth?: number }).clientWidth
  })

  it('measures a classic scrollbar and ignores overlay / bogus values', () => {
    setWidths(320, 305)
    expect(measureScrollbarGutter()).toBe(15)
    setWidths(390, 390)
    expect(measureScrollbarGutter()).toBe(0)
    setWidths(1920, 1800)
    expect(measureScrollbarGutter()).toBe(0)
  })

  it('publishes the gutter on <html> and follows resizes until disposed', () => {
    setWidths(320, 305)
    const dispose = installScrollbarGutterVar()
    expect(document.documentElement.style.getPropertyValue(SCROLLBAR_GUTTER_VAR)).toBe('15px')
    setWidths(1440, 1423)
    window.dispatchEvent(new Event('resize'))
    expect(document.documentElement.style.getPropertyValue(SCROLLBAR_GUTTER_VAR)).toBe('17px')
    dispose()
    setWidths(1440, 1440)
    window.dispatchEvent(new Event('resize'))
    expect(document.documentElement.style.getPropertyValue(SCROLLBAR_GUTTER_VAR)).toBe('17px')
  })
})
