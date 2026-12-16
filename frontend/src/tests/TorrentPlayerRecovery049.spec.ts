import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { introClock, MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { RESUME_REWIND_S } from '@/lib/streamRecovery'
import { ApiError } from '@/api/client'
import { useNodeIntro } from './nodeIntro'
const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
import Player from '@/components/TorrentPlayer.vue'

// 0.4.9 playback resilience: the in-browser torrent player never closes a film on a broken stream.
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } }
const ticket = (url: string, source_id = 's-1080') => ({ stream_url: url, expires_at: '2026-12-16T12:00:00Z', title: 'Film', source_id })
let clock = 0
beforeEach(() => {
  api.playbackTicket.mockReset()
  useNodeIntro()
  vi.spyOn(introClock, 'now').mockImplementation(() => (clock += MIN_INTRO_MS))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetIntroConfigForTests() })

/** Start the film and get past the intro: the film plays at minute 10 of 90. */
async function playingFilm(props: Record<string, unknown> = {}, filmDuration = 5400) {
  api.playbackTicket.mockResolvedValueOnce(ticket('https://media.example/stream/old.mp4'))
  const w = mount(Player, { ...options, props: { access: true, accessError: false, kind: 'movie', tmdbId: 77, ready: true, ...props } })
  await w.get('.browser-play').trigger('click'); await flushPromises()
  const el = w.get('video.torrent-video'), film = el.element as HTMLVideoElement
  const state = { paused: true, time: 0, width: 0, error: 0 }
  const play = vi.fn(() => Promise.resolve())
  const load = vi.fn()
  Object.defineProperties(film, {
    play: { configurable: true, value: play },
    load: { configurable: true, value: load },
    paused: { configurable: true, get: () => state.paused },
    duration: { configurable: true, get: () => filmDuration },
    currentTime: { configurable: true, get: () => state.time, set: (v: number) => { state.time = v } },
    videoWidth: { configurable: true, get: () => state.width },
    videoHeight: { configurable: true, get: () => (state.width ? 1080 : 0) },
    error: { configurable: true, get: () => (state.error ? { code: state.error } : null) },
  })
  await el.trigger('loadedmetadata')
  state.paused = false; state.width = 1920; await el.trigger('playing')
  state.time = 0.05; await el.trigger('timeupdate')
  for (const c of w.findAll('.cinema-intro video')) await c.trigger('ended')
  state.time = 0.2; await el.trigger('timeupdate')
  expect(w.get('[data-testid="launch-overlay"]').classes()).toContain('is-hidden')
  state.time = 600; await el.trigger('timeupdate')
  vi.useFakeTimers()
  return { w, el: () => w.get('video.torrent-video'), state, play, load }
}

describe('TorrentPlayer stream recovery (0.4.9)', () => {
  it('a network break mid-film reopens at the same second, then with a fresh ticket of the SAME release', async () => {
    const { w, el, state, play, load } = await playingFilm()
    state.error = 2
    await el().trigger('error')
    expect(w.find('video.torrent-video').exists()).toBe(true)
    expect(w.find('[role="alert"]').exists()).toBe(false)
    expect(w.find('[data-testid="torrent-reconnecting"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
    expect(api.playbackTicket).toHaveBeenCalledTimes(1)        // the 1st attempt reopens the same ticket
    await el().trigger('error')                                 // ...which fails again
    api.playbackTicket.mockResolvedValueOnce(ticket('https://media.example/stream/fresh.mp4'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(api.playbackTicket).toHaveBeenLastCalledWith('movie', 77, { source_id: 's-1080' })
    expect(el().attributes('src')).toBe('https://media.example/stream/fresh.mp4')
    state.error = 0; state.time = 0; play.mockClear()
    await el().trigger('loadedmetadata')
    expect(state.time).toBe(600 - RESUME_REWIND_S)
    expect(play).toHaveBeenCalled()
    await el().trigger('playing'); await flushPromises()
    expect(w.find('[data-testid="torrent-reconnecting"]').exists()).toBe(false)
    expect(w.find('[data-testid="launch-overlay"]').exists() && !w.get('[data-testid="launch-overlay"]').classes().includes('is-hidden')).toBe(false)
    w.unmount()
  })

  it('«ended» long before the end is a cut stream: the player stays and reopens', async () => {
    const { w, el, load } = await playingFilm()
    await el().trigger('ended'); await flushPromises()
    expect(w.find('video.torrent-video').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
    w.unmount()
  })

  it('«ended» with an unknown duration (.ts / Infinity) after the film played: the player stays and reopens', async () => {
    const { w, el, state, load } = await playingFilm({}, Infinity)
    await el().trigger('ended'); await flushPromises()
    expect(w.find('video.torrent-video').exists()).toBe(true)
    expect(w.find('[role="alert"]').exists()).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(load).toHaveBeenCalledTimes(1)
    state.time = 0; await el().trigger('loadedmetadata')
    expect(state.time).toBe(600 - RESUME_REWIND_S)
    await el().trigger('playing'); await flushPromises()
    state.time = 600.5; await el().trigger('timeupdate')
    await el().trigger('ended'); await flushPromises()         // nothing past the cut second: the real end
    expect(w.find('video.torrent-video').exists()).toBe(false)
    expect(w.find('[role="alert"]').exists()).toBe(false)
    w.unmount()
  })

  it('a final refusal of the fresh ticket ends with the explicit «interrupted» message', async () => {
    const { w, el, state } = await playingFilm()
    state.error = 2
    await el().trigger('error')
    await vi.advanceTimersByTimeAsync(1000)
    await el().trigger('error')
    api.playbackTicket.mockRejectedValueOnce(new ApiError(403, 'PRO_REQUIRED'))
    await vi.advanceTimersByTimeAsync(2000); await flushPromises()
    expect(w.find('video.torrent-video').exists()).toBe(false)
    expect(w.get('[role="alert"]').text()).toContain('Воспроизведение прервалось')
    w.unmount()
  })

  it('the real end of the film still closes the player', async () => {
    const { w, el, state } = await playingFilm()
    state.time = 5390; await el().trigger('timeupdate')
    await el().trigger('ended'); await flushPromises()
    expect(w.find('video.torrent-video').exists()).toBe(false)
    expect(w.find('[role="alert"]').exists()).toBe(false)
    w.unmount()
  })
})
