/**
 * Release 1 fixes (TZ-mobile-playback-and-torrents-continue.md §2): the phone unlocks the real ad
 * element (it exists source-less from the mount on), the torrent Play tap unlocks the film and the ad
 * before any network answer, the ad layer never overlaps ✕, the phone texts never send to a desktop
 * app, and an iPhone prefers a playable MP4 over an MKV it cannot open. Desktop is pinned unchanged.
 */
import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest'
import {mount,flushPromises} from '@vue/test-utils'
import {nextTick} from 'vue'
import {resetIntroConfigForTests} from '@/lib/cinemaIntro'
import {useNodeIntro} from './nodeIntro'
const api=vi.hoisted(()=>({playbackTicket:vi.fn()}))
const ads=vi.hoisted(()=>({adRequest:vi.fn()}))
vi.mock('@/api/torrents',async(orig)=>({...(await orig<typeof import('@/api/torrents')>()),torrentPlaybackApi:api}))
vi.mock('@/api/client',async(orig)=>({...(await orig<typeof import('@/api/client')>()),adRequest:ads.adRequest}))
import Player from '@/components/TorrentPlayer.vue'
import playerSource from '@/components/TorrentPlayer.vue?raw'
import AdPlaybackContainer from '@/components/AdPlaybackContainer.vue'
import adSource from '@/components/AdPlaybackContainer.vue?raw'
import PlaybackCompatibility from '@/components/PlaybackCompatibility.vue'
import compatibilitySource from '@/components/PlaybackCompatibility.vue?raw'
import {phonePlayablePick} from '@/composables/useTorrentWatch'
import {resetAudioCodecKnowledge} from '@/lib/browserCodecs'

const IPHONE='Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const ANDROID='Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const WINDOWS='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const device=(ua:string,maxTouchPoints=ua===WINDOWS?0:5)=>vi.stubGlobal('navigator',{...navigator,userAgent:ua,maxTouchPoints})
const options={global:{stubs:{RouterLink:{template:'<a><slot /></a>'},CinemaIntro:true}}}
const playerProps={access:true,accessError:false,kind:'movie',tmdbId:155,torrentStatus:'playable'} as const
const wrappers:any[]=[]
let load:ReturnType<typeof vi.spyOn>,play:ReturnType<typeof vi.spyOn>
beforeEach(()=>{
 api.playbackTicket.mockReset();ads.adRequest.mockReset();ads.adRequest.mockImplementation(()=>new Promise(()=>{}))
 load=vi.spyOn(HTMLMediaElement.prototype,'load').mockImplementation(()=>{})
 play=vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue(undefined)
 vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{})
})
afterEach(()=>{wrappers.splice(0).forEach(w=>w.unmount());vi.restoreAllMocks();vi.unstubAllGlobals();resetIntroConfigForTests();resetAudioCodecKnowledge();document.body.innerHTML=''})
const keep=<T>(w:T)=>{wrappers.push(w);return w}
const loadedOn=(el:Element)=>load.mock.contexts.includes(el as any)

describe('AdPlaybackContainer: the element the tap unlocks (defect 1)',()=>{
 it('phone: a source-less <video> exists from the mount on; unlock() loads it without a request, an error or a play',async()=>{
  device(IPHONE)
  const w=keep(mount(AdPlaybackContainer,{props:{main:null,targetId:'film',targetType:'movie',source:'',requested:false,surface:'telegram_browser'}}))
  await flushPromises()
  const el=w.find('[data-testid="ad-media"]')
  expect(el.exists()).toBe(true)
  expect(el.attributes('src')).toBeUndefined()
  ;(w.vm as any).unlock()
  expect(loadedOn(el.element)).toBe(true)
  expect(play).not.toHaveBeenCalled()
  // A reset of the source-less element is never an ad failure (no beacon, no emitted settle by error).
  await el.trigger('error')
  expect(w.emitted('settled')?.length??0).toBeLessThanOrEqual(1)
  expect(ads.adRequest.mock.calls.every(([path]:any)=>!String(path).includes('error'))).toBe(true)
 })
 it('desktop: no ad element without an ad (DOM unchanged)',async()=>{
  device(WINDOWS)
  const w=keep(mount(AdPlaybackContainer,{props:{main:null,targetId:'film',targetType:'movie',source:'',requested:false,surface:'telegram_browser'}}))
  await flushPromises()
  expect(w.find('[data-testid="ad-media"]').exists()).toBe(false)
 })
})

