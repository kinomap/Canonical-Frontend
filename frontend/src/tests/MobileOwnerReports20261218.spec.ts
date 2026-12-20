/**
 * Owner reports after the live release mobile-unified-player-20261218 (phones only, desktop and /tv unchanged):
 *  1. «TG films do not seek»: WebKit ended a seek / rebuffer without «seeked» / «playing» (after an ad break); the
 *     «Загрузка фрагмента…» indicator covered the playing film for 30 s and the recovery reopened the stream at the old
 *     target (seek_stall, a jump back). timeupdate now closes a seek the element itself reports as landed.
 *  2. «Отключить рекламу с PRO» covered the ad: on phones it is teleported under the stage and smaller.
 *  3. The intro tore at the start (picture + sound): the TG film fetches only metadata while the intro plays, and the
 *     stage AudioContext uses latencyHint 'playback'.
 */
import { afterEach, describe, expect, it } from 'vitest'
import adSource from '@/components/AdPlaybackContainer.vue?raw'
import videoSource from '@/components/VideoPlayer.vue?raw'
import torrentSource from '@/components/TorrentPlayer.vue?raw'
import movieSource from '@/views/MovieDetailsView.vue?raw'
import seriesSource from '@/views/SeriesDetailsView.vue?raw'
import { resetStageAudioForTests, unlockStageAudio } from '@/lib/mobileAudioFade'
import { StreamRecovery as Recovery } from '@/lib/streamRecovery'

afterEach(() => { resetStageAudioForTests(); delete (globalThis as { AudioContext?: unknown }).AudioContext })

describe('1. a seek that landed without «seeked» is closed by timeupdate (phones)', () => {
  it('VideoPlayer and TorrentPlayer clear the indicator and the pending seek when the element is no longer seeking', () => {
    // 0.5.7.9: phones also close it on pause with HAVE_CURRENT_DATA (MobileIphoneAudioSeek0579.spec.ts)
    expect(videoSource).toContain('if (mobileUi && !videoRef.value.seeking && videoRef.value.readyState >= 2) {')
    expect(videoSource).toContain('if (recovery.seeking && filmPlayed && resumeAt === null && !recovery.busy) recovery.noteSeeked(videoRef.value.currentTime)')
    expect(torrentSource).toContain('if (mobile && v && !v.seeking && !v.paused && v.readyState >= 3) {')
    expect(torrentSource).toContain('if (recovery.seeking && filmPlayed && resumeAt === null && !recovery.busy) recovery.noteSeeked(v.currentTime)')
  })
  it('without it a seek that never «seeked» triggers seek_stall at the old target; with noteSeeked it does not', () => {
    let now = 0
    const mk = () => new Recovery((() => new Promise(() => {})) as never, { now: () => now, schedule: () => 0, cancel: () => {} })
    const stuck = mk(); stuck.setExpectPlaying(true); stuck.noteSeeking(1800); now += 21_000
    expect(stuck.check()).toBe(true)
    now = 0
    const landed = mk(); landed.setExpectPlaying(true); landed.noteSeeking(1800); landed.noteSeeked(1801); now += 21_000
    expect(landed.check()).toBe(false)
  })
})

describe('2. the PRO offer leaves the ad picture on phones', () => {
  it('teleported into the slot under the stage, the in-picture link only without a slot (desktop unchanged)', () => {
    expect(adSource).toContain(`<a v-if="!(mobile&&proSlot)" href="/profile?tab=subscription"`)
    expect(adSource).toContain(`<Teleport v-if="mobile&&proSlot" :to="proSlot"><a v-if="active" class="ad-pro-below" data-testid="ad-pro-below"`)
    expect(adSource).toMatch(/\.ad-pro-below\{[^}]*font:11px/)
    for (const page of [movieSource, seriesSource]) expect(page).toContain('<div v-if="mobileStage" class="ad-pro-slot" data-ad-pro-slot></div>')
    expect(torrentSource).toContain('<div v-if="mobile" class="ad-pro-slot" data-ad-pro-slot></div>')
    expect(movieSource).toContain('.yt-layout.is-mobile .ad-pro-slot{order:-1;margin-top:-14px}')
    // no ad: the empty slot takes no room (no extra flex gap under the stage)
    for (const src of [movieSource, seriesSource, torrentSource]) expect(src).toContain('.ad-pro-slot:empty{display:none}')
  })
})

describe('3. the intro keeps the line and a larger audio buffer at the start', () => {
  it('TG film: metadata only while the intro plays (phones), auto otherwise', () => {
    expect(videoSource).toContain(':preload="filmPreload"')
    expect(videoSource).toContain("const filmPreload = computed(() => (mobileUi && (introPlaying.value || introShown.value) && !introFading.value ? 'metadata' : 'auto'))")
  })
  it("the stage AudioContext keeps latencyHint 'playback', now at 48 kHz (0.5.7.9), and still without options where refused", () => {
    const seen: unknown[] = []
    ;(globalThis as { AudioContext?: unknown }).AudioContext = class { state = 'running'; currentTime = 0; destination = {}; constructor(o?: unknown) { seen.push(o) } resume() { return Promise.resolve() } createGain() { return {} } createMediaElementSource() { return {} } }
    expect(unlockStageAudio()).toBe(true)
    expect(seen[0]).toEqual({ latencyHint: 'playback', sampleRate: 48000 })
    resetStageAudioForTests()
    seen.length = 0
    ;(globalThis as { AudioContext?: unknown }).AudioContext = class { state = 'running'; currentTime = 0; destination = {}; constructor(o?: unknown) { if (o) throw new TypeError('no options'); seen.push('plain') } resume() { return Promise.resolve() } createGain() { return {} } createMediaElementSource() { return {} } }
    expect(unlockStageAudio()).toBe(true)
    expect(seen).toEqual(['plain'])
  })
})
