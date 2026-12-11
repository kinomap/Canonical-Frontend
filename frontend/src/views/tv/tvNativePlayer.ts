/**
 * Native Smart TV hardware player adapter for /tv/player (Samsung Tizen AVPlay).
 * On Tizen 5+ TVs, webapis.avplay decodes MKV, AC-3, E-AC-3, DTS and multi-audio
 * tracks directly in hardware, while LG webOS / modern browsers use <video>.
 *
 * The same PlayerAdapter contract (open / play / pause / resume / seek / getTracks /
 * setAudio / setSubtitle / stop) is implemented by the ES5 factory of the TV bridge portal
 * (desktop-player/kinosota_player/assets/tv_lite/tv-lite.js: Orsay SEF -> Orsay AVPlay -> Orsay Player -> Tizen AVPlay -> <video>).
 */

/** Samsung Tizen AVPlay takes display coordinates in a fixed 1920x1080 grid, even on UHD panels. */
export const TIZEN_DISPLAY_GRID = { width: 1920, height: 1080 } as const

/** TV decoders usually hold one stream: pause between Stop/close of one clip and open() of the next. */
export const DECODER_RELEASE_MS = 150
/** Stage hand-over (intro -> pre-roll -> film): the outgoing picture fades to black over this long, the next clip opens under it. */
export const VEIL_MS = 500
/** Longest wait for an AVPlay seekTo() callback before the next queued seek may go (firmware without callbacks). */
export const AVPLAY_SEEK_CONFIRM_MS = 4000

