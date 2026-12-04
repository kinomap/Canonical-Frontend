"""HTTPS API client. No passwords on disk, no tokens in URLs or logs."""
import base64, hashlib, json, os, platform, re, secrets, socket, threading, time, uuid
from pathlib import Path
from urllib.parse import urlsplit
import httpx
from . import __version__

API_ORIGIN='https://watch.scenrix.com'
USER_AGENT='KINOSOTA-Player/'+__version__
# Stream warm-up: the first bytes of a cold torrent may take a while; mpv gets the URL only once they flow.
WARM_RANGE='bytes=0-262143';WARM_ENOUGH=65536
STALE_STREAM=(400,401,403,404,410)
def _jwt_exp(token):
    """The exp claim of a JWT (read only, never trusted for auth: the server checks it)."""
    try:
        part=str(token).split('.')[1];part+='='*(-len(part)%4)
        return float(json.loads(base64.urlsafe_b64decode(part.encode()))['exp'])
    except Exception:return None

def default_device_name():
    """How this PC appears in Profile -> Security (no personal data beyond the host name)."""
    host=re.sub(r'[^\w .-]+','',socket.gethostname() or '')[:60].strip() or 'PC'
    system={'Darwin':'macOS'}.get(platform.system(),platform.system() or 'PC')
    return f'{host} ({system})'

class ApiError(Exception):
    def __init__(self,status,code='',message=''):
        self.status=status;self.code=code
        super().__init__(message or {
          401:'Сессия истекла. Войдите снова.',403:'Для просмотра торрентов нужна подписка PRO.',
          404:'Фильм не найден.',409:'Сейчас этот источник недоступен.',
          429:'Слишком много попыток. Подождите и повторите.',503:'Сервис временно недоступен.'
        }.get(status,'Не удалось выполнить запрос.'))

TICKET_ERRORS={403:'Для просмотра торрентов нужна подписка PRO.',404:'Раздача ещё готовится. Попробуйте через минуту.',
    409:'Раздача ещё готовится. Попробуйте через минуту.',422:'Такой серии нет в выбранной раздаче.',
    503:'Медиасервер временно недоступен. Попробуйте открыть фильм чуть позже.'}
KINDS=('movie','tv')
# 0.4.3: the account's single PC slot (the server sends the exact text; these are fallbacks).
DESKTOP_SESSION_ERRORS={
    'DESKTOP_DEVICE_LIMIT_REACHED':'К аккаунту уже привязан 1 компьютер. Отвяжите его в Профиле -> Безопасность, чтобы войти на новом устройстве.',
    'DESKTOP_DEVICE_REVOKED':'Этот компьютер отвязан от аккаунта или сессия завершена. Войдите снова.',
    'DESKTOP_SESSION_INVALID':'Сессия плеера недействительна. Войдите снова.',
    'SESSION_REVOKED':'Пароль изменён или выполнен выход на всех устройствах. Войдите снова.'}
# 0.2.3: /series_playback/start reasons in the app's words (the server answers in English).
SERIES_ERRORS={404:'Серия не найдена. Обновите страницу сериала.',409:'Для этой серии пока нет доступного источника.',
    503:'Медиасервер временно недоступен. Попробуйте открыть серию чуть позже.',
    'BROWSER_MEDIA_UNSUPPORTED':'Эта серия пока недоступна для воспроизведения.'}
# 0.1.9 in-app updates: the website's published build of each OS, at most 512 MiB, checked by SHA-256.
RELEASE_FILES={'windows':'KINOSOTA-Player-Setup.exe','macos':'KINOSOTA-Player.dmg','linux':'kinosota-player.deb'}
RELEASE_LIMIT=512*1024*1024
RELEASE_ERRORS={'PLAYER_BUILD_NOT_PUBLISHED':'Сборка для этой системы пока не опубликована',
    'PLAYER_BUILD_INTEGRITY_ERROR':'Файл обновления повреждён. Повторите попытку.'}

def _kind(kind):
    if kind not in KINDS:raise ValueError('Unsupported kind')
    return kind
def _tmdb(value):
    if type(value) is not int or not 0<value<=2147483647:raise ValueError('Invalid title id')
    return value
def _uuid(value):
    return str(uuid.UUID(str(value)))
