/**
 * Mobile contour, stage 1 (TZ-mobile-playback-and-torrents.md §2.5): a phone has no KINOSOTA Player,
 * so «Смотреть» plays on the page, `kinosota://` and the desktop modal never fire, and a later voice
 * the phone decodes is asked from the node with `?a=N`. Desktop behaviour is pinned unchanged.
 */
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest'
import {mount,flushPromises} from '@vue/test-utils'
import {createMemoryHistory,createRouter} from 'vue-router'
import View from '@/views/TorrentCatalogView.vue'
import {torrentsApi,torrentPlaybackApi} from '@/api/torrents'
import {openDeepLink,driveLaunch} from '@/lib/desktopLaunch'
import {isMobileBrowser,resetAudioCodecKnowledge} from '@/lib/browserCodecs'
import {audioOrdinal,browserAudioRisk,hlsTrack,markBrowserSilent,phonePlayablePick,releaseBrowserCompatible,resetBrowserSilence} from '@/composables/useTorrentWatch'
vi.mock('@/api/torrents',async original=>({...await original<any>(),torrentsApi:{access:vi.fn(),list:vi.fn(),genres:vi.fn(),detail:vi.fn()},torrentPlaybackApi:{sources:vi.fn(),prepareSource:vi.fn(),discover:vi.fn(),desktopLaunch:vi.fn(),launchStatus:vi.fn(),playbackTicket:vi.fn(),preparationStatus:vi.fn()}}))
vi.mock('@/lib/desktopLaunch',async original=>({...await original<any>(),openDeepLink:vi.fn(),driveLaunch:vi.fn()}))

const ANDROID='Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const IPHONE='Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const MAC='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
const WINDOWS='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const phone=(ua=ANDROID,maxTouchPoints=5)=>vi.stubGlobal('navigator',{userAgent:ua,maxTouchPoints})

const entry={tmdb_id:1,kind:'movie',title:'Фильм',year:2026,original_title:'Film',rating:8,overview:'',poster:null,backdrop:null,playback_available:false} as const
const view=(over:any={})=>({allowed:true,status:{status:'playable',playable:true,progress:100,start_ms:850},discovering:false,in_library:true,selected_source_id:null,sources:[],qualities:[{value:'1080p',available:true}],languages:['ru','uk','en'].map(value=>({value,available:true})),episodes:[],...over})
const t=(index:number,language:string,title:string,codec:string|null,channels=2)=>({index,language,title,codec,channels})
const src=(over:any={})=>({source_id:'s1080',title:'Film 2026 1080p WEB-DL',quality:'1080p',source_type:'WEB-DL',languages:['ru','uk'],seeders:25,size_bytes:8e9,state:'ready',progress:100,start_ms:850,default:true,episodes:[],file_count:1,...over})
/** Two AAC voices: the Ukrainian one is the second track of the file. */
const twoVoices=src({audio_tracks:[t(1,'ru','Дубляж','aac'),t(2,'uk','LeDoyen','aac')]})
/** The second voice is DTS: no phone browser decodes it. */
const dtsSecond=src({source_id:'s-dts',audio_tracks:[t(1,'ru','Дубляж','aac'),t(2,'uk','LeDoyen','dts',6)]})

