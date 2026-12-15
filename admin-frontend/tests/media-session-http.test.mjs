import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {createRequire} from 'node:module'
import vm from 'node:vm'
import {parse,compileScript,compileTemplate} from '@vue/compiler-sfc'
import ts from 'typescript'
const require=createRequire(import.meta.url)
const toCjs=(code)=>ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
const source=readFileSync(new URL('../src/components/SessionAuthWizard.vue',import.meta.url),'utf8')
const replacementSource=readFileSync(new URL('../src/components/MasterReplacement.vue',import.meta.url),'utf8')
const libExports={}
vm.runInNewContext(toCjs(readFileSync(new URL('../src/lib/mediaSessionView.ts',import.meta.url),'utf8')),{exports:libExports,require})
const {descriptor}=parse(source)
const js=toCjs(compileScript(descriptor,{id:'media-http'}).content)
function mount(handler=async()=>({data:{id:'created-session'}}),props={mode:'create'}){
 const posts=[],emitted=[];let n=0
 const crypto={getRandomValues(bytes){for(let i=0;i<bytes.length;i++)bytes[i]=(n++*17+31)%256;return bytes}}
 const sandbox={exports:{},Uint8Array,crypto,localStorage:{getItem:()=> 'fixture-admin-jwt'},require(name){
  if(name==='axios')return {__esModule:true,default:{post:async(...a)=>{posts.push(a);return handler(...a)}}}
  if(name==='./MasterReplacement.vue')return {__esModule:true,default:{}}
  if(name==='../lib/mediaSessionView')return libExports
  return require(name)
 }}
 vm.runInNewContext(js,sandbox)
 const state=sandbox.exports.default.setup(props,{expose:()=>{},emit:(...e)=>emitted.push(e)})
 if(props.mode==='create'){state.account.value='test-worker';state.apiId.value='12345';state.apiHash.value='a'.repeat(32)}
 return {state,posts,emitted}
}
test('HTTP WireGuard: creation works without secure-context randomUUID',async()=>{
 const {state,posts}=mount();await state.create()
 assert.equal(posts.length,1)
 assert.equal(posts[0][0],'/api/v1/admin/media/sessions')
 assert.match(posts[0][1].session_identifier,/^worker-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
 assert.equal(state.sid.value,'created-session');assert.equal(state.apiHash.value,'');assert.equal(state.error.value,'')
})
test('server failure remains visible and preserves filled credentials for retry',async()=>{
 const {state,posts}=mount(async()=>{throw {response:{data:{detail:'Fixture conflict'}}}})
 await state.create();assert.equal(posts.length,1);assert.equal(state.error.value,'Fixture conflict')
 assert.equal(state.apiHash.value,'a'.repeat(32));assert.equal(state.account.value,'test-worker');assert.equal(state.sid.value,'');assert.equal(state.busy.value,false)
})
test('invalid app fields do not send requests',async()=>{
 const {state,posts}=mount();state.apiHash.value='bad';await state.create();assert.equal(posts.length,0);assert.ok(state.error.value)
})

// ── 0.5.6: Authorize for leased / degraded sessions ──
const FREE_DRAFT={status:'AUTH_REQUIRED',health_status:'UNKNOWN',node_id:null,lease_state:'FREE',active_streams:0,reauth_available:true}
const LEASED={status:'ACTIVE',health_status:'UNHEALTHY',node_id:'node-uuid',node_name:'media-01',lease_state:'ASSIGNED',lease_epoch:4,active_streams:0,reauth_available:true,telegram_phone:'+380501234567'}
const plain=(o)=>JSON.parse(JSON.stringify(o))
const authorize=(session)=>({mode:'authorize',sessionId:'sess-1',sessionName:'w1',session})

test('a free never-authorized Worker keeps the code/QR replacement flow',()=>{
 const {state}=mount(undefined,authorize(FREE_DRAFT))
 assert.equal(state.view.value,'replacement');assert.equal(state.canReplace.value,true);assert.equal(state.replacementHint.value,'')
})
test('a leased session opens the direct code flow and explains the QR prerequisite',()=>{
 const {state}=mount(undefined,authorize(LEASED))
 assert.equal(state.view.value,'code');assert.equal(state.canReplace.value,false)
 assert.match(state.replacementHint.value,/закреплена за нодой media-01 \(аренда ASSIGNED\)/)
 assert.match(state.replacementHint.value,/Disable или Drain/)
 assert.equal(state.phone.value,'+380501234567')
 state.openReplacement();assert.equal(state.view.value,'code')
})
test('direct re-authorization: request-code then submit-code, secrets never kept',async()=>{
 const {state,posts,emitted}=mount(async(url)=>url.endsWith('/auth/request-code')
  ?{data:{phone_code_hash:'hash-1',delivery_type:'SentCodeTypeApp'}}
  :{data:{success:true,message:'ok'}},authorize(LEASED))
 await state.requestCode()
 assert.equal(posts[0][0],'/api/v1/admin/media/sessions/sess-1/auth/request-code')
 assert.deepEqual(plain(posts[0][1]),{phone:'+380501234567'})
 assert.equal(posts[0][2].headers.Authorization,'Bearer fixture-admin-jwt')
 assert.equal(state.step.value,'code');assert.match(state.delivery.value,/служебный чат Telegram/);assert.match(state.delivery.value,/НЕ подтверждено/)
 state.code.value='12345';await state.submitCode()
 assert.equal(posts[1][0],'/api/v1/admin/media/sessions/sess-1/auth/submit-code')
 assert.deepEqual(plain(posts[1][1]),{phone:'+380501234567',phone_code_hash:'hash-1',code:'12345'})
 assert.deepEqual(emitted,[['success']]);assert.equal(state.code.value,'');assert.equal(state.error.value,'')
})
test('2FA: requires_password switches to the password step and resubmits with it',async()=>{
 let calls=0
 const {state,posts,emitted}=mount(async(url)=>{
  if(url.endsWith('/auth/request-code'))return {data:{phone_code_hash:'hash-2',delivery_type:'SentCodeTypeSms'}}
  calls+=1;return calls===1?{data:{success:false,requires_password:true,message:'2FA'}}:{data:{success:true}}
 },authorize(LEASED))
 await state.requestCode();state.code.value='54321';await state.submitCode()
 assert.equal(state.step.value,'password');assert.deepEqual(emitted,[])
 state.password.value='cloud-pass';await state.submitCode()
 assert.equal(posts[2][1].password,'cloud-pass');assert.equal(posts[2][1].phone_code_hash,'hash-2')
 assert.deepEqual(emitted,[['success']]);assert.equal(state.password.value,'')
})
test('expired challenge (410) returns to the phone step with the backend message',async()=>{
 const {state}=mount(async(url)=>{
  if(url.endsWith('/auth/request-code'))return {data:{phone_code_hash:'hash-3'}}
  throw {response:{status:410,data:{detail:'Auth flow expired. Request a new code.'}}}
 },authorize(LEASED))
 await state.requestCode();state.code.value='1';await state.submitCode()
 assert.equal(state.step.value,'phone');assert.equal(state.error.value,'Auth flow expired. Request a new code.');assert.equal(state.busy.value,false)
})
test('invalid phone never calls Telegram',async()=>{
 const {state,posts}=mount(undefined,authorize({...LEASED,telegram_phone:null}))
 state.phone.value='12';await state.requestCode();assert.equal(posts.length,0);assert.match(state.error.value,/кодом страны/)
})
test('a 409 from the replacement flow falls back to the direct code flow',()=>{
 const {state}=mount(undefined,authorize(FREE_DRAFT))
 state.onConflict('Worker нельзя заменить: он ещё в пуле медиа-ноды.')
 assert.equal(state.view.value,'code');assert.equal(state.canReplace.value,false)
 assert.match(state.replacementHint.value,/ещё в пуле медиа-ноды/)
})
test('templates compile and MasterReplacement reports worker 409 as conflict',()=>{
 assert.deepEqual(compileTemplate({source:descriptor.template.content,filename:'SessionAuthWizard.vue',id:'saw'}).errors,[])
 assert.match(source,/@conflict="onConflict"/)
 assert.match(replacementSource,/conflict: \[message: string\]/)
 assert.match(replacementSource,/if\(worker\.value && e\?\.response\?\.status===409\) emit\('conflict', error\.value\)/)
})
