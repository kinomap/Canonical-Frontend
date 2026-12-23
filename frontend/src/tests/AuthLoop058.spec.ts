/** 0.5.8 regression: the endless sign-in window on phones (Block 1). */
import {describe,it,expect,vi,afterEach} from 'vitest'
import {safeRedirect} from '@/lib/safeRedirect'
const original=window.fetch
async function setup(native:ReturnType<typeof vi.fn>){vi.resetModules();localStorage.setItem('tg_stream_access_token','cookie-session');document.cookie='kinosota_csrf=csrf-fixture';window.fetch=native as typeof fetch;return await import('@/browserAuth')}
afterEach(()=>{window.fetch=original;localStorage.clear();vi.restoreAllMocks()})
const ok=(body:unknown={})=>new Response(JSON.stringify(body),{status:200})
const status=(s:number)=>new Response('{}',{status:s})

describe('safe redirect after sign-in',()=>{
 it('keeps in-site paths',()=>{expect(safeRedirect('/movies/1?x=1')).toBe('/movies/1?x=1');expect(safeRedirect('/torrents/movie/7#a')).toBe('/torrents/movie/7#a')})
 it('never returns to the sign-in pages (no /login?redirect=/login loop)',()=>{for(const v of ['/login','/login?redirect=/login','/register','/REGISTER/','/login#x'])expect(safeRedirect(v)).toBe('/')})
 it('rejects foreign, protocol-relative and backslash targets',()=>{for(const v of ['//evil.example','https://evil.example','/\\evil.example','javascript:alert(1)','', 5, null, '/a\u0000b'])expect(safeRedirect(v)).toBe('/')})
})

describe('one sign-in window per real expiry',()=>{
 it('a network failure of the renewal never asks to sign in',async()=>{
  const native=vi.fn(async(input:string)=>{if(input==='/api/v1/auth/refresh')throw new TypeError('offline');return status(401)})
  await setup(native);const expired=vi.fn();window.addEventListener('auth:expired',expired)
  expect((await fetch('/api/v1/account/history')).status).toBe(401);expect(expired).not.toHaveBeenCalled()
  window.removeEventListener('auth:expired',expired)
 })
 it('a 5xx of the renewal never asks to sign in',async()=>{
  const native=vi.fn(async(input:string)=>input==='/api/v1/auth/refresh'?status(502):status(401))
  await setup(native);const expired=vi.fn();window.addEventListener('auth:expired',expired)
  await fetch('/api/v1/account/history');expect(expired).not.toHaveBeenCalled();window.removeEventListener('auth:expired',expired)
 })
 it('many failing requests at once signal ONE expiry, and again only after auth:restored',async()=>{
  const native=vi.fn(async()=>status(401))
  await setup(native);const expired=vi.fn();window.addEventListener('auth:expired',expired)
  await Promise.all([fetch('/api/v1/account/a'),fetch('/api/v1/account/b'),fetch('/api/v1/account/c')]);await fetch('/api/v1/account/d')
  expect(expired).toHaveBeenCalledTimes(1)
  window.dispatchEvent(new CustomEvent('auth:restored'));await fetch('/api/v1/account/e');expect(expired).toHaveBeenCalledTimes(2)
  window.removeEventListener('auth:expired',expired)
 })
 it('a refresh refused with 403 (stale CSRF / Origin) counts as signed out, the sign-in is offered once',async()=>{
  const native=vi.fn(async(input:string)=>input==='/api/v1/auth/refresh'?status(403):status(401))
  const m=await setup(native);const expired=vi.fn();window.addEventListener('auth:expired',expired)
  await fetch('/api/v1/account/a');expect(expired).toHaveBeenCalledTimes(1);expect(await m.renewBrowserSessionOutcome()).toBe('signed_out')
  window.removeEventListener('auth:expired',expired)
 })
 it('sessionIsLive: an endpoint-specific 401 with a live account is not an expiry',async()=>{
  const native=vi.fn(async(input:string)=>input==='/api/v1/auth/me'?ok({id:'u'}):status(401))
  const m=await setup(native);expect(await m.sessionIsLive()).toBe(true)
 })
 it('sessionIsLive: refused renewal means signed out; network trouble is unknown (no window)',async()=>{
  let m=await setup(vi.fn(async()=>status(401)));expect(await m.sessionIsLive()).toBe(false)
  m=await setup(vi.fn(async(input:string)=>{if(input==='/api/v1/auth/me')throw new TypeError('offline');return ok()}));expect(await m.sessionIsLive()).toBe(null)
 })
 it('the renewal itself sends the CSRF echo (Lax cookie, readable after a Telegram link)',async()=>{
  const native=vi.fn(async(input:string)=>input==='/api/v1/auth/refresh'?ok():ok());const m=await setup(native)
  await m.renewBrowserSessionOutcome();const call=native.mock.calls.find(c=>c[0]==='/api/v1/auth/refresh')!
  expect(((call as any[])[1] as any).headers['X-CSRF-Token']).toBe('csrf-fixture')
 })
})