/** Remote keys the /tv portal handles itself on Tizen (registerKeyBatch, registerKey on Tizen 2.x–3.x). */
export const TIZEN_MEDIA_KEYS = ['MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'Return', 'Exit'] as const

/**
 * Own portal hosts: an https:// link to them is played over http:// while the TV portal runs over plain HTTP.
 * Media never comes from them (ZERO MEDIA ON VPS1/VPS2): films, ads and the intro stream from the Media Nodes.
 */
const TV_HTTP_HOSTS = new Set(['watch.scenrix.com', 'www.watch.scenrix.com'])
/** Media Nodes (tg-node-N, torrent-node-N, node-N) serve HTTPS only (port 80 is closed): never downgraded. */
const MEDIA_NODE_HOST = /^(?:(?:tg|torrent)-)?node(?:-\d{1,3})?\./i

export interface NativeTrackOption {
  index: number
  label: string
  active: boolean
}

export interface NativePlayerCallbacks {
  onCanPlay: () => void
  onPlaying: () => void
  onWaiting: () => void
  onTimeUpdate: (currentSec: number, durationSec: number) => void
  onTracksChanged: (audioTracks: NativeTrackOption[], subtitleTracks: NativeTrackOption[]) => void
  onEnded: () => void
  /** detail: AVPlay error name / MediaError code — for the persistent crash breadcrumbs (054). */
  onError: (detail?: string) => void
  /** Optional: the picture was started / paused (by the remote or by the engine itself). */
  onPlay?: () => void
  onPause?: () => void
}

export interface NativePlayerController {
  play: () => void
  pause: () => void
  seekTo: (seconds: number) => void
  getCurrentTime: () => number
  getDuration: () => number
  isPaused: () => boolean
  getAudioTracks: () => NativeTrackOption[]
  selectAudioTrack: (listIndex: number) => void
  getSubtitleTracks: () => NativeTrackOption[]
  selectSubtitleTrack: (listIndex: number) => void
  destroy: () => void
}

interface AvplayTrackInfo {
  index: string | number
  type: 'VIDEO' | 'AUDIO' | 'TEXT' | string
  extra_info?: string
}

interface TizenAvplayApi {
  open: (url: string) => void
  close: () => void
  prepareAsync: (onSuccess: () => void, onError: (err: unknown) => void) => void
  play: () => void
  pause: () => void
  stop: () => void
  seekTo: (ms: number, onSuccess?: () => void, onError?: () => void) => void
  getState: () => string
  getCurrentTime: () => number
  getDuration: () => number
  setDisplayRect: (x: number, y: number, w: number, h: number) => void
  setDisplayMethod: (method: string) => void
  setSilentSubtitle?: (silent: boolean) => void
  setListener: (listener: Record<string, (...args: unknown[]) => void>) => void
  getTotalTrackInfo?: () => AvplayTrackInfo[]
  getCurrentStreamInfo?: () => AvplayTrackInfo[]
  setSelectTrack?: (type: 'AUDIO' | 'TEXT', index: number) => void
}

interface TizenInputDevice {
  registerKey: (name: string) => void
  registerKeyBatch?: (names: string[], onSuccess?: () => void, onError?: (err: unknown) => void) => void
}

type TizenWindow = Window & {
  tizen?: { tvinputdevice?: TizenInputDevice }
  webapis?: { avplay?: TizenAvplayApi }
}

/** Common contract of the TV player factory (Tizen AVPlay here, Orsay drivers and <video> in the TV bridge portal). */
export interface PlayerAdapter {
  readonly engine: string
  open: (url: string) => boolean
  play: () => void
  pause: () => void
  resume: () => void
  seek: (seconds: number) => void
  getTracks: () => { audio: NativeTrackOption[]; text: NativeTrackOption[] }
  setAudio: (listIndex: number) => void
  setSubtitle: (listIndex: number) => void
  stop: () => void
  getCurrentTime: () => number
  getDuration: () => number
  isPaused: () => boolean
  /** 054: the engine itself can switch between ≥ 2 audio tracks (AVPlay, or <video>.audioTracks). */
  canSwitchAudio?: () => boolean
  /** 054: seconds buffered ahead of the playhead (-1 unknown) — breadcrumbs / stall diagnostics. */
  bufferedAhead?: () => number
}

export function normalizeTvMediaUrl(url: string): string {
  if (!url || typeof window === 'undefined' || !window.location || window.location.protocol !== 'http:') return url
  try {
    const parsed = new URL(url)
    const hostname = parsed.hostname.toLowerCase()
    if (parsed.protocol === 'https:' && !MEDIA_NODE_HOST.test(hostname) && TV_HTTP_HOSTS.has(hostname)) {
      return `http://${parsed.hostname}${parsed.pathname}${parsed.search}${parsed.hash}`
    }
  } catch { /* relative or malformed: keep as is */ }
  return url
}

/** Registers the media keys of the remote on Tizen; a no-op elsewhere. Returns how the keys were registered. */
export function registerTizenMediaKeys(): 'batch' | 'single' | 'none' {
  if (typeof window === 'undefined') return 'none'
  const input = (window as TizenWindow).tizen?.tvinputdevice
  if (!input) return 'none'
  const names = [...TIZEN_MEDIA_KEYS]
  const one = () => names.forEach((name) => { try { input.registerKey(name) } catch { /* key not supported */ } })
  if (typeof input.registerKeyBatch === 'function') {
    try {
      input.registerKeyBatch(names, undefined, one)
      return 'batch'
    } catch { /* Tizen 2.x–3.x */ }
  }
  one()
  return 'single'
}

/** Stops a <video> and frees its decoder slot (src removed + load()). */
export function releaseVideoElement(el: HTMLVideoElement | null | undefined): void {
  if (!el) return
  try { el.pause() } catch { /* detached */ }
  try {
    el.removeAttribute('src')
    el.load()
  } catch { /* detached */ }
}

export function waitDecoderRelease(ms = DECODER_RELEASE_MS): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

let webapisLoadPromise: Promise<boolean> | null = null

export function toAbsoluteMediaUrl(url: string): string {
  if (!url) return ''
  url = normalizeTvMediaUrl(url)
  if (typeof window === 'undefined' || !window.location) return url
  const proto = window.location.protocol === 'https:' ? 'https:' : 'http:'
  const host = window.location.host
  if (url.startsWith('/') && !url.startsWith('//')) {
    return `${proto}//${host}${url}`
  }
  try {
    const parsed = new URL(url)
    if (host && parsed.hostname === window.location.hostname && parsed.protocol !== proto) {
      return `${proto}//${host}${parsed.pathname}${parsed.search}${parsed.hash}`
    }
  } catch { /* keep raw */ }
  return url
}

export function hasTizenAvplay(): boolean {
  if (typeof window === 'undefined') return false
  const win = window as TizenWindow
  return Boolean(win.webapis?.avplay && typeof win.webapis.avplay.open === 'function')
}

export function loadTizenWebApis(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return Promise.resolve(false)
  if (hasTizenAvplay()) return Promise.resolve(true)
  const win = window as TizenWindow
  const ua = (navigator.userAgent || '').toLowerCase()
  if (!ua.includes('tizen') && !win.tizen && !win.webapis) return Promise.resolve(false)
  if (webapisLoadPromise) return webapisLoadPromise
  webapisLoadPromise = new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve(hasTizenAvplay())
    }
    const existing = document.querySelector('script[src*="$WEBAPIS/webapis/webapis.js"]') as HTMLScriptElement | null
    if (existing) {
      existing.addEventListener('load', finish, { once: true })
      existing.addEventListener('error', finish, { once: true })
      setTimeout(finish, 1800)
      return
    }
    const script = document.createElement('script')
    script.type = 'text/javascript'
    script.src = '$WEBAPIS/webapis/webapis.js'
    script.onload = finish
    script.onerror = finish
    ;(document.head || document.body || document.documentElement).appendChild(script)
    setTimeout(finish, 2500)
  })
  return webapisLoadPromise
}