const mounted:any[]=[]
afterEach(()=>{mounted.splice(0).forEach(w=>w.unmount());vi.unstubAllGlobals();resetAudioCodecKnowledge();document.body.innerHTML=''})
beforeEach(()=>{
 vi.resetAllMocks()
 vi.mocked(torrentsApi.access).mockResolvedValue({allowed:true,requirement:'pro',playback_available:false} as any)
 vi.mocked(torrentsApi.list).mockResolvedValue({provider:'tmdb',mode:'metadata_only',items:[entry],total:1,total_pages:1,page:1} as any)
 vi.mocked(torrentsApi.genres).mockResolvedValue({items:[]} as any)
 vi.mocked(torrentsApi.detail).mockResolvedValue(entry as any)
 vi.mocked(torrentPlaybackApi.discover).mockResolvedValue({result:'active'} as any)
 vi.mocked(torrentPlaybackApi.desktopLaunch).mockResolvedValue({launch_id:'l-1',deep_link:'kinosota://watch?launch=l-1',expires_at:'x'} as any)
 vi.mocked(torrentPlaybackApi.playbackTicket).mockResolvedValue({stream_url:'https://torrent-node-1.scenrix.com/stream/0f6c1e8e-1b2c-4d3e-8f00-000000000155',expires_at:'x'} as any)
})
async function at(sources:any[]=[twoVoices]){
 vi.mocked(torrentPlaybackApi.sources).mockResolvedValue(view({sources}) as any)
 const router=createRouter({history:createMemoryHistory(),routes:[{path:'/torrents/:kind/:id',component:View},{path:'/:any(.*)',component:{template:'<p />'}}]})
 await router.push('/torrents/movie/1');await router.isReady()
 const w=mount(View,{global:{plugins:[router]},attachTo:document.body});mounted.push(w);await flushPromises();return w
}
const voiceItem=(title:string)=>([...document.body.querySelectorAll('.audio-modal-item')] as HTMLElement[]).find(el=>el.querySelector('.audio-modal-name')?.textContent?.includes(title))
async function openVoices(w:any){await w.find('[data-testid="audio-track-button"]').trigger('click');await flushPromises()}
async function pickVoice(w:any,title:string){
 await openVoices(w)
 const item=voiceItem(title)
 expect(item,`voice ${title}`).toBeTruthy()
 item!.dispatchEvent(new MouseEvent('click',{bubbles:true}));await flushPromises()
}
const videoSrc=(w:any)=>w.find('video.torrent-video').attributes('src')

describe('isMobileBrowser',()=>{
 it('recognises Android, iPhone and iPadOS (desktop UA + touch); desktops stay desktops',()=>{
  phone(ANDROID);expect(isMobileBrowser()).toBe(true)
  phone(IPHONE);expect(isMobileBrowser()).toBe(true)
  phone(MAC,5);expect(isMobileBrowser()).toBe(true)
  phone(MAC,0);expect(isMobileBrowser()).toBe(false)
  phone(WINDOWS,0);expect(isMobileBrowser()).toBe(false)
  phone(WINDOWS,10);expect(isMobileBrowser()).toBe(false)
 })
})

describe('torrent «Смотреть» on a phone',()=>{
 it('plays on the page: no desktop launch, no kinosota://, no desktop modal',async()=>{
  phone(ANDROID)
  const w=await at()
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(torrentPlaybackApi.desktopLaunch).not.toHaveBeenCalled()
  expect(openDeepLink).not.toHaveBeenCalled()
  expect(driveLaunch).not.toHaveBeenCalled()
  expect(document.body.querySelector('[data-testid="desktop-player-modal"]')).toBeNull()
  expect(torrentPlaybackApi.playbackTicket).toHaveBeenCalledTimes(1)
  expect(w.find('video.torrent-video').exists()).toBe(true)
  expect(w.text()).not.toContain('KINOSOTA Player')
 })
 it('iPhone: the same on-page start',async()=>{
  phone(IPHONE)
  const w=await at()
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(openDeepLink).not.toHaveBeenCalled()
  expect(torrentPlaybackApi.playbackTicket).toHaveBeenCalledTimes(1)
 })
 it('first voice: the ticket URL is untouched',async()=>{
  phone(ANDROID)
  const w=await at()
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(videoSrc(w)).toBe('https://torrent-node-1.scenrix.com/stream/0f6c1e8e-1b2c-4d3e-8f00-000000000155')
 })
 it('a later voice the phone decodes plays via ?a=N, without a «Player» mismatch notice',async()=>{
  phone(ANDROID)
  const w=await at()
  await pickVoice(w,'LeDoyen')
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(videoSrc(w)).toBe('https://torrent-node-1.scenrix.com/stream/0f6c1e8e-1b2c-4d3e-8f00-000000000155?a=2')
  expect(document.body.querySelector('[data-testid="audio-modal-desktop"]')).toBeNull()
  expect(document.body.querySelector('[data-testid="voice-banner-desktop"]')).toBeNull()
  expect(openDeepLink).not.toHaveBeenCalled()
 })
 it('a later voice the phone cannot decode never asks for ?a=N',async()=>{
  phone(ANDROID)
  expect(audioOrdinal(dtsSecond as any,'uk:ledoyen')).toBeNull()
  expect(audioOrdinal(twoVoices as any,'uk:ledoyen')).toBe(2)
  expect(audioOrdinal(twoVoices as any,'ru:дубляж')).toBe(1)
 })
 it('an unsupported selected phone voice requests HLS and the selected transcode mode',async()=>{
  phone(ANDROID)
  vi.stubGlobal('MediaSource',{isTypeSupported:()=>false})
  vi.mocked(torrentPlaybackApi.playbackTicket).mockResolvedValue({stream_url:'https://torrent-node-1.scenrix.com/stream/token',hls_url:null,hls_available:false,expires_at:'x'} as any)
  const w=await at([{...dtsSecond,file_name:'Film.2026.mkv'}])
  await pickVoice(w,'LeDoyen')
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(torrentPlaybackApi.playbackTicket).toHaveBeenCalledWith('movie',1,{source_id:'s-dts',season:null,episode:null},undefined,{mobile_hls:true,needs_transcode:true,selection:'manual'})  // 0.6.1 SEL-1a: the viewer picked the voice
 })
})

