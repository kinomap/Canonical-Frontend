/**
 * TV player 054: stream auto-recovery, persistent breadcrumbs, pointer HUD / timeline seek, dub switching.
 * Same harness as TvPlayerView.spec.ts (HTML5 engine in jsdom: no audioTracks → the Media Node `a=N` path).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { nextTick, type Ref } from 'vue'

const api = vi.hoisted(() => ({
  startPlayback: vi.fn(),
  stopPlayback: vi.fn(),
  heartbeatPlayback: vi.fn(),
  getMovie: vi.fn(),
  getSeriesDetail: vi.fn(),
  startSeriesPlayback: vi.fn(),
  getAudioTracks: vi.fn(),
  playbackTicket: vi.fn(),
  sources: vi.fn(),
  detail: vi.fn(),
  writer: vi.fn(),
  getResume: vi.fn(),
}))
const authMock = vi.hoisted(() => ({ token: null as null | Ref<string | null> }))

vi.mock('@/lib/cinemaIntro', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/cinemaIntro')>()), probeFilmBytes: vi.fn(async () => 'ready') }))
vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>()
  return {
    ...actual,
    apiClient: {
      startPlayback: api.startPlayback,
      stopPlayback: api.stopPlayback,
      heartbeatPlayback: api.heartbeatPlayback,
      getMovie: api.getMovie,
      getSeriesDetail: api.getSeriesDetail,
      startSeriesPlayback: api.startSeriesPlayback,
      getAudioTracks: api.getAudioTracks,
    },
  }
})
vi.mock('@/api/torrents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/torrents')>()
  return {
    ...actual,
    torrentPlaybackApi: { playbackTicket: api.playbackTicket, sources: api.sources },
    torrentsApi: { detail: api.detail },
  }
})
vi.mock('@/api/watchHistory', () => ({
  createHistoryWriter: () => api.writer,
  getResume: api.getResume,
}))
vi.mock('@/stores/auth', async () => {
  const { ref, computed } = await import('vue')
  const token = ref<string | null>(null)
  authMock.token = token
  const store = { token, user: ref(null), isAuthenticated: computed(() => !!token.value) }
  return { useAuthStore: () => store }
})

import TvPlayerView from '@/views/tv/TvPlayerView.vue'
import { MIN_INTRO_MS, resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { readTvCrumbs, resetTvCrashLogForTests } from '@/views/tv/tvCrashLog'
import { tvDebugLines } from '@/views/tv/tvDebugConsole'
import { DECODER_RELEASE_MS } from '@/views/tv/tvNativePlayer'
import { TV_CONTROLS_HIDE_MS } from '@/views/tv/tvPlayback'

const DURATION = 6000
const TOKEN_URL = 'https://torrent-1.example/stream/0f8fad5b-d9cb-469f-a165-70867728950e'
let playing = false
let position = 0

function stubMedia() {
  playing = false
  position = 0
  Object.defineProperty(HTMLMediaElement.prototype, 'paused', { configurable: true, get: () => !playing })
  Object.defineProperty(HTMLMediaElement.prototype, 'duration', { configurable: true, get: () => DURATION })
  Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
    configurable: true,
    get: () => position,
    set: (value: number) => { position = value },
  })
  HTMLMediaElement.prototype.play = vi.fn(function (this: HTMLMediaElement) {
    if (!playing) { playing = true; this.dispatchEvent(new Event('play')) }
    return Promise.resolve()
  })
  HTMLMediaElement.prototype.pause = vi.fn(function (this: HTMLMediaElement) {
    if (playing) { playing = false; this.dispatchEvent(new Event('pause')) }
  })
  HTMLMediaElement.prototype.load = vi.fn()
}

let router: Router
let wrapper: VueWrapper | undefined

async function mountPlayer(query: Record<string, string>) {
  await router.push({ path: '/tv/player', query })
  wrapper = mount(TvPlayerView, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
  await nextTick()
  await flushPromises()
  await vi.advanceTimersByTimeAsync(MIN_INTRO_MS)
  await flushPromises()
  return wrapper
}

const movieQuery = { src: 'catalog', kind: 'movie', id: 'm1' }
const torrentQuery = { src: 'torrent', kind: 'movie', id: '550' }
const has = (id: string) => (wrapper as VueWrapper).find(`[data-testid="${id}"]`).exists()
const video = () => wrapper!.get('[data-testid="tv-video"]').element as HTMLVideoElement
const src = () => video().getAttribute('src')

async function playAt(seconds: number) {
  position = seconds
  video().dispatchEvent(new Event('timeupdate'))
  await flushPromises()
}

async function fail() {
  Object.defineProperty(video(), 'error', { configurable: true, value: { code: 2 } })
  video().dispatchEvent(new Event('error'))
  await flushPromises()
}

async function reopened() {
  // The HTML5 adapter frees the decoder first, then sets the new src; the clip reports canplay → resume seek.
  await vi.advanceTimersByTimeAsync(DECODER_RELEASE_MS + 50)
  await flushPromises()
  video().dispatchEvent(new Event('loadedmetadata'))
  video().dispatchEvent(new Event('canplay'))
  await flushPromises()
}

function audioTrack(index: number, title: string) {
  return { index, language: 'rus', title, codec: 'aac', channels: 2 }
}

function source(id: string, voices: string[], tracks = [audioTrack(1, 'Дубляж'), audioTrack(2, 'Многоголосый')]) {
  return { source_id: id, title: `Release ${id}`, voices, quality: '1080p', health: 'good', episodes: [], audio_tracks: tracks, tv_compatible: true }
}

describe('TvPlayerView 054', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    Element.prototype.scrollIntoView = vi.fn()
    localStorage.clear()
    resetTvCrashLogForTests()
    stubMedia()
    authMock.token!.value = 'jwt'
    for (const fn of Object.values(api)) fn.mockReset()
    api.startPlayback.mockResolvedValue({ session_id: 'sess-1', media_url: 'https://node.example/stream/src-1?token=t1', heartbeat_interval_seconds: 30 })
    api.stopPlayback.mockResolvedValue(undefined)
    api.heartbeatPlayback.mockResolvedValue(undefined)
    api.getMovie.mockResolvedValue({ id: 'm1', title: 'Матрица', overview: '', year: 1999, poster: null, backdrop: null })
    api.getAudioTracks.mockResolvedValue([])
    api.getResume.mockResolvedValue({ item: null })
    api.writer.mockResolvedValue(undefined)
    api.detail.mockResolvedValue({ title: 'Бойцовский клуб', overview: '', year: 1999, backdrop: null })
    api.playbackTicket.mockResolvedValue({ stream_url: TOKEN_URL, source_id: 'src-a', title: 'Бойцовский клуб' })
    api.sources.mockResolvedValue({ sources: [source('src-a', ['Дубляж'])], selected_source_id: 'src-a' })

    router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/tv', component: { render: () => null } },
      { path: '/tv/player', component: TvPlayerView },
      { path: '/:any(.*)*', component: { render: () => null } },
    ] })
    router.push('/tv')
    await router.isReady()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
    vi.useRealTimers()
    resetIntroConfigForTests()
  })

  describe('auto-recovery (task 1)', () => {
    it('a network error mid-film reopens the stream at the same second instead of the error screen', async () => {
      await mountPlayer(movieQuery)
      await playAt(754)
      await fail()
      expect(has('tv-player-error')).toBe(false)
      expect(has('tv-recovery')).toBe(true)
      await vi.advanceTimersByTimeAsync(800)
      await reopened()
      expect(src()).toBe('https://node.example/stream/src-1?token=t1')
      expect(position).toBe(754)
      expect(api.startPlayback).toHaveBeenCalledTimes(1)       // 1st attempt reuses the URL
      expect(readTvCrumbs().map(c => c.e)).toEqual(expect.arrayContaining(['media_error', 'recovery', 'reopen']))
    })

    it('the second attempt asks for a fresh stream URL (expired token), the budget ends on the error screen', async () => {
      await mountPlayer(movieQuery)
      await playAt(300)
      api.startPlayback.mockResolvedValue({ session_id: 'sess-2', media_url: 'https://node.example/stream/src-1?token=t2', heartbeat_interval_seconds: 30 })
      await fail()
      await vi.advanceTimersByTimeAsync(800)
      await reopened()
      await fail()
      await vi.advanceTimersByTimeAsync(2100)
      await reopened()
      expect(api.startPlayback).toHaveBeenCalledTimes(2)
      expect(src()).toBe('https://node.example/stream/src-1?token=t2')
      expect(position).toBe(300)
      for (let i = 0; i < 6; i++) {
        await fail()
        await vi.advanceTimersByTimeAsync(16_000)
        await reopened()
      }
      expect(has('tv-player-error')).toBe(true)
      expect(readTvCrumbs().some(c => c.e === 'error_screen')).toBe(true)
    })

    it('a premature «ended» (cut progressive stream) resumes instead of finishing the film', async () => {
      await mountPlayer(torrentQuery)
      await playAt(1200)
      video().dispatchEvent(new Event('ended'))
      await flushPromises()
      expect(has('tv-recovery')).toBe(true)
      await vi.advanceTimersByTimeAsync(800)
      await reopened()
      expect(position).toBe(1200)
      expect(src()).toBe(TOKEN_URL)
    })

    it('a frozen picture while playing is detected by the watchdog', async () => {
      await mountPlayer(torrentQuery)
      await playAt(500)
      await vi.advanceTimersByTimeAsync(36_000)                 // no timeupdate for > 30 s
      expect(readTvCrumbs().some(c => c.e === 'stall')).toBe(true)
      await vi.advanceTimersByTimeAsync(1000)
      await reopened()
      expect(position).toBe(500)
    })

    it('an unclean previous session (MSX restarted) is reported from localStorage', async () => {
      localStorage.setItem('kinosota.tv.session.v1', JSON.stringify({ id: 'old1', startedAt: Date.now() - 900_000, lastAliveAt: Date.now() - 60_000, ended: false, alive: { pos: 812, engine: 'HTML5', buf: 3, heap: 210 } }))
      await mountPlayer(movieQuery)
      expect(tvDebugLines().some(line => line.includes('Прошлый сеанс плеера оборвался') && line.includes('позиция 812'))).toBe(true)
      wrapper!.unmount()
      wrapper = undefined
      expect(JSON.parse(localStorage.getItem('kinosota.tv.session.v1')!).ended).toBe(true)
    })
  })

  describe('pointer HUD and timeline (task 2)', () => {
    function timeline() {
      const el = wrapper!.get('[data-testid="tv-timeline"]').element as HTMLElement
      el.getBoundingClientRect = () => ({ left: 100, width: 1000, top: 0, height: 10, right: 1100, bottom: 10, x: 100, y: 0, toJSON: () => ({}) })
      return el
    }
    const down = 'PointerEvent' in window ? 'pointerdown' : 'mousedown'
    const move = 'PointerEvent' in window ? 'pointermove' : 'mousemove'
    const up = 'PointerEvent' in window ? 'pointerup' : 'mouseup'

    it('a click on the timeline seeks there; the timeline never jumps back while the engine catches up', async () => {
      await mountPlayer(movieQuery)
      await playAt(60)
      const bar = timeline()
      bar.dispatchEvent(new MouseEvent(move, { clientX: 350, bubbles: true }))
      await nextTick()
      expect(wrapper!.get('[data-testid="tv-timeline-preview"]').text()).toBe('25:00')
      bar.dispatchEvent(new MouseEvent(down, { clientX: 600, bubbles: true }))
      bar.dispatchEvent(new MouseEvent(up, { clientX: 600, bubbles: true }))
      await flushPromises()
      expect(position).toBe(3000)
      // The engine still reports the old second while rebuffering: the timeline holds 50:00.
      await playAt(61)
      expect(wrapper!.get('[data-testid="tv-time-current"]').text()).toBe('50:00')
      await playAt(3001)
      expect(wrapper!.get('[data-testid="tv-time-current"]').text()).toBe('50:01')
      expect(readTvCrumbs().some(c => c.e === 'seek' && c.d?.via === 'pointer')).toBe(true)
    })

    it('drag shows the preview and commits only on release', async () => {
      await mountPlayer(movieQuery)
      await playAt(10)
      const bar = timeline()
      bar.dispatchEvent(new MouseEvent(down, { clientX: 200, bubbles: true }))
      bar.dispatchEvent(new MouseEvent(move, { clientX: 400, bubbles: true }))
      await nextTick()
      expect(position).toBe(10)
      expect(wrapper!.get('[data-testid="tv-timeline-preview"]').text()).toBe('30:00')
      bar.dispatchEvent(new MouseEvent(up, { clientX: 400, bubbles: true }))
      await flushPromises()
      expect(position).toBe(1800)
    })

    it('HUD buttons work with a pointer and the remote keeps working', async () => {
      await mountPlayer(movieQuery)
      await playAt(100)
      await wrapper!.get('[data-testid="tv-hud-fwd"]').trigger('click')
      expect(position).toBe(130)
      await wrapper!.get('[data-testid="tv-hud-rew"]').trigger('click')
      expect(position).toBe(120)
      await wrapper!.get('[data-testid="tv-hud-play"]').trigger('click')
      expect(playing).toBe(false)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await flushPromises()
      expect(playing).toBe(true)
      await wrapper!.get('[data-testid="tv-hud-audio"]').trigger('click')
      expect(has('tv-panel')).toBe(true)
    })

    it('a click on the picture wakes the hidden HUD first, then is OK; HUD clicks and taps never double-toggle (§ 2.2)', async () => {
      await mountPlayer(movieQuery)
      await playAt(100)
      // The single <video> only reads metadata before play(): no pre-roll buffer next to the film on a weak TV.
      expect(video().getAttribute('preload')).toBe('metadata')
      const root = wrapper!.get('[data-testid="tv-player"]')
      const hidden = () => root.classes().includes('controls-hidden')
      await root.trigger('mousemove')
      await vi.advanceTimersByTimeAsync(TV_CONTROLS_HIDE_MS + 100)
      expect(hidden()).toBe(true)
      expect(playing).toBe(true)

      await wrapper!.get('[data-testid="tv-video"]').trigger('click')
      expect(playing).toBe(true)
      expect(hidden()).toBe(false)
      await wrapper!.get('[data-testid="tv-video"]').trigger('click')
      await flushPromises()
      expect(playing).toBe(false)
      await wrapper!.get('[data-testid="tv-video"]').trigger('click')
      await flushPromises()
      expect(playing).toBe(true)

      // A touch tap: touchstart wakes the hidden HUD, the click right after it must not pause.
      await vi.advanceTimersByTimeAsync(TV_CONTROLS_HIDE_MS + 100)
      expect(hidden()).toBe(true)
      await root.trigger('touchstart')
      await root.trigger('click')
      await flushPromises()
      expect(playing).toBe(true)
      expect(hidden()).toBe(false)

      // HUD buttons own their clicks: one press = one toggle, the bubbling click is not "the picture".
      await vi.advanceTimersByTimeAsync(500)
      await wrapper!.get('[data-testid="tv-hud-play"]').trigger('click')
      await flushPromises()
      expect(playing).toBe(false)
    })

    it('a timeline drag released off the bar seeks once and is not a click on the picture', async () => {
      await mountPlayer(movieQuery)
      await playAt(10)
      const bar = timeline()
      bar.dispatchEvent(new MouseEvent(down, { clientX: 200, bubbles: true }))
      bar.dispatchEvent(new MouseEvent(up, { clientX: 600, bubbles: true }))
      await flushPromises()
      expect(position).toBe(3000)
      // The browser then fires click on the common ancestor (the player root) — not a play/pause.
      await wrapper!.get('[data-testid="tv-player"]').trigger('click')
      await flushPromises()
      expect(playing).toBe(true)
    })
  })

  describe('dub switching mid-film (task 3)', () => {
    it('HTML5 without audioTracks: the Media Node serves the chosen track first (a=N) from the same second', async () => {
      await mountPlayer(torrentQuery)
      await playAt(1500)
      await wrapper!.get('[data-testid="tv-hud-audio"]').trigger('click')
      await flushPromises()
      expect(wrapper!.get('[data-testid="tv-panel-option-0"]').text()).toContain('Дубляж')
      expect(wrapper!.get('[data-testid="tv-panel-option-1"]').text()).toContain('Многоголосый')
      await wrapper!.get('[data-testid="tv-panel-option-1"]').trigger('click')
      await flushPromises()
      await reopened()
      expect(src()).toBe(`${TOKEN_URL}?a=2`)
      expect(position).toBe(1500)
      expect(readTvCrumbs().some(c => c.e === 'audio_node' && c.d?.a === 2)).toBe(true)
      // Back to the original track drops the parameter.
      await wrapper!.get('[data-testid="tv-hud-audio"]').trigger('click')
      await flushPromises()
      await wrapper!.get('[data-testid="tv-panel-option-0"]').trigger('click')
      await flushPromises()
      await reopened()
      expect(src()).toBe(TOKEN_URL)
    })

    it('TZ 057: the audio popup is a centred card — ↑/↓ walk its list, the scrim and a pick of the current dub fold it', async () => {
      await mountPlayer(torrentQuery)
      await playAt(1500)
      const key = (k: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
      const focused = () => wrapper!.find('.tv-focused').attributes('data-testid')
      await wrapper!.get('[data-testid="tv-hud-audio"]').trigger('click')
      await flushPromises()
      expect(wrapper!.find('[data-testid="tv-panel-scrim"]').exists()).toBe(true)
      expect(focused()).toBe('tv-panel-option-0')
      key('ArrowDown')
      await nextTick()
      expect(focused()).toBe('tv-panel-option-1')
      key('ArrowRight')
      await nextTick()
      expect(focused()).toBe('tv-panel-option-1')
      key('ArrowUp')
      await nextTick()
      key('ArrowUp')
      await nextTick()
      expect(focused()).toBe('tv-panel-tab-audio')
      await wrapper!.get('[data-testid="tv-panel-scrim"]').trigger('click')
      await nextTick()
      expect(wrapper!.find('[data-testid="tv-panel"]').exists()).toBe(false)
      // the remote ▼ opens the same popup; OK on the current dub folds it without reopening the film
      key('ArrowDown')
      await flushPromises()
      expect(wrapper!.find('[data-testid="tv-panel"]').exists()).toBe(true)
      await wrapper!.get('[data-testid="tv-panel-tab-audio"]').trigger('click')
      await wrapper!.get('[data-testid="tv-panel-option-0"]').trigger('click')
      await flushPromises()
      expect(wrapper!.find('[data-testid="tv-panel"]').exists()).toBe(false)
      expect(src()).toBe(TOKEN_URL)
    })

    it('the title card soundtrack starts with a=N straight away on a browser without audioTracks (no reopen)', async () => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'audioTracks')
      Object.defineProperty(HTMLMediaElement.prototype, 'audioTracks', { configurable: true, get: () => undefined })
      try {
        await mountPlayer({ ...torrentQuery, audio_track: '2' })
        expect(src()).toBe(`${TOKEN_URL}?a=2`)
      } finally {
        if (descriptor) Object.defineProperty(HTMLMediaElement.prototype, 'audioTracks', descriptor)
      }
    })

    it('another release with a different voice-over continues from the same second', async () => {
      api.sources.mockResolvedValue({
        sources: [source('src-a', ['Дубляж']), source('src-b', ['HDRezka'], [audioTrack(1, 'HDRezka')])],
        selected_source_id: 'src-a',
      })
      await mountPlayer(torrentQuery)
      await playAt(2222)
      api.playbackTicket.mockResolvedValue({ stream_url: 'https://torrent-2.example/stream/1f8fad5b-d9cb-469f-a165-70867728950e', source_id: 'src-b', title: 'Бойцовский клуб' })
      await wrapper!.get('[data-testid="tv-hud-audio"]').trigger('click')
      await flushPromises()
      const options = wrapper!.findAll('.tv-panel-option').map(o => o.text())
      const other = options.findIndex(text => text.includes('HDRezka'))
      expect(options[other]).toContain('Другая раздача')
      await wrapper!.get(`[data-testid="tv-panel-option-${other}"]`).trigger('click')
      await flushPromises()
      expect(api.playbackTicket).toHaveBeenLastCalledWith('movie', 550, { source_id: 'src-b' })
      await reopened()
      expect(src()).toBe('https://torrent-2.example/stream/1f8fad5b-d9cb-469f-a165-70867728950e')
      expect(position).toBe(2222)
    })
  })
})
