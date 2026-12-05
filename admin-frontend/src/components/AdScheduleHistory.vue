<script setup lang="ts">
// 0.4.6 «История расписаний»: reusable schedule snapshots that outlive deleted creatives.
// Applying a snapshot is checked by the Backend with the same conflict engine as Save:
// installed advertising is never overwritten (409 with the conflict list).
// A saved record can be edited in place (placements, dates/time, environments, skip/CTA, geo):
// PUT with the record revision; the Backend re-validates it like a campaign definition.
import {ref,computed,watch,onMounted} from 'vue'
import axios from 'axios'
import AdGeoTargeting from './AdGeoTargeting.vue'
const props=defineProps<{creativeId?:string,creativeTitle?:string,revision?:number,dirty?:boolean}>()
const emit=defineEmits<{(e:'applied',v:any):void}>()
const base='/api/v1/admin/ads',headers=()=>({Authorization:'Bearer '+(localStorage.getItem('admin_token')||'cookie-session')})
const items=ref<any[]>([]),q=ref(''),loading=ref(false),busy=ref(''),error=ref(''),notice=ref(''),preview=ref<any>(null),snapshotName=ref(''),renaming=ref(''),renameValue=ref('')
const editing=ref(''),draft=ref<any>(null)
let timer:ReturnType<typeof setTimeout>|null=null
const detail=(e:any,fallback:string)=>{const d=e?.response?.data?.detail;return typeof d==='string'?d:Array.isArray(d)?d.map((x:any)=>x?.msg).filter(Boolean).join('; ')||fallback:d?.message||fallback}
const SUMMARY:[string,string][]= [['placements','Позиции'],['scope','Охват'],['dates','Даты'],['time','Время'],['environments','Среды'],['geo','Гео']]
const DAYS=['Пн','Вт','Ср','Чт','Пт','Сб','Вс']
const SURFACES:[string,string][]= [['telegram_browser','TG · браузер'],['telegram_player','TG · плеер'],['torrent_browser','Torrent · браузер'],['torrent_player','Torrent · плеер'],['tv_telegram','TV · TG'],['tv_torrent','TV · Torrent']]
const fmt=(v:any)=>Array.isArray(v)?v.join(', '):v&&typeof v==='object'?Object.values(v).join(', '):String(v??'—')
const when=(iso:string|null)=>iso?new Date(iso).toLocaleString('ru-RU',{dateStyle:'medium',timeStyle:'short'}):'—'
const canApply=computed(()=>!!props.creativeId)
const clone=(v:any)=>JSON.parse(JSON.stringify(v??{}))
async function load(){loading.value=true;error.value='';try{const r=await axios.get(base+'/schedule-templates',{params:{q:q.value.trim()||undefined},headers:headers()});items.value=r.data.items||[]}catch(e:any){error.value=detail(e,'Не удалось загрузить историю расписаний')}finally{loading.value=false}}
watch(q,()=>{if(timer)clearTimeout(timer);timer=setTimeout(load,250)})
async function snapshot(){if(!props.creativeId)return;const name=snapshotName.value.trim()||((props.creativeTitle||'Расписание')+' · '+new Date().toLocaleDateString('ru-RU'));busy.value='snapshot';error.value='';notice.value='';try{await axios.post(base+'/creatives/'+props.creativeId+'/schedule-templates',{name},{headers:headers()});snapshotName.value='';notice.value='Расписание сохранено в историю';await load()}catch(e:any){error.value=detail(e,'Не удалось сохранить расписание')}finally{busy.value=''}}
async function check(t:any){if(!props.creativeId)return;busy.value='preview:'+t.id;error.value='';notice.value='';preview.value=null;try{const r=await axios.post(base+'/schedule-templates/'+t.id+'/preview',{creative_id:props.creativeId,revision:props.revision},{headers:headers()});preview.value={template:t,...r.data}}catch(e:any){error.value=detail(e,'Проверка не выполнена')}finally{busy.value=''}}
async function apply(t:any){if(!props.creativeId)return;if(props.dirty&&!window.confirm('Есть несохранённые изменения. Применить расписание из истории и отбросить их?'))return;busy.value='apply:'+t.id;error.value='';notice.value='';try{const r=await axios.post(base+'/schedule-templates/'+t.id+'/apply',{creative_id:props.creativeId,revision:props.revision},{headers:headers()});preview.value=null;notice.value='Расписание «'+t.name+'» применено'+(r.data.warnings?.length?' · '+r.data.warnings.join('; '):'');emit('applied',r.data);await load()}catch(e:any){const d=e?.response?.data?.detail;preview.value=d&&typeof d==='object'?{template:t,ok:false,...d}:null;error.value=detail(e,'Расписание не применено')}finally{busy.value=''}}
function startRename(t:any){renaming.value=t.id;renameValue.value=t.name}
async function rename(t:any){const name=renameValue.value.trim();if(!name||name===t.name){renaming.value='';return}busy.value='rename:'+t.id;error.value='';try{await axios.put(base+'/schedule-templates/'+t.id,{name,notes:t.notes,definition:t.definition,settings:t.settings,revision:t.revision},{headers:headers()});renaming.value='';await load()}catch(e:any){error.value=detail(e,'Не удалось переименовать')}finally{busy.value=''}}
async function remove(t:any){if(!window.confirm('Удалить «'+t.name+'» из истории расписаний? Ролики и установленная реклама не изменятся.'))return;busy.value='delete:'+t.id;error.value='';try{await axios.delete(base+'/schedule-templates/'+t.id,{headers:headers()});if(preview.value?.template?.id===t.id)preview.value=null;await load()}catch(e:any){error.value=detail(e,'Не удалось удалить запись')}finally{busy.value=''}}
function startEdit(t:any){
  const d=clone(t.definition),p=d.platforms||{},s=t.settings||{}
  d.schedule={date_from:null,date_to:null,weekdays:[0,1,2,3,4,5,6],all_day:true,time_from:'00:00',time_to:'23:59',...(d.schedule||{})}
  d.slots={preroll:true,postroll:false,interval_sec:0,midroll_fraction:null,midroll_at_sec:null,midpoints:{},...(d.slots||{})}
  d.platforms={telegram_browser:p.telegram_browser??true,telegram_player:p.telegram_player??true,torrent_browser:p.torrent_browser??true,torrent_player:p.torrent_player??true,tv_telegram:p.tv_telegram??(p.telegram_browser??true),tv_torrent:p.tv_torrent??(p.torrent_browser??true)}
  d.geo=d.geo&&typeof d.geo==='object'&&d.geo.mode==='selected'?{mode:'selected',places:[...(d.geo.places||[])]}:{mode:'everywhere',places:[]}
  const mid=d.slots.midroll_fraction?'half':d.slots.midroll_at_sec?'at':d.slots.interval_sec?'interval':'none'
  draft.value={name:t.name,notes:t.notes||'',definition:d,mid,midAt:d.slots.midroll_at_sec||600,midEvery:Math.max(1,Math.round((d.slots.interval_sec||600)/60)),skip:s.skip_after??'',cta_url:s.cta_url||'',cta_text:s.cta_text||'',revision:t.revision}
  editing.value=t.id;renaming.value='';preview.value=null;error.value='';notice.value=''
}
function cancelEdit(){editing.value='';draft.value=null}
function toggleDay(i:number){const w=draft.value.definition.schedule.weekdays;const k=w.indexOf(i);if(k>=0){if(w.length>1)w.splice(k,1)}else{w.push(i);w.sort((a:number,b:number)=>a-b)}}
const editProblem=computed(()=>{
  const x=draft.value;if(!x)return ''
  const d=x.definition,s=d.schedule,skip=x.skip===''||x.skip===null?null:Number(x.skip)
  if(!String(x.name||'').trim())return 'Укажите название записи'
  if(s.date_from&&s.date_to&&s.date_to<s.date_from)return 'Конец периода раньше начала'
  if(!s.all_day&&s.time_from>s.time_to)return 'Начало интервала должно быть раньше конца; для круглосуточного показа включите 24/7'
  if(!Object.values(d.platforms).some(Boolean))return 'Выберите хотя бы одну среду показа'
  if(x.mid==='at'&&!(Number.isInteger(Number(x.midAt))&&Number(x.midAt)>=60&&Number(x.midAt)<=7200))return 'Mid-roll на секунде: целое число от 60 до 7200'
  if(x.mid==='interval'&&!(Number.isInteger(Number(x.midEvery))&&Number(x.midEvery)>=1&&Number(x.midEvery)<=120))return 'Mid-roll каждые N минут: целое число от 1 до 120'
  if(skip!==null&&!(Number.isInteger(skip)&&skip>=0&&skip<=600))return 'Пропуск: целое число секунд 0..600 или пусто'
  if(String(x.cta_url||'').trim()&&!String(x.cta_url).trim().startsWith('https://'))return 'Ссылка CTA должна начинаться с https://'
  if(d.geo.mode==='selected'&&!d.geo.places.length)return 'Выберите хотя бы одну страну, область или город либо режим «Везде»'
  return ''
})
function editPayload(){
  const x=draft.value,d=clone(x.definition)
  d.slots.midroll_fraction=x.mid==='half'?0.5:null
  d.slots.midroll_at_sec=x.mid==='at'?Number(x.midAt):null
  d.slots.interval_sec=x.mid==='interval'?Number(x.midEvery)*60:0
  d.schedule.date_from=d.schedule.date_from||null;d.schedule.date_to=d.schedule.date_to||null
  const skip=x.skip===''||x.skip===null?null:Number(x.skip)
  return {name:String(x.name).trim(),notes:x.notes,definition:d,settings:{skip_after:skip,cta_url:String(x.cta_url||'').trim(),cta_text:String(x.cta_text||'').trim()},revision:x.revision}
}
async function saveEdit(t:any){if(!draft.value)return;if(editProblem.value){error.value=editProblem.value;return}busy.value='edit:'+t.id;error.value='';notice.value='';try{const r=await axios.put(base+'/schedule-templates/'+t.id,editPayload(),{headers:headers()});editing.value='';draft.value=null;notice.value='Запись «'+(r.data?.name||t.name)+'» обновлена';await load()}catch(e:any){error.value=detail(e,'Не удалось сохранить изменения записи')}finally{busy.value=''}}
onMounted(load)
defineExpose({load})
</script>
<template>
  <section class="panel schedule-history" aria-label="История расписаний" data-testid="ad-schedule-history">
    <p class="eyebrow">История расписаний</p><h2>Сохранённые расписания и охваты</h2>
    <p class="muted">Записи остаются после удаления ролика: удалите карточку с утерянным медиа, загрузите ролик заново и примените запись. Применение проверяется на конфликты — установленная реклама никогда не перезаписывается.</p>
    <div v-if="creativeId" class="row history-snapshot"><input v-model="snapshotName" maxlength="200" :placeholder="(creativeTitle||'Ролик')+' · '+new Date().toLocaleDateString('ru-RU')" aria-label="Название записи" data-testid="ad-history-name" /><button type="button" :disabled="!!busy" data-testid="ad-history-snapshot" @click="snapshot">Сохранить текущее расписание в историю</button></div>
    <label class="history-search">Поиск по названию<input v-model="q" type="search" maxlength="120" data-testid="ad-history-search" /></label>
    <p v-if="error" class="error" role="alert">{{error}}</p>
    <p v-if="notice" class="notice" role="status">{{notice}}</p>
    <p v-if="loading" class="muted" role="status">Загрузка…</p>
    <p v-else-if="!items.length" class="empty">История пуста. Сохраните расписание ролика, чтобы переиспользовать его позже.</p>
    <ul v-else class="history-list">
      <li v-for="t in items" :key="t.id" class="history-item" :data-testid="'ad-history-'+t.id">
        <header>
          <template v-if="renaming===t.id"><input v-model="renameValue" maxlength="200" aria-label="Новое название" @keydown.enter.prevent="rename(t)" @keydown.esc="renaming=''" /><button type="button" :disabled="!!busy" @click="rename(t)">Сохранить</button><button type="button" @click="renaming=''">Отмена</button></template>
          <template v-else><strong>{{t.name}}</strong><small class="muted">{{t.source_creative_title?'из «'+t.source_creative_title+'» · ':''}}{{when(t.updated_at||t.created_at)}}<template v-if="t.last_applied_at"> · применено {{when(t.last_applied_at)}}</template></small></template>
        </header>
        <dl class="history-summary"><template v-for="[key,label] in SUMMARY" :key="key"><template v-if="t.summary?.[key]!==undefined"><dt>{{label}}</dt><dd>{{fmt(t.summary[key])}}</dd></template></template></dl>
        <div v-if="editing===t.id&&draft" class="history-edit" :data-testid="'ad-history-edit-form-'+t.id">
          <label>Название<input v-model="draft.name" maxlength="200" aria-label="Название записи" /></label>
          <label>Заметки<textarea v-model="draft.notes" maxlength="2000" rows="2"></textarea></label>
          <fieldset><legend>Позиции</legend>
            <label class="check"><input v-model="draft.definition.slots.preroll" type="checkbox" />Pre-roll</label>
            <label class="check"><input v-model="draft.definition.slots.postroll" type="checkbox" />Post-roll</label>
            <label>Mid-roll<select v-model="draft.mid" :data-testid="'ad-history-edit-mid-'+t.id"><option value="none">Нет</option><option value="half">На 50% видео</option><option value="at">На заданной секунде</option><option value="interval">Каждые N минут</option></select></label>
            <label v-if="draft.mid==='at'">Секунда<input v-model.number="draft.midAt" type="number" min="60" max="7200" step="1" /></label>
            <label v-if="draft.mid==='interval'">Каждые, мин<input v-model.number="draft.midEvery" type="number" min="1" max="120" step="1" /></label>
            <p v-if="Object.keys(draft.definition.slots.midpoints||{}).length" class="muted">Маркеры отдельных видео сохраняются без изменений.</p>
          </fieldset>
          <fieldset><legend>Даты и время</legend>
            <div class="row"><label>С<input v-model="draft.definition.schedule.date_from" type="date" /></label><label>По<input v-model="draft.definition.schedule.date_to" type="date" /></label></div>
            <div class="row" role="group" aria-label="Дни недели"><label v-for="(day,i) in DAYS" :key="day" class="check"><input type="checkbox" :checked="draft.definition.schedule.weekdays.includes(i)" @change="toggleDay(i)" />{{day}}</label></div>
            <label class="check"><input v-model="draft.definition.schedule.all_day" type="checkbox" />Круглосуточно (24/7)</label>
            <div v-if="!draft.definition.schedule.all_day" class="row"><label>С<input v-model="draft.definition.schedule.time_from" type="time" /></label><label>До<input v-model="draft.definition.schedule.time_to" type="time" /></label></div>
          </fieldset>
          <fieldset><legend>Среды показа</legend><label v-for="[key,label] in SURFACES" :key="key" class="check"><input v-model="draft.definition.platforms[key]" type="checkbox" />{{label}}</label></fieldset>
          <fieldset><legend>Пропуск и CTA</legend>
            <label>Пропуск через, сек (пусто — без пропуска)<input v-model="draft.skip" type="number" min="0" max="600" step="1" /></label>
            <label>Ссылка CTA<input v-model="draft.cta_url" type="url" maxlength="2048" placeholder="https://" /></label>
            <label>Текст кнопки CTA<input v-model="draft.cta_text" maxlength="80" /></label>
          </fieldset>
          <AdGeoTargeting v-model="draft.definition.geo" :disabled="!!busy" />
          <p class="muted">Охват ({{fmt(t.summary?.scope)}}) сохраняется без изменений: фильмы, жанры и каналы выбираются в редакторе ролика после применения записи.</p>
          <p v-if="editProblem" class="error" role="alert">{{editProblem}}</p>
          <div class="row"><button type="button" :disabled="!!busy||!!editProblem" :data-testid="'ad-history-save-'+t.id" @click="saveEdit(t)">Сохранить изменения записи</button><button type="button" :disabled="!!busy" @click="cancelEdit">Отмена</button></div>
        </div>
        <div v-else class="row">
          <button type="button" :disabled="!canApply||!!busy" :title="canApply?'':'Откройте ролик, к которому нужно применить запись'" :data-testid="'ad-history-check-'+t.id" @click="check(t)">Проверить конфликты</button>
          <button type="button" :disabled="!canApply||!!busy" :data-testid="'ad-history-apply-'+t.id" @click="apply(t)">Применить к открытому ролику</button>
          <button type="button" :disabled="!!busy" :data-testid="'ad-history-edit-'+t.id" @click="startEdit(t)">Изменить параметры и гео</button>
          <button type="button" :disabled="!!busy" @click="startRename(t)">Переименовать</button>
          <button type="button" class="danger" :disabled="!!busy" :data-testid="'ad-history-delete-'+t.id" @click="remove(t)">Удалить из истории</button>
        </div>
        <div v-if="preview?.template?.id===t.id" class="history-preview" role="status">
          <p v-if="preview.ok">✓ Конфликтов нет<template v-if="preview.affected_count"> · затронуто видео: {{preview.affected_count}}</template></p>
          <template v-else><p class="error">⚠️ Конфликтов: {{preview.conflict_count}} — запись не будет применена</p><ul><li v-for="(c,i) in (preview.conflicts||[]).slice(0,20)" :key="i">{{c.message||c.title}}</li></ul></template>
          <p v-for="w in preview.warnings||[]" :key="w" class="muted">{{w}}</p>
        </div>
      </li>
    </ul>
  </section>
</template>
<style scoped>
.history-list{list-style:none;padding:0;margin:.6rem 0;display:grid;gap:.8rem}
.history-item{border:1px solid rgba(127,127,127,.35);border-radius:.6rem;padding:.7rem}
.history-item header{display:flex;flex-wrap:wrap;gap:.5rem;align-items:baseline}
.history-summary{display:grid;grid-template-columns:max-content 1fr;gap:.2rem .8rem;margin:.5rem 0}
.history-summary dt{opacity:.7}
.history-summary dd{margin:0}
.history-search{display:flex;flex-direction:column;gap:.3rem;margin:.5rem 0}
.history-snapshot input{flex:1;min-width:12rem}
.history-preview{margin-top:.5rem}
.history-edit{display:grid;gap:.6rem;margin-top:.5rem}
.history-edit fieldset{border:1px solid rgba(127,127,127,.3);border-radius:.5rem;display:flex;flex-wrap:wrap;gap:.4rem .9rem;align-items:center}
.history-edit label:not(.check){display:flex;flex-direction:column;gap:.2rem}
</style>
