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
import {audioOrdinal} from '@/composables/useTorrentWatch'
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
  await w.find('[data-testid="watch-button"]').trigger('click');await flushPromises()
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
  await w.find('[data-testid="watch-button"]').trigger('click');await flushPromises()
  expect(openDeepLink).not.toHaveBeenCalled()
  expect(torrentPlaybackApi.playbackTicket).toHaveBeenCalledTimes(1)
 })
 it('first voice: the ticket URL is untouched',async()=>{
  phone(ANDROID)
  const w=await at()
  await w.find('[data-testid="watch-button"]').trigger('click');await flushPromises()
  expect(videoSrc(w)).toBe('https://torrent-node-1.scenrix.com/stream/0f6c1e8e-1b2c-4d3e-8f00-000000000155')
 })
 it('a later voice the phone decodes plays via ?a=N, without a «Player» mismatch notice',async()=>{
  phone(ANDROID)
  const w=await at()
  await pickVoice(w,'LeDoyen')
  await w.find('[data-testid="watch-button"]').trigger('click');await flushPromises()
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
  await w.find('[data-testid="watch-button"]').trigger('click');await flushPromises()
  expect(torrentPlaybackApi.playbackTicket).toHaveBeenCalledWith('movie',1,{source_id:'s-dts',season:null,episode:null},undefined,{mobile_hls:true,needs_transcode:true})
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