describe('TorrentPlayer: the Play tap unlocks the film and the ad before any network answer (defect 1)',()=>{
 it('phone, intro known «on»: box, film and ad elements appear in the tap and are loaded before the ticket answers',async()=>{
  device(IPHONE);useNodeIntro()
  api.playbackTicket.mockImplementation(()=>new Promise(()=>{}))
  const w=keep(mount(Player,{...options,props:playerProps,attachTo:document.body}))
  await w.find('.browser-play').trigger('click')
  const film=w.find('video.torrent-video'),ad=w.find('[data-testid="ad-media"]')
  expect(film.exists()).toBe(true)
  expect(film.attributes('src')).toBeUndefined()
  expect(film.attributes('controls')).toBeUndefined()
  expect(ad.exists()).toBe(true)
  expect(loadedOn(film.element)).toBe(true)
  expect(loadedOn(ad.element)).toBe(true)
  expect(api.playbackTicket).toHaveBeenCalledTimes(1) // asked, never answered
 })
 it('phone, cached intro «off» (fresh admin answer awaited): the unlock does not wait for it',async()=>{
  device(IPHONE)
  vi.stubGlobal('fetch',vi.fn(()=>new Promise(()=>{})))
  api.playbackTicket.mockImplementation(()=>new Promise(()=>{}))
  const w=keep(mount(Player,{...options,props:playerProps,attachTo:document.body}))
  await w.find('.browser-play').trigger('click')
  expect(api.playbackTicket).not.toHaveBeenCalled() // still waiting for the intro answer
  expect(w.find('[data-testid="torrent-video-wrap"]').exists()).toBe(true)
  expect(loadedOn(w.get('video.torrent-video').element)).toBe(true)
  expect(loadedOn(w.get('[data-testid="ad-media"]').element)).toBe(true)
 })
 it('phone: the unlocked elements are the ones that play (no remount when the stream arrives)',async()=>{
  device(IPHONE);useNodeIntro()
  let answer!:(v:unknown)=>void
  api.playbackTicket.mockImplementation(()=>new Promise(r=>{answer=r}))
  const w=keep(mount(Player,{...options,props:playerProps,attachTo:document.body}))
  await w.find('.browser-play').trigger('click')
  const film=w.get('video.torrent-video').element,ad=w.get('[data-testid="ad-media"]').element
  answer({stream_url:'https://torrent-node-1.scenrix.com/stream/1',expires_at:'x'});await flushPromises()
  expect(w.get('video.torrent-video').element).toBe(film)
  expect(w.get('video.torrent-video').attributes('src')).toBe('https://torrent-node-1.scenrix.com/stream/1')
  // TZ «mobile Safari» Block 2 п.2: the intro still plays over the film — no native controls before the film stage.
  expect(w.get('video.torrent-video').attributes('controls')).toBeUndefined()
  expect(w.get('[data-testid="torrent-video-wrap"]').attributes('data-stage')).toBe('intro')
  expect(w.get('[data-testid="ad-media"]').element).toBe(ad)
 })
 // TZ «mobile player redesign» Block А: the phone keeps ONE 16:9 stage at the top — a failed ticket returns it
 // to the backdrop with ▶ (no ✕ on phones any more), the next tap starts again.
 it('phone: a failed ticket returns the stage to the backdrop with ▶, no ✕',async()=>{
  device(IPHONE);useNodeIntro()
  api.playbackTicket.mockRejectedValueOnce(new Error('503'))
  const w=keep(mount(Player,{...options,props:playerProps,attachTo:document.body}))
  await w.find('.browser-play').trigger('click');await flushPromises()
  // TZ «unified mobile player» Блок Б п.3: the film shell <video> stays pre-mounted (unlocked in the tap) — no stream on it.
  expect(w.get('[data-testid="torrent-video-wrap"] video').attributes('src')).toBeUndefined()
  expect(w.find('[data-testid="mobile-prestart"]').exists()).toBe(true)
  // 0.5.7.12 (TZ «mobile torrent unified» Блок А п.2): one honest notice inside the 16:9 stage with «Повторить»,
  // never a raw text over the poster next to an active ▶.
  expect(w.find('[data-testid="codec-notice"]').text()).toContain('Не удалось получить ссылку')
  expect(w.find('.stage-status.stream-error').exists()).toBe(false)
  api.playbackTicket.mockImplementation(()=>new Promise(()=>{}))
  await w.find('[data-testid="codec-notice-retry"]').trigger('click')
  expect(w.find('[data-testid="torrent-video-wrap"] video').exists()).toBe(true)
  expect(w.find('.stop-btn').exists()).toBe(false)
 })
 it('desktop: nothing is mounted or loaded before the ticket answers (unchanged)',async()=>{
  device(WINDOWS);useNodeIntro()
  api.playbackTicket.mockImplementation(()=>new Promise(()=>{}))
  const w=keep(mount(Player,{...options,props:playerProps,attachTo:document.body}))
  await w.find('.browser-play').trigger('click');await nextTick()
  expect(w.find('video.torrent-video').exists()).toBe(false)
  expect(w.find('[data-testid="ad-media"]').exists()).toBe(false)
  expect(load).not.toHaveBeenCalled()
 })
})

