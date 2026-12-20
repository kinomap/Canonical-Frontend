/**
 * Release mobile-unified-player-20261218, live acceptance on watch.scenrix.com (Android Chrome, real tap):
 *  1. the film came in at 100 % right after the pre-roll faded out (no `film:fade-in` after an ad break);
 *  2. the TG pre-roll once logged `audio:fade ad from 1 to 1`: fadeTo() right after set(0) read the lagging
 *     AudioParam.value getter (1) and the ad started at full volume.
 * Phones only: desktop keeps `main.play()` (source pin below).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import adSource from '@/components/AdPlaybackContainer.vue?raw'
import torrentSource from '@/components/TorrentPlayer.vue?raw'
import { FILM_FADE_IN_MS, isFadingIn, resetStageAudioForTests, resumeFilmFaded, routeThroughGain, unlockStageAudio } from '@/lib/mobileAudioFade'

class LaggingParam {
  value = 1
  curves: { from: number; to: number }[] = []
  // like Chrome: the getter keeps the old value until the render thread runs
  setValueAtTime() { return this }
  cancelScheduledValues() { return this }
  linearRampToValueAtTime(v: number) { this.curves.push({ from: this.value, to: v }); return this }
  setValueCurveAtTime(c: Float32Array) { this.curves.push({ from: c[0], to: c[c.length - 1] }); return this }
}
class FakeContext {
  state = 'running'
  currentTime = 0
  destination = {}
  gains: LaggingParam[] = []
  resume() { return Promise.resolve() }
  createGain() { const gain = new LaggingParam(); this.gains.push(gain); return { gain, connect() { return this } } }
  createMediaElementSource() { return { connect() { return this } } }
  createBuffer() { return {} }
  createBufferSource() { return { buffer: null, connect() { return this }, start() { return undefined } } }
}

function video(src = 'https://tg-node-1.scenrix.com/stream/x.mp4', cors = false) {
  const v = document.createElement('video')
  v.setAttribute('src', src)
  if (cors) v.crossOrigin = 'anonymous'
  v.play = vi.fn(() => Promise.resolve())
  return v
}

afterEach(() => { resetStageAudioForTests(); delete (globalThis as { AudioContext?: unknown }).AudioContext; vi.useRealTimers() })

describe('gain route: a fade right after set(0) starts from 0', () => {
  it('the ad fades in 0 -> 1 even while AudioParam.value still reads 1', async () => {
    let made: FakeContext | null = null
    ;(globalThis as { AudioContext?: unknown }).AudioContext = class extends FakeContext { constructor() { super(); made = this } }
    expect(unlockStageAudio()).toBe(true)
    const ad = video('https://torrent-node-1.scenrix.com/ads/a.mp4', true)
    const route = routeThroughGain(ad, 'ad')!
    route.set(0)
    void route.fadeTo(1, 10)
    const gain = made!.gains[0]
    expect(gain.value).toBe(1) // the getter still lags: the old code built its curve «from 1 to 1»
    expect(gain.curves.at(-1)).toEqual({ from: 0, to: 1 })
    // a fade without a preceding set() starts from the level the gain really has (0.5.7.9: modelled, not the getter)
    made!.currentTime = 1
    void route.fadeTo(0, 10)
    expect(gain.curves.at(-1)!.from).toBe(1)
    expect(gain.curves.at(-1)!.to).toBeCloseTo(0, 6)
  })
})

describe('resumeFilmFaded (phones, after an ad break)', () => {
  it('Android / writable volume: starts at 0, plays, ramps to 1, never left below 1', async () => {
    const film = video()
    film.volume = 1
    const played = resumeFilmFaded(film, 40)
    expect(film.play).toHaveBeenCalledTimes(1)
    expect(film.volume).toBeLessThan(0.2)
    expect(isFadingIn(film)).toBe(true)
    await played
    await new Promise((r) => setTimeout(r, 120))
    expect(isFadingIn(film)).toBe(false)
    expect(film.volume).toBe(1)
  })
  it('iOS native HLS: never touched (the ad already reached 0), just plays', () => {
    const film = video('https://torrent-node-1.scenrix.com/hls/x/main.m3u8')
    film.volume = 1
    resumeFilmFaded(film)
    expect(film.play).toHaveBeenCalledTimes(1)
    expect(film.volume).toBe(1)
    expect(isFadingIn(film)).toBe(false)
  })
  it('default duration is the intro -> film fade of VideoPlayer', () => {
    expect(FILM_FADE_IN_MS).toBe(600)
  })
})

describe('source pins', () => {
  it('the ad container fades the film in only on phones after a break; desktop keeps main.play()', () => {
    expect(adSource).toContain("function resumeMain(afterBreak:boolean){if(mobile&&afterBreak){resumeFilmFaded(props.main)?.catch?.(()=>{});return}props.main?.play()?.catch(()=>{})}")
    expect(adSource).toContain('resumeMain(paused);if(!props.hostStarts&&(paused||props.veil?.shown.value))resumed()')
    expect(adSource).toContain('if(!disposed&&!busy.value&&props.source){resumeMain(paused);if(paused)resumed()}')
  })
  it('WebKit: the ad element is routed into the stage GainNode in the tap (source-less, gain 0), not right before play()', () => {
    expect(adSource).toContain("if(mobile){const route=routeThroughGain(el,'ad');if(route)route.set(0)}}")
  })
  it('TorrentPlayer does not jump the film back to 100 % while it fades in', () => {
    expect(torrentSource).toContain('if (!isFadingIn(v)) { try { v.volume = 1 } catch { /* read-only volume (iOS) */ } }')
  })
})
