/**
 * Mobile TG lifecycle (TZ §2.2): the Play tap primes the intro and unlocks the film/pre-roll elements
 * synchronously (before any await), the resumed source never remounts the player mid-start, and the
 * player is shown at once instead of playing the intro inside display:none. Desktop is pinned unchanged.
 */
import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest'
import {mount,flushPromises} from '@vue/test-utils'
import {ref} from 'vue'
import {createMemoryHistory,createRouter} from 'vue-router'
import MovieDetailsView from '@/views/MovieDetailsView.vue'
import VideoPlayer from '@/components/VideoPlayer.vue'
const mocks=vi.hoisted(()=>({getMovie:vi.fn(),getResume:vi.fn(),startPlayback:vi.fn(),stopPlayback:vi.fn().mockResolvedValue({}),heartbeatPlayback:vi.fn()}))
vi.mock('@/api/watchHistory',async original=>({...await original<any>(),getResume:mocks.getResume}))
vi.mock('@/api/client',()=>({apiClient:{...mocks,getAudioTracks:vi.fn().mockResolvedValue([])},ApiError:class extends Error{status=500}}))
vi.mock('@/stores/auth',()=>({useAuthStore:()=>({user:ref({id:'viewer'}),isAuthenticated:ref(true),token:ref('cookie-session'),fetchCurrentUser:vi.fn()})}))
const IPHONE='Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const WINDOWS='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const calls:string[]=[]
let mounts=0
const PlayerStub={name:'VideoPlayer',props:['src','initialPosition','historySessionId','requested'],
 mounted(){mounts++},
 methods:{primeIntro(){calls.push('prime')},unlockMedia(){calls.push('unlock')},cancelPrimedIntro(){calls.push('cancel')}},
 template:'<div class="stub-video" />'}
let wrapper:any
let resolveResume!:(v:any)=>void
beforeEach(()=>{
 vi.clearAllMocks();calls.length=0;mounts=0
 mocks.getMovie.mockResolvedValue({id:'film',title:'Палмер',status:'available',genres:[],parts:[{source_id:'p1',number:1,total:2},{source_id:'p2',number:2,total:2}]})
 mocks.getResume.mockImplementation(()=>new Promise(r=>{resolveResume=r}))
 mocks.startPlayback.mockResolvedValue({session_id:'session',media_url:'https://tg-node-1.scenrix.com/stream/abc?token=t'})
})
afterEach(()=>{wrapper?.unmount();vi.unstubAllGlobals()})
async function open(ua:string,maxTouchPoints=0){
 vi.stubGlobal('navigator',{...navigator,userAgent:ua,maxTouchPoints})
 const router=createRouter({history:createMemoryHistory(),routes:[{path:'/movies/:id',component:MovieDetailsView}]});await router.push('/movies/film');await router.isReady()
 wrapper=mount(MovieDetailsView,{global:{plugins:[router],stubs:{VideoPlayer:PlayerStub,ReactionsBlock:true,CommentsBlock:true}}});await flushPromises()
}
const playerShown=()=>(wrapper.find('.stub-video').element as HTMLElement).style.display!=='none'

describe('phone: Play tap',()=>{
 it('unlocks media and primes the intro synchronously, before the resume answer',async()=>{
  await open(IPHONE,5)
  const before=mounts
  await wrapper.get('.player-container').trigger('click')
  expect(calls).toEqual(['unlock','prime'])
  expect(mocks.getResume).toHaveBeenCalledTimes(1)
  expect(playerShown()).toBe(true)
  expect(wrapper.find('.player-container').exists()).toBe(false)
  // The saved part 2 answers later: same player instance, no remount, resume position applied.
  resolveResume({item:{available:true,completed:false,source_id:'p2',position:42}})
  await flushPromises()
  expect(mounts).toBe(before)
  expect(mocks.startPlayback).toHaveBeenCalledWith('film','p2')
  const player=wrapper.findComponent({name:'VideoPlayer'})
  expect(player.props('initialPosition')).toBe(42)
  expect(player.props('src')).toBe('https://tg-node-1.scenrix.com/stream/abc?token=t')
  expect(playerShown()).toBe(true)
 })
 it('a failed start hides the player again and cancels the primed intro',async()=>{
  mocks.getResume.mockResolvedValue({item:null})
  mocks.startPlayback.mockRejectedValue(Object.assign(new Error('Node unavailable'),{status:503}))
  await open(IPHONE,5)
  await wrapper.get('.player-container').trigger('click')
  await flushPromises()
  // (primeIntro is idempotent; the post-resume call of the shared path is a no-op in the real player.)
  expect(calls.slice(0,2)).toEqual(['unlock','prime'])
  expect(calls.at(-1)).toBe('cancel')
  expect(playerShown()).toBe(false)
  expect(wrapper.find('.player-container').exists()).toBe(true)
 })
})

describe('desktop: unchanged',()=>{
 it('does not unlock media and primes only after the resume answer (saved source remounts the player)',async()=>{
  await open(WINDOWS)
  await wrapper.get('.player-container').trigger('click')
  expect(calls).toEqual([])
  expect(playerShown()).toBe(false)
  resolveResume({item:{available:true,completed:false,source_id:'p2',position:42}})
  await flushPromises()
  expect(calls).toEqual(['prime'])
 })
})

describe('VideoPlayer.unlockMedia',()=>{
 function player(){return mount(VideoPlayer,{props:{src:'',movieId:'film'} as any,global:{stubs:{CinemaIntro:true,AdPlaybackContainer:true}}})}
 it('phone: load() on the source-less film element inside the tap',()=>{
  vi.stubGlobal('navigator',{...navigator,userAgent:IPHONE,maxTouchPoints:5})
  const load=vi.spyOn(HTMLMediaElement.prototype,'load').mockImplementation(()=>{})
  const w=player();(w.vm as any).unlockMedia()
  expect(load).toHaveBeenCalledTimes(1)
  w.unmount();load.mockRestore()
 })
 it('desktop: never touches the media elements',()=>{
  vi.stubGlobal('navigator',{...navigator,userAgent:WINDOWS,maxTouchPoints:0})
  const load=vi.spyOn(HTMLMediaElement.prototype,'load').mockImplementation(()=>{})
  const w=player();(w.vm as any).unlockMedia()
  expect(load).not.toHaveBeenCalled()
  w.unmount();load.mockRestore()
 })
})