function parseExtra(raw?: string): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
  } catch {
    return {}
  }
}

export function createTizenAvplayController(
  streamUrl: string,
  callbacks: NativePlayerCallbacks,
): NativePlayerController | null {
  if (!hasTizenAvplay()) return null
  const avplay = (window as TizenWindow).webapis!.avplay!
  let destroyed = false
  let prepared = false
  let activeAudioIndex = 0
  let activeSubIndex = 0
  let seekInFlight = false
  let queuedSeekMs: number | null = null
  let seekGuard: ReturnType<typeof setTimeout> | undefined

  function refreshActiveIndices() {
    try {
      const current = avplay.getCurrentStreamInfo?.() ?? []
      for (const info of current) {
        if (info.type === 'AUDIO') activeAudioIndex = Number(info.index) || 0
        if (info.type === 'TEXT') activeSubIndex = Number(info.index) || 0
      }
    } catch { /* optional API */ }
  }

  function safeTimeSec(): number {
    if (destroyed || !prepared) return 0
    try { return Math.max(0, (avplay.getCurrentTime() || 0) / 1000) } catch { return 0 }
  }

  function safeDurationSec(): number {
    if (destroyed || !prepared) return 0
    try { return Math.max(0, (avplay.getDuration() || 0) / 1000) } catch { return 0 }
  }

  function listTracks(kind: 'AUDIO' | 'TEXT'): NativeTrackOption[] {
    if (destroyed || !prepared) return []
    try {
      const all = avplay.getTotalTrackInfo?.() ?? []
      const filtered = all.filter(item => item.type === kind)
      if (kind === 'AUDIO') {
        return filtered.map((item, i) => {
          const extra = parseExtra(item.extra_info)
          const idx = Number(item.index)
          const lang = (extra.language || '').trim().toUpperCase()
          const codec = (extra.codec || '').trim().toUpperCase()
          const detail = [lang, codec].filter(Boolean).join(' · ')
          return {
            index: idx,
            label: detail ? `Дорожка ${i + 1} (${detail})` : `Дорожка ${i + 1}`,
            active: idx === activeAudioIndex || (!activeAudioIndex && i === 0),
          }
        })
      }
      const subs: NativeTrackOption[] = [{ index: -1, label: 'Выкл', active: activeSubIndex <= 0 }]
      filtered.forEach((item, i) => {
        const extra = parseExtra(item.extra_info)
        const idx = Number(item.index)
        const lang = (extra.track_lang || extra.language || '').trim().toUpperCase()
        subs.push({
          index: idx,
          label: lang ? `Субтитры ${i + 1} (${lang})` : `Субтитры ${i + 1}`,
          active: idx === activeSubIndex,
        })
      })
      return subs
    } catch {
      return kind === 'TEXT' ? [{ index: -1, label: 'Выкл', active: true }] : []
    }
  }

  const controller: NativePlayerController = {
    play() {
      if (destroyed || !prepared) return
      try { avplay.play(); callbacks.onPlaying() } catch { /* ignored */ }
    },
    pause() {
      if (destroyed || !prepared) return
      try { avplay.pause(); callbacks.onPause?.() } catch { /* ignored */ }
    },
    seekTo(seconds: number) {
      if (destroyed || !prepared) return
      const ms = Math.max(0, Math.round(seconds * 1000))
      if (seekInFlight) { queuedSeekMs = ms; return }
      issueSeek(ms)
    },
    getCurrentTime: safeTimeSec,
    getDuration: safeDurationSec,
    isPaused() {
      if (destroyed || !prepared) return true
      try { return avplay.getState() === 'PAUSED' } catch { return false }
    },
    getAudioTracks: () => listTracks('AUDIO'),
    selectAudioTrack(listIndex: number) {
      const tracks = listTracks('AUDIO')
      const picked = tracks[listIndex]
      if (!picked || destroyed || !prepared) return
      try {
        avplay.setSelectTrack?.('AUDIO', picked.index)
        activeAudioIndex = picked.index
        callbacks.onTracksChanged(listTracks('AUDIO'), listTracks('TEXT'))
      } catch { /* ignored */ }
    },
    getSubtitleTracks: () => listTracks('TEXT'),
    selectSubtitleTrack(listIndex: number) {
      const subs = listTracks('TEXT')
      const picked = subs[listIndex]
      if (!picked || destroyed || !prepared) return
      try {
        if (picked.index < 0) {
          avplay.setSilentSubtitle?.(true)
          activeSubIndex = 0
        } else {
          avplay.setSilentSubtitle?.(false)
          avplay.setSelectTrack?.('TEXT', picked.index)
          activeSubIndex = picked.index
        }
        callbacks.onTracksChanged(listTracks('AUDIO'), listTracks('TEXT'))
      } catch { /* ignored */ }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      prepared = false
      clearTimeout(seekGuard)
      queuedSeekMs = null
      try { avplay.stop() } catch { /* ignored */ }
      try { avplay.close() } catch { /* ignored */ }
    },
  }

  // AVPlay seekTo() is asynchronous and many firmwares refuse a second seek while one is running (InvalidStateError,
  // TZ § 2.2): one seek in flight, the newest target waits and replaces any older waiting one. The position is
  // reported once the engine confirms the seek (success or error callback); a firmware that never calls back is
  // released by AVPLAY_SEEK_CONFIRM_MS so a later seek is never stuck behind it.
  function issueSeek(ms: number) {
    seekInFlight = true
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(seekGuard)
      seekInFlight = false
      if (destroyed) return
      const next = queuedSeekMs
      queuedSeekMs = null
      if (next !== null && next !== ms) { issueSeek(next); return }
      callbacks.onTimeUpdate(safeTimeSec(), safeDurationSec())
    }
    seekGuard = setTimeout(settle, AVPLAY_SEEK_CONFIRM_MS)
    try {
      avplay.seekTo(ms, settle, settle)
    } catch {
      settle()
    }
  }

  try {
    try { avplay.close() } catch { /* nothing was open */ }
    avplay.open(toAbsoluteMediaUrl(streamUrl))
    // Tizen always maps the video plane from a 1920x1080 grid (also on 720p UI and 4K panels).
    avplay.setDisplayRect(0, 0, TIZEN_DISPLAY_GRID.width, TIZEN_DISPLAY_GRID.height)
    avplay.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX')
    try { avplay.setSilentSubtitle?.(false) } catch { /* optional */ }
    avplay.setListener({
      onbufferingstart() {
        if (!destroyed) callbacks.onWaiting()
      },
      onbufferingcomplete() {
        if (!destroyed) callbacks.onPlaying()
      },
      oncurrentplaytime() {
        if (!destroyed) callbacks.onTimeUpdate(safeTimeSec(), safeDurationSec())
      },
      onstreamcompleted() {
        if (destroyed) return
        try { avplay.stop() } catch { /* ignored */ }
        callbacks.onEnded()
      },
      onerror(eventType?: unknown) {
        if (!destroyed) callbacks.onError(typeof eventType === 'string' ? eventType : 'AVPLAY_ERROR')
      },
    })
    avplay.prepareAsync(() => {
      if (destroyed) return
      prepared = true
      refreshActiveIndices()
      callbacks.onCanPlay()
      callbacks.onTracksChanged(listTracks('AUDIO'), listTracks('TEXT'))
      try {
        avplay.play()
        callbacks.onPlaying()
      } catch {
        callbacks.onError('PLAY_THROW')
      }
    }, (error?: unknown) => {
      if (!destroyed) callbacks.onError(`PREPARE:${(error as { name?: string } | undefined)?.name ?? 'failed'}`)
    })
    return controller
  } catch {
    controller.destroy()
    return null
  }
}

