import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import CinemaIntro from '@/components/CinemaIntro.vue'
import { FILM_PROBE_RANGE, MIN_INTRO_MS, createIntroGate, pausedFilmReady, probeFilmBytes, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { useNodeIntro } from './nodeIntro'

describe('intro gate: the minimum counts only when the film bytes are ready', () => {
  it('never opens before the minimum, ready or not', () => {
    const gate = createIntroGate(0)
    expect(gate.open(true, true, MIN_INTRO_MS - 1)).toBe(false)
    expect(gate.open(false, true, 100)).toBe(false)
  })
  it('opens at the mark when the film is ready, even before the clip ends', () => {
    const gate = createIntroGate(0)
    expect(gate.open(true, false, MIN_INTRO_MS)).toBe(true)
    expect(gate.fullClip).toBe(false)
  })
  it('a film not ready at the mark: the clip plays to its end, then the film must be ready', () => {
    const gate = createIntroGate(0)
    expect(gate.open(false, false, MIN_INTRO_MS)).toBe(false)
    expect(gate.fullClip).toBe(true)
    expect(gate.open(true, false, MIN_INTRO_MS + 3000)).toBe(false) // film arrived, clip still plays
    expect(gate.open(false, true, MIN_INTRO_MS + 9000)).toBe(false) // clip over, film still not ready: no black screen
    expect(gate.open(true, true, MIN_INTRO_MS + 9500)).toBe(true)
  })
})

describe('film readiness', () => {
  const film = (patch: Record<string, unknown>) => ({ error: null, readyState: 0, currentTime: 0, buffered: { length: 0, end: () => 0 }, ...patch }) as unknown as HTMLMediaElement
  it('needs future data, or a decoded frame plus buffer ahead when the browser suspended loading', () => {
    expect(pausedFilmReady(null)).toBe(false)
    expect(pausedFilmReady(film({ readyState: 3 }))).toBe(true)
    expect(pausedFilmReady(film({ readyState: 1 }))).toBe(false) // metadata only and still loading: not ready
    expect(pausedFilmReady(film({ readyState: 0 }), true)).toBe(false) // nothing arrived at all
    // Safari / iOS stop a paused video after its header (suspend, readyState 1): the first bytes did arrive.
    expect(pausedFilmReady(film({ readyState: 1, buffered: { length: 1, end: () => 0.4 } }), true)).toBe(true)
    expect(pausedFilmReady(film({ readyState: 2, buffered: { length: 1, end: () => 0.3 } }), true)).toBe(true)
    expect(pausedFilmReady(film({ readyState: 3, error: {} }))).toBe(false)
  })
  it('probes the film bytes with one Range request, never with credentials', async () => {
    const body = { getReader: () => ({ read: async () => ({ value: new Uint8Array(4) }), cancel: async () => {} }) }
    const fetcher = vi.fn(async () => ({ status: 206, body })) as unknown as typeof fetch
    expect(await probeFilmBytes('https://tg-node.scenrix.com/stream/x?token=t', { fetcher })).toBe('ready')
    expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ headers: { Range: FILM_PROBE_RANGE }, credentials: 'omit' }))
    expect(await probeFilmBytes('u', { fetcher: (async () => ({ status: 404 })) as unknown as typeof fetch })).toBe('failed')
    expect(await probeFilmBytes('', { fetcher })).toBe('failed')
  })
})

describe('intro sound', () => {
  it('loads the clip in CORS mode so the Web Audio path never goes silent', () => {
    useNodeIntro()
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: vi.fn(() => Promise.resolve()) })
    const wrapper = mount(CinemaIntro, { props: { active: true } })
    expect(wrapper.get('video').attributes('crossorigin')).toBe('anonymous')
    wrapper.unmount()
    resetIntroConfigForTests()
  })
})
