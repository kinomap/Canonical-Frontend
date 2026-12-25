import { adRequest } from './client'
import type { TorrentItem, TorrentKind } from './torrents'
export type LibrarySort = 'added'|'rating'|'title'
/** `torrent` = TMDB/torrent Kinoteka (default, the main site); `catalog` = Telegram catalogue Kinoteka (TV 0.4.1). */
export type LibrarySource = 'torrent'|'catalog'
export type CatalogKind = 'movie'|'series'
export type LibraryCounts = {movie:number;tv:number;series?:number}
/** 0.6.3: who opens a title nobody prepared yet — `mobile`: the server loads the light phone release first, then the rich PC / TV one in the background. Optional body of PUT; old clients send none. */
export type LibraryClient = 'mobile'
export type LibraryPage = {items:TorrentItem[];page:number;total:number;total_pages:number;kind?:TorrentKind|CatalogKind|null;sort?:LibrarySort;counts?:LibraryCounts;source?:LibrarySource}
export const libraryApi = {
 list:(page=1,kind?:TorrentKind|CatalogKind,sort:LibrarySort='added',source:LibrarySource='torrent')=>adRequest<LibraryPage>(`/account/library?page=${page}&size=24${kind?`&kind=${kind}`:''}${sort!=='added'?`&sort=${sort}`:''}${source==='catalog'?'&source=catalog':''}`,{cache:'no-store'}),
 membership:(keys:string[],source:LibrarySource='torrent')=>adRequest<{saved:string[]}>(`/account/library/membership?${source==='catalog'?'source=catalog&':''}keys=${encodeURIComponent(keys.join(','))}`,{cache:'no-store'}),
 set:(kind:TorrentKind|CatalogKind,id:number|string,saved:boolean,source:LibrarySource='torrent',client?:LibraryClient)=>adRequest<{saved:boolean}>(source==='catalog'?`/account/library/catalog/${kind}/${id}`:`/account/library/${kind}/${id}`,{method:saved?'PUT':'DELETE',cache:'no-store',...(saved&&client&&source==='torrent'?{body:JSON.stringify({client})}:{})}),
}