/**
 * PlayerAdapter over Tizen AVPlay. open() closes the previous clip (stop + close) before the next one,
 * so ad -> intro -> film never hold two streams in the hardware decoder.
 */
export function createTizenAvplayAdapter(callbacks: NativePlayerCallbacks): PlayerAdapter | null {
  if (!hasTizenAvplay()) return null
  let current: NativePlayerController | null = null
  return {
    engine: 'Tizen AVPlay',
    open(url: string) {
      current?.destroy()
      current = createTizenAvplayController(url, callbacks)
      return current !== null
    },
    play() { current?.play() },
    pause() { current?.pause() },
    resume() { current?.play() },
    seek(seconds: number) { current?.seekTo(seconds) },
    getTracks() {
      return { audio: current?.getAudioTracks() ?? [], text: current?.getSubtitleTracks() ?? [] }
    },
    setAudio(listIndex: number) { current?.selectAudioTrack(listIndex) },
    setSubtitle(listIndex: number) { current?.selectSubtitleTrack(listIndex) },
    stop() {
      current?.destroy()
      current = null
    },
    getCurrentTime: () => current?.getCurrentTime() ?? 0,
    getDuration: () => current?.getDuration() ?? 0,
    isPaused: () => current?.isPaused() ?? true,
    canSwitchAudio: () => (current?.getAudioTracks().length ?? 0) >= 2,
    bufferedAhead: () => -1,
  }
}

