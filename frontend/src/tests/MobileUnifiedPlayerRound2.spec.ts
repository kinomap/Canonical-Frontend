/**
 * TZ-mobile-unified-player-transitions-seek-and-compat.md, round 2 (phones only): the shared intro-exit decision
 * point, the Telegram pre-intro verdict, `/ads/prepare` held back until the stream answered (no idle ad_deliveries),
 * the pre-mounted ad <video> unlocked inside the ▶ tap, and the honest notice already on a fatal pick. Desktop pinned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { resetIntroConfigForTests } from '@/lib/cinemaIntro'
import { createPhoneIntroGate, telegramPhoneVerdict } from '@/lib/mobileStageFlow'
import { clearStageLog } from '@/lib/mobileStageLog'
import { useNodeIntro } from './nodeIntro'

const api = vi.hoisted(() => ({ playbackTicket: vi.fn() }))
const ads = vi.hoisted(() => ({ adRequest: vi.fn() }))
vi.mock('@/api/torrents', async (orig) => ({ ...(await orig<typeof import('@/api/torrents')>()), torrentPlaybackApi: api }))
vi.mock('@/api/client', async (orig) => ({ ...(await orig<typeof import('@/api/client')>()), adRequest: ads.adRequest }))
import Player from '@/components/TorrentPlayer.vue'
import AdPlaybackContainer from '@/components/AdPlaybackContainer.vue'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const device = (ua: string) => vi.stubGlobal('navigator', { ...navigator, userAgent: ua, maxTouchPoints: ua === WINDOWS ? 0 : 5 })
const wrappers: any[] = []
const keep = <T>(w: T) => { wrappers.push(w); return w }
const options = { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CinemaIntro: true } } }
const mountPlayer = (props: Record<string, unknown>) => keep(mount(Player, { ...options, attachTo: document.body, props: { access: true, accessError: false, kind: 'movie', tmdbId: 1368337, ready: true, choice: { source_id: 's1' }, audioOrdinal: null, ...props } }))
const calls = (part: string) => ads.adRequest.mock.calls.filter(([p]: any) => String(p).includes(part)).length

beforeEach(() => {
  api.playbackTicket.mockReset(); ads.adRequest.mockReset(); clearStageLog()
  ads.adRequest.mockImplementation((url: string) => Promise.resolve(url.includes('/plan/') ? { cue_points: [{ id: 'pre0', kind: 'pre', at_sec: 0 }], plan_token: 'p' } : url.includes('/prepare') ? { ad: null } : { ok: true }))
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => { wrappers.splice(0).forEach((w) => w.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetIntroConfigForTests(); document.body.innerHTML = '' })

describe('Блок Б п.1: one intro-exit decision point (mobileStageFlow.createPhoneIntroGate)', () => {
  it('>= 5 s AND first bytes; cold at the mark plays the clip to its end, then yields on the bytes; fatal aborts at once', () => {
    let t = 0
    const s = { bytesReady: false, framesReady: false, preroll: 'none' as 'none' | 'ready' | 'pending', clipEnded: false, fatal: false, needFrames: false }
    const cold = createPhoneIntroGate(0, () => t)
    t = 4999; expect(cold.decide({ ...s, bytesReady: true })).toBe('wait')
    t = 5000; expect(cold.decide(s)).toBe('wait'); expect(cold.fullClip).toBe(true)
    t = 7000; expect(cold.decide({ ...s, bytesReady: true })).toBe('wait')
    expect(cold.decide({ ...s, bytesReady: true, clipEnded: true })).toBe('to-film')
    const warm = createPhoneIntroGate(0, () => t); t = 5000
    expect(warm.decide({ ...s, bytesReady: true })).toBe('to-film') // Telegram: bytes are enough (film held paused)
    expect(warm.decide({ ...s, bytesReady: true, needFrames: true })).toBe('wait') // torrent: Intro → Film on a frame
    expect(warm.decide({ ...s, bytesReady: true, preroll: 'ready' })).toBe('to-ad') // the film buffers under the ad
    t = 10; expect(createPhoneIntroGate(0, () => t).decide({ ...s, fatal: true })).toBe('abort')
  })
})

describe('Блок Г п.2.4: Telegram film known unplayable before the intro', () => {
  it('unavailable status / image or AVI MIME are fatal; MP4 and an unknown MIME are not', () => {
    expect(telegramPhoneVerdict({ status: 'unavailable' }).reason).toBe('unavailable')
    expect(telegramPhoneVerdict({ status: 'available', mime: 'image/jpeg' }).fatal).toBe(true)
    expect(telegramPhoneVerdict({ status: 'available', mime: 'video/x-msvideo' }).fatal).toBe(true)
    expect(telegramPhoneVerdict({ status: 'available', mime: 'video/mp4' }).fatal).toBe(false)
    expect(telegramPhoneVerdict({ status: 'available', mime: null }).fatal).toBe(false)
  })
})

describe('Блок Б п.3: no idle ad_deliveries, the ad element unlocked in the tap', () => {
  it('AdPlaybackContainer prepareAllowed=false reads the plan but creates no delivery until allowed; desktop default prepares at once', async () => {
    device(IPHONE)
    const w = keep(mount(AdPlaybackContainer, { props: { main: null, hostStarts: true, targetId: 'm1', targetType: 'movie', source: '', requested: false, prepareAllowed: false } }))
    await flushPromises()
    expect(calls('/ads/plan/')).toBe(1)
    expect(calls('/ads/prepare')).toBe(0)
    expect((w.vm as any).preroll).toBe('pending')
    await w.setProps({ prepareAllowed: true }); await flushPromises()
    expect(calls('/ads/prepare')).toBe(1)
    expect((w.vm as any).preroll).toBe('none')
    ads.adRequest.mockClear(); device(WINDOWS)
    keep(mount(AdPlaybackContainer, { props: { main: null, hostStarts: true, targetId: 'm1', targetType: 'movie', source: '', requested: false } }))
    await flushPromises()
    expect(calls('/ads/prepare')).toBe(1)
  })
  it('TorrentPlayer phone: the ad <video> is pre-mounted before ▶, unlocked synchronously in the tap; 0.5.7.13: /ads/prepare at t = 0 without the ticket', async () => {
    device(IPHONE); useNodeIntro()
    api.playbackTicket.mockImplementation(() => new Promise(() => {}))
    const w = mountPlayer({})
    await flushPromises()
    const ad = w.get('[data-testid="ad-media"]').element
    expect(ads.adRequest).not.toHaveBeenCalled() // pre-mounted and idle: nothing requested at page open
    const load = HTMLMediaElement.prototype.load as unknown as ReturnType<typeof vi.fn>
    load.mockClear()
    await w.get('[data-testid="stage-play"]').trigger('click')
    expect(load.mock.contexts).toContain(ad)
    await flushPromises()
    expect(calls('/ads/plan/')).toBe(1)
    expect(calls('/ads/prepare')).toBe(1) // 0.5.7.13: prepared in the tap's own flow, the ticket has not answered yet
    expect(w.get('[data-testid="ad-media"]').element).toBe(ad)
  })
})

describe('Блок Г п.1: the honest notice already on a fatal pick (before ▶)', () => {
  it('phone: an AVI pick shows the notice in the stage, no ▶, no ticket; a playable pick brings ▶ back without autostart; desktop has no pick notice', async () => {
    device(IPHONE); useNodeIntro()
    const w = mountPlayer({ sourceTitle: 'Film.2001.DVDRip.avi' })
    await flushPromises()
    expect(w.get('[data-testid="codec-notice"]').attributes('data-picked')).toBe('true')
    expect(w.find('[data-testid="stage-play"]').exists()).toBe(false)
    await w.setProps({ sourceTitle: 'Film.2001.1080p.WEB-DL.H264.mkv', mobilePlaybackPath: { mode: 'hls', caps: 'aac', needsTranscode: false, audioOrdinal: 1 } })
    await flushPromises()
    expect(w.find('[data-testid="codec-notice"]').exists()).toBe(false)
    expect(w.find('[data-testid="stage-play"]').exists()).toBe(true)
    expect(api.playbackTicket).not.toHaveBeenCalled()
    device(WINDOWS)
    const d = mountPlayer({ sourceTitle: 'Film.2001.DVDRip.avi' })
    await flushPromises()
    expect(d.find('[data-picked]').exists()).toBe(false)
    expect(d.find('.stage-play').exists()).toBe(false)
  })
})