/** AC-3 only: progressive playback on Android is silent, the node's HLS gives it an AAC voice. */
const ac3Only=src({source_id:'s-ac3',file_name:'Film.2026.mkv',audio_tracks:[t(1,'ru','Дубляж','ac3',6)]})
/** Dub in AC-3 first, an AAC voice second (Chrome plays the AAC one without ?a=N). */
const ac3First=src({source_id:'s-ac3-aac',file_name:'Film.2026.mkv',audio_tracks:[t(1,'ru','Дубляж','ac3',6),t(2,'en','Original','aac')]})
/** MKV with AAC: WebKit never opens Matroska, HLS remuxes it. */
const mkvAac=src({source_id:'s-mkv',file_name:'Film.2026.mkv',audio_tracks:[t(1,'ru','Дубляж','aac')]})
const mp4Aac=src({source_id:'s-mp4',file_name:'Film.2026.mp4',audio_tracks:[t(1,'ru','Дубляж','aac')]})
const mse=()=>vi.stubGlobal('MediaSource',{isTypeSupported:()=>false})
const nativeHls=()=>vi.spyOn(HTMLMediaElement.prototype,'canPlayType').mockImplementation((type:string)=>type.includes('mpegurl')?'maybe':'')

describe('Release 2: phones count the node\'s HLS as browser playback (TZ §1.B)',()=>{
 afterEach(()=>{vi.restoreAllMocks();resetBrowserSilence();window.history.replaceState({},'','/')})
 it('Android with MSE: an AC-3-only MKV plays with sound, picks its own voice and warns of nothing',()=>{
  phone(ANDROID);mse()
  expect(hlsTrack(ac3Only as any,ac3Only.audio_tracks[0])).toBe(true)
  expect(releaseBrowserCompatible(ac3Only as any)).toBe(true)
  expect(browserAudioRisk(ac3Only as any)).toBe('')
  expect(audioOrdinal(ac3First as any,'ru:дубляж')).toBe(1)
  expect(audioOrdinal(dtsSecond as any,'uk:ledoyen')).toBeNull() // no file_name: no container proof, no HLS
  expect(audioOrdinal({...dtsSecond,file_name:'Film.2026.mkv'} as any,'uk:ledoyen')).toBe(2)
 })
 it('Android without MSE keeps the Release 1 answers',()=>{
  phone(ANDROID)
  expect(hlsTrack(ac3Only as any,ac3Only.audio_tracks[0])).toBe(false)
  expect(releaseBrowserCompatible(ac3Only as any)).toBe(false)
  expect(browserAudioRisk(ac3Only as any)).toBe('Dolby Digital (AC-3)')
  expect(audioOrdinal(ac3First as any,'ru:дубляж')).toBeNull()
 })
 it('iPhone with native HLS: an MKV release plays; a ready MP4 + AAC of it still starts first (0.5.7.12)',()=>{
  phone(IPHONE);nativeHls()
  expect(releaseBrowserCompatible(mkvAac as any)).toBe(true)
  expect(phonePlayablePick(mkvAac as any,[mkvAac] as any,{},true)?.source_id).toBe('s-mkv')
  // 0.5.7.12 (TZ «mobile torrent unified» Блок В): MP4 + AAC needs no ffmpeg / HLS slot on the node.
  expect(phonePlayablePick(mkvAac as any,[mkvAac,mp4Aac] as any,{},true)?.source_id).toBe('s-mp4')
 })
 it('iPhone without native HLS keeps the Release 1 MKV → MP4 yield',()=>{
  phone(IPHONE)
  expect(releaseBrowserCompatible(mkvAac as any)).toBe(false)
  expect(phonePlayablePick(mkvAac as any,[mkvAac,mp4Aac] as any,{},true)?.source_id).toBe('s-mp4')
 })
 it('a release this tab heard play silently stays silent for HLS too',async()=>{
  phone(ANDROID);mse()
  markBrowserSilent('s-ac3',null)
  expect(releaseBrowserCompatible(ac3Only as any)).toBe(false)
  expect(browserAudioRisk(ac3Only as any)).toBe('Dolby Digital (AC-3)')
 })
 it('PC and /tv never take the HLS rules, MediaSource or not',()=>{
  vi.stubGlobal('navigator',{userAgent:WINDOWS,maxTouchPoints:0});mse()
  expect(hlsTrack(ac3Only as any,ac3Only.audio_tracks[0])).toBe(false)
  expect(releaseBrowserCompatible(ac3Only as any)).toBe(false)
  expect(browserAudioRisk(ac3Only as any)).toBe('Dolby Digital (AC-3)')
  expect(audioOrdinal(ac3First as any,'ru:дубляж')).toBeNull()
  window.history.replaceState({},'','/tv/torrents/movie/1')
  vi.stubGlobal('navigator',{userAgent:'Mozilla/5.0 (Linux; Android 11; SMART-TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',maxTouchPoints:0})
  expect(hlsTrack(ac3Only as any,ac3Only.audio_tracks[0])).toBe(false)
 })
 it('the voice list shows the AC-3 voice as browser-playable, with no «без звука» warning, and asks for HLS',async()=>{
  phone(ANDROID);mse()
  vi.mocked(torrentPlaybackApi.playbackTicket).mockResolvedValue({stream_url:'https://torrent-node-1.scenrix.com/stream/token',hls_url:null,hls_available:false,expires_at:'x'} as any)
  const w=await at([ac3Only])
  await openVoices(w)
  expect(voiceItem('Дубляж')?.querySelector('[data-testid="audio-browser-badge"]')).toBeTruthy()
  expect(document.body.querySelector('[data-testid="audio-browser-silent"]')).toBeNull()
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(torrentPlaybackApi.playbackTicket).toHaveBeenCalledWith('movie',1,{source_id:'s-ac3',season:null,episode:null},undefined,{mobile_hls:true,needs_transcode:true,selection:'auto',audio_ordinal:1})  // 0.6.1 SEL-1a: nothing picked, the server decides
 })
 it('picking the AC-3 dub over the AAC lead takes HLS with that very track',async()=>{
  phone(ANDROID);mse()
  vi.mocked(torrentPlaybackApi.playbackTicket).mockResolvedValue({stream_url:'https://torrent-node-1.scenrix.com/stream/token',hls_url:null,hls_available:false,expires_at:'x'} as any)
  const w=await at([ac3First])
  await pickVoice(w,'Дубляж')
  expect(document.body.querySelector('[data-testid="audio-browser-mismatch"]')).toBeNull()
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(torrentPlaybackApi.playbackTicket).toHaveBeenCalledWith('movie',1,{source_id:'s-ac3-aac',season:null,episode:null},undefined,{mobile_hls:true,needs_transcode:true,selection:'manual'})  // 0.6.1 SEL-1a: the viewer picked the voice
 })
 it('the AAC voice of the same release stays progressive (no HLS slot spent)',async()=>{
  phone(ANDROID);mse()
  const w=await at([ac3First])
  await pickVoice(w,'Original')
  await w.find('[data-testid="stage-play"]').trigger('click');await flushPromises()
  expect(vi.mocked(torrentPlaybackApi.playbackTicket).mock.calls.at(-1)).toEqual(['movie',1,{source_id:'s-ac3-aac',season:null,episode:null}])
 })
})