export interface Html5AdapterOptions {
  /** The browser refused a start with sound: the clip plays muted and the viewer is told to press OK. */
  onSoundBlocked?: (blocked: boolean) => void
}

/**
 * PlayerAdapter over ONE <video> element for Smart TVs without AVPlay (webOS, Android TV / Google TV, Fire TV, Bravia,
 * VIDAA, HbbTV, any TV browser). The intro, the pre-roll, the mid / post-roll and the film are played in turn on that
 * single element: before each next clip it is stopped and released (src removed + load()) and the TV gets
 * DECODER_RELEASE_MS to free its hardware decoder. There is never a second <video> (no background warm-up of the
 * ad), no crossorigin and no AudioContext on a TV <video>.
 */
export function createHtml5TvAdapter(
  getVideo: () => HTMLVideoElement | null,
  callbacks: NativePlayerCallbacks,
  options: Html5AdapterOptions = {},
): PlayerAdapter {
  let element: HTMLVideoElement | null = null
  let unbind: (() => void) | null = null
  let token = 0
  let hadClip = false
  let opened = false

  const duration = () => { const value = element?.duration ?? 0; return Number.isFinite(value) && value > 0 ? value : 0 }
  const time = () => Math.max(0, element?.currentTime || 0)
  const label = (track: { label?: string; language?: string }, index: number, fallback: string) =>
    track.label?.trim() || (track.language ? track.language.toUpperCase() : '') || `${fallback} ${index + 1}`

  function tracks(): { audio: NativeTrackOption[]; text: NativeTrackOption[] } {
    const audio: NativeTrackOption[] = []
    const list = (element as unknown as { audioTracks?: { length: number; [i: number]: { enabled: boolean; label?: string; language?: string } } } | null)?.audioTracks
    if (list) for (let i = 0; i < list.length; i++) audio.push({ index: i, label: label(list[i], i, 'Дорожка'), active: list[i].enabled })
    const text: NativeTrackOption[] = [{ index: -1, label: 'Выкл', active: true }]
    const subs = element?.textTracks
    if (subs) {
      for (let i = 0; i < subs.length; i++) {
        const track = subs[i]
        if (track.kind !== 'subtitles' && track.kind !== 'captions') continue
        const showing = track.mode === 'showing'
        if (showing) text[0].active = false
        text.push({ index: i, label: label(track, i, 'Субтитры'), active: showing })
      }
    }
    return { audio, text }
  }

  function bind(video: HTMLVideoElement): () => void {
    const hooks: Array<[string, () => void]> = [
      ['play', () => callbacks.onPlay?.()],
      ['pause', () => callbacks.onPause?.()],
      ['playing', () => callbacks.onPlaying()],
      ['waiting', () => callbacks.onWaiting()],
      ['canplay', () => callbacks.onCanPlay()],
      ['timeupdate', () => callbacks.onTimeUpdate(time(), duration())],
      ['durationchange', () => callbacks.onTimeUpdate(time(), duration())],
      ['loadedmetadata', () => { const found = tracks(); callbacks.onTracksChanged(found.audio, found.text) }],
      ['ended', () => callbacks.onEnded()],
      ['error', () => { if (opened && video.getAttribute('src')) callbacks.onError(`MEDIA_ERR_${video.error?.code ?? 0}`) }],
    ]
    hooks.forEach(([name, fn]) => video.addEventListener(name, fn))
    return () => hooks.forEach(([name, fn]) => video.removeEventListener(name, fn))
  }

  function start(): void {
    const video = element
    if (!video) return
    let started: Promise<void> | undefined
    try { started = video.play() as Promise<void> | undefined } catch { return }
    started?.catch?.((error: { name?: string }) => {
      if (error?.name !== 'NotAllowedError') return
      // A TV browser that refuses a start with sound: play muted and say so (OK brings the sound in).
      video.muted = true
      options.onSoundBlocked?.(true)
      try { (video.play() as Promise<void> | undefined)?.catch?.(() => callbacks.onPause?.()) } catch { callbacks.onPause?.() }
    })
  }

  return {
    engine: 'HTML5',
    open(url: string) {
      const video = getVideo()
      if (!video) return false
      if (element !== video) { unbind?.(); element = video; unbind = bind(video) }
      const mine = ++token
      const begin = () => {
        if (mine !== token || element !== video) return
        opened = true
        video.muted = false
        options.onSoundBlocked?.(false)
        video.setAttribute('src', toAbsoluteMediaUrl(url))
        start()
      }
      if (hadClip) {
        // stop() -> release the element -> let the TV free its hardware decoder, then the next clip.
        opened = false
        releaseVideoElement(video)
        void waitDecoderRelease(DECODER_RELEASE_MS).then(begin)
      } else {
        begin()
      }
      hadClip = true
      return true
    },
    play() { start() },
    pause() { try { element?.pause() } catch { /* detached */ } },
    resume() { start() },
    seek(seconds: number) { if (element) { try { element.currentTime = Math.max(0, seconds) } catch { /* not seekable yet */ } } },
    getTracks: tracks,
    setAudio(listIndex: number) {
      const list = (element as unknown as { audioTracks?: { length: number; [i: number]: { enabled: boolean } } } | null)?.audioTracks
      if (!list || listIndex < 0 || listIndex >= list.length) return
      for (let i = 0; i < list.length; i++) list[i].enabled = i === listIndex
      const found = tracks()
      callbacks.onTracksChanged(found.audio, found.text)
    },
    setSubtitle(listIndex: number) {
      const subs = element?.textTracks
      if (!subs) return
      let n = 0
      for (let i = 0; i < subs.length; i++) {
        const track = subs[i]
        if (track.kind !== 'subtitles' && track.kind !== 'captions') continue
        n++
        track.mode = n === listIndex ? 'showing' : 'disabled'
      }
      const found = tracks()
      callbacks.onTracksChanged(found.audio, found.text)
    },
    stop() {
      token++
      opened = false
      hadClip = false
      releaseVideoElement(element)
      unbind?.()
      unbind = null
      element = null
    },
    getCurrentTime: time,
    getDuration: duration,
    isPaused: () => element?.paused ?? true,
    canSwitchAudio: () => ((element as unknown as { audioTracks?: { length: number } } | null)?.audioTracks?.length ?? 0) >= 2,
    bufferedAhead: () => {
      const video = element
      if (!video) return -1
      try {
        const now = video.currentTime
        for (let i = 0; i < video.buffered.length; i++) {
          if (video.buffered.start(i) <= now + 0.5 && video.buffered.end(i) >= now) return Math.max(0, video.buffered.end(i) - now)
        }
        return 0
      } catch {
        return -1
      }
    },
  }
}
