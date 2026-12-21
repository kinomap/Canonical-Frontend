import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest'
import {mount, type VueWrapper} from '@vue/test-utils'
import {nextTick} from 'vue'
import MovieCard from '@/components/MovieCard.vue'
import MovieRail from '@/components/MovieRail.vue'
import SeriesRail from '@/components/SeriesRail.vue'
import {CARD_MARGIN,RAIL_MARGIN,TRACK_MARGIN} from '@/composables/useNearViewport'
const movie={id:'one',title:'A film',poster:'/media/posters/one.jpg',year:2021,status:'available',genres:[],rating:null} as any
const series={id:'s1',title:'A series',poster_url:'/media/posters/s1.jpg',year:2022} as any
/** Every observer the code creates: its options, callback and the targets it currently watches. */
interface Stub{cb:(entries:any[])=>void;opts:any;targets:Set<Element>;disconnected:boolean}
let observers:Stub[]=[]
const unobserve=vi.fn(),disconnect=vi.fn()
const wrappers:VueWrapper[]=[]
const options={global:{stubs:{RouterLink:{template:'<a><slot/></a>'},PosterPlay:true}}}
beforeEach(()=>{
 observers=[]
 vi.stubGlobal('IntersectionObserver',class {
  s:Stub
  constructor(cb:any,opts:any){this.s={cb,opts,targets:new Set(),disconnected:false};observers.push(this.s)}
  observe(el:Element){this.s.targets.add(el)}
  unobserve(el:Element){this.s.targets.delete(el);unobserve(el)}
  disconnect(){this.s.disconnected=true;this.s.targets.clear();disconnect()}
 })
 vi.clearAllMocks()
})
afterEach(()=>{wrappers.splice(0).forEach(w=>w.unmount());vi.unstubAllGlobals()})
const watching=(el:Element)=>observers.find(o=>!o.disconnected&&o.targets.has(el))
async function show(el:Element){const o=watching(el);expect(o,'element is observed').toBeTruthy();o!.cb([{target:el,isIntersecting:true}]);await nextTick()}
function card(eager=false){const w=mount(MovieCard,{...options,props:{movie,eager}});wrappers.push(w);return w}
describe('bounded viewport work',()=>{
 it('does not assign a remote poster until near either viewport axis',async()=>{const w=card();expect(w.find('img').exists()).toBe(false);expect(w.find('.poster-pending').exists()).toBe(true);const o=watching(w.element)!;expect(o.opts.rootMargin).toBe(CARD_MARGIN);expect(o.opts.root).toBeUndefined();o.cb([{target:w.element,isIntersecting:false}]);await nextTick();expect(w.find('img').exists()).toBe(false);await show(w.element);expect(w.find('img').attributes('src')).toBe(movie.poster);expect(unobserve).toHaveBeenCalledWith(w.element);expect(w.find('img').attributes('loading')).toBe('lazy')})
 it('keeps eager first rail images immediate',()=>{const w=card(true);expect(w.find('img').attributes('src')).toBe(movie.poster);expect(observers.length).toBe(0)})
 it('shares one observer and cleans up on navigation',()=>{const a=card(),b=card();expect(observers.length).toBe(1);a.unmount();b.unmount();expect(unobserve).toHaveBeenCalledTimes(2);expect(disconnect).toHaveBeenCalled();wrappers.length=0})
 it('keeps all titles/order and mounts off-screen slider cards on approach',async()=>{const movies=[movie,{...movie,id:'two',title:'Second'}];const w=mount(MovieRail,{...options,props:{movies,title:'Drama'}});wrappers.push(w);expect(w.find('h2').text()).toBe('Drama');expect(w.find('.rail-placeholder').exists()).toBe(true);expect(w.findAll('.movie-card')).toHaveLength(0);expect(watching(w.element)!.opts.rootMargin).toBe(RAIL_MARGIN);await show(w.element);await nextTick();expect(w.findAll('.movie-card')).toHaveLength(2);expect(w.findAll('.movie-title').map(n=>n.text())).toEqual(['A film','Second'])})
 it('has a functional fallback without IntersectionObserver',async()=>{vi.stubGlobal('IntersectionObserver',undefined);const w=card();await nextTick();expect(w.find('img').attributes('src')).toBe(movie.poster)})
})
describe('horizontal rails preload ahead of the swipe (mobile TG catalog)',()=>{
 async function rail(count=8){const movies=Array.from({length:count},(_,i)=>({...movie,id:`m${i}`,title:`Film ${i}`,poster:`/media/posters/m${i}.jpg`}));const w=mount(MovieRail,{...options,props:{movies,title:'Drama'},attachTo:document.body});wrappers.push(w);await show(w.element);await nextTick();return w}
 it('cards are measured against the rail track (root), with a horizontal buffer, not the viewport',async()=>{
  const w=await rail()
  const track=w.find('.rail-track').element
  const cards=w.findAll('.movie-card')
  expect(cards.length).toBe(8)
  for(const c of cards){const host=c.element.closest('article')??c.element;const o=observers.find(x=>!x.disconnected&&[...x.targets].some(t=>t===host||t.contains(c.element)||c.element.contains(t)))
   expect(o,'card observed').toBeTruthy();expect(o!.opts.root).toBe(track);expect(o!.opts.rootMargin).toBe(TRACK_MARGIN)}
 })
 it('a card in the track buffer gets its poster eagerly; others wait (no stampede)',async()=>{
  const w=await rail()
  const trackObserver=observers.find(o=>!o.disconnected&&o.opts.root===w.find('.rail-track').element)!
  const [first,...rest]=[...trackObserver.targets]
  trackObserver.cb([{target:first,isIntersecting:true}]);await nextTick()
  const imgs=w.findAll('img')
  const loaded=imgs.filter(i=>i.attributes('src'))
  expect(loaded).toHaveLength(1)
  expect(loaded[0].attributes('loading')).toBe('eager')
  expect(rest.length).toBe(7)
 })
 it('a rail further down than one screen mounts no track and loads no posters',async()=>{
  const w=mount(MovieRail,{...options,props:{movies:[movie],title:'Later'},attachTo:document.body});wrappers.push(w)
  expect(w.find('.rail-track').exists()).toBe(false)
  expect(w.findAll('img').filter(i=>i.attributes('src'))).toHaveLength(0)
 })
 it('series rails gate posters by their track the same way; grids keep native lazy',async()=>{
  const w=mount(SeriesRail,{...options,props:{seriesList:[series,{...series,id:'s2'}],title:'Series'},attachTo:document.body});wrappers.push(w)
  await nextTick()
  expect(w.findAll('img').filter(i=>i.attributes('src'))).toHaveLength(0)
  const trackObserver=observers.find(o=>!o.disconnected&&o.opts.root===w.find('.rail-track').element)!
  expect(trackObserver.opts.rootMargin).toBe(TRACK_MARGIN)
  const [first]=[...trackObserver.targets]
  trackObserver.cb([{target:first,isIntersecting:true}]);await nextTick()
  const loaded=w.findAll('img').filter(i=>i.attributes('src'))
  expect(loaded).toHaveLength(1)
  expect(loaded[0].attributes('loading')).toBe('eager')
 })
})
