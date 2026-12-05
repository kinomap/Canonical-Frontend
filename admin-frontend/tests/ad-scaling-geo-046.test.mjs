import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
// 0.4.6: «История расписаний», server-side geo targeting, replica statuses, «Медиа утеряно», CC BY 4.0.
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
const studio=read('../src/views/AdStudio.vue'),geo=read('../src/components/AdGeoTargeting.vue'),history=read('../src/components/AdScheduleHistory.vue');
const nginx=read('../../nginx.public-only.conf.template');
test('Ad Studio mounts geo targeting inside the editor and the schedule history panel',()=>{
  assert.match(studio,/<AdGeoTargeting v-model="definition\.geo" :disabled="busy" \/>/);
  assert.match(studio,/<AdScheduleHistory v-if="!analyticsMode" :creative-id="editorUnlocked&&passport\?cid:''"/);
  assert.match(studio,/@applied="onHistoryApplied"/);
});
test('geo search shows «Город · Область · Страна» labels from the backend and supports «Везде»',()=>{
  assert.match(geo,/\/api\/v1\/admin\/ads\/geo/);assert.match(geo,/'\/search'/);assert.match(geo,/'\/places'/);
  assert.match(geo,/\{\{item\.label\}\}/);assert.match(geo,/Город · Область · Страна/);
  assert.match(geo,/mode:'everywhere'/);assert.match(geo,/>Везде</);assert.match(geo,/Выберите хотя бы одну страну, область или город/);
});
test('DB-IP / GeoNames CC BY 4.0 attribution is always visible next to geo targeting',()=>{
  assert.match(geo,/data-testid="ad-geo-attribution"/);assert.match(geo,/creativecommons\.org\/licenses\/by\/4\.0/);
  assert.match(geo,/IP Geolocation by DB-IP/);assert.match(geo,/rel="noopener noreferrer"/);
});
test('schedule history lists, previews conflicts, applies with revision, renames and deletes',()=>{
  for(const p of ["'/schedule-templates'","'/schedule-templates/'+t.id+'/preview'","'/schedule-templates/'+t.id+'/apply'","'/creatives/'+props.creativeId+'/schedule-templates'"])assert.ok(history.includes(p),p);
  assert.match(history,/revision:props\.revision/);assert.match(history,/axios\.delete\(base\+'\/schedule-templates\/'\+t\.id/);
  assert.match(history,/установленная реклама никогда не перезаписывается/);assert.match(history,/Есть несохранённые изменения/);
});
test('library cards show per-node replica statuses and «Медиа утеряно»',()=>{
  assert.match(studio,/Медиа утеряно — удалите карточку и примените запись из «Истории расписаний»/);
  assert.match(studio,/c\.replicas\?\.nodes\?\.length/);assert.match(studio,/\(torrent\)/);
});
test('VPS2 public nginx always overwrites X-Kinosota-Viewer-IP with the trusted viewer address',()=>{
  const proxied=(nginx.match(/proxy_pass /g)||[]).length,forwarded=(nginx.match(/proxy_set_header X-Forwarded-For \$remote_addr;/g)||[]).length;
  assert.ok(proxied>=3);assert.equal((nginx.match(/proxy_set_header X-Kinosota-Viewer-IP \$remote_addr;/g)||[]).length,forwarded);
  assert.match(nginx,/real_ip_header CF-Connecting-IP;/);assert.match(nginx,/real_ip_recursive off;/);
  assert.doesNotMatch(nginx,/real_ip_header X-Forwarded-For/);assert.doesNotMatch(nginx,/set_real_ip_from 0\.0\.0\.0/);
});
test('a saved history record edits placements, dates, environments, skip/CTA and geo in place (PUT with revision)',()=>{
  assert.ok(history.includes("axios.put(base+'/schedule-templates/'+t.id,editPayload()"));
  assert.match(history,/revision:x\.revision/);assert.match(history,/import AdGeoTargeting from '\.\/AdGeoTargeting\.vue'/);
  assert.match(history,/<AdGeoTargeting v-model="draft\.definition\.geo" :disabled="!!busy" \/>/);
  assert.match(history,/data-testid="'ad-history-edit-'\+t\.id"/);assert.match(history,/Изменить параметры и гео/);
  for(const k of ['draft.definition.slots.preroll','draft.definition.slots.postroll','draft.definition.schedule.date_from','draft.definition.schedule.all_day','draft.definition.platforms[key]','draft.skip','draft.cta_url','draft.cta_text'])assert.ok(history.includes(k),k);
  assert.match(history,/Выберите хотя бы одну страну, область или город либо режим «Везде»/);assert.match(history,/Ссылка CTA должна начинаться с https:\/\//);
  assert.match(history,/midroll_fraction=x\.mid==='half'\?0\.5:null/);assert.match(history,/interval_sec=x\.mid==='interval'\?Number\(x\.midEvery\)\*60:0/);
  // The edit block must not be a nested <form>: Enter in the geo search never submits it.
  assert.doesNotMatch(history,/<form[^>]*history-edit/);assert.match(geo,/data-testid="ad-geo-search" @keydown\.enter\.prevent/);
});
test('geo targeting checks an IP through the Backend resolver and keeps radio groups per instance',()=>{
  assert.ok(geo.includes("axios.post(base+'/resolve',{ip}"));assert.match(geo,/data-testid="ad-geo-probe-check"/);
  assert.match(geo,/увидит ролик при текущих гео-настройках/);assert.match(geo,/местоположение не определено/);
  assert.doesNotMatch(geo,/name="geo-mode"/);assert.match(geo,/:name="group"/);
});