describe('desktop is unchanged',()=>{
 it('«Смотреть» still opens KINOSOTA Player through the one-time launch link',async()=>{
  vi.stubGlobal('navigator',{userAgent:WINDOWS,maxTouchPoints:0})
  vi.mocked(driveLaunch).mockImplementation(async(_id:string,ui:any)=>{ui.opened();return true})
  const w=await at()
  await w.find('[data-testid="watch-button"]').trigger('click');await flushPromises()
  expect(openDeepLink).toHaveBeenCalledWith('kinosota://watch?launch=l-1')
 })
 it('a later voice on desktop is not promised in the browser (unchanged)',async()=>{
  vi.stubGlobal('navigator',{userAgent:WINDOWS,maxTouchPoints:0})
  const w=await at()
  await openVoices(w)
  const item=voiceItem('LeDoyen')!
  // Desktop: a non-first voice is not promised in the browser (the KINOSOTA Player path is unchanged).
  expect(item.querySelector('[data-testid="audio-browser-badge"]')).toBeNull()
 })
 it('the same voice on a phone is marked as playable in the browser, without the «Player» badge',async()=>{
  phone(ANDROID)
  const w=await at()
  await openVoices(w)
  const item=voiceItem('LeDoyen')!
  expect(item.querySelector('[data-testid="audio-browser-badge"]')).not.toBeNull()
  expect(item.querySelector('[data-testid="audio-desktop-badge"]')).toBeNull()
 })
})