describe('torrent layout: ✕ never covers the ad controls (defect 4)',()=>{
 const css=(src:string)=>src.slice(src.indexOf('<style'))
 it('the ad «Включить звук» sits below ✕ in the torrent player',()=>{
  const rule=/\.torrent-video-wrap :deep\(\.ad-sound\)\{top:(\d+)px/.exec(css(playerSource))
  const stop=/\.stop-btn\{[^}]*top:(\d+)px[^}]*min-height:(\d+)px/.exec(css(playerSource))
  expect(rule&&stop).toBeTruthy()
  expect(Number(rule![1])).toBeGreaterThanOrEqual(Number(stop![1])+Number(stop![2])+4)
 })
 it('phones (<= 480px): one top row — compact label, «🔊 звук» left of ✕ alone',()=>{
  expect(css(playerSource)).toMatch(/@media \(max-width:480px\)\{[^@]*\.stop-btn \.stop-label\{display:none\}[^@]*:deep\(\.ad-sound\)\{top:12px;right:56px\}/)
  expect(css(adSource)).toMatch(/@media \(max-width:480px\)\{\.ad-wide\{display:none\}[^@]*\.ad-label\{[^}]*max-width:calc\(100% - \d+px\)/)
 })
 it('the compact ad texts keep their full wording for tests and screen readers',async()=>{
  device(IPHONE)
  expect(adSource).toContain('Реклама · <span class="ad-wide">осталось </span>{{remaining}} сек')
  expect(adSource).toContain('aria-label="Включить звук"')
 })
 it('desktop keeps the named ✕; phones have none (TZ Block А: it covered the iOS sound controls)',async()=>{
  expect(playerSource).toContain('aria-label="Закрыть плеер"')
  device(IPHONE);useNodeIntro()
  api.playbackTicket.mockImplementation(()=>new Promise(()=>{}))
  const w=keep(mount(Player,{...options,props:playerProps,attachTo:document.body}))
  await w.find('.browser-play').trigger('click')
  expect(w.find('.stop-btn').exists()).toBe(false)
 })
})

describe('phone texts never send to a desktop app (defect 4)',()=>{
 it('phone: audio-only and voice notices offer another release, never KINOSOTA Player',()=>{
  device(ANDROID)
  const audio=keep(mount(PlaybackCompatibility,{props:{codecs:'DTS',canBrowse:true}}))
  expect(audio.text()).not.toContain('KINOSOTA Player')
  const voice=keep(mount(PlaybackCompatibility,{props:{codecs:'',voice:'LeDoyen',playing:'Дубляж',canBrowse:true} as any}))
  expect(voice.text()).not.toContain('KINOSOTA Player')
  expect(voice.text()).toContain('в браузере телефона недоступна')
 })
 it('iPhone + MKV: an honest «coming to the browser» line, no desktop CTA',()=>{
  device(IPHONE)
  const w=keep(mount(PlaybackCompatibility,{props:{codecs:'формат файла MKV (Matroska)',canBrowse:true}}))
  expect(w.find('[data-testid="codec-notice-ios-mkv"]').text()).toContain('скоро заработает прямо в браузере')
  expect(w.text()).not.toContain('KINOSOTA Player')
 })
 it('desktop: the KINOSOTA Player wording is unchanged',()=>{
  device(WINDOWS)
  const voice=keep(mount(PlaybackCompatibility,{props:{codecs:'',voice:'LeDoyen',playing:'Дубляж',canBrowse:true} as any}))
  expect(voice.text()).toContain('звучит только в KINOSOTA Player')
  expect(voice.find('[data-testid="codec-notice-ios-mkv"]').exists()).toBe(false)
 })
 it('phones: a long notice grows the box instead of being clipped',()=>{
  expect(compatibilitySource).toMatch(/@media \(max-width:600px\)\{\.compatibility:not\(\.is-overlay\)\{aspect-ratio:auto;min-height:0\}\}/)
 })
})

describe('iPhone + MKV: prefer a playable MP4 of the same quality (DESIGN §1.5)',()=>{
 const t=(index:number,codec:string)=>({index,language:'ru',title:'Дубляж',codec,channels:2})
 const src=(over:any)=>({source_id:'x',title:'Film 2026 1080p',quality:'1080p',source_type:'WEB-DL',languages:['ru'],seeders:20,size_bytes:8e9,state:'ready',progress:100,episodes:[],file_count:1,audio_tracks:[t(1,'aac')],...over}) as any
 const mkv=src({source_id:'mkv',file_name:'Film.2026.1080p.mkv',seeders:90})
 const mp4=src({source_id:'mp4',file_name:'Film.2026.1080p.mp4',seeders:10})
 const mp4720=src({source_id:'mp4-720',quality:'720p',file_name:'Film.2026.720p.mp4'})
 const mp4ac3=src({source_id:'mp4-ac3',file_name:'Film.2026.1080p.AC3.mp4',audio_tracks:[t(1,'ac3')]})
 it('iPhone: the auto-picked MKV yields to the ready MP4 with decodable sound of the same quality',()=>{
  device(IPHONE)
  expect(phonePlayablePick(mkv,[mkv,mp4720,mp4ac3,mp4],{},true)?.source_id).toBe('mp4')
 })
 it('iPhone: without such an alternative the pick stays (the player then says so)',()=>{
  device(IPHONE)
  expect(phonePlayablePick(mkv,[mkv,mp4720,mp4ac3],{},true)?.source_id).toBe('mkv')
 })
 it('Android: MP4 + AAC first (0.5.7.12, no HLS slot); desktop: never changed',()=>{
  device(ANDROID)
  // 0.5.7.12 (TZ «mobile torrent unified» Блок В): a ready MP4 + AAC of the same quality and voice plays without ffmpeg.
  expect(phonePlayablePick(mkv,[mkv,mp4],{},true)?.source_id).toBe('mp4')
  expect(phonePlayablePick(mkv,[mkv,mp4ac3],{},true)?.source_id).toBe('mkv')
  device(WINDOWS)
  expect(phonePlayablePick(mkv,[mkv,mp4],{},false)?.source_id).toBe('mkv')
 })
})
