// 0.5.8 (Block 7) offline layout proof of a TG film / series page BELOW the player (tg-movie-ref.jpg) on the real
// production bundle: 320x568, 390x844, 430x932 and 1440x900. No real accounts, VPS or media. Run after `npm run build`.
// Checks: no horizontal page scroll, every element of the card / comments inside the screen, the 5 reactions fit on one
// row from 390 px, the comment field never runs past the right edge, the guest comment row opens the AuthModal and ×
// closes it on the same page, /login and /register have «← На главную» and the switch link.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
const root=path.resolve('dist'),out=path.resolve(process.env.LAYOUT_EVIDENCE||os.tmpdir()+'/kinosota-tg-page-proof')
fs.mkdirSync(out,{recursive:true});assert(fs.existsSync(root+'/index.html'),'Build the public frontend first')
const ID='11111111-2222-3333-4444-555555555555'
const genres=[{id:1,name:'Боевик',slug:'boevik'},{id:2,name:'Приключения',slug:'priklyucheniya'},{id:3,name:'Фантастика',slug:'fantastika'}]
const overview='Принц Пол Атрейдес объединяется с фрименами, чтобы отомстить заговорщикам, уничтожившим его семью. Стоя перед выбором между любовью всей своей жизни и судьбой известной вселенной, Пол стремится предотвратить ужасное будущее. '.repeat(2)
const movie={id:ID,title:'Дюна: Часть вторая',original_title:'Dune: Part Two',year:2024,poster:null,backdrop:null,rating:8.6,runtime:166,quality:'FHD',status:'available',genres,overview,file_size:4509715660,sources:[],parts:[]}
const series={id:ID,title:'Игра престолов',original_title:'Game of Thrones',year:2011,poster_url:null,backdrop_url:null,rating:9.2,genres,overview,seasons:[{id:'s1',season_number:1,episodes:[{id:'e1',episode_number:1,title:'1',status:'available',playable:true}]}]}
const reactions=[['❤️',2400],['👍',1100],['🔥',86],['😂',12],['💩',0]].map(([reaction_type,count])=>({reaction_type,count,user_reacted:false}))
let comments=[]
const server=http.createServer((req,res)=>{
 const u=new URL(req.url,'http://localhost')
 if(u.pathname.startsWith('/api/')){
  let status=200,data
  const p=u.pathname.replace('/api/v1','')
  if(p==='/auth/me'){status=401;data={detail:'Not authenticated'}}
  else if(p==='/auth/signup-config')data={turnstile_site_key:null,email_verification:false}
  else if(p==='/auth/social/providers')data={telegram:false}
  else if(/\/(movies|series)\/[^/]+\/reactions$/.test(p))data=reactions
  else if(/\/(movies|series)\/[^/]+\/comments$/.test(p))data=comments
  else if(p===`/movies/${ID}`)data=movie
  else if(p===`/series/${ID}`)data=series
  else if(p.endsWith('/audio'))data=[]
  else if(p.startsWith('/cinema-intro')||p.startsWith('/ads'))data={}
  else {status=404;data={detail:'Fixture not found'}}
  res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));return
 }
 const requested=path.resolve(root,'.'+decodeURIComponent(u.pathname));if(!requested.startsWith(root+path.sep)&&requested!==root){res.writeHead(403).end();return}
 const file=fs.existsSync(requested)&&fs.statSync(requested).isFile()?requested:root+'/index.html'
 const type={'.js':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.woff2':'font/woff2','.png':'image/png','.webp':'image/webp'}[path.extname(file)]||'application/octet-stream'
 res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});res.end(fs.readFileSync(file))
})
await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port
const profile=fs.mkdtempSync(os.tmpdir()+'/kinosota-tg-chrome-'),chrome=spawn(process.env.CHROME_BIN||'google-chrome',['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'})
const pause=ms=>new Promise(r=>setTimeout(r,ms));let ws;const pending=new Map();let seq=0;const proof=[],errors=[]
function call(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));setTimeout(()=>{if(pending.has(id)){pending.delete(id);reject(Error('CDP timeout '+method))}},15000)})}
async function ev(expression){const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value}
async function wait(expression,what){for(let i=0;i<200;i++){if(await ev(expression))return;await pause(30)}throw Error('Missing DOM: '+(what||expression))}
const measure=`(()=>{const vw=document.documentElement.clientWidth;const bad=[];for(const e of document.querySelectorAll('.tg-details *')){if(e.closest('.reactions-bar')&&!e.classList.contains('reactions-bar'))continue;const r=e.getBoundingClientRect();if(r.width&&(r.right>vw+0.5||r.left<-0.5))bad.push({cls:String(e.className&&e.className.baseVal!==undefined?e.className.baseVal:e.className).slice(0,60),tag:e.tagName,left:Math.round(r.left),right:Math.round(r.right)})}
 const bar=document.querySelector('.reactions-bar'),input=document.querySelector('.comment-input, .comment-guest-input')
 const box=s=>{const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),right:Math.round(r.right)}}
 return {vw,scroll:document.documentElement.scrollWidth,bad:bad.slice(0,8),barFits:bar?bar.scrollWidth<=bar.clientWidth+1:null,barButtons:document.querySelectorAll('.reaction-btn').length,input:box('.comment-input, .comment-guest-input'),title:box('.tg-title'),card:box('.tg-card'),comments:box('.comments-section'),quality:document.querySelector('[data-testid=tg-quality]')?.textContent,genres:[...document.querySelectorAll('.tg-genre')].map(g=>g.textContent),metaRows:new Set([...document.querySelectorAll('.tg-meta > *')].map(e=>Math.round(e.getBoundingClientRect().top+e.getBoundingClientRect().height/2))).size,genreRows:new Set([...document.querySelectorAll('.tg-genre')].map(e=>Math.round(e.getBoundingClientRect().top))).size,counts:[...document.querySelectorAll('.reaction-count')].map(c=>c.textContent)}})()`