/** TZ-mobile-player-redesign-continue §1.3: one Play control on a phone; §1.1: the Android «prestart → intro» joint. */
describe('phone torrent page: one Play control, veiled start',()=>{
 it('a ready release: the panel shows no second «Смотреть» (the 16:9 stage Play is the only one)',async()=>{
  phone(IPHONE)
  const w=await at()
  expect(w.find('[data-testid="stage-play"]').exists()).toBe(true)
  expect(w.find('[data-testid="watch-button"]').exists()).toBe(false)
  expect(w.find('.poster-col').exists()).toBe(false)
 })
 it('a release that is not ready keeps the panel action (prepare / PRO / retry are not Play)',async()=>{
  phone(ANDROID)
  vi.mocked(torrentPlaybackApi.sources).mockResolvedValue(view({sources:[{...twoVoices,state:'not_prepared',progress:0}],status:{status:'not_prepared',playable:false,progress:0}}) as any)
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/torrents/:kind/:id',component:View},{path:'/:any(.*)',component:{template:'<p />'}}]})
  await router.push('/torrents/movie/1');await router.isReady()
  const w=mount(View,{global:{plugins:[router]},attachTo:document.body});mounted.push(w);await flushPromises()
  const btn=w.find('[data-testid="watch-button"]')
  expect(btn.exists()).toBe(true)
  expect(btn.text()).not.toBe('▶ Смотреть')
 })
 it('Android: the tap covers the prestart with the veil; the prestart goes only under the opaque veil, which stays black for the hold',async()=>{
  phone(ANDROID)
  const w=await at()
  vi.useFakeTimers()
  try{
   await w.find('[data-testid="stage-play"]').trigger('click')
   await vi.advanceTimersByTimeAsync(0)
   const veil=()=>w.find('[data-testid="stage-veil"]')
   const pre=()=>w.find('[data-testid="mobile-prestart"]').exists()||w.find('[data-testid="stage-hold"]').exists()
   expect(veil().exists()).toBe(true)
   expect(veil().classes()).toContain('on')
   expect(pre()).toBe(true)
   let t=0
   while(pre()&&t<3000){await vi.advanceTimersByTimeAsync(10);t+=10}
   expect(pre()).toBe(false)
   expect(t).toBeGreaterThanOrEqual(400) // never before the CSS fade could reach opacity 1
   expect(veil().classes()).toContain('on') // the switch is under black…
   await vi.advanceTimersByTimeAsync(100)
   expect(veil().classes()).toContain('on') // …and stays black at least VEIL_HOLD_MS
  }finally{vi.useRealTimers()}
 })
})

describe('desktop PC torrent page is pinned unchanged (regression)',()=>{
 it('poster column, panel «Смотреть», no phone stage / veil / prestart',async()=>{
  vi.stubGlobal('navigator',{userAgent:WINDOWS,maxTouchPoints:0})
  const w=await at()
  expect(w.find('.poster-col').exists()).toBe(true)
  expect(w.find('[data-testid="watch-button"]').exists()).toBe(true)
  expect(w.find('[data-testid="stage-play"]').exists()).toBe(false)
  expect(w.find('[data-testid="stage-veil"]').exists()).toBe(false)
  expect(w.find('[data-testid="mobile-prestart"]').exists()).toBe(false)
  expect(w.find('.torrent-player.is-mobile').exists()).toBe(false)
 })
})
