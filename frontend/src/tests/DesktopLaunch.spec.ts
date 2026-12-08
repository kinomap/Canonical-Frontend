import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest'
const api=vi.hoisted(()=>({launchStatus:vi.fn()}))
vi.mock('@/api/torrents',()=>({torrentPlaybackApi:api}))
import {openDeepLink,trackLaunch,driveLaunch,reusableLaunch,playerKnown,rememberPlayer,DEEP_LINK_RE,PLAYER_KNOWN_KEY,LAUNCH_ERROR_TEXT,type LaunchPhase} from '@/lib/desktopLaunch'
const id='0f6c1e8e-1b2c-4d3e-8f00-000000000155'
const link='kinosota://watch?launch='+id
const st=(over:any={})=>({opened:false,expired:false,contacted:false,attempts:0,error:null,terminal:false,...over})
beforeEach(()=>{vi.useFakeTimers();api.launchStatus.mockReset();localStorage.clear()})
afterEach(()=>{vi.useRealTimers();document.querySelectorAll('iframe').forEach(f=>f.remove())})
describe('KINOSOTA Player hand-off link',()=>{
 it('accepts only the server launch link (with optional mode) and never carries credentials',()=>{
  expect(DEEP_LINK_RE.test(link)).toBe(true)
  expect(DEEP_LINK_RE.test(link+'&mode=compact')).toBe(true)
  expect(DEEP_LINK_RE.test(link+'&mode=fullscreen')).toBe(true)
  for(const bad of [link+'&token=secret',link+'&mode=evil','javascript:alert(1)','https://evil.example/?launch='+id,'kinosota://auth?token=abc','kinosota://watch?launch=../../x'])expect(()=>openDeepLink(bad)).toThrow()
  expect(document.querySelector('iframe')).toBeNull()
 })
 it('uses a hidden frame outside Chromium so the page itself never navigates away',()=>{
  openDeepLink(link)
  const frame=document.querySelector('iframe') as HTMLIFrameElement
  expect(frame.getAttribute('src')).toBe(link);expect(frame.getAttribute('aria-hidden')).toBe('true');expect(frame.style.display).toBe('none')
  vi.advanceTimersByTime(5000);expect(document.querySelector('iframe')).toBeNull()
 })
})
describe('launch state machine (0.5.0)',()=>{
 it('resolves within one poll once the player redeemed the launch and remembers this PC',async()=>{
  api.launchStatus.mockResolvedValueOnce(st({contacted:true,attempts:1})).mockResolvedValueOnce(st({opened:true,contacted:true,attempts:1}))
  const phases:LaunchPhase[]=[]
  const result=trackLaunch(id,{intervalMs:700,onPhase:p=>phases.push(p)})
  await vi.advanceTimersByTimeAsync(1400)
  await expect(result).resolves.toEqual({outcome:'opened'})
  expect(phases).toEqual(['launching','contacted']);expect(api.launchStatus.mock.calls[0][0]).toBe(id)
  expect(playerKnown()).toBe(true)
 })
 it('cold first start on an unknown PC: "slow" after 6 s, install modal only after 15 s without any contact',async()=>{
  api.launchStatus.mockResolvedValue(st())
  const phases:LaunchPhase[]=[];let settled:any=null
  trackLaunch(id,{onPhase:p=>phases.push(p)}).then(v=>settled=v)
  await vi.advanceTimersByTimeAsync(5600);expect(phases).toEqual(['launching'])
  await vi.advanceTimersByTimeAsync(1400);expect(phases).toEqual(['launching','slow'])
  await vi.advanceTimersByTimeAsync(7000);expect(settled).toBeNull()
  await vi.advanceTimersByTimeAsync(1400);expect(settled).toEqual({outcome:'missing'})
 })
 it('a player that answers at 12 s on a cold start never produces the install modal',async()=>{
  let n=0
  api.launchStatus.mockImplementation(async()=>{n++;return n<17?st():n<19?st({contacted:true,attempts:1}):st({opened:true,contacted:true,attempts:1})})
  const result=trackLaunch(id,{})
  await vi.advanceTimersByTimeAsync(15000)
  await expect(result).resolves.toEqual({outcome:'opened'})
 })
 it('waits up to 45 s when the focus moved to a browser prompt or the app window',async()=>{
  api.launchStatus.mockResolvedValue(st());let settled:any=null
  trackLaunch(id,{}).then(v=>settled=v)
  window.dispatchEvent(new Event('blur'))
  await vi.advanceTimersByTimeAsync(30000);expect(settled).toBeNull()
  await vi.advanceTimersByTimeAsync(16000);expect(settled).toEqual({outcome:'missing'})
 })
 it('a PC where the player answered before never gets the install modal: "silent" after 45 s',async()=>{
  rememberPlayer();expect(localStorage.getItem(PLAYER_KNOWN_KEY)).toBeTruthy()
  api.launchStatus.mockResolvedValue(st());let settled:any=null
  trackLaunch(id,{}).then(v=>settled=v)
  await vi.advanceTimersByTimeAsync(20000);expect(settled).toBeNull()
  await vi.advanceTimersByTimeAsync(26000);expect(settled).toEqual({outcome:'silent'})
 })
 it('a terminal failure ends the wait at once instead of hanging 90 s',async()=>{
  api.launchStatus.mockResolvedValue(st({contacted:true,attempts:1,error:'paid_required',terminal:true}))
  const result=trackLaunch(id,{})
  await vi.advanceTimersByTimeAsync(700)
  await expect(result).resolves.toEqual({outcome:'failed',code:'paid_required',terminal:true,message:LAUNCH_ERROR_TEXT.paid_required})
  api.launchStatus.mockResolvedValue(st({contacted:true,attempts:1,error:'slot_busy',terminal:true}))
  const busy=trackLaunch(id,{});await vi.advanceTimersByTimeAsync(700)
  await expect(busy).resolves.toMatchObject({outcome:'failed',code:'slot_busy',terminal:true})
 })
 it('reports a retryable failure honestly as soon as it is stored',async()=>{
  api.launchStatus.mockResolvedValueOnce(st({contacted:true,attempts:1})).mockResolvedValue(st({contacted:true,attempts:1,error:'source_not_ready'}))
  const result=trackLaunch(id,{});await vi.advanceTimersByTimeAsync(1400)
  await expect(result).resolves.toEqual({outcome:'failed',code:'source_not_ready',terminal:false,message:LAUNCH_ERROR_TEXT.source_not_ready})
 })
 it('an installed player that answered but never finished is reported as stalled after 90 s',async()=>{
  api.launchStatus.mockResolvedValue(st({contacted:true,attempts:1}));let settled:any=null
  trackLaunch(id,{}).then(v=>settled=v)
  await vi.advanceTimersByTimeAsync(85000);expect(settled).toBeNull()
  await vi.advanceTimersByTimeAsync(7000);expect(settled).toMatchObject({outcome:'failed',code:'stalled',terminal:false})
 })
 it('re-opening the same link ignores the previous attempt error until the player tries again',async()=>{
  api.launchStatus.mockResolvedValueOnce(st({contacted:true,attempts:1,error:'source_not_ready'}))
   .mockResolvedValueOnce(st({contacted:true,attempts:2})).mockResolvedValue(st({opened:true,contacted:true,attempts:2}))
  const result=trackLaunch(id,{sinceAttempts:1,known:true});await vi.advanceTimersByTimeAsync(2100)
  await expect(result).resolves.toEqual({outcome:'opened'})
 })
 it('keeps waiting through transient errors and stops on expiry or abort',async()=>{
  api.launchStatus.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(st({expired:true}))
  const expired=trackLaunch(id,{intervalMs:1000})
  await vi.advanceTimersByTimeAsync(2000)
  await expect(expired).resolves.toEqual({outcome:'expired'});expect(api.launchStatus).toHaveBeenCalledTimes(2)
  const ctl=new AbortController();const aborted=trackLaunch(id,{signal:ctl.signal});ctl.abort()
  await expect(aborted).resolves.toEqual({outcome:'aborted'})
 })
 it('after the install modal a late player closes it and shows the real outcome',async()=>{
  let n=0
  api.launchStatus.mockImplementation(async()=>{n++;return n<=22?st():n<=23?st({contacted:true,attempts:1}):st({opened:true,contacted:true,attempts:1})})
  const ui={phase:vi.fn(),opened:vi.fn(),failed:vi.fn(),missing:vi.fn(),silent:vi.fn(),dismiss:vi.fn()}
  const first=driveLaunch(id,ui,{})
  await vi.advanceTimersByTimeAsync(15400)
  await expect(first).resolves.toBe(false);expect(ui.missing).toHaveBeenCalledTimes(1);expect(ui.opened).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(4000)
  expect(ui.dismiss).toHaveBeenCalled();expect(ui.phase).toHaveBeenCalledWith('contacted');expect(ui.opened).toHaveBeenCalledTimes(1)
 })
 it('a failure stops at once and never opens a modal',async()=>{
  api.launchStatus.mockResolvedValue(st({contacted:true,attempts:1,error:'node_full'}))
  const ui={phase:vi.fn(),opened:vi.fn(),failed:vi.fn(),missing:vi.fn(),silent:vi.fn(),dismiss:vi.fn()}
  const done=driveLaunch(id,ui,{});await vi.advanceTimersByTimeAsync(700)
  await expect(done).resolves.toBe(false)
  expect(ui.failed).toHaveBeenCalledWith('node_full',LAUNCH_ERROR_TEXT.node_full,false);expect(ui.missing).not.toHaveBeenCalled();expect(ui.silent).not.toHaveBeenCalled()
 })
 it('the same unused link is reused while it is valid; opened, expired or hopeless links are not',async()=>{
  const now=Date.parse('2026-12-08T10:00:00Z');const later=new Date(now+300000).toISOString()
  api.launchStatus.mockResolvedValueOnce(st({contacted:true,attempts:2,error:'source_not_ready'}))
  expect(await reusableLaunch(id,later,undefined,now)).toBe(2)
  api.launchStatus.mockResolvedValueOnce(st({contacted:true,attempts:1,error:'slot_busy',terminal:true}))
  expect(await reusableLaunch(id,later,undefined,now)).toBe(1)
  api.launchStatus.mockResolvedValueOnce(st({opened:true}))
  expect(await reusableLaunch(id,later,undefined,now)).toBeNull()
  api.launchStatus.mockResolvedValueOnce(st({contacted:true,attempts:1,error:'paid_required',terminal:true}))
  expect(await reusableLaunch(id,later,undefined,now)).toBeNull()
  expect(await reusableLaunch(id,new Date(now+30000).toISOString(),undefined,now)).toBeNull()
  api.launchStatus.mockRejectedValueOnce(new Error('offline'))
  expect(await reusableLaunch(id,later,undefined,now)).toBeNull()
 })
})