def _year(value):
    if value is None:return None
    if type(value) is not int or not 1870<=value<=2100:raise ValueError('Invalid year')
    return value
def _rating(value):
    if value is None:return None
    if type(value) not in (int,float) or not 0<=value<=10:raise ValueError('Invalid rating')
    return float(value)
def _sorted_years(year_from,year_to):
    year_from,year_to=_year(year_from),_year(year_to)
    if year_from is not None and year_to is not None and year_from>year_to:year_from,year_to=year_to,year_from
    return year_from,year_to

# Player sort keys → KINOSOTA /movies and TMDB /torrents/catalog orders.
MOVIE_SORTS={'popularity':'popularity','rating':'rating_desc','newest':'newest','title':'title_asc'}
TMDB_SORTS={'popularity':'popular','rating':'rating','newest':'newest','title':'title'}
# 0.2.3: Telegram series (/series), the same order names as the website series catalogue.
SERIES_SORTS={'popularity':'popular','rating':'rating_desc','newest':'newest','title':'title_asc'}
SLUG=re.compile(r'^[a-z0-9][a-z0-9_-]{0,39}$')

class Api:
    def __init__(self,origin=API_ORIGIN,transport=None):
        parsed=urlsplit(origin)
        if parsed.scheme!='https' or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('','/'):
            raise ValueError('A plain HTTPS origin is required')
        self.origin=origin.rstrip('/');self.token='';self.lock=threading.RLock()
        # 0.4.3 PC session: a stable per-PC id (preferences), the 365-day refresh token and a
        # callback that keeps the OS vault in step with every renewal.
        self.refresh_token='';self.device_id='';self.device_name=default_device_name();self.on_session=None
        self.device_provider=None  # 0.4.3: creates + stores the PC id on first real use (never at start-up)
        self.refresh_lock=threading.Lock()
        self.client=httpx.Client(base_url=self.origin+'/api/v1/',timeout=20,follow_redirects=False,transport=transport,
            headers={'User-Agent':USER_AGENT,'Accept':'application/json'})
        # Media node client: no session token, no redirects; the signed stream URL is the only credential.
        self.media=httpx.Client(timeout=httpx.Timeout(30,connect=10),follow_redirects=False,transport=transport,headers={'User-Agent':USER_AGENT})
        # Player builds: long transfers on their own client, so catalogue requests never wait behind them.
        self.downloads=httpx.Client(base_url=self.origin+'/api/v1/',timeout=httpx.Timeout(60,connect=10),follow_redirects=False,
            transport=transport,headers={'User-Agent':USER_AGENT})
    # ---- 0.4.3: the player's own long-lived session (1 PC slot, 365-day sliding refresh) ----
    REFRESH_AHEAD=15*60  # renew the access token this long before it expires
    def current_device_id(self):
        """The PC slot id; created and saved only when a login / pairing / launch / refresh needs it."""
        if not self.device_id and self.device_provider:
            try:self.device_id=str(self.device_provider() or '')
            except Exception:self.device_id=''
        return self.device_id
    def desktop_identity(self):
        device=self.current_device_id()
        return {'client_kind':'desktop','device_id':device,'device_name':self.device_name} if device else {}
    def session_blob(self):
        """What the OS vault keeps: the access + refresh pair (a plain token for an old server)."""
        if self.refresh_token:return json.dumps({'v':2,'access':self.token,'refresh':self.refresh_token},separators=(',',':'))
        return self.token
    def restore(self,blob):
        blob=str(blob or '').strip();self.token='';self.refresh_token=''
        if blob.startswith('{'):
            try:data=json.loads(blob)
            except ValueError:data={}
            self.token=str(data.get('access') or '');self.refresh_token=str(data.get('refresh') or '')
        else:self.token=blob
        return bool(self.token or self.refresh_token)
    def adopt(self,result):
        """Take a session the server issued (login, pairing, launch link or refresh)."""
        result=result if isinstance(result,dict) else {}
        token=str(result.get('access_token') or '')
        if token and token!='cookie-session':self.token=token
        if result.get('refresh_token'):self.refresh_token=str(result['refresh_token'])
        self._session_changed()
    def _session_changed(self):
        callback=self.on_session
        if callback is not None:
            try:callback(self.session_blob())
            except Exception:pass  # the vault is best effort; the session stays in memory
    def _expiring(self):
        exp=_jwt_exp(self.token)
        return not self.token or (exp is not None and exp-time.time()<self.REFRESH_AHEAD)
    def refresh_session(self):
        """Slide the PC session: a fresh pair for the refresh token (False when it is gone for good)."""
        with self.refresh_lock:
            refresh=self.refresh_token
            if not refresh:return False
            try:r=self.client.post('desktop/session/refresh',json={'refresh_token':refresh,'device_id':self.current_device_id() or None},headers={'Accept':'application/json'})
            except httpx.HTTPError:return False  # offline: keep the session, try again later
            if r.status_code in (401,403):
                if self.refresh_token==refresh:self.token='';self.refresh_token='';self._session_changed()
                return False
            if not r.is_success:return False
            try:data=r.json()
            except ValueError:return False
            self.adopt(data);return bool(self.token)
    def request(self,method,path,body=None,extra_headers=None):
        own=str(path).startswith(('/desktop/session/','/auth/login','/desktop/pairing/'))
        if self.refresh_token and not own and self._expiring():self.refresh_session()
        try:return self._send(method,path,body,extra_headers)
        except ApiError as error:
            # A 401 on a PC session: renew once and repeat (a browser logout never ends it).
            if error.status==401 and self.refresh_token and not own and self.refresh_session():
                return self._send(method,path,body,extra_headers)
            raise
    def _send(self,method,path,body=None,extra_headers=None):
        if not path.startswith('/') or path.startswith('//') or '://' in path:raise ValueError('Relative API path required')
        with self.lock:
            headers=dict(extra_headers or {})
            request_token=self.token
            if request_token:headers['Authorization']='Bearer '+request_token
            try:r=self.client.request(method,path.lstrip('/'),json=body,headers=headers)
            except httpx.HTTPError:raise ApiError(0,message='Нет соединения. Проверьте интернет и повторите.') from None
            try:data=r.json()
            except ValueError:data={}
            if not r.is_success:
                detail=data.get('detail',{}) if isinstance(data,dict) else {}
                code=detail.get('code','') if isinstance(detail,dict) else str(detail)
                if r.status_code==401 and self.token==request_token:self.token=''
                if code in DESKTOP_SESSION_ERRORS:
                    # 0.4.3 PC slot: the server's own Russian reason (which PC holds the slot, where to unbind it).
                    message=detail.get('message') if isinstance(detail,dict) else ''
                    if not isinstance(message,str) or not 0<len(message)<=400:message=DESKTOP_SESSION_ERRORS[code]
                    raise ApiError(r.status_code,code,message)
                if r.status_code==503 and path.startswith('/desktop/playback/'):
                    raise ApiError(503,code,'Медиасервер временно недоступен. Приложение продолжает работать — попробуйте открыть фильм чуть позже.')
                if path.startswith('/series_playback/'):
                    message=SERIES_ERRORS.get(code) or SERIES_ERRORS.get(r.status_code)
                    if message:raise ApiError(r.status_code,code,message)
                if code=='MEDIA_UNAVAILABLE':raise ApiError(r.status_code,code,'Фильм больше недоступен на сайте. Попробуйте позднее — возможно, он появится снова.')
                if code=='MFA_REQUIRED':raise ApiError(403,code,'Введите код из приложения-аутентификатора.')
                if path.startswith('/torrents/playback-ticket'):
                    message=TICKET_ERRORS.get(r.status_code)
                    if message:raise ApiError(r.status_code,code,message)
                elif path.startswith(('/torrents/','/account/library/')) and isinstance(detail,str) and 0<len(detail)<=300 and r.status_code not in (401,429,500,502,503,504):
                    # Torrent endpoints answer with short Russian, user-facing reasons.
                    raise ApiError(r.status_code,'',detail)
                raise ApiError(r.status_code,code)
            return data
    def login(self,identity,password,otp=''):
        result=self.request('POST','/auth/login',{'username_or_email':identity,'password':password,**self.desktop_identity()},
            {'X-TOTP-Code':otp} if otp else {})
        token=result.get('access_token','')
        if not token or token=='cookie-session':raise ApiError(0,message='Сервер не вернул сессию приложения.')
        self.refresh_token='';self.adopt(result)
        return self.access()
    def pair_start(self):return self.request('POST','/desktop/pairing/start',self.desktop_identity())
    def pair_exchange(self,device_code):
        result=self.request('POST','/desktop/pairing/exchange',{'device_code':device_code})
        if result.get('status')=='authorized':self.refresh_token='';self.adopt(result)
        return result
    def account(self):return self.request('GET','/account')
    def access(self):return self.request('GET','/desktop/access')
    def search(self,query='',page=1):
        self.access()
        params=httpx.QueryParams({'q':query,'page':page,'page_size':30}) if query else httpx.QueryParams({'page':page,'page_size':30,'sort':'newest'})
        return self.request('GET',('/search?' if query else '/movies?')+str(params))
    def start(self,movie_id):return self.request('POST','/desktop/playback/start',{'movie_id':movie_id})
    def heartbeat(self,session_id):return self.request('POST','/desktop/playback/heartbeat',{'session_id':session_id})
    def stop(self,session_id):return self.request('POST','/desktop/playback/stop',{'session_id':session_id})
    # Torrents: same server contract as the website detail page. The app never
    # sees an infohash, magnet or tracker URL; the stream URL goes to mpv over IPC.
    def library(self,page=1):
        return self.request('GET','/account/library?'+str(httpx.QueryParams({'page':max(1,int(page)),'size':48})))
    def movies(self,page=1,query='',genres=(),year_from=None,year_to=None,min_rating=None,sort='popularity',page_size=30):
        """KINOSOTA catalogue (/movies): any of the genre slugs, inclusive years, minimum rating."""
        if sort not in MOVIE_SORTS:raise ValueError('Unsupported sort')
        slugs=list(dict.fromkeys(genres))[:10]
        if any(not isinstance(g,str) or not SLUG.match(g) for g in slugs):raise ValueError('Invalid genre')
        year_from,year_to=_sorted_years(year_from,year_to)
        params={'page':max(1,int(page)),'page_size':max(1,min(100,int(page_size))),'sort':MOVIE_SORTS[sort]}
        if query:params['q']=str(query)[:100]
        if slugs:params['genres']=','.join(slugs)
        if year_from is not None:params['year_from']=year_from
        if year_to is not None:params['year_to']=year_to
        if _rating(min_rating) is not None:params['min_rating']=_rating(min_rating)
        return self.request('GET','/movies?'+str(httpx.QueryParams(params)))
    def torrent_catalog(self,kind='movie',query='',page=1,genres=(),year_from=None,year_to=None,rating=None,sort='popularity'):
        """TMDB titles with torrent sources. A title search takes no other filters (server rule)."""
        if sort not in TMDB_SORTS:raise ValueError('Unsupported sort')
        params={'kind':_kind(kind),'page':max(1,min(500,int(page)))}
        ids=[_tmdb(g) for g in dict.fromkeys(genres)][:10]
        year_from,year_to=_sorted_years(year_from,year_to);rating=_rating(rating)
        if query:
            if ids or year_from is not None or year_to is not None or rating is not None or sort!='popularity':
                raise ValueError('A title search takes no filters')
            params['q']=str(query)[:120]
        if ids:params['genres']=','.join(map(str,ids))
        if year_from is not None:params['year_from']=year_from
        if year_to is not None:params['year_to']=year_to
        if rating is not None:params['rating']=rating
        if sort!='popularity':params['sort']=TMDB_SORTS[sort]
        return self.request('GET','/torrents/catalog?'+str(httpx.QueryParams(params)))
    # 0.2.3: KINOSOTA series from the Telegram streams, as on the website (/series, /series_playback/start).
    def series(self,page=1,query='',genres=(),year_from=None,year_to=None,min_rating=None,sort='popularity',page_size=30):
        """KINOSOTA series catalogue (/series): one genre slug (server rule), inclusive years, minimum rating."""
        if sort not in SERIES_SORTS:raise ValueError('Unsupported sort')
        slugs=list(dict.fromkeys(genres))[:10]
        if any(not isinstance(g,str) or not SLUG.match(g) for g in slugs):raise ValueError('Invalid genre')
        year_from,year_to=_sorted_years(year_from,year_to)
        params={'page':max(1,int(page)),'page_size':max(1,min(100,int(page_size))),'sort':SERIES_SORTS[sort]}
        if query:params['q']=str(query)[:100]
        if slugs:params['genre']=slugs[0]
        if year_from is not None:params['year_from']=year_from
        if year_to is not None:params['year_to']=year_to
        if _rating(min_rating) is not None:params['min_rating']=_rating(min_rating)
        return self.request('GET','/series?'+str(httpx.QueryParams(params)))
    def series_detail(self,series_id):return self.request('GET',f'/series/{_uuid(series_id)}')
    def start_series_playback(self,episode_id):
        """{media_url, playback_token}: a signed Media Worker URL for mpv; the series flow has no lease."""
        data=self.request('POST','/series_playback/start',{'episode_id':_uuid(episode_id)})
        url=data.get('media_url') if isinstance(data,dict) else None
        if not isinstance(url,str) or urlsplit(url).scheme not in ('https','http') or not urlsplit(url).hostname:
            raise ApiError(502,'BAD_MEDIA_URL','Сервер вернул неверную ссылку на серию. Попробуйте позже.')
        return data
    def genres(self):return self.request('GET','/genres')
    def torrent_genres(self,kind):return self.request('GET','/torrents/genres?'+str(httpx.QueryParams({'kind':_kind(kind)})))
    def library_membership(self,pairs):
        keys=list(dict.fromkeys(f'{_kind(kind)}:{_tmdb(tmdb_id)}' for kind,tmdb_id in pairs))[:100]
        if not keys:return {'saved':[]}
        return self.request('GET','/account/library/membership?'+str(httpx.QueryParams({'keys':','.join(keys)})))
    def torrent_detail(self,kind,tmdb_id):return self.request('GET',f'/torrents/detail/{_kind(kind)}/{_tmdb(tmdb_id)}')
    def torrent_sources(self,kind,tmdb_id):return self.request('GET',f'/torrents/sources/{_kind(kind)}/{_tmdb(tmdb_id)}')
    def prepare_source(self,source_id):return self.request('POST',f'/torrents/sources/{_uuid(source_id)}/prepare',{})
    def discover_sources(self,kind,tmdb_id):return self.request('POST',f'/torrents/sources/{_kind(kind)}/{_tmdb(tmdb_id)}/discover',{})
    def rebuild_source(self,kind,tmdb_id,source_id=None):
        # «Пересобрать источник»: an honest full rebuild of the title (the watched release stays in the race).
        return self.request('POST',f'/torrents/sources/{_kind(kind)}/{_tmdb(tmdb_id)}/rebuild',{'source_id':_uuid(source_id)} if source_id else {})
    def add_to_library(self,kind,tmdb_id):return self.request('PUT',f'/account/library/{_kind(kind)}/{_tmdb(tmdb_id)}',{})
    def remove_from_library(self,kind,tmdb_id):return self.request('DELETE',f'/account/library/{_kind(kind)}/{_tmdb(tmdb_id)}')
    def open_launch(self,launch_id):
        # A signed-out player takes this PC's slot through the site link (365-day session).
        result=self.request('POST',f'/torrents/desktop-launch/{_uuid(launch_id)}/open',{} if self.refresh_token else self.desktop_identity())
        if isinstance(result,dict) and result.get('refresh_token'):self.adopt(result)
        return result
    def torrent_ticket(self,kind,tmdb_id,source_id=None,season=None,episode=None):
        body={'kind':_kind(kind),'tmdb_id':_tmdb(tmdb_id)}
        if source_id:body['source_id']=_uuid(source_id)
        if kind=='tv' and type(season) is int and type(episode) is int:body.update(season=season,episode=episode)
        return self.request('POST','/torrents/playback-ticket',body)
    def warm_stream(self,url,cancelled=lambda:False,budget=90,sleep=time.sleep,clock=time.monotonic):
        """Read the first bytes of a fresh stream ticket until the media node serves video.

        A cold torrent answers 5xx or stalls while peers connect; mpv would give up on that.
        Returns the byte count (0 when cancelled); raises ApiError for a stale link or when the
        budget runs out. Runs without the API lock: heartbeats and other requests keep flowing."""
        parts=urlsplit(str(url))
        if parts.scheme!='https' or not parts.hostname or parts.username or parts.password:raise ValueError('An HTTPS stream URL is required')
        deadline=clock()+max(1.0,float(budget));delay=1.0
        while not cancelled():
            left=deadline-clock()
            if left<=0:break
            try:
                limit=max(1.0,min(30.0,left))
                with self.media.stream('GET',str(url),headers={'Range':WARM_RANGE},timeout=httpx.Timeout(limit,connect=min(10.0,limit))) as r:
                    if r.status_code in STALE_STREAM:raise ApiError(r.status_code,message='Ссылка на поток устарела. Откройте фильм снова.')
                    if 300<=r.status_code<400 or r.status_code==416:return 0  # Not ours to judge: mpv handles it.
                    if r.is_success:
                        got=0
                        for chunk in r.iter_bytes():
                            got+=len(chunk)
                            if got>=WARM_ENOUGH or cancelled():return got
                        if got:return got
            except httpx.HTTPError:pass
            if cancelled():break
            pause=min(delay,deadline-clock())
            if pause<=0:break
            sleep(pause);delay=min(6.0,delay*1.6)
        if cancelled():return 0
        raise ApiError(0,message='Раздача пока не отдаёт видео. Попробуйте ещё раз через минуту.')
    def releases(self):return self.request('GET','/desktop/releases')
    def download_release(self,os_name,folder,sha256,progress=lambda received,total:None,cancelled=lambda:False,limit=RELEASE_LIMIT):
        """Stream this OS's published build into ``folder`` and check it against the manifest SHA-256.

        Returns the file path, or None when cancelled. Runs without the API lock; the partial file
        never survives a failure, a cancel or a checksum mismatch."""
        name=RELEASE_FILES.get(os_name)
        if not name:raise ValueError('Unknown platform')
        broken=RELEASE_ERRORS['PLAYER_BUILD_INTEGRITY_ERROR']
        if not isinstance(sha256,str) or not re.fullmatch('[0-9a-f]{64}',sha256):raise ApiError(0,'PLAYER_BUILD_INTEGRITY_ERROR',broken)
        folder=Path(folder);target=folder/name;partial=folder/(name+'.part')
        headers={'Authorization':'Bearer '+self.token} if self.token else {}
        digest=hashlib.sha256();received=0;finished=False
        try:
            with self.downloads.stream('GET','desktop/download/'+os_name,headers=headers) as r:
                if not r.is_success:
                    code=''
                    try:
                        detail=json.loads(r.read()[:65536] or b'{}').get('detail')
                        code=detail if isinstance(detail,str) else str((detail or {}).get('code') or '')
                    except (ValueError,AttributeError,TypeError):pass
                    if r.status_code==401:self.token=''
                    raise ApiError(r.status_code,code,RELEASE_ERRORS.get(code,''))
                length=r.headers.get('Content-Length') or ''
                total=int(length) if length.isdigit() else 0
                if total>limit:raise ApiError(0,'PLAYER_BUILD_TOO_LARGE',broken)
                with open(partial,'wb') as out:
                    for chunk in r.iter_bytes(1024*1024):
                        if cancelled():return None
                        received+=len(chunk)
                        if received>limit:raise ApiError(0,'PLAYER_BUILD_TOO_LARGE',broken)
                        digest.update(chunk);out.write(chunk);progress(received,total)
            if cancelled():return None
            if (total and received!=total) or not secrets.compare_digest(digest.hexdigest(),sha256):
                raise ApiError(0,'PLAYER_BUILD_INTEGRITY_ERROR',broken)
            os.replace(partial,target);finished=True
            return str(target)
        except httpx.HTTPError:raise ApiError(0,message='Нет соединения. Проверьте интернет и повторите.') from None
        except OSError:raise ApiError(0,message='Не удалось сохранить обновление. Освободите место на диске и повторите.') from None
        finally:
            if not finished:
                try:partial.unlink()
                except OSError:pass
    def logout(self):
        """The player's «Выйти»: ends this PC's session only (the browser and TVs stay signed in)."""
        try:
            if self.token and self.refresh_token:self._send('POST','/desktop/session/logout',{})
            elif self.token:self._send('POST','/auth/logout',{})
        finally:self.token='';self.refresh_token='';self.client.cookies.clear()
    def close(self):self.client.close();self.media.close();self.downloads.close()
