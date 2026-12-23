import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest'
import {mount,flushPromises} from '@vue/test-utils'
import {ref} from 'vue'
import {createMemoryHistory,createRouter} from 'vue-router'
import MovieDetailsView from '@/views/MovieDetailsView.vue'
// 0.5.8 live finding: a guest ▶ on a KINOSOTA (TG) film read /account/history/<id> first (401 for a guest) and the
// catch opened the sign-in window instead of playing; the player also got no ad target for guests. A guest now
// starts straight away, never reads or writes watch history, and gets the same pre-roll target as a signed-in viewer.
const mocks=vi.hoisted(()=>({getMovie:vi.fn(),getResume:vi.fn(),startPlayback:vi.fn(),stopPlayback:vi.fn().mockResolvedValue({}),heartbeatPlayback:vi.fn().mockResolvedValue({ok:true}),openAuthModal:vi.fn(),signed:{value:false}}))
vi.mock('@/api/watchHistory',()=>({getResume:mocks.getResume}))
vi.mock('@/composables/useAuthModal',()=>({openAuthModal:mocks.openAuthModal,useAuthModal:()=>({state:ref({open:false})})}))
vi.mock('@/api/client',()=>({apiClient:{...mocks,getAudioTracks:vi.fn().mockResolvedValue([])},ApiError:class extends Error{status=500}}))
vi.mock('@/stores/auth',()=>({useAuthStore:()=>({user:ref(mocks.signed.value?{id:'viewer'}:null),isAuthenticated:ref(mocks.signed.value),token:ref(mocks.signed.value?'cookie-session':null),fetchCurrentUser:vi.fn()})}))
let wrapper:any
beforeEach(()=>{vi.clearAllMocks();mocks.signed.value=false
 mocks.getMovie.mockResolvedValue({id:'film',title:'Фильм',status:'available',genres:[]})
 mocks.getResume.mockRejectedValue(Object.assign(new Error('Not authenticated'),{status:401}))
 mocks.startPlayback.mockResolvedValue({session_id:'guest-session',media_url:'https://tg-node-1.example.test/stream/s?token=t',heartbeat_interval_seconds:30})})
afterEach(()=>wrapper?.unmount())
async function open(){
 const router=createRouter({history:createMemoryHistory(),routes:[{path:'/movies/:id',component:MovieDetailsView}]});await router.push('/movies/film?watch=1');await router.isReady()
 wrapper=mount(MovieDetailsView,{global:{plugins:[router],stubs:{VideoPlayer:{name:'VideoPlayer',props:['src','initialPosition','historySessionId','targetId','targetType'],template:'<div class="stub-video" />'},ReactionsBlock:true,CommentsBlock:true,TgDetailsPanel:true}}});await flushPromises()
}
describe('0.5.8 guest ▶ on a TG film',()=>{
 it('starts at once without reading watch history and never opens the sign-in window',async()=>{
  await open()
  expect(mocks.getResume).not.toHaveBeenCalled()
  expect(mocks.startPlayback).toHaveBeenCalledWith('film')
  expect(mocks.openAuthModal).not.toHaveBeenCalled()
  const player=wrapper.findComponent({name:'VideoPlayer'}).props()
  expect(player.src).toContain('tg-node-1.example.test')
  expect(player.historySessionId).toBe('')   // no /account/history/progress writes for a guest
  expect(player.targetId).toBe('film')       // guests see the pre-roll too
 })
 it('a signed-in viewer still reads the resume point and records history',async()=>{
  mocks.signed.value=true;mocks.getResume.mockResolvedValue({item:null})
  await open()
  expect(mocks.getResume).toHaveBeenCalledWith('film')
  const player=wrapper.findComponent({name:'VideoPlayer'}).props()
  expect(player.historySessionId).toBe('guest-session')
  expect(player.targetId).toBe('film')
 })
})
