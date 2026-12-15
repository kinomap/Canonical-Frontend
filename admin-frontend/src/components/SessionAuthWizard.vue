<script setup lang="ts">
import {ref,computed} from 'vue'
import axios from 'axios'
import MasterReplacement from './MasterReplacement.vue'
import {replacementAllowed,replacementBlockedReason,type SessionLeaseFields} from '../lib/mediaSessionView'
const props=defineProps<{mode:'create'|'authorize';sessionId?:string;sessionName?:string;session?:(SessionLeaseFields&{telegram_phone?:string|null})|null}>()
const emit=defineEmits<{success:[];cancel:[]}>()
const sid=ref(props.sessionId||'')
const busy=ref(false),error=ref('')
const name=ref(''),account=ref(''),apiId=ref(''),apiHash=ref('')
// 0.5.6: two ways to authorize an existing Worker.
//  * 'replacement' — MasterReplacement purpose=worker (code or QR on a NEW
//    file, verified before commit). Only for a Worker out of the pool (no
//    lease owner, FREE, no streams, not ACTIVE); otherwise the backend says 409.
//  * 'code' — direct re-authorization of the session itself
//    (/sessions/{id}/auth/request-code + submit-code, code + 2FA). Works for
//    every reauth_available session; a leased session keeps its owner and the
//    lease is re-keyed (new lease_epoch fences the old client).
const replacementConflict=ref('')
const canReplace=computed(()=>!replacementConflict.value&&(props.mode==='create'||replacementAllowed(props.session)))
const replacementHint=computed(()=>replacementConflict.value||(props.mode==='create'?'':replacementBlockedReason(props.session)))
const view=ref<'replacement'|'code'>(props.mode==='create'||replacementAllowed(props.session)?'replacement':'code')
function onConflict(message:string){replacementConflict.value=message||'Сессия ещё в пуле медиа-ноды.';view.value='code'}
function openReplacement(){if(canReplace.value&&!busy.value){error.value='';view.value='replacement'}}
// getRandomValues is supported on the private HTTP WireGuard origin too.
// randomUUID is secure-context-only and prevented the POST from being sent.
function workerIdentifier(){
 const bytes=new Uint8Array(16)
 crypto.getRandomValues(bytes)
 bytes[6]=(bytes[6]!&0x0f)|0x40;bytes[8]=(bytes[8]!&0x3f)|0x80
 const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
 return 'worker-'+[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}
const authCfg=()=>({headers:{Authorization:`Bearer ${localStorage.getItem('admin_token')}`}})
function detail(e:any,fallback:string){const d=e?.response?.data?.detail;return typeof d==='string'?d:typeof d?.message==='string'?(d.error_type?d.error_type+': ':'')+d.message+(d.wait_seconds?` Ожидание: ${d.wait_seconds} с.`:''):fallback}
async function create(){
 if(busy.value)return
 if(!account.value.trim()||!Number.isInteger(Number(apiId.value))||Number(apiId.value)<=0||!/^[a-fA-F0-9]{32}$/.test(apiHash.value.trim())){error.value='Заполните название аккаунта, API ID и API Hash Worker.';return}
 busy.value=true;error.value=''
 try{const r=await axios.post('/api/v1/admin/media/sessions',{name:name.value||null,account_identifier:account.value.trim(),session_identifier:workerIdentifier(),api_id:Number(apiId.value),api_hash:apiHash.value.trim(),max_streams:25},authCfg());sid.value=r.data.id;apiHash.value=''}
 catch(e:any){error.value=detail(e,'Не удалось создать Worker. Данные сохранены.')}finally{busy.value=false}
}
// ── Direct re-authorization (code + optional 2FA) ──
// The challenge lives only in component memory for the current flow: never
// persisted, rendered or logged.
type Step='phone'|'code'|'password'
const step=ref<Step>('phone')
const phone=ref(props.session?.telegram_phone||'')
const code=ref(''),password=ref(''),delivery=ref('')
let challenge:{phone:string;phone_code_hash:string}|null=null
const DELIVERY:Record<string,string>={
 SentCodeTypeApp:'Telegram отправил код в служебный чат Telegram на подключённых устройствах этого аккаунта.',
 SentCodeTypeSms:'Telegram выбрал SMS на указанный номер.',
 SentCodeTypeCall:'Telegram выбрал телефонный звонок.',
 SentCodeTypeEmailCode:'Telegram выбрал электронную почту аккаунта.',
 SentCodeTypeFragmentSms:'Telegram выбрал доставку через Fragment.',
}
const deliveryText=(t:unknown)=>(typeof t==='string'&&DELIVERY[t]?DELIVERY[t]:'Telegram не сообщил поддерживаемый способ доставки.')+' Получение кода НЕ подтверждено; не запрашивайте коды подряд.'
async function requestCode(){
 if(busy.value)return
 const p=phone.value.trim().replace(/[\s()-]/g,'')
 if(!/^\+?[0-9]{7,15}$/.test(p)){error.value='Введите телефон аккаунта Worker с кодом страны, например +380…';return}
 busy.value=true;error.value=''
 try{
  const r=await axios.post(`/api/v1/admin/media/sessions/${sid.value}/auth/request-code`,{phone:p},authCfg())
  challenge={phone:r.data?.phone||p,phone_code_hash:r.data?.phone_code_hash}
  code.value='';password.value='';delivery.value=deliveryText(r.data?.delivery_type);step.value='code'
 }catch(e:any){error.value=detail(e,'Telegram не принял запрос кода. Проверьте телефон и повторите.')}
 finally{busy.value=false}
}
async function submitCode(){
 if(busy.value)return
 if(!challenge){step.value='phone';error.value='Запрос входа утрачен. Запросите новый код.';return}
 if(step.value==='code'&&!code.value.trim()){error.value='Введите код из Telegram.';return}
 if(step.value==='password'&&!password.value){error.value='Введите пароль двухэтапной аутентификации.';return}
 busy.value=true;error.value=''
 try{
  const payload:Record<string,string>={phone:challenge.phone,phone_code_hash:challenge.phone_code_hash,code:code.value.trim()}
  if(step.value==='password')payload.password=password.value
  const r=await axios.post(`/api/v1/admin/media/sessions/${sid.value}/auth/submit-code`,payload,authCfg())
  if(r.data?.requires_password){password.value='';step.value='password';return}
  if(r.data?.success!==true){error.value=typeof r.data?.message==='string'&&r.data.message?r.data.message:'Telegram не подтвердил вход.';return}
  challenge=null;code.value='';password.value='';emit('success')
 }catch(e:any){
  if(e?.response?.status===410){challenge=null;step.value='phone'}
  error.value=detail(e,'Вход не подтверждён. Проверьте код и повторите.')
 }finally{busy.value=false}
}
function restart(){if(busy.value)return;challenge=null;code.value='';password.value='';error.value='';step.value='phone'}
function close(){if(busy.value)return;challenge=null;code.value='';password.value='';emit('cancel')}
</script>
<template>
<MasterReplacement v-if="sid && view==='replacement'" purpose="worker" :worker-id="sid" :initial-account="account||props.sessionName||'Worker'" @close="emit('cancel')" @replaced="emit('success')" @conflict="onConflict" />
<Teleport v-else-if="sid" to="body"><div class="aw-overlay"><section class="aw-modal" role="dialog" aria-modal="true" aria-label="Переавторизовать Worker">
<h3>Переавторизовать Worker{{props.sessionName?' — '+props.sessionName:''}}</h3>
<div class="aw-tabs" role="tablist" aria-label="Способ входа">
<button type="button" role="tab" aria-selected="true" data-test="auth-tab-code">Вход по коду · переавторизация</button>
<button type="button" role="tab" aria-selected="false" data-test="auth-tab-replacement" :disabled="!canReplace||busy" @click="openReplacement">Код или QR · замена</button>
</div>
<p v-if="replacementHint" class="aw-hint" data-test="replacement-hint">{{replacementHint}}</p>
<p>Вход выполняется в этой же записи Worker. Если сессия закреплена за нодой, после входа аренда получит новую эпоху: старый клиент будет отключён, нода откроет новый. Файл .session не нужен.</p>
<div v-if="error" class="aw-error" role="alert">{{error}}</div>
<form v-if="step==='phone'" class="aw-form" @submit.prevent="requestCode">
<label>Телефон аккаунта Worker, +код страны<input v-model="phone" type="tel" autocomplete="tel" placeholder="+код страны и номер" /></label>
<button type="submit" :disabled="busy">{{busy?'Запрашиваем код…':'Запросить код Telegram'}}</button>
</form>
<form v-else class="aw-form" @submit.prevent="submitCode">
<strong>Вход ещё не завершён.</strong>
<p v-if="step==='code'">{{delivery}}</p>
<label v-if="step==='code'">Код текущего запроса Telegram<input v-model="code" type="password" inputmode="numeric" autocomplete="one-time-code" /></label>
<label v-else>Пароль двухэтапной аутентификации Telegram<input v-model="password" type="password" autocomplete="current-password" /></label>
<button type="submit" :disabled="busy">{{busy?'Проверяем в Telegram…':'Подтвердить вход'}}</button>
<button type="button" class="aw-secondary" :disabled="busy" @click="restart">Запросить новый код</button>
</form>
<div class="aw-actions"><button type="button" class="aw-secondary" :disabled="busy" @click="close">Закрыть</button></div>
</section></div></Teleport>
<Teleport v-else to="body"><div class="aw-overlay"><section class="aw-modal" role="dialog" aria-modal="true" aria-label="Создать Worker">
<h3>Worker — видео и медиатрафик</h3><p>Это отдельный Telegram-аккаунт, НЕ Master. После данных приложения можно выбрать код или QR, затем 2FA при необходимости. Файл .session не нужен.</p>
<form @submit.prevent="create" style="display:grid;gap:14px"><label>Название сессии<input v-model="name" /></label><label>Название аккаунта Worker<input v-model="account" required /></label><label>API ID приложения Worker<input v-model="apiId" type="number" required /></label><label>API Hash того же приложения<input v-model="apiHash" type="password" autocomplete="off" required /></label><p v-if="error" role="alert">{{error}}</p><button :disabled="busy" type="submit">Продолжить к входу по коду или QR</button><button type="button" :disabled="busy" @click="emit('cancel')">Отменить</button></form>
</section></div></Teleport>
</template>
<style scoped>
.aw-overlay{position:fixed;inset:0;background:#080c16b8;display:flex;align-items:center;justify-content:center;z-index:1100;padding:12px;box-sizing:border-box}
.aw-modal{box-sizing:border-box;background:var(--ui-raised);color:var(--ui-text);border:1px solid var(--ui-control);border-radius:var(--ui-radius-panel);padding:24px;max-width:520px;width:100%;max-height:90dvh;overflow:auto;overflow-wrap:anywhere}
label{display:flex;flex-direction:column;gap:7px}input{box-sizing:border-box;min-width:0;width:100%;min-height:44px;background:var(--ui-surface);border:1px solid var(--ui-control);border-radius:var(--ui-radius);color:white;padding:10px;font-size:16px}button{min-height:44px;border:1px solid var(--ui-control);border-radius:var(--ui-radius);background:var(--ui-primary);color:var(--ui-on-primary);padding:10px;font-size:14px;cursor:pointer}button:disabled{opacity:.55}p[role=alert]{background:var(--ui-danger-bg);color:var(--ui-danger);padding:12px;border-radius:var(--ui-radius)}
h3{margin:0 0 12px;font-size:20px}.aw-form{display:grid;gap:14px;margin-top:12px}.aw-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}.aw-tabs [aria-selected=true]{outline:2px solid var(--ui-control)}.aw-tabs [aria-selected=false]{background:var(--ui-surface);color:var(--ui-text)}
.aw-hint{background:var(--ui-surface);border:1px solid var(--ui-control);border-radius:var(--ui-radius);padding:10px 12px;font-size:13px}.aw-error{background:var(--ui-danger-bg);color:var(--ui-danger);padding:12px;border-radius:var(--ui-radius);margin-top:10px}
.aw-secondary{background:var(--ui-surface);color:var(--ui-text)}.aw-actions{display:flex;justify-content:flex-end;margin-top:14px}
</style>
