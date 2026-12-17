import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import CinemaIntro from '@/components/CinemaIntro.vue'
import { attachIntroAudio, fadeInCurve, fadeInFilm, fadeOutCurve, firstFrameWatcher, introSources, NO_INTRO, rampVolume, resetIntroConfigForTests, safeIntroUrl, sanitizeIntroConfig, startIntro, warmBytes } from '@/lib/cinemaIntro'
import { INTRO_TOKEN, NODE_DEFAULT_INTRO, nodeIntroAnswer, nodeIntroUrl, useNodeIntro } from './nodeIntro'

function media(play: () => Promise<void> | undefined) {
  const element = document.createElement('video')
  Object.defineProperty(element, 'play', { configurable: true, value: vi.fn(play) })
  Object.defineProperty(element, 'pause', { configurable: true, value: vi.fn() })
  return element
}

beforeEach(() => useNodeIntro())

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetIntroConfigForTests()
})

describe('KINOSOTA web intro', () => {
  it('offers the node WebM first and the node MP4 as the fallback, never a clip of this site', () => {
    expect(introSources(NODE_DEFAULT_INTRO)).toEqual([
      { src: nodeIntroUrl('default', 'v1.webm'), type: 'video/webm' },
      { src: nodeIntroUrl('default', 'v1.mp4'), type: 'video/mp4' },
    ])
    expect(introSources(NO_INTRO)).toEqual([])
    expect(NO_INTRO.enabled).toBe(false)
  })

  it('accepts only Media Node intro URLs (ZERO MEDIA ON VPS1/VPS2)', () => {
    const ok = nodeIntroUrl('custom', 'b10e9c8894dac431.mp4', 'https://torrent-node-2.scenrix.com')
    expect(safeIntroUrl(ok, 'watch.scenrix.com')).toBe(ok)
    expect(safeIntroUrl(nodeIntroUrl('default', 'v1-poster.jpg'), 'watch.scenrix.com')).toBe(nodeIntroUrl('default', 'v1-poster.jpg'))
    for (const bad of [
      '/cinema/intro/kinosota-intro-v1.mp4',
      '/media/cinema-intro/b10e9c8894dac431.mp4',
      'https://watch.scenrix.com/intro/default/v1.mp4?token=' + INTRO_TOKEN,
      'http://tg-node-1.scenrix.com/intro/default/v1.mp4?token=' + INTRO_TOKEN,
      'https://tg-node-1.scenrix.com/intro/default/v1.mp4',
      'https://tg-node-1.scenrix.com/intro/default/v1.mp4?token=',
      'https://tg-node-1.scenrix.com/intro/default/v1.mp4?token=a&x=1',
      'https://tg-node-1.scenrix.com/intro/default/../v1.mp4?token=a',
      'https://tg-node-1.scenrix.com/stream/abc?token=a',
      'https://user:pw@tg-node-1.scenrix.com/intro/default/v1.mp4?token=a',
      'javascript:alert(1)',
    ]) expect(safeIntroUrl(bad, 'watch.scenrix.com'), bad).toBeNull()
  })

  it('turns an answer without a usable node URL into no intro at all', () => {
    expect(sanitizeIntroConfig(nodeIntroAnswer({ video_url: '/cinema/intro/kinosota-intro-v1.mp4' }))).toBeNull()
    const off = sanitizeIntroConfig({ enabled: false, targets: {}, video_url: '/cinema/intro/kinosota-intro-v1.mp4' })
    expect(off).toMatchObject({ enabled: false, video_url: '', still_url: '', poster_url: '' })
    const tvInherits = sanitizeIntroConfig(nodeIntroAnswer({ targets: { browser_telegram: false, browser_torrents: true } as never }))
    expect(tvInherits?.targets).toMatchObject({ tv_telegram: false, tv_torrent: true, browser_telegram: false, player_telegram: true })
  })

  it('starts with sound after the click and falls back to a muted intro under a strict autoplay policy', async () => {
    expect(await startIntro(media(() => Promise.resolve()))).toBe('sound')
    let calls = 0
    const strict = media(() => (++calls === 1 ? Promise.reject(new DOMException('', 'NotAllowedError')) : Promise.resolve()))
    expect(await startIntro(strict)).toBe('muted')
    expect(strict.muted).toBe(true)
    expect(await startIntro(media(() => Promise.reject(new Error('no'))))).toBe('blocked')
    expect(await startIntro(media(() => undefined))).toBe('sound') // Old browsers: play() returns nothing.
  })

  it('uses equal-power curves so the crossfade never dips or clips', () => {
    for (let i = 0; i <= 20; i++) {
      const p = i / 20
      expect(fadeOutCurve(p) ** 2 + fadeInCurve(p) ** 2).toBeCloseTo(1, 10)
    }
    expect(fadeOutCurve(0)).toBe(1)
    expect(fadeOutCurve(1)).toBeCloseTo(0, 10)
    expect(fadeInCurve(2)).toBe(1)
  })

  it('ramps HTML5 volume over the dissolve when Web Audio is unavailable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'Date'] })
    const element = media(() => Promise.resolve())
    element.volume = 1
    const audio = attachIntroAudio(element)
    expect(audio.webAudio).toBe(false)
    const fading = audio.fadeOut(900)
    await vi.advanceTimersByTimeAsync(450)
    expect(element.volume).toBeGreaterThan(0.6)
    expect(element.volume).toBeLessThan(0.8)
    await vi.advanceTimersByTimeAsync(500)
    await fading
    expect(element.volume).toBeCloseTo(0, 5)
    const film = media(() => Promise.resolve())
    const fade = fadeInFilm(film, 900)
    expect(film.volume).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    await fade.done
    expect(film.volume).toBe(1)
    const stopped = rampVolume(film, 900, fadeOutCurve)
    stopped.stop()
    await stopped.done
  })

  it('fades the sound through a Web Audio gain node when the page may run audio', async () => {
    vi.useFakeTimers()
    const curve = vi.fn()
    const gain = { gain: { value: 1, setValueAtTime: vi.fn(), setValueCurveAtTime: curve, linearRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() }, connect: vi.fn() }
    const source = { connect: vi.fn() }
    const close = vi.fn(() => Promise.resolve())
    class FakeContext {
      state = 'running'
      currentTime = 3
      destination = {}
      createMediaElementSource = vi.fn(() => source)
      createGain = vi.fn(() => gain)
      close = close
    }
    vi.stubGlobal('AudioContext', FakeContext)
    const element = media(() => Promise.resolve())
    element.crossOrigin = 'anonymous'
    const audio = attachIntroAudio(element)
    expect(audio.webAudio).toBe(true)
    expect(source.connect).toHaveBeenCalledWith(gain)
    const done = audio.fadeOut(900)
    const [values, start, duration] = curve.mock.calls[0]
    expect(start).toBe(3)
    expect(duration).toBeCloseTo(0.9)
    expect(values[0]).toBe(1)
    expect(values[values.length - 1]).toBeCloseTo(0, 5)
    await vi.advanceTimersByTimeAsync(900)
    await done
    expect(close).toHaveBeenCalled()
  })

  it('keeps a suspended audio context away from the element (no sudden silence)', () => {
    class Suspended { state = 'suspended'; close = vi.fn(() => Promise.resolve()); createMediaElementSource = vi.fn() }
    vi.stubGlobal('AudioContext', Suspended)
    const audio = attachIntroAudio(media(() => Promise.resolve()))
    expect(audio.webAudio).toBe(false)
  })

  it('pauses the intro after its sound faded when it is no longer active', async () => {
    const play = vi.fn(() => Promise.resolve())
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: play })
    const pause = vi.fn()
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: pause })
    const wrapper = mount(CinemaIntro, { props: { active: true, fadeMs: 1 } })
    await vi.waitFor(() => expect(play).toHaveBeenCalled())
    await vi.waitFor(() => expect(wrapper.emitted('started')?.[0]).toEqual(['sound']))
    await wrapper.setProps({ active: false })
    await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(1))
    wrapper.unmount()
    expect(pause).toHaveBeenCalledTimes(1) // end() is idempotent.
  })

  it('brings the sound in on the next gesture when a strict autoplay policy started the intro muted', async () => {
    const play = vi.fn().mockRejectedValueOnce(new Error('NotAllowedError')).mockResolvedValue(undefined)
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: play })
    const pause = vi.fn()
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: pause })
    const wrapper = mount(CinemaIntro, { props: { active: true, fadeMs: 1 } })
    await vi.waitFor(() => expect(wrapper.emitted('started')?.[0]).toEqual(['muted']))
    const clip = wrapper.get('video').element as HTMLVideoElement
    expect(clip.muted).toBe(true)
    window.dispatchEvent(new Event('pointerdown'))
    expect(clip.muted).toBe(false)
    wrapper.unmount()
    await vi.waitFor(() => expect(pause).toHaveBeenCalled()) // The fade-out settles before the next test.
  })

  it('has no «Включить звук» button on the intro (TZ §2.2): a muted start is lifted by any tap, silently', async () => {
    const play = vi.fn().mockRejectedValueOnce(new Error('NotAllowedError')).mockResolvedValue(undefined)
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: play })
    const pause = vi.fn()
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: pause })
    const wrapper = mount(CinemaIntro, { props: { active: true, fadeMs: 1 } })
    await vi.waitFor(() => expect(wrapper.emitted('started')?.[0]).toEqual(['muted']))
    const clip = wrapper.get('video').element as HTMLVideoElement
    expect(wrapper.find('[data-testid="cinema-intro-sound"]').exists()).toBe(false)
    expect(wrapper.find('button').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/Включить звук|Turn sound on/)
    expect(clip.muted).toBe(true)
    window.dispatchEvent(new Event('pointerdown'))
    await vi.waitFor(() => expect(clip.muted).toBe(false))
    wrapper.unmount()
    await vi.waitFor(() => expect(pause).toHaveBeenCalled())
  })

  it('has no sound button when the intro started with sound', async () => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: vi.fn(() => Promise.resolve()) })
    const pause = vi.fn()
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: pause })
    const wrapper = mount(CinemaIntro, { props: { active: true, fadeMs: 1 } })
    await vi.waitFor(() => expect(wrapper.emitted('started')?.[0]).toEqual(['sound']))
    expect(wrapper.find('[data-testid="cinema-intro-sound"]').exists()).toBe(false)
    wrapper.unmount()
    await vi.waitFor(() => expect(pause).toHaveBeenCalled())
  })

  it('holds its final picture while the film still loads instead of meeting black', async () => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: vi.fn(() => Promise.resolve()) })
    const pause = vi.fn()
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: pause })
    const wrapper = mount(CinemaIntro, { props: { active: true, fadeMs: 1 } })
    const clip = wrapper.get('video')
    let time = 0
    Object.defineProperties(clip.element, { duration: { configurable: true, get: () => 8 }, currentTime: { configurable: true, get: () => time } })
    time = 4
    await clip.trigger('timeupdate')
    expect(wrapper.classes()).not.toContain('is-holding')
    expect(pause).not.toHaveBeenCalled()
    time = 7.8
    await clip.trigger('timeupdate')
    expect(wrapper.classes()).toContain('is-holding')
    // Ambient hold: the clip is never paused (no freeze, no stutter); it runs out to its last frame.
    expect(pause).not.toHaveBeenCalled()
    expect(wrapper.emitted('finished')).toBeTruthy()
    await clip.trigger('ended')
    expect(pause).not.toHaveBeenCalled()
    await wrapper.setProps({ active: false })
    await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(1)) // Only once the dissolve faded its sound.
    wrapper.unmount()
  })

  it('never holds once the dissolve has begun', async () => {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: vi.fn(() => Promise.resolve()) })
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: vi.fn() })
    const wrapper = mount(CinemaIntro, { props: { active: true, fadeMs: 1 } })
    await wrapper.setProps({ active: false })
    await wrapper.get('video').trigger('ended')
    expect(wrapper.classes()).not.toContain('is-holding')
    wrapper.unmount()
  })

  it('lets the film take over only once it shows moving frames', () => {
    const frames = firstFrameWatcher()
    const film = { paused: true, ended: false, videoWidth: 0, videoHeight: 0, currentTime: 0 }
    const check = (patch: Partial<typeof film>) => frames.check(Object.assign(film, patch) as unknown as HTMLVideoElement)
    expect(check({})).toBe(false) // Still buffering, paused.
    expect(check({ paused: false })).toBe(false) // Playing, but no decoded picture yet.
    expect(check({ videoWidth: 1920, videoHeight: 1080, currentTime: 42 })).toBe(false) // A resume position sets the base.
    expect(check({ currentTime: 42.05 })).toBe(false)
    expect(check({ currentTime: 42.15 })).toBe(true)
    expect(check({ currentTime: 10 })).toBe(false) // A seek back resets the base.
    expect(check({ currentTime: 10.2 })).toBe(true)
    expect(check({ ended: true })).toBe(false)
    frames.reset()
    expect(check({ ended: false, currentTime: 11 })).toBe(false)
  })
})

