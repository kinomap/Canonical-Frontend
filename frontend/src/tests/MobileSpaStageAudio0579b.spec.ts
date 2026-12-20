/**
 * 0.5.7.9b, owner on the physical iPhone 8 Plus: the TG intro started clean from a cold URL (?stageAudio=native and
 * ?stageAudio=reset alike) but crackled when the film was opened by an in-site (SPA) link. The stage AudioContext was
 * a module singleton for the whole tab: built for the first viewing and reused, with the previous player's sources
 * still wired into it. Also: an old tab keeps its old bundle on SPA links, and the skip link showed in iOS Safari.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import videoSource from '@/components/VideoPlayer.vue?raw'
import torrentSource from '@/components/TorrentPlayer.vue?raw'
import appSource from '@/App.vue?raw'
import routerSource from '@/router/index.ts?raw'
import { adoptStageNode, releaseStageAudio, resetStageAudioForTests, retainStageAudio, routeThroughGain, unlockStageAudio } from '@/lib/mobileAudioFade'
import { BUILD_CHECK_MIN_MS, buildIsStale, checkBuild, liveEntry, resetBuildFreshnessForTests, runningEntry } from '@/lib/buildFreshness'
import { clearStageLog, stageLogEntries } from '@/lib/mobileStageLog'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
// 0.5.7.11: element routes (MediaElementAudioSource) exist on Android phones only; iPhones never build one.
const ANDROID = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'

class Ctx {
  static made: Ctx[] = []
  state = 'running'
  currentTime = 0
  sampleRate = 48000
  destination = {}
  closed = 0
  disconnected = 0
  constructor() { Ctx.made.push(this) }
  resume() { return Promise.resolve() }
  close() { this.closed++; this.state = 'closed'; return Promise.resolve() }
  createGain() { const self = this; return { gain: { value: 1, setValueAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {}, setValueCurveAtTime() {} }, connect() { return this }, disconnect() { self.disconnected++ } } }
  createMediaElementSource() { const self = this; return { connect() { return this }, disconnect() { self.disconnected++ } } }
  createBuffer() { return {} }
  createBufferSource() { return { buffer: null, connect() { return this }, start() {} } }
}
const cors = () => { const v = document.createElement('video'); v.crossOrigin = 'anonymous'; return v }
const events = (name: string) => stageLogEntries().filter((e) => e.event === name)

beforeEach(() => {
  vi.stubGlobal('navigator', { ...navigator, userAgent: IPHONE, maxTouchPoints: 5 })
  ;(globalThis as { AudioContext?: unknown }).AudioContext = Ctx
  Ctx.made = []
  clearStageLog()
})
afterEach(() => {
  resetStageAudioForTests(); resetBuildFreshnessForTests()
  delete (globalThis as { AudioContext?: unknown }).AudioContext
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  document.head.querySelectorAll('script[data-test-entry]').forEach((s) => s.remove())
})

describe('a fresh stage AudioContext per viewing page (SPA = cold load)', () => {
  it('the last player unmounting closes the context and disconnects its graph; the next tap builds a new one', () => {
    vi.stubGlobal('navigator', { ...navigator, userAgent: ANDROID, maxTouchPoints: 5 })
    retainStageAudio()
    unlockStageAudio()
    routeThroughGain(cors(), 'intro')
    routeThroughGain(cors(), 'ad')
    const first = Ctx.made[0]
    releaseStageAudio()                       // SPA: the film page is left (or the next film's player replaces it)
    expect(first.closed).toBe(1)
    expect(first.disconnected).toBe(4)        // 2 sources + 2 gains of the old intro / ad
    expect(events('audio:close').at(-1)).toMatchObject({ reason: 'player-unmounted' })
    retainStageAudio()                        // the next film page
    unlockStageAudio()
    expect(Ctx.made).toHaveLength(2)
    const intro = cors()
    expect(routeThroughGain(intro, 'intro')).not.toBeNull()
  })
  it('iPhone: no element is ever routed into the fresh context; a node adopted by the buffered intro goes with it', () => {
    retainStageAudio()
    unlockStageAudio()
    expect(routeThroughGain(cors(), 'intro')).toBeNull()
    expect(events('audio:route-refused').at(-1)).toMatchObject({ media: 'intro', reason: 'ios-webkit' })
    const node = Ctx.made[0].createGain()
    adoptStageNode(node)
    releaseStageAudio()
    expect(Ctx.made[0].closed).toBe(1)
    expect(Ctx.made[0].disconnected).toBe(1)
  })
  it('while another phone player is still mounted the context stays (its routed elements keep their sound)', () => {
    retainStageAudio(); retainStageAudio()
    unlockStageAudio()
    releaseStageAudio()
    expect(Ctx.made[0].closed).toBe(0)
    releaseStageAudio()
    expect(Ctx.made[0].closed).toBe(1)
  })
  it('a context iOS left `interrupted` is replaced at the next tap', () => {
    retainStageAudio()
    unlockStageAudio()
    Ctx.made[0].state = 'interrupted'
    unlockStageAudio()
    expect(Ctx.made).toHaveLength(2)
    expect(Ctx.made[0].closed).toBe(1)
    expect(events('audio:close').at(-1)).toMatchObject({ reason: 'state-interrupted' })
  })
  it('the unlock marker names the running bundle (an old tab is visible in the log)', () => {
    const s = document.createElement('script'); s.type = 'module'; s.src = '/assets/index-AbC123_x.js'; s.dataset.testEntry = '1'
    document.head.appendChild(s)
    unlockStageAudio()
    expect(events('audio:unlock').at(-1)).toMatchObject({ build: 'AbC123_x' })
  })
  it('phone players hold the context while mounted (VideoPlayer + TorrentPlayer)', () => {
    expect(videoSource).toContain('if(mobileUi){onMounted(retainStageAudio);onBeforeUnmount(releaseStageAudio)}')
    expect(torrentSource).toContain('if (mobile) { onMounted(retainStageAudio); onBeforeUnmount(releaseStageAudio) }')
  })
})

describe('an old tab moves to the live build on its next in-site link (phones)', () => {
  function entry(name: string) {
    const s = document.createElement('script'); s.type = 'module'; s.src = `/assets/index-${name}.js`; s.dataset.testEntry = '1'
    document.head.appendChild(s)
  }
  it('entry names are read from the page and from the live index.html', () => {
    entry('Old11111')
    expect(runningEntry()).toBe('/assets/index-Old11111.js')
    expect(liveEntry('<script type="module" crossorigin src="/assets/index-New22222.js"></script>')).toBe('/assets/index-New22222.js')
  })
  it('a different live entry marks the tab stale; the same entry does not; checks are throttled', async () => {
    entry('Old11111')
    const same = vi.fn(async () => new Response('<script src="/assets/index-Old11111.js"></script>'))
    expect(await checkBuild(same as unknown as typeof fetch, 1_000_000)).toBe(false)
    expect(await checkBuild(same as unknown as typeof fetch, 1_000_000 + BUILD_CHECK_MIN_MS - 1)).toBe(false)
    expect(same).toHaveBeenCalledTimes(1)
    const fresh = vi.fn(async () => new Response('<script src="/assets/index-New22222.js"></script>'))
    expect(await checkBuild(fresh as unknown as typeof fetch, 1_000_000 + BUILD_CHECK_MIN_MS)).toBe(true)
    expect(buildIsStale()).toBe(true)
    expect(fresh).toHaveBeenCalledWith('/', expect.objectContaining({ cache: 'no-store' }))
  })
  it('a network failure never marks the tab stale', async () => {
    entry('Old11111')
    expect(await checkBuild((async () => { throw new TypeError('offline') }) as unknown as typeof fetch, 5)).toBe(false)
  })
  it('the router reloads only on phones, only for an in-site navigation, only when stale', () => {
    expect(routerSource).toContain("if (typeof window !== 'undefined' && mobileStageEnabled()) {")
    expect(routerSource).toContain('if (!from.matched.length || to.fullPath === from.fullPath || !buildIsStale()) return')
    expect(routerSource).toContain('window.location.assign(to.fullPath)')
  })
})

describe('skip link on phones (iOS Safari showed a yellow bar at the top)', () => {
  it('phones: transparent unless keyboard focus; desktop keeps the design-system rule', () => {
    expect(appSource).toContain(":class=\"{ 'is-phone': phoneSkip }\"")
    expect(appSource).toContain('const phoneSkip = mobileStageEnabled()')
    expect(appSource).toContain('.skip-link.is-phone{opacity:0;pointer-events:none}')
    expect(appSource).toContain('.skip-link.is-phone:focus-visible{opacity:1;pointer-events:auto;transform:none}')
    // desktop: no rule of App.vue touches the skip link without the phone class (design-system foundation.css applies)
    expect(appSource.match(/\.skip-link[^{]*\{/g)?.every((rule) => rule.includes('.is-phone'))).toBe(true)
  })
})