try{
 for(let i=0;!fs.existsSync(profile+'/DevToolsActivePort');i++){assert(i<200,'Chrome did not start');await pause(50)}
 const port=fs.readFileSync(profile+'/DevToolsActivePort','utf8').split('\n')[0],tabs=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json()
 ws=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j})
 ws.onmessage=e=>{const x=JSON.parse(e.data);if(x.id){const p=pending.get(x.id);if(p){pending.delete(x.id);x.error?p.reject(Error(x.error.message)):p.resolve(x.result)}}else if(x.method==='Runtime.exceptionThrown')errors.push(x.params.exceptionDetails.text)}
 await call('Page.enable');await call('Runtime.enable')
 const viewports=process.env.PROBE?[[390,844,true]]:[[320,568,true],[390,844,true],[430,932,true],[1440,900,false]]
 for(const [width,height,mobile] of viewports){
  await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:mobile?2:1,mobile})
  await call('Emulation.setUserAgentOverride',{userAgent:mobile?'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36'})
  for(const [kind,route] of [['movie',`/movies/${ID}`],['series',`/series/${ID}`]]){
   for(const state of ['empty','long']){
    comments=state==='empty'?[]:[{id:'c1',movie_id:ID,user:{id:'u1',username:'viewer'},text:'Оченьдлинноесловобезпробелов'.repeat(6)+' и обычный текст комментария',created_at:'2026-12-20T10:00:00Z',updated_at:'2026-12-20T10:00:00Z'}]
    await call('Page.navigate',{url:origin+route});await wait(`!!document.querySelector('.tg-details')&&document.querySelectorAll('.reaction-btn:not(.skeleton-btn)').length===5&&!!document.querySelector('.comments-section')&&!document.querySelector('.comments-list .skeleton-layout')`,'tg page '+route)
    await pause(400)
    const m=await ev(measure)
    if(process.env.PROBE){console.log(await ev(`(()=>{const cs=e=>{const c=getComputedStyle(document.querySelector(e));return {fs:c.fontSize,lh:c.lineHeight,pad:c.padding,disp:c.display}};const t=document.querySelector('.tg-title');return {title:cs('.tg-title'),details:cs('.tg-details'),main:cs('.main-content'),cls:t.className,text:t.textContent,rect:t.getBoundingClientRect().height}})()`)?JSON.stringify(await ev(`(()=>{const cs=e=>{const c=getComputedStyle(document.querySelector(e));return {fs:c.fontSize,lh:c.lineHeight,pad:c.padding}};const t=document.querySelector('.tg-title');return {title:cs('.tg-title'),details:cs('.tg-details'),main:cs('.main-content'),cls:t.className,text:t.textContent,h:t.getBoundingClientRect().height}})()`)):'');process.exit(0)}
    assert(m.scroll<=m.vw+1,JSON.stringify({kind:'horizontal page scroll',width,route,state,m}))
    assert.equal(m.bad.length,0,JSON.stringify({kind:'element outside the screen',width,route,state,bad:m.bad}))
    assert(m.input&&m.input.right<=m.vw,JSON.stringify({kind:'comment field past the right edge',width,route,m:m.input}))
    if(width>=390)assert(m.barFits,JSON.stringify({kind:'reactions do not fit one row',width,route}))
    assert.deepEqual(m.counts,['2.4K','1.1K','86','12','0'])
    if(kind==='movie'){assert.equal(m.quality,'FHD');assert.deepEqual(m.genres,genres.map(g=>g.name))}
    if(kind==='movie'&&width>=390){assert.equal(m.metaRows,1,JSON.stringify({kind:'metadata wraps to a second row',width,route}));assert.equal(m.genreRows,1,JSON.stringify({kind:'genres wrap to a second row',width,route}))}
    proof.push({width,height,route,state,...m})
    if(state==='empty'){
     await ev(`(()=>{const d=document.querySelector('.tg-details');window.scrollTo(0,d.getBoundingClientRect().top+window.scrollY-8)})()`);await pause(200)
     const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});fs.writeFileSync(`${out}/${kind}-${width}x${height}.png`,Buffer.from(shot.data,'base64'))
    }
   }
  }
  // Guest: the comment row opens the sign-in window; × keeps the page.
  await call('Page.navigate',{url:origin+`/movies/${ID}`});await wait(`!!document.querySelector('[data-testid=comment-guest]')`,'guest comment row')
  await ev(`document.querySelector('[data-testid=comment-guest]').click()`);await wait(`!!document.querySelector('[data-testid=auth-modal]')`,'auth modal')
  const modal=await ev(`(()=>{const c=document.querySelector('.auth-modal-card').getBoundingClientRect();return {left:c.left,right:c.right,vw:document.documentElement.clientWidth,tabs:[...document.querySelectorAll('.auth-modal-tabs button')].map(b=>b.textContent.trim())}})()`)
  assert(modal.left>=0&&modal.right<=modal.vw,JSON.stringify({kind:'auth modal outside the screen',width,modal}));assert.deepEqual(modal.tabs,['Вход','Регистрация'])
  const shot=await call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(`${out}/auth-modal-${width}x${height}.png`,Buffer.from(shot.data,'base64'))
  await ev(`document.querySelector('[data-testid=auth-tab-register]').click()`);await wait(`!!document.querySelector('[data-testid=signup-form]')`,'signup tab')
  const shot2=await call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(`${out}/auth-modal-register-${width}x${height}.png`,Buffer.from(shot2.data,'base64'))
  await ev(`document.querySelector('[data-testid=auth-modal-close]').click()`);await wait(`!document.querySelector('[data-testid=auth-modal]')`,'modal closed')
  assert.equal(await ev('location.pathname'),`/movies/${ID}`)
  for(const [route,link] of [['/login','to-register'],['/register','to-login']]){
   await call('Page.navigate',{url:origin+route});await wait(`!!document.querySelector('[data-testid=auth-home]')&&!!document.querySelector('[data-testid=${link}]')`,route+' links')
   const m=await ev(`({vw:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth})`);assert(m.scroll<=m.vw+1,JSON.stringify({kind:'overflow',route,width,m}))
  }
 }
 assert.equal(errors.length,0,'Unhandled browser exceptions: '+errors.join(','))
 fs.writeFileSync(out+'/proof.json',JSON.stringify({measurements:proof,unhandled_errors:errors,offline_only:true},null,2))
 console.log(JSON.stringify({passed:true,cases:proof.length,viewports:viewports.map(v=>v[0]+'x'+v[1]),evidence:out}))
}finally{if(ws)ws.close();chrome.kill('SIGTERM');await new Promise(r=>server.close(r));await pause(200);fs.rmSync(profile,{recursive:true,force:true})}