describe('warmBytes (next-stage warm-up)', () => {
    function streamOf(chunks: number[], status = 206) {
        let index = 0
        let cancelled = false
        const body = {
            getReader: () => ({
                read: async () => (index < chunks.length ? { done: false, value: new Uint8Array(chunks[index++]) } : { done: true, value: undefined }),
                cancel: async () => { cancelled = true },
            }),
            cancel: async () => { cancelled = true },
        }
        return { response: { status, body } as unknown as Response, wasCancelled: () => cancelled }
    }

    it('asks for exactly the first N bytes, reads them and cancels the rest', async () => {
        const seen: { url: string; init?: RequestInit }[] = []
        const { response, wasCancelled } = streamOf([1024 * 1024, 1024 * 1024, 1024 * 1024, 1024 * 1024])
        const fetcher = (async (url: string, init?: RequestInit) => { seen.push({ url, init }); return response }) as unknown as typeof fetch
        expect(await warmBytes('https://node/ad.mp4', 3 * 1024 * 1024, { fetcher })).toBe('done')
        expect(seen[0].url).toBe('https://node/ad.mp4')
        expect((seen[0].init?.headers as Record<string, string>).Range).toBe('bytes=0-3145727')
        expect(seen[0].init?.credentials).toBe('omit')
        expect(wasCancelled()).toBe(true)
    })

    it('is done with a short file and failed on errors, bad statuses and empty answers', async () => {
        expect(await warmBytes('u', 4096, { fetcher: (async () => streamOf([100]).response) as unknown as typeof fetch })).toBe('done')
        expect(await warmBytes('u', 4096, { fetcher: (async () => streamOf([100], 404).response) as unknown as typeof fetch })).toBe('failed')
        expect(await warmBytes('u', 4096, { fetcher: (async () => streamOf([]).response) as unknown as typeof fetch })).toBe('failed')
        expect(await warmBytes('u', 4096, { fetcher: (async () => { throw new Error('net') }) as unknown as typeof fetch })).toBe('failed')
        expect(await warmBytes('', 4096, { fetcher: (async () => streamOf([1]).response) as unknown as typeof fetch })).toBe('failed')
        expect(await warmBytes('u', 0, { fetcher: (async () => streamOf([1]).response) as unknown as typeof fetch })).toBe('failed')
    })

    it('stops at once when the player is released (abort)', async () => {
        const abort = new AbortController()
        const fetcher = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })) as unknown as typeof fetch
        const pending = warmBytes('u', 4096, { fetcher, signal: abort.signal, timeoutMs: 60_000 })
        abort.abort()
        expect(await pending).toBe('failed')
    })
})
