"""Native catalogue shell; all network work runs outside the UI thread."""
import sys, time, subprocess, logging, os
from html import escape
from .engine import child_environment, native_loader
from pathlib import Path
from PySide6.QtCore import Qt, QEvent, QObject, QRunnable, QThreadPool, Signal, Slot, QTimer, QSize
from PySide6.QtGui import QIcon, QPixmap, QFontDatabase, QKeySequence, QShortcut
from PySide6.QtWidgets import QMenu, QSystemTrayIcon
from .theme import CinemaBackdrop, GlassFrame, PREMIUM_STYLE, icon
from .hidpi import configure_high_dpi
from .series import SeriesPage, episode_label
from PySide6.QtWidgets import (QApplication,QMainWindow,QWidget,QVBoxLayout,QHBoxLayout,QLabel,
 QLineEdit,QPushButton,QStackedWidget,QListWidget,QListWidgetItem,QCheckBox,QFormLayout,QFrame,QScrollArea,QSizePolicy,QButtonGroup)
from . import __version__
from .api import API_ORIGIN, DESKTOP_SESSION_ERRORS, Api, ApiError
from .credentials import SessionVault
from .engine import Mpv
from .catalog import PosterGrid, bookmarkable
from .browse import Genres, fetch_page, filtered, page_numbers, signature, load_genres as fetch_genres
from .filters import FilterBar
from .preferences import Preferences,translate,movie_title
from .settings import SettingsDrawer, UpdateLockOverlay
from .updater import Updater
from .torrents import TorrentPage, audio_args, media_title_args
from .deeplink import parse_launch, parse_mode, SHOW_COMMAND
from .direct import BUFFERING, DirectLaunchSplash, DirectPlayer, geometry_text, launch_args, stream_of
from . import cinema as cinema_module
from .cinema import CinemaEngine, CinemaRecovery, create_surface, retire_surface
from .fallback import FallbackResult, play_with_fallback_prestart
from .resilience import (NORMAL_ENDS, SEEK_LIMIT_S, SEEK_TIMEOUT, PlaybackMonitor, RecoveryBudget, ResumePoint,
                         Snapshot, begin_resume, end_kind, engine_end_reason, log_close, read_engine,
                         recovery_retryable, resume_args, resume_engine, resumes_in_place, stream_expired)
from .ads import fetch_preroll, report as report_ad
from .browser import open_url
from .intro_source import target_for, shared as shared_intro
from .suggest import SuggestPopup
from .tv_bridge import TvBridge
from .tv_section import TvSection
from .power import SleepInhibitor
log=logging.getLogger('kinosota.app')
ASSET=Path(__file__).parent/'assets'/'drone.png'
STYLE=PREMIUM_STYLE
# Header sections. «Кинотека» is the personal library; the others are one filtered catalogue.
NAV=(('home','Главная'),('library','Кинотека'),('movies','Фильмы'),('series','Сериалы'),('torrents','Торренты'),('tv','ТВ'))
# 0.2.3: «Сериалы» lists KINOSOTA Telegram series and torrent series together; the source filter narrows it.
SECTIONS={'home':('movie','all'),'movies':('movie','site'),'series':('tv','all'),'torrents':('movie','tmdb')}
SERIES_PAGE=3
TV_PAGE=4  # 0.3.0: «ТВ» (modern TVs / LAN bridge for legacy TVs); pages 0..3 keep their indices.
SOURCE_SECTION={'all':'home','site':'movies','tmdb':'torrents'}

class Signals(QObject):
    done=Signal(object);failed=Signal(object)
class Job(QRunnable):
    def __init__(self,fn):super().__init__();self.fn=fn;self.signals=Signals()
    def run(self):
        try:self.signals.done.emit(self.fn())
        except Exception as error:self.signals.failed.emit(error)

def label(text,name='',wrap=False):
    x=QLabel(text);x.setObjectName(name);x.setWordWrap(wrap);x.setTextFormat(Qt.TextFormat.PlainText);return x

def button(text,fn,primary=False):
    b=QPushButton(text);b.setCursor(Qt.CursorShape.PointingHandCursor)
    if primary:b.setObjectName('primary')
    b.clicked.connect(fn);return b

class StatusLabel(QLabel):
    def __init__(self,window):
        super().__init__();self.window=window;self.raw='';self.setObjectName('message');self.setTextFormat(Qt.TextFormat.PlainText);self.setWordWrap(True);self.setFixedHeight(36)
    def setText(self,text):
        self.raw=text;super().setText(translate(text,self.window.language));self.setToolTip(translate(text,self.window.language))

class SearchField(QLineEdit):
    """Header search: leading magnifier and a «Ctrl + K» hint while the field is empty."""
    def __init__(self):
        super().__init__();self.setObjectName('headerSearch');self.hint_allowed=True
        self.addAction(icon('search','#8d98a3',16),QLineEdit.ActionPosition.LeadingPosition)
        self.kbd=QLabel('⌘ K' if sys.platform=='darwin' else 'Ctrl + K',self);self.kbd.setObjectName('kbd');self.kbd.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.textChanged.connect(lambda _:self.place_hint())
    def place_hint(self):
        show=self.hint_allowed and not self.text() and self.width()>=230
        self.kbd.adjustSize();self.kbd.setVisible(show)
        if show:self.kbd.move(self.width()-self.kbd.width()-9,(self.height()-self.kbd.height())//2)
        self.setTextMargins(0,0,self.kbd.width()+8 if show else 0,0)
    def resizeEvent(self,event):
        super().resizeEvent(event);self.place_hint()

class Window(QMainWindow):
    _fallbackVisual=Signal(int)
    def __init__(self,api=None,engine=None,vault=None,restore=True,preferences=None):
        super().__init__();[QFontDatabase.addApplicationFont(str(font)) for font in (ASSET.parent/'fonts').glob('*.ttf')];self.api=api or Api();self.engine=engine or Mpv();self.vault=vault or SessionVault()
        self.preferences=preferences or Preferences();self.language=self.preferences.get("interface_language");self.title_language=self.preferences.get("title_language");self.bound=[];self.account={}
        self.pool=QThreadPool(self);self.pool.setMaxThreadCount(3);self.jobs=set();self.session='';self.playing_movie='';self.closed=False;self.epoch=0;self.play_generation=0;self.search_generation=0;self.search_running=False;self.search_queued=False;self.pending_stops=[]
        self.page=1;self.query='';self.total_pages=1;self.pair=None;self.pair_until=0;self.pending_poll=False;self.pending_beat=False;self.busy=False
        self.torrent_playing=False;self.pending_launch='';self.direct_meta=None
        # 0.1.8: a torrent start is watched (slow-start hint) and a dropped cold stream is reopened twice.
        self.torrent_starting=False;self.torrent_choice=None;self.torrent_started=0.0;self.torrent_attempt=0;self.episode_choice=None
        # «Главная» catalogue: section, cached totals of one filter signature, genre lists, bookmarks in flight.
        self.section=self.catalog_section='home';self.totals={};self.found_total=None;self.genres=Genres();self.genres_loading=False;self.bookmark_pending=set();self.nav_compact=None;self.pager_width=7
        self.setWindowTitle('KINOSOTA Player');self.setWindowIcon(QIcon(str(ASSET)));self.resize(1240,840);self.setMinimumSize(760,600)
        root=CinemaBackdrop();self.backdrop=root;layout=QVBoxLayout(root);layout.setContentsMargins(16,10,16,6);layout.setSpacing(8);self.root_layout=layout
        # 0.1.9: the header is a frosted glass bar; its 6 px inset keeps the 8 px tabs concentric with its 14 px corners.
        self.header=GlassFrame('header',14);head=QHBoxLayout(self.header);head.setContentsMargins(12,6,10,6);head.setSpacing(4);self.logo=label('');self.logo.setPixmap(QPixmap(str(ASSET)).scaled(32,32,Qt.AspectRatioMode.KeepAspectRatio,Qt.TransformationMode.SmoothTransformation));head.addWidget(self.logo);head.addSpacing(4)
        self.brand=self.brand_label();head.addWidget(self.brand);head.addSpacing(14)
        self.nav={}
        for name,_ in NAV:self.nav[name]=self.nav_button(lambda _=False,n=name:self.show_section(n));head.addWidget(self.nav[name])
        self.nav_catalog=self.nav['home'];self.nav_torrents=self.nav['torrents'];head.addSpacing(12)
        self.search=SearchField();self.search.setMaxLength(100);self.search.setClearButtonEnabled(True);self.search.setMinimumWidth(150);self.search.setMaximumWidth(430);self.search.setSizePolicy(QSizePolicy.Policy.Expanding,QSizePolicy.Policy.Fixed);head.addWidget(self.search,1);head.addStretch(0)
        # 0.1.8: the avatar opens settings (as on the website); there is no separate gear button.
        self.avatar=QPushButton('K');self.avatar.setObjectName('avatar');self.avatar.setCursor(Qt.CursorShape.PointingHandCursor);self.avatar.clicked.connect(self.open_settings);head.addSpacing(4);head.addWidget(self.avatar);layout.addWidget(self.header)
        self.shortcut=QShortcut(QKeySequence('Ctrl+K'),self);self.shortcut.activated.connect(self.focus_search)
        self.pages=QStackedWidget();layout.addWidget(self.pages,1)
        self.make_login();self.make_catalog();self.message=StatusLabel(self)
        # Status line and the catalogue pages share one row: the poster grid keeps the height.
        bottom=QHBoxLayout();bottom.setSpacing(8);bottom.addWidget(self.message,1);self.pager=QWidget();row=QHBoxLayout(self.pager);row.setContentsMargins(0,0,0,0);row.setSpacing(4)
        self.prev=button('',lambda:self.change_page(-1));self.next=button('',lambda:self.change_page(1))
        for x in (self.prev,self.next):x.setObjectName('pageNav')
        self.pager_numbers=QHBoxLayout();self.pager_numbers.setSpacing(4);row.addWidget(self.prev);row.addLayout(self.pager_numbers);row.addWidget(self.next);self.pager.hide();bottom.addWidget(self.pager,0,Qt.AlignmentFlag.AlignVCenter);layout.addLayout(bottom)
        self.page_label=label('','hint');self.page_label.hide()
        self.make_torrents();root.glass=[self.header,self.filters]
        self.setCentralWidget(root);self.setStyleSheet(PREMIUM_STYLE)
        self.drawer=SettingsDrawer(root,self.preferences);self.drawer.languageChanged.connect(self.set_language);self.drawer.titlesChanged.connect(self.set_title_language);self.drawer.rememberChanged.connect(self.set_remember_session);self.drawer.refreshRequested.connect(self.refresh_account);self.drawer.signOutRequested.connect(self.logout)
        # The launch window plays the KINOSOTA intro and dissolves into the film (libmpv); without libmpv
        # it shows the logo still over the external mpv window. Injected engines (tests) keep the latter.
        # 0.2.4: a surface that fails (slow Wayland map after an auto-restart, driver hiccup) is rebuilt before the
        # next launch (_ensure_cinema) instead of costing the intro and the Pre-roll for the whole session.
        self._cinema_enabled=engine is None;self.cinema_recovery=CinemaRecovery();self._retired_cinemas=[];self._cinema_relaunch=False;self._cinema_pre_film_failure=False;self.movie_choice=None
        # 0.4.11: the last film URL of this viewing (kept by a reconnect: the valid access), whether a reconnect must
        # refresh it, and whether this viewing's prestart reached the screen (a rebuilt surface never replays it).
        self._last_film=None;self._resume_refresh=False;self.prestart_shown=False
        self.cinema=create_surface() if engine is None else None
        self.splash=DirectLaunchSplash(cinema=self.cinema)
        if self.cinema is not None:self._adopt_cinema(self.cinema)
        self._fallbackVisual.connect(self._on_fallback_visual)
        self.splash.cancelRequested.connect(self.cancel_splash_playback)
        self.splash.modeChanged.connect(self.sync_splash_window)
        self._update_quitting=False;self._update_locked=False
        self.update_lock=UpdateLockOverlay(self)
        # 0.1.9: Settings → «О приложении» installs a newer published build over this one.
        self.updater=Updater(self.api,pool=self.pool,parent=self);self.updater.quitRequested.connect(self._begin_update_restart);self.updater.changed.connect(self.announce_update);self.announced='';self.drawer.set_updater(self.updater)
        self.suggest=SuggestPopup(root,getattr(self.api,'origin',API_ORIGIN));self.suggest.chosen.connect(self.choose_suggestion);self.search.installEventFilter(self)
        self.retranslate();self.pages.currentChanged.connect(self.page_changed);self.page_changed(self.pages.currentIndex())
        self.pair_timer=QTimer(self);self.pair_timer.setInterval(5000);self.pair_timer.timeout.connect(self.poll_pair)
        self.lease_timer=QTimer(self);self.lease_timer.timeout.connect(self.beat)
        self.process_timer=QTimer(self);self.process_timer.setInterval(1000);self.process_timer.timeout.connect(self.check_process);self.process_timer.start()
        self.tv_timer=QTimer(self);self.tv_timer.setInterval(1000);self.tv_timer.timeout.connect(self.sync_tv);self.tv_timer.start()
        self.start_timer=QTimer(self);self.start_timer.setSingleShot(True);self.start_timer.setInterval(3000);self.start_timer.timeout.connect(self.slow_start)
        # 0.4.9 (TZ playback-resilience-all-players): reconnect a film that breaks in the middle, at the same second.
        self.playback_monitor=PlaybackMonitor();self.recovery_budget=RecoveryBudget();self.resume_point=None;self._recovery_job=None
        self.recovery_timer=QTimer(self);self.recovery_timer.setSingleShot(True);self.recovery_timer.timeout.connect(self._run_recovery)
        self.remember.setChecked(self.preferences.get_remember_session() and self.vault_persistent())
        # 0.4.3: this PC's stable id (the account's single PC slot) and a vault kept in step
        # with every silent renewal of the 365-day session.
        # The PC id is written to the settings only on first sign-in / launch (smoke / first start write nothing).
        self.api.device_id=self.preferences.peek_device_id();self.api.device_provider=self.preferences.get_device_id;self.api.on_session=self.session_renewed
        if restore:
            blob=self.vault.load()
            restored=self.api.restore(blob) if hasattr(self.api,'restore') else bool(setattr(self.api,'token',blob) or blob)
            if restored:self.work(self.api.access,self.signed_in)
    def vault_persistent(self):
        """An OS vault or the native encrypted file can keep the session across restarts."""
        return bool(getattr(self.vault,'persistent',getattr(self.vault,'backend',None)))
    def session_blob(self):
        return self.api.session_blob() if hasattr(self.api,'session_blob') else self.api.token
    def session_renewed(self,blob):
        """The API renewed (or lost) the PC session: keep the OS vault in step (any thread)."""
        if not blob:self.vault.clear();return
        if self.preferences.get_remember_session() and self.vault_persistent():self.vault.save(blob)
    def brand_label(self):
        x=QLabel('KINO<span style="color:#ffd400">SOTA</span> <span style="color:#aeb5be;font-weight:500">Player</span>')
        x.setObjectName('brand');return x
    def work(self,fn,done=None,fail=None):
        epoch=self.epoch
        job=Job(fn);self.jobs.add(job)
        def finish(value):
            self.jobs.discard(job)
            if not self.closed and epoch==self.epoch and done:done(value)
        def failure(error):
            self.jobs.discard(job)
            if not self.closed and epoch==self.epoch:(fail or self.show_error)(error)
        job.signals.done.connect(finish);job.signals.failed.connect(failure);self.pool.start(job)
    def nav_button(self,fn):
        b=QPushButton();b.setObjectName('nav');b.setCheckable(True);b.setCursor(Qt.CursorShape.PointingHandCursor);b.clicked.connect(fn);return b
    def make_torrents(self):
        self.torrents=TorrentPage(self.api,self.work,self.show_error,lambda text:self.message.setText(text),self.language,self.title_language,embedded=True)
        self.torrents.playRequested.connect(self.play_torrent);self.torrents.listShown.connect(self.library_shown);self.pages.addWidget(self.torrents)
        self.torrents.backdropChanged.connect(self.show_title_art)  # 0.1.8: title backdrop behind the header.
        # 0.2.3: KINOSOTA Telegram series: season / episode page (index 3), episodes start in mpv.
        self.series=SeriesPage(self.api,lambda *job:self.work(*job),self.show_error,self.language,self.title_language)
        self.series.playRequested.connect(self.play_episode);self.series.backdropChanged.connect(self.show_series_art);self.pages.addWidget(self.series)
        # 0.3.0: «ТВ» page (index 4): the local LAN HTTP bridge (off until the viewer turns it on), tray and sleep lock.
        self.tv_bridge=TvBridge(self.api,self.preferences,intro=shared_intro());self.sleep=SleepInhibitor(why='Film / TV bridge playback');self._quitting=False;self.tray=None;self._tray_told=False;self._in_tray=False
        self.tv=TvSection(self.tv_bridge,self.language,run=lambda fn,done=None,fail=None:self.work(fn,done,fail or (lambda error:None)),auth_failed=self.show_error);self.tv.bridgeToggled.connect(self.on_tv_bridge_toggled);self.tv.tray_available=self.tray_available;self.pages.addWidget(self.tv)
    def page_changed(self,index):
        if index!=2:self.torrents.poll.stop()  # Detail progress polling only while it is on screen.
        if index==TV_PAGE and hasattr(self,'tv'):self.tv.refresh();self.tv.refresh_devices();self.tv.refresh_firewall()
        if index==2:self.torrents.render_backdrop()
        elif index==SERIES_PAGE:self.series.render_backdrop()
        else:self.backdrop.set_art(None)
        if hasattr(self,'suggest'):self.suggest.dismiss()
        self.update_nav();self.adapt_layout()
    def show_title_art(self,pixmap):
        self.backdrop.set_art(pixmap if self.pages.currentIndex()==2 else None)
    def show_series_art(self,pixmap):
        if self.pages.currentIndex()==SERIES_PAGE:self.backdrop.set_art(pixmap)
    def update_nav(self):
        signed=self.pages.currentIndex()!=0
        for name,b in self.nav.items():b.setVisible(signed);b.setChecked(signed and name==self.section)
        self.search.setVisible(signed);self.avatar.setVisible(True)  # The avatar opens settings, also before sign-in.
        self.pager.setVisible(self.pages.currentIndex()==1 and self.total_pages>1)
    def show_section(self,name,reload=True):
        """Header tab: «Кинотека» is the personal list; the others preset kind and source of «Главная»."""
        if self.pages.currentIndex()==0:self.update_nav();return
        if name=='tv':
            self.section='tv';self.pages.setCurrentIndex(TV_PAGE);self.update_nav();return
        if name=='library':
            self.section='library';self.pages.setCurrentIndex(2);self.torrents.show_library();self.update_nav();return
        kind,source=SECTIONS.get(name,SECTIONS['home']);before=(self.filters.kind,self.filters.state()['source'])
        self.section=self.catalog_section=name;self.filters.set_kind(kind);self.filters.set_source(source)
        self.pages.setCurrentIndex(1);self.update_nav()
        if reload and (before!=(kind,source) or (not self.results.count() and not self.search_running)):
            self.search_generation+=1;self.page=1;self.load_results()
    def show_catalog(self):
        self.show_section(self.catalog_section)
    def library_shown(self):
        self.section='library';self.update_nav()
    def show_torrents(self,section='torrents'):
        """Torrent title page opened by a website launch; the header keeps its section lit."""
        if self.pages.currentIndex()==0:self.update_nav();return
        self.section=section;self.pages.setCurrentIndex(2);self.update_nav()
    def focus_search(self):
        if self.pages.currentIndex()!=0:self.search.setFocus(Qt.FocusReason.ShortcutFocusReason);self.search.selectAll()
    def text(self,text,name='',wrap=False):
        x=label(translate(text,self.language),name,wrap);self.bound.append((x,text));return x
    def make_login(self):
        page=QWidget();outer=QHBoxLayout(page);outer.setSpacing(28);outer.setContentsMargins(0,0,0,0)
        self.hero_copy=QWidget();copy=QVBoxLayout(self.hero_copy);copy.setContentsMargins(8,0,8,8);copy.addStretch(4);copy.addWidget(self.text('Ваш личный\nкинотеатр.','hero'));copy.addSpacing(8);copy.addWidget(self.text('Каталог KINOSOTA и просмотр через mpv.\nВойдите аккаунтом сайта и выбирайте кино.','muted',True));copy.addSpacing(10);copy.addWidget(label('Windows · macOS · Linux','hint'));copy.addStretch();outer.addWidget(self.hero_copy,1)
        self.login_card=card=QFrame();card.setObjectName('card');card.setMaximumWidth(480);card.setSizePolicy(QSizePolicy.Policy.Preferred,QSizePolicy.Policy.Maximum);v=QVBoxLayout(card);self.login_layout=v;v.setContentsMargins(24,22,24,22);v.setSpacing(8)
        v.addWidget(self.text('Вход в KINOSOTA','loginTitle'));v.addWidget(self.text('Войдите аккаунтом сайта — подписка не обязательна.','hint',True));v.addSpacing(4)
        self.identity=QLineEdit();self.password=QLineEdit();self.password.setEchoMode(QLineEdit.EchoMode.Password);self.otp=QLineEdit();self.otp.setMaxLength(32)
        for title,field in [('Логин или email',self.identity),('Пароль',self.password),('Код 2FA',self.otp)]:
            l=self.text(title,'fieldLabel');l.setBuddy(field);v.addWidget(l);v.addWidget(field)
        self.remember=QCheckBox();self.remember.setChecked(self.vault_persistent());self.remember.toggled.connect(self.set_remember_session);v.addWidget(self.remember)
        self.login_button=button('',self.login,True);v.addWidget(self.login_button);self.password.returnPressed.connect(self.login);self.otp.returnPressed.connect(self.login)
        self.browser_button=button('',self.start_pair);v.addWidget(self.browser_button)
        self.pair_label=self.text('','hint',True);self.pair_label.hide();v.addWidget(self.pair_label);outer.addWidget(card,1,Qt.AlignmentFlag.AlignVCenter);self.pages.addWidget(page)
    def make_catalog(self):
        page=QWidget();v=QVBoxLayout(page);v.setContentsMargins(0,0,0,0);v.setSpacing(6)
        self.filters=FilterBar(self.language);self.filters.changed.connect(self.filters_changed);self.filters.genresWanted.connect(self.load_genres);v.addWidget(self.filters)
        info=QHBoxLayout();info.setContentsMargins(0,0,0,0);info.setSpacing(4);self.found=QLabel();self.found.setObjectName('found');self.found.setTextFormat(Qt.TextFormat.RichText);info.addWidget(self.found);info.addStretch()
        self.view_group=QButtonGroup(self);self.view_buttons={}
        for mode in ('grid','list'):
            b=QPushButton();b.setObjectName('viewToggle');b.setCheckable(True);b.setIcon(icon(mode,'#aab4be',16,'#11120e'));b.setIconSize(QSize(16,16));b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.clicked.connect(lambda _=False,m=mode:self.set_view(m));self.view_group.addButton(b);self.view_buttons[mode]=b;info.addWidget(b)
        self.view_buttons['grid'].setChecked(True);v.addLayout(info)
        self.search_button=button('Найти',self.new_search,True);self.search_button.hide();self.search.returnPressed.connect(self.new_search)
        self.search_timer=QTimer(self);self.search_timer.setSingleShot(True);self.search_timer.setInterval(250);self.search_timer.timeout.connect(self.new_search);self.search.textEdited.connect(self.schedule_search)
        self.results=PosterGrid(self.api.origin);self.results.title_language=self.title_language;self.results.language=self.language;self.results.itemClicked.connect(self.open_result);self.results.itemActivated.connect(self.open_result);self.results.bookmarkToggled.connect(self.toggle_bookmark);v.addWidget(self.results,1)
        self.play_button=QPushButton(self);self.play_button.hide();self.play_button.setEnabled(False);self.selected_title=QLabel(self);self.selected_title.hide();self.results.currentItemChanged.connect(self.selection)
        self.pages.addWidget(page)
    def set_view(self,mode):
        self.view_buttons[mode].setChecked(True);self.results.set_list_mode(mode=='list')
    def show_found(self,total=None):
        if total is not None:self.found_total=max(0,int(total))
        if self.found_total is None:self.found.setText('');return
        number=f'{self.found_total:,}'.replace(',',',' if self.language=='en' else '\u00a0')
        self.found.setText(f'{escape(translate("Найдено:",self.language))} <span style="color:#ffd400;font-weight:700">{number}</span>')
    def render_pager(self):
        while self.pager_numbers.count():
            widget=self.pager_numbers.takeAt(0).widget()
            if widget is not None:widget.deleteLater()
        for number in page_numbers(self.page,self.total_pages,self.pager_width):
            if number is None:gap=QLabel('…');gap.setObjectName('gap');self.pager_numbers.addWidget(gap);continue
            b=QPushButton(str(number));b.setObjectName('pageButton');b.setCheckable(True);b.setChecked(number==self.page);b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.setAccessibleName(f'{translate("Страница",self.language)} {number}');b.clicked.connect(lambda _=False,n=number:self.go_page(n));self.pager_numbers.addWidget(b)
        loading=self.search_running
        self.prev.setEnabled(not loading and self.page>1);self.next.setEnabled(not loading and self.page<self.total_pages)
        self.pager.setVisible(self.pages.currentIndex()==1 and self.total_pages>1)
    def retranslate(self):
        for widget,text in self.bound:widget.setText(translate(text,self.language))
        for widget,text in [(self.login_button,'Войти'),(self.browser_button,'Войти через аккаунт в браузере  →'),(self.remember,'Запомнить вход в защищённом хранилище ОС'),(self.prev,'← Назад'),(self.next,'Вперёд →')]+[(self.nav[name],text) for name,text in NAV]:widget.setText(translate(text,self.language))
        for widget,text in [(self.identity,'Логин или email'),(self.password,'Пароль'),(self.otp,'Если включена двухфакторная защита'),(self.search,'Поиск фильмов и сериалов...')]:widget.setPlaceholderText(translate(text,self.language));widget.setAccessibleName(translate(text,self.language))
        for widget,text in [(self.avatar,'Мой аккаунт' if self.account.get('username') else 'Настройки'),(self.view_buttons['grid'],'Сетка'),(self.view_buttons['list'],'Список')]:widget.setToolTip(translate(text,self.language));widget.setAccessibleName(translate(text,self.language))
        if self.account.get('username'):self.avatar.setToolTip(self.account['username'])
        self.filters.retranslate(self.language);self.results.language=self.language;self.show_found();self.render_pager()
        self.message.setText(self.message.raw);self.drawer.retranslate(self.language);self.torrents.retranslate(self.language);self.series.retranslate(self.language);self.tv.retranslate(self.language);self.retranslate_tray()
        if hasattr(self,'update_lock') and hasattr(self,'updater'):self.update_lock.retranslate(self.language,self.updater.text(self.language))
        self.refresh_titles();self.adapt_layout()
    def set_language(self,language):
        self.preferences.set('interface_language',language);self.language=language;self.drawer.ui_language.blockSignals(True);self.drawer.ui_language.setCurrentIndex(self.drawer.ui_language.findData(language));self.drawer.ui_language.blockSignals(False);self.retranslate()
    def set_title_language(self,language):
        self.preferences.set('title_language',language);self.title_language=language;self.drawer.title_language.blockSignals(True);self.drawer.title_language.setCurrentIndex(self.drawer.title_language.findData(language));self.drawer.title_language.blockSignals(False);self.refresh_titles()
    def set_remember_session(self,checked):
        checked=bool(checked)
        self.preferences.set_remember_session(checked)
        for box in (self.remember,getattr(self.drawer,'remember_box',None)):
            if box is not None and box.isChecked()!=checked:
                box.blockSignals(True);box.setChecked(checked);box.blockSignals(False)
        if not checked:self.vault.clear()
        elif self.api.token:self.vault.save(self.session_blob())
    def refresh_titles(self):
        self.results.title_language=self.title_language
        for i in range(self.results.count()):
            item=self.results.item(i);title=movie_title(item.data(Qt.ItemDataRole.UserRole),self.title_language);item.setText(title);item.setToolTip(title);item.setData(Qt.ItemDataRole.AccessibleTextRole,title)
        self.selection(self.results.currentItem());self.results.viewport().update();self.torrents.set_title_language(self.title_language);self.series.set_title_language(self.title_language)
    def open_settings(self):
        signed=self.pages.currentIndex()!=0
        self.drawer.signout.setVisible(signed);self.drawer.refresh.setVisible(signed)
        self.drawer.present()
        if signed:self.refresh_account()
    def refresh_account(self):
        if self.drawer.state=='Загружаем аккаунт…':return
        self.drawer.update_account(state='Загружаем аккаунт…')
        def done(data):self.account=dict(data);self.drawer.update_account(data)
        def fail(error):
            if isinstance(error,ApiError) and error.status==401:self.show_error(error)
            else:self.drawer.update_account(state='Не удалось загрузить аккаунт. Повторите.')
        self.work(lambda:self.api.account(),done,fail)
    def adapt_layout(self):
        if not hasattr(self,'torrents'):return
        compact=self.height()<720;self.hero_copy.setVisible(self.width()>=940)
        self.login_layout.setSpacing(5 if compact else 9);self.login_layout.setContentsMargins(22,14 if compact else 24,22,14 if compact else 24)
        signed=self.pages.currentIndex()!=0;width=self.width()
        self.brand.setVisible(not signed or width>=1180)
        narrow=width<1000
        if self.nav_compact!=narrow:
            self.nav_compact=narrow
            for b in self.nav.values():b.setProperty('compact',narrow);b.style().unpolish(b);b.style().polish(b)
        self.search.hint_allowed=width>=1000;self.search.place_hint()
        # Short windows: filters fold into one summary line unless the viewer chose otherwise.
        if not self.filters.user_toggled and self.filters.collapsed!=(self.height()<700):self.filters.set_collapsed(self.height()<700)
        if self.filters.compact!=(self.height()<800):self.filters.set_compact(self.height()<800)
        pager_width=7 if width>=1000 else 5
        if pager_width!=self.pager_width:self.pager_width=pager_width;self.render_pager()
        self.results.resize_tiles()
        if hasattr(self,'suggest') and not self.suggest.isHidden():self.suggest.place(self.search)
    def resizeEvent(self,event):
        super().resizeEvent(event);self.adapt_layout()
        if hasattr(self,'update_lock'):self.update_lock.setGeometry(self.rect())
    def login(self):
        if self.busy:return
        identity=self.identity.text().strip();password=self.password.text();otp=self.otp.text().strip()
        if not identity or not password:self.message.setText('Введите логин и пароль.');return
        self.pair_timer.stop();self.pair=None
        self.busy=True;self.login_button.setEnabled(False);self.message.setText('Проверяем аккаунт…')
        def done(account):self.busy=False;self.login_button.setEnabled(True);self.password.clear();self.otp.clear();self.signed_in(account)
        def fail(e):self.busy=False;self.login_button.setEnabled(True);self.password.clear();self.otp.clear();self.show_error(e)
        self.work(lambda:self.api.login(identity,password,otp),done,fail)
    def signed_in(self,account):
        if not self.remember.isChecked():self.vault.clear()
        self.pair_timer.stop();self.pair=None;self.pair_label.clear();self.section=self.catalog_section;self.pages.setCurrentIndex(1);self.backdrop.set_catalog(True)
        self.account=dict(account);self.drawer.update_account(self.account);self.set_avatar(account.get('username',''));self.message.setText('Вход выполнен. Выберите фильм.')
        if self.remember.isChecked() and not self.vault.save(self.session_blob()):self.message.setText('Вход выполнен. Защищённое хранилище недоступно: сессия останется только в памяти.')
        self.update_nav();self.tv.session_changed();self.tv.autostart_if_enabled();self.new_search()
        if not self.genres:self.load_genres()
        if self.pending_launch:self.redeem_launch()
        self.updater.signed_in=True;QTimer.singleShot(1500,lambda:self.updater.check(quiet=True))  # Quiet: errors stay unspoken.
    def announce_update(self):
        """Once per version: a newer build is ready to install from the settings; lock UI while installing/restarting."""
        u=self.updater
        if u.state=='available' and not u.note and u.version and u.version!=self.announced and self.pages.currentIndex()!=0:
            self.announced=u.version;self.message.setText('Доступно обновление KINOSOTA Player — откройте настройки, раздел «О приложении».')
        self._sync_update_lock()
    def _sync_update_lock(self):
        if not hasattr(self,'update_lock'):return
        locked=self.updater.is_locked;was_locked=self._update_locked;self._update_locked=locked
        if locked:
            if not was_locked:self.stop()
            if self.centralWidget() is not None:self.centralWidget().setEnabled(False)
            if hasattr(self,'shortcut'):self.shortcut.setEnabled(False)
            self.update_lock.show_lock(self.updater.text(self.language),self.language)
        else:
            if self.centralWidget() is not None:self.centralWidget().setEnabled(True)
            if hasattr(self,'shortcut'):self.shortcut.setEnabled(True)
            self.update_lock.hide_lock()
    def _begin_update_restart(self):
        self._update_quitting=True;self.close()
    def set_avatar(self,name):
        name=str(name or '').strip();self.avatar.setText((name[:1] or 'K').upper());self.avatar.setToolTip(name or translate('Мой аккаунт',self.language))
    def load_genres(self):
        """Genre lists for the filter checklist; failure only empties the checklist."""
        if self.genres_loading or self.pages.currentIndex()==0:return
        self.genres_loading=True;self.filters.set_catalog(self.genres,'loading')
        def done(catalog):
            self.genres_loading=False;self.genres=catalog if isinstance(catalog,Genres) else Genres()
            self.filters.set_catalog(self.genres,'ready' if self.genres else 'failed')
        def fail(error):
            self.genres_loading=False;self.filters.set_catalog(self.genres,'failed')
            if isinstance(error,ApiError) and error.status==401:self.show_error(error)
        self.work(lambda:fetch_genres(self.api),done,fail)
    def schedule_search(self,*args):
        self.search_generation+=1;self.search_timer.start()
        if not self.search.text().strip():self.suggest.dismiss()
    def new_search(self):
        self.search_timer.stop();self.search_generation+=1;self.query=self.search.text().strip();self.page=1
        if self.pages.currentIndex() in (2,SERIES_PAGE,TV_PAGE):self.show_section(self.catalog_section,reload=False)  # Header search always searches the catalogue.
        self.load_results()
    def change_page(self,delta):
        self.go_page(self.page+delta)
    def go_page(self,number):
        self.search_generation+=1;self.page=max(1,min(self.total_pages,int(number)));self.load_results()
    def filters_changed(self):
        if self.filters.kind=='movie':self.section=self.catalog_section=SOURCE_SECTION.get(self.filters.state()['source'],'home')
        else:self.section=self.catalog_section='series'  # 0.2.3: any source of series stays in «Сериалы».
        self.update_nav();self.search_generation+=1;self.page=1;self.load_results()
    def catalog_state(self):
        f=self.filters.state()
        return {'kind':self.filters.kind,'source':f['source'],'query':self.query,'genres':f['genres'],'rating':f['rating'],
                'year_from':f['year_from'],'year_to':f['year_to'],'sort':f['sort'],'page':self.page}
    def load_results(self):
        if self.search_running:self.search_queued=True;return
        self.search_running=True;self.search_queued=False
        self.prev.setEnabled(False);self.next.setEnabled(False);self.message.setText('Ищем фильмы…' if self.query else 'Загружаем каталог…')
        state=self.catalog_state();page,query,generation=self.page,self.query,self.search_generation
        sig=signature(state);known=self.totals.get(sig);genres=self.genres
        def current():return generation==self.search_generation and (page,query)==(self.page,self.query)
        def finish():
            self.search_running=False
            if self.search_queued:self.search_queued=False;self.load_results()
            elif current():self.render_pager()
        def done(data):
            if current():
                data=data if isinstance(data,dict) else {}
                if isinstance(data.get('totals'),dict):self.totals={sig:data['totals']}
                self.fill_results(data,state)
            finish()
        def fail(e):
            if current():self.show_error(e)
            finish()
        self.work(lambda:fetch_page(self.api,genres,state,known),done,fail)
    def fill_results(self,data,state):
        self.results.clear();self.total_pages=max(1,int(data.get('total_pages') or 1))
        shown=[]
        for movie in data.get('items') or []:
            if not isinstance(movie,dict):continue
            title=movie_title(movie,self.title_language);item=QListWidgetItem(title);item.setData(Qt.ItemDataRole.UserRole,movie);item.setToolTip(title);item.setData(Qt.ItemDataRole.AccessibleTextRole,title);self.results.addItem(item);shown.append(movie)
            self.results.posters.load(movie.get('poster') or movie.get('poster_url'))
        self.results.scrollToTop();self.show_found(data.get('total',self.results.count()) or 0)
        if self.results.count():self.message.setText('')
        else:self.message.setText('Ничего не найдено. Измените или сбросьте фильтры.' if filtered(state) else 'Ничего не найдено. Попробуйте другое название.')
        # 0.1.8: up to five results under the header search while the viewer is still typing there.
        query=state.get('query') or ''
        if query and state.get('page',1)==1 and self.pages.currentIndex()==1 and self.search.hasFocus() and self.search.text().strip()==query:
            self.suggest.present(self.search,shown[:5],query,data.get('interpreted_as') or '',self.language,self.title_language)
        else:self.suggest.dismiss()
    def open_result(self,*args):
        """Website film → playback; torrent title → its page with quality and voice choice."""
        self.suggest.dismiss()
        item=args[0] if args and isinstance(args[0],QListWidgetItem) else self.results.currentItem()
        movie=item.data(Qt.ItemDataRole.UserRole) if item else None
        if not isinstance(movie,dict):return
        if movie.get('_series'):  # 0.2.3: KINOSOTA Telegram series → seasons and episodes.
            if self.pages.currentIndex()!=1:return
            section=self.section;self.series.return_to=lambda:self.show_section(section,reload=False);self.series.set_back_caption(dict(NAV).get(section))
            self.pages.setCurrentIndex(SERIES_PAGE);self.series.open_series(movie);return
        if movie.get('_source')=='tmdb':
            if self.pages.currentIndex()!=1:return
            section=self.section;self.torrents.return_to=lambda:self.show_section(section,reload=False);self.torrents.back_caption=dict(NAV).get(section)
            self.pages.setCurrentIndex(2);self.torrents.open_title(movie);return
        self.play(item)
    def choose_suggestion(self,index):
        self.suggest.dismiss()
        item=self.results.item(index) if 0<=index<self.results.count() else None
        if item is not None:self.results.setCurrentItem(item);self.open_result(item)
    def eventFilter(self,watched,event):
        # 0.1.8: arrows, Enter and Esc drive the search suggestions; leaving the field closes them.
        if watched is getattr(self,'search',None) and hasattr(self,'suggest'):
            kind=event.type()
            if kind==QEvent.Type.KeyPress and not self.suggest.isHidden():
                key=event.key()
                if key in (Qt.Key.Key_Down,Qt.Key.Key_Up):self.suggest.move_active(1 if key==Qt.Key.Key_Down else -1);return True
                if key in (Qt.Key.Key_Return,Qt.Key.Key_Enter) and self.suggest.active>=0:self.choose_suggestion(self.suggest.active);return True
                if key==Qt.Key.Key_Escape:self.suggest.dismiss();return True
            elif kind==QEvent.Type.FocusOut:self.suggest.dismiss()
        return super().eventFilter(watched,event)
    def toggle_bookmark(self,item):
        """Ribbon on a card: add to / remove from «Кинотека» without opening the title."""
        movie=item.data(Qt.ItemDataRole.UserRole) if item is not None else None
        if not isinstance(movie,dict) or not bookmarkable(movie):return
        key=(movie.get('kind') or 'movie',movie['tmdb_id'])
        if key in self.bookmark_pending:return
        saved=not movie.get('_saved');self.bookmark_pending.add(key);self.set_saved(key,saved)
        def done(_):self.bookmark_pending.discard(key);self.message.setText('Добавлено в кинотеку' if saved else 'Удалено из кинотеки')
        def fail(error):
            self.bookmark_pending.discard(key);self.set_saved(key,not saved);self.show_error(error)
        self.work((lambda:self.api.add_to_library(*key)) if saved else (lambda:self.api.remove_from_library(*key)),done,fail)
    def set_saved(self,key,saved):
        for i in range(self.results.count()):
            item=self.results.item(i);movie=item.data(Qt.ItemDataRole.UserRole)
            if isinstance(movie,dict) and (movie.get('kind') or 'movie',movie.get('tmdb_id'))==key:item.setData(Qt.ItemDataRole.UserRole,{**movie,'_saved':saved})
        self.results.viewport().update()
    def selection(self,item,previous=None):
        self.play_button.setEnabled(bool(item) and not self.busy)
        self.selected_title.setText(movie_title(item.data(Qt.ItemDataRole.UserRole),self.title_language) if item else translate('Выберите фильм',self.language))
    def _warm_in_surface(self,attempt):
        check=getattr(self.engine,'warm_in_surface',None)
        return bool(callable(check) and check(attempt))
    def _present_playback_splash(self,status_text):
        self.splash.set_status(status_text)
        if not self.splash.isVisible() or self.splash.fading() or (self.cinema is not None and self.cinema.phase=='idle'):
            self.splash.present()  # 0.2.4: also a surface rebuilt behind an already visible splash.
        return self.splash.mpv_args()
    def _target_intro(self,meta):
        """Admin «Интро престарта» per environment: player_telegram (catalogue film) / player_torrents (tmdb_id)."""
        if self.cinema is not None:self.cinema.set_intro_target(target_for(meta))
    def _prepare_preroll(self,meta):
        """Ad Studio Pre-roll for this surface, fetched beside the stream: Intro → Pre-roll → film."""
        cinema=self.cinema
        if cinema is None:return
        token=cinema.expect_preroll();api=self.api;generation=self.play_generation
        def tell(ad,event):self.work(lambda:report_ad(api,ad,event),lambda _:None,lambda _:None)
        def done(ad):
            if ad is None or generation!=self.play_generation or self.cinema is not cinema:cinema.cancel_preroll(token);return
            cinema.queue_preroll(token,ad.media_url,duration=ad.duration_sec,on_start=lambda:tell(ad,'impression'),
                                 on_end=lambda kind:tell(ad,'completion') if kind=='completion' else None)
        self.work(lambda:fetch_preroll(api,meta),done,lambda _error:cinema.cancel_preroll(token))
    @Slot(int)
    def _on_fallback_visual(self,generation):
        if not self.closed and generation==self.play_generation and self.splash.isVisible():
            self.splash.fade_out()
    def _should_fallback_prestart(self,attempt=0,force_commercial=False):
        return self.cinema is None and self._cinema_enabled and type(self.engine) is Mpv and (attempt==0 or force_commercial)
    def _stop_lease_safe(self,session_id):
        if not session_id:return
        try:self.api.stop(session_id)
        except Exception:pass
    def _start_fallback_or_direct(self,generation,epoch,meta,resolve_film,*,film_args=(),win_args=(),attempt=0,force_commercial=False,on_cleanup_film=None):
        cancelled=lambda:self.closed or epoch!=self.epoch or generation!=self.play_generation
        if self._should_fallback_prestart(attempt,force_commercial=force_commercial):
            return play_with_fallback_prestart(
                self.engine,
                self.api,
                meta,
                resolve_film,
                film_args=film_args,
                win_args=win_args,
                cancelled=cancelled,
                on_visual_start=lambda:self._fallbackVisual.emit(generation),
                on_cleanup_film=on_cleanup_film,
            )
        reuse=self._last_film if attempt and not self._resume_refresh else None
        if reuse is not None:  # 0.4.11: a reconnect keeps the valid stream URL (a fresh one from attempt 2 / a lease)
            url,payload=reuse,None
            if hasattr(self.api,'warm_stream') and not self._warm_in_surface(attempt):self.api.warm_stream(url,cancelled)
        else:
            resolved=resolve_film() if callable(resolve_film) else resolve_film
            url,payload=resolved if isinstance(resolved,tuple) and len(resolved)==2 else (resolved,None)
        if cancelled():
            if payload is not None and callable(on_cleanup_film):on_cleanup_film(payload)
            raise RuntimeError('Cancelled')
        extra=[*film_args,*win_args]
        try:
            if attempt:resume_engine(self.engine,url,extra,self.resume_point)  # 0.4.11: the one resume path, no stop->present
            elif extra:self.engine.start(url,extra_args=extra)
            else:self.engine.start(url)
            if cancelled():self.engine.stop();raise RuntimeError('Cancelled')
            self._last_film=url
        except Exception:
            if payload is not None and callable(on_cleanup_film):on_cleanup_film(payload)
            raise
        return payload
    def _await_splash_first_frame(self,generation):
        wait=getattr(self.engine,'wait_playback_started',None)
        if not callable(wait):
            self._arm_playback_monitor(generation)
            if self.splash.isVisible():self.splash.fade_out()
            return
        if self.splash.isVisible():self.splash.set_status(BUFFERING)
        def current():return not self.closed and generation==self.play_generation
        def done(result):
            if current():self._arm_playback_monitor(generation)
            if current() and result in ('playing','eof','timeout') and self.splash.isVisible():
                QTimer.singleShot(0, lambda: self.splash.fade_out() if current() and self.splash.isVisible() else None)
        def fail(_error):
            if current():self._arm_playback_monitor(generation)
            if current() and self.engine.alive() and self.splash.isVisible():
                QTimer.singleShot(0, lambda: self.splash.fade_out() if current() and self.splash.isVisible() else None)
        self.work(lambda:wait(cancelled=lambda:not current()),done,fail)
    # ---- 0.4.9: playback resilience (TZ playback-resilience-all-players) ----
    def _begin_launch(self,attempt,resume):
        """A viewer's launch starts a fresh reconnect budget; a reconnect keeps it and remembers where it resumes."""
        if not attempt:self.recovery_budget.reset();self.resume_point=None;self._last_film=None;self.prestart_shown=False
        else:self.resume_point=resume if isinstance(resume,ResumePoint) else self.resume_point
        if attempt and self.resume_point is not None:self.playback_monitor.carry(self.resume_point.operation)
    def _arm_playback_monitor(self,generation):
        """The film is on screen: watch it for a stall. 0.4.11 (DESK-1c): a reconnect's pause, tracks and volume were
        set before the film played (resume flags / the surface's resume mode): no late pause command."""
        if self.closed or generation!=self.play_generation:return
        resume=self.resume_point
        self.playback_monitor.arm(resumed_from=resume.position if resume is not None else None,
                                  operation=resume.operation if resume is not None else None)
    def _watch_playback(self):
        """While the film plays: sample the engine, reconnect a stalled stream, notice an idle external window."""
        monitor=self.playback_monitor
        if monitor.seek_expired():self._playback_ended(None,None,forced=SEEK_TIMEOUT);return  # 0.4.11: managed exit
        if not monitor.armed:return
        self.recovery_budget.healthy(monitor.played_for())
        if monitor.stalled():self._playback_ended(None,None,forced='stall');return
        if monitor.snapshot.idle and monitor.snapshot.position is not None:self._playback_ended(0,'eof',forced='idle');return
        if not monitor.due():return
        engine=self.engine;generation=self.play_generation
        inline=getattr(engine,'samples_inline',None)
        if callable(inline) and inline():monitor.update(read_engine(engine));return
        monitor.busy=True
        def done(values):
            monitor.busy=False
            if generation==self.play_generation and monitor.armed and isinstance(values,dict):monitor.update(values)
        def fail(_error):monitor.busy=False
        self.work(lambda:read_engine(engine),done,fail)
    def _playback_target(self):
        """What is playing now, enough to open it again: (mode, launch data) or None."""
        if self.session and isinstance(self.movie_choice,dict) and self.movie_choice.get('id'):return ('movie',dict(self.movie_choice))
        if not self.torrent_playing:return None
        if self.direct_meta:return ('stream',dict(self.direct_meta))
        if self.episode_choice:return ('episode',dict(self.episode_choice))
        if self.torrent_choice:return ('torrent',dict(self.torrent_choice))
        return None
    def _playback_ended(self,code,reason,forced=None):
        """The film stopped (or stalled): a real end closes, a broken stream reconnects at the same second."""
        monitor=self.playback_monitor;snapshot=monitor.snapshot;budget=self.recovery_budget
        kind=end_kind(code,reason,snapshot,progress=monitor.progress(),stalled=forced=='stall',operation=monitor.operation)
        if forced=='idle' and kind=='early_eof':kind='idle'
        if forced=='lease':kind='lease_lost'  # The server ended the film's lease: a fresh one, same second.
        if forced==SEEK_TIMEOUT or (kind not in NORMAL_ENDS and monitor.seek_expired()):kind=SEEK_TIMEOUT
        target=self._playback_target();mode=target[0] if target else 'unknown'
        if kind not in NORMAL_ENDS and kind!=SEEK_TIMEOUT and target is not None:
            delay=budget.next_delay()
            if delay is not None:
                resume=ResumePoint.after(snapshot,self.resume_point,operation=monitor.operation)
                log_close(mode,kind,code=code,reason=reason,snapshot=snapshot,attempt=budget.used,limit=budget.max_attempts,action='reconnect')
                begin_resume(self.engine,resume)  # 0.4.11 (DESK-1b): the explicit resume mode first: no intro / Pre-roll
                self.stop(keep_splash=True,for_resume=True)
                self._schedule_recovery(target,resume,delay,refresh=budget.refresh() or kind=='lease_lost');return
            log_close(mode,kind,code=code,reason=reason,snapshot=snapshot,attempt=budget.used,limit=budget.max_attempts,action='give_up')
        elif kind==SEEK_TIMEOUT:
            log_close(mode,kind,code=code,reason=reason,snapshot=snapshot,attempt=budget.used,limit=budget.max_attempts,action='give_up')
            self.stop()
            self.message.setText('Не удалось перемотать: источник не ответил за %d с. Проверьте соединение и повторите позднее.'%int(SEEK_LIMIT_S))
            return
            log_close(mode,kind,code=code,reason=reason,snapshot=snapshot,attempt=budget.used,limit=budget.max_attempts,action='give_up')
        else:
            log_close(mode,kind,code=code,reason=reason,snapshot=snapshot,attempt=budget.used,limit=budget.max_attempts,action='close')
        movie=self.playing_movie
        self.stop()
        self._finish_playback(target,kind not in NORMAL_ENDS,movie)
    def _finish_playback(self,target,failed,movie=''):
        if not failed:self.message.setText('Воспроизведение завершено.');return
        if movie:  # A KINOSOTA film that could not be played (again): was it removed from the site?
            self.message.setText('Проверяем доступность фильма…')
            generation=self.play_generation
            def done(result):
                if generation!=self.play_generation:return
                self.message.setText('Фильм больше недоступен на сайте. Попробуйте позднее — возможно, он появится снова.' if result.get('state')=='unavailable' else 'Не удалось воспроизвести видео. Проверьте соединение и повторите позднее.')
            def fail(error):
                if generation==self.play_generation:self.show_error(error)
            self.work(lambda:self.api.request('POST','/playback/diagnose',{'movie_id':movie}),done,fail);return
        if target is not None and target[0]=='stream':self.surface()
        self.message.setText('Не удалось воспроизвести видео. Проверьте соединение и повторите позднее.')
    def _schedule_recovery(self,target,resume,delay,refresh=False):
        self.resume_point=resume
        self.playback_monitor.carry(resume.operation)  # 0.4.11: a seek keeps its deadline across the reconnect
        self.message.setText('Связь с медиапотоком прервалась — переподключаемся…')
        if hasattr(self,'splash'):self._present_playback_splash('Переподключаем медиапоток…')
        generation=self.play_generation;attempt=max(1,self.recovery_budget.used)
        def fire():
            if self.closed or generation!=self.play_generation:return
            if self.playback_monitor.seek_expired():self._playback_ended(None,None,forced=SEEK_TIMEOUT);return
            self._resume_refresh=bool(refresh) or target[0]=='movie'  # a film lease was released: a fresh one
            self._resume_target(target,attempt,resume,refresh)
        self._recovery_job=fire;self.recovery_timer.start(max(0,int(delay*1000)))
    def _run_recovery(self):
        job=self._recovery_job;self._recovery_job=None
        if callable(job):job()
    def _fresh_stream_target(self,meta):
        """A site launch ticket that failed again: ask for a fresh one (torrent ticket / film lease) when signed in."""
        if not getattr(self.api,'token',''):return None
        if meta.get('kind') in ('movie','tv') and type(meta.get('tmdb_id')) is int:
            prefs={key:meta.get(key) for key in ('source_id','season','episode','audio_lang','audio_track')}
            return ('torrent',{'kind':meta['kind'],'tmdb_id':meta['tmdb_id'],**prefs,'title':str(meta.get('title') or 'KINOSOTA')})
        movie_id=meta.get('movie_id')
        if meta.get('kind')=='movie' and isinstance(movie_id,str) and movie_id.strip():
            return ('movie',{'id':movie_id.strip(),**{key:meta.get(key) for key in ('title','original_title','title_en','year','poster')}})
        return None
    def _resume_target(self,target,attempt,resume,refresh=False):
        mode,item=target
        if mode=='stream' and (refresh or stream_expired(item)):  # The launch ticket lives two hours.
            fresh=self._fresh_stream_target(item)
            if fresh is not None:mode,item=fresh
        if mode=='movie':self.start_movie(item,force=True,attempt=attempt,resume=resume)
        elif mode=='episode':self.play_episode(item,attempt=attempt,resume=resume)
        elif mode=='torrent':self.play_torrent(item,force=True,attempt=attempt,resume=resume)
        elif mode=='stream':self.play_stream(item,attempt,resume=resume)
    def _recovery_failed(self,error,target,resume):
        """A reconnect could not even start (network, node, 5xx, a slot still held): it counts, the next one follows."""
        if not recovery_retryable(error):return False
        budget=self.recovery_budget;delay=budget.next_delay()
        if delay is None:return False
        log_close(target[0],'reconnect_failed',snapshot=Snapshot(position=getattr(resume,'position',None)),attempt=budget.used,
                  limit=budget.max_attempts,action='reconnect',detail=type(error).__name__+' '+str(getattr(error,'status','') or ''))
        self.stop(keep_splash=True)
        self._schedule_recovery(target,resume,delay,refresh=True);return True
    def cancel_splash_playback(self):
        self.pending_launch=''
        self.splash.hide_now()
        self.busy=False
        self.torrent_starting=False
        self.start_timer.stop()
        self.play_button.setEnabled(bool(self.results.currentItem()))
        self.stop()
        if hasattr(self,'torrents'):self.torrents.render()
        self.message.setText('Запуск отменён.')
    def _adopt_cinema(self,surface):
        self.engine=CinemaEngine(surface)
        surface.failed.connect(lambda reason='',surface=surface:self.cinema_failed(reason,surface))
        surface.view.frameReady.connect(self._cinema_healthy)
    def _cinema_healthy(self,_name=''):
        self.cinema_recovery.healthy()
    def cinema_failed(self,_reason='',surface=None):
        """libmpv / OpenGL broke: this launch continues in the external mpv window; the next one rebuilds the surface."""
        failed=self.cinema
        if surface is not None and surface is not failed:return  # A retired surface: already replaced.
        reason=str(_reason or getattr(failed,'failure','') or 'unknown')
        film_was_loading=failed is not None and failed.film_exit_code()==2
        log.warning('Cinema surface failed: %s. This launch continues in the external mpv window; '
                    'the next launch rebuilds the surface (intro and pre-roll).',reason)
        external=Mpv();old=self.engine
        if isinstance(old,CinemaEngine):old.fallback=external  # A start already on its way goes there too.
        self.cinema=None;self.engine=external
        if failed is not None:
            self._cinema_pre_film_failure=failed.phase in ('idle','intro','warmup')
            self.prestart_shown=self.prestart_shown or bool(getattr(failed,'prestart_seen',False))
            self.cinema_recovery.failed(reason);self._retired_cinemas.append(failed)
            # The film was already loading in the surface: check_process replays this launch externally.
            self._cinema_relaunch=film_was_loading and (self.torrent_playing or bool(self.session) or self.busy)
    def _dispose_retired_cinemas(self):
        retired,self._retired_cinemas=self._retired_cinemas,[]
        for surface in retired:retire_surface(surface)
    def _ensure_cinema(self):
        """0.2.4: before a new launch, replace a surface that failed earlier in this session. True when rebuilt."""
        if not self._cinema_enabled or self.closed:return False
        current=self.cinema
        if current is not None:
            if current.phase!='unavailable':return False
            self.cinema_failed(current.failure,current)  # Failed without a delivered signal: same bookkeeping.
        if not self.cinema_recovery.may_rebuild():
            if self.cinema_recovery.pending:
                log.warning('Cinema surface failed %d times in a row (%s); external mpv window until the cool-down ends',
                            self.cinema_recovery.failures,self.cinema_recovery.last_reason)
            return False
        reason=cinema_module.unavailable_reason()
        if reason:
            log.warning('Cinema surface cannot be rebuilt: %s',reason);return False
        surface=create_surface()
        if surface is None:return False
        self._dispose_retired_cinemas()
        self.cinema=surface;self.splash.set_cinema(surface);self._adopt_cinema(surface)
        self.cinema_recovery.rebuilt()
        log.warning('Cinema surface rebuilt after an earlier failure (%s): intro and pre-roll are back',
                    self.cinema_recovery.last_reason)
        return True
    def _relaunch_externally(self):
        """0.2.4: the surface broke while this film was loading in it: the same launch replays in external mpv."""
        meta,episode,choice,attempt=self.direct_meta,self.episode_choice,self.torrent_choice,self.torrent_attempt
        movie=dict(self.movie_choice or {}) if self.session else None
        # 0.4.11 (T11): a surface that broke after this viewing's intro / Pre-roll reached the screen never replays them.
        pre_film=self._cinema_pre_film_failure and not self.prestart_shown;self._cinema_pre_film_failure=False
        next_attempt=attempt if pre_film else attempt+1
        log.warning('Replaying the current launch in the external mpv window after the cinema surface failure')
        self.stop(keep_splash=True)
        if movie and movie.get('id'):self.start_movie(movie,force=True,recover_cinema=False,force_commercial=pre_film)
        elif meta:self.play_stream(meta,next_attempt,recover_cinema=False,force_commercial=pre_film)
        elif episode:self.play_episode(episode,attempt=next_attempt,recover_cinema=False,force_commercial=pre_film)
        elif choice:self.play_torrent(choice,force=True,attempt=next_attempt,recover_cinema=False,force_commercial=pre_film)
        else:self.splash.hide_now();self.message.setText('Не удалось воспроизвести видео. Проверьте соединение и повторите позднее.')
    def sync_splash_window(self,mode):
        command=getattr(self.engine,'command',None)
        if not self.splash.isVisible() or not callable(command) or not self.engine.alive():return
        rect,ratio=self.splash.target_geometry(mode),self.splash.device_ratio()
        def apply():
            try:
                if mode=='full':command(['set_property','fullscreen',True])
                else:
                    command(['set_property','fullscreen',False])
                    command(['set_property','geometry',geometry_text(rect,ratio)])
            except Exception:pass
        self.work(apply,lambda _:None,lambda _:None)
    def play(self,*args):
        item=args[0] if args and isinstance(args[0],QListWidgetItem) else self.results.currentItem()
        if not item or self.busy:return
        self.results.setCurrentItem(item);self.start_movie(item.data(Qt.ItemDataRole.UserRole))
    def start_movie(self,movie,force=False,recover_cinema=True,force_commercial=True,attempt=0,resume=None):
        """KINOSOTA film (catalogue card or website launch): lease → mpv → heartbeat.

        0.4.9: ``attempt`` > 0 is a reconnect after the stream broke: the old lease is finished first (no false
        CONCURRENT_STREAM_LIMIT), a fresh lease / media URL is taken, and the film resumes at ``resume`` without
        intro or Pre-roll in the window it already has."""
        if self.busy and not force:return
        self.stop(release=False,keep_splash=True,for_resume=bool(attempt));self.busy=True;self.play_button.setEnabled(False);self.message.setText('Переподключаемся…' if attempt else 'Открываем фильм…')
        self._begin_launch(attempt,resume)
        if recover_cinema and not attempt:self._ensure_cinema()
        ad_meta={'kind':'movie','movie_id':movie.get('id')}  # A KINOSOTA catalogue film is a Telegram stream.
        self._target_intro(ad_meta)
        win_args=self._present_playback_splash('Переподключаем медиапоток…' if attempt else 'Подготовка фильма…')
        if not attempt:self._prepare_preroll(ad_meta)  # A reconnect never replays the ad.
        epoch=self.epoch;generation=self.play_generation
        film_args=resume_args(self.resume_point if attempt else None)
        def resolve():
            # Finish our previous lease before asking for another stream slot.
            self.release_pending()
            if self.closed or epoch!=self.epoch or generation!=self.play_generation:raise RuntimeError('Cancelled')
            session=self.api.start(movie['id'])
            return session['media_url'],session
        def start():
            return self._start_fallback_or_direct(
                generation,epoch,ad_meta,resolve,
                film_args=film_args,win_args=win_args,attempt=attempt,force_commercial=force_commercial and not attempt,
                on_cleanup_film=lambda sess:self._stop_lease_safe((sess or {}).get('session_id')),
            )
        def done(result):
            session=result.film_payload if isinstance(result,FallbackResult) else result
            if isinstance(result,FallbackResult) and result.aborted_by_viewer:
                if session and session.get('session_id'):self.work(lambda:self._stop_lease_safe(session['session_id']),fail=lambda e:None)
                if generation==self.play_generation:
                    self.busy=False;self.play_button.setEnabled(True);self.splash.hide_now();self.message.setText('Воспроизведение завершено.')
                return
            if generation!=self.play_generation:
                if session and session.get('session_id'):self.work(lambda:self.api.stop(session['session_id']),fail=lambda e:None)
                return
            self.busy=False;self.play_button.setEnabled(True);self.session=session['session_id'];self.playing_movie=movie['id'];self.movie_choice=dict(movie);self.lease_timer.start(max(5,session.get('heartbeat_interval_seconds',20))*1000);self.message.setText('Воспроизводится: '+movie_title(movie,self.title_language))
            self._await_splash_first_frame(generation)
        def fail(e):
            if generation!=self.play_generation:return
            if attempt and self._recovery_failed(e,('movie',dict(movie)),self.resume_point):return
            self.busy=False;self.play_button.setEnabled(True);self.splash.hide_now();self.show_error(e)
        self.work(start,done,fail)
    def pause(self):
        if self.engine.alive():self.work(lambda:self.engine.command(['cycle','pause']))
    def release_pending(self):
        # One API lock serializes stop/start with heartbeat; never end another user's lease.
        with self.api.lock if hasattr(self.api,'lock') else __import__('contextlib').nullcontext():
            for sid in list(self.pending_stops):
                self.api.stop(sid)
                if sid in self.pending_stops:self.pending_stops.remove(sid)
    def stop(self,release=True,keep_splash=False,for_resume=False):
        if hasattr(self,'series'):self.series.set_busy(False)
        self.play_generation+=1;self._cinema_relaunch=False;self.busy=False;self.torrent_playing=False;self.torrent_starting=False;self.direct_meta=None;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.pending_beat=False
        self.lease_timer.stop();sid=self.session;self.session='';self.playing_movie=''
        # 0.4.11 (DESK-1b): a reconnect never stops the in-window film core (no stop_film -> present -> intro); it is
        # reloaded in place by resume_engine(). An external window is closed as before.
        if not (for_resume and resumes_in_place(self.engine)):self.engine.stop()
        if hasattr(self,'playback_monitor'):self.playback_monitor.reset();self.recovery_timer.stop();self._recovery_job=None
        if not keep_splash and hasattr(self,'splash') and self.splash.isVisible() and not self.splash.fading():self.splash.hide_now()
        if sid:self.pending_stops.append(sid)
        if release and self.pending_stops:self.work(self.release_pending,fail=lambda e:None)
    def beat(self):
        if not self.session or self.pending_beat:return
        self.pending_beat=True;sid=self.session
        def done(result):
            self.pending_beat=False
            # 0.4.9: a lapsed lease (e.g. after a network gap) is renewed at the same second, never a closed film.
            if self.session==sid and not result.get('ok'):self._playback_ended(None,None,forced='lease')
        def fail(e):
            self.pending_beat=False
            if self.session!=sid:return
            # 0.4.9: one lost heartbeat (network, 5xx, 429) never closes the film: the next beat retries, and a
            # lease that lapsed meanwhile is renewed by the answer above or by the stream reconnect.
            if recovery_retryable(e):log.warning('Playback heartbeat failed (%s); the film keeps playing',type(e).__name__);return
            self.stop();self.show_error(e)
        self.work(lambda:self.api.heartbeat(sid),done,fail)
    def check_process(self):
        if self._cinema_relaunch and (self.torrent_playing or self.session) and not self.engine.alive():
            self._cinema_relaunch=False;self._relaunch_externally();return
        if not (self.torrent_playing or self.session):return
        # 0.4.9: no «120 s since start» window and no trust in a plain end-of-file: mpv reports a dropped media
        # connection as EOF, so the last known position decides between the end of the film and a reconnect.
        if self.engine.alive():self._watch_playback();return
        self._playback_ended(self.engine.exit_code(),engine_end_reason(self.engine))
    def show_error(self,error):
        if isinstance(error,ApiError):
            self.message.setText(str(error))
            if error.status==401:
                self.api.token='';self.api.refresh_token=''
                self.epoch+=1;self.search_timer.stop();self.search_generation+=1;self.search_running=False;self.search_queued=False;self.pair_timer.stop();self.pair=None;self.pending_poll=False;self.login_button.setEnabled(True);self.drawer.dismiss();self.account={};self.drawer.update_account({});self.results.posters.clear();self.results.clear();self.password.clear();self.otp.clear();self.vault.clear();self.stop();self.tv.session_changed();self.torrents.reset();self.series.reset();self.clear_catalog();self.pages.setCurrentIndex(0);self.backdrop.set_catalog(False);self.message.setText(str(error) if error.code in DESKTOP_SESSION_ERRORS else 'Срок действия сессии истек. Пожалуйста, войдите снова.');self.identity.setFocus()
        elif isinstance(error,RuntimeError) and str(error) and str(error)!='Cancelled':self.message.setText(str(error))
        else:self.message.setText('Не удалось выполнить действие. Проверьте установку mpv и соединение.')
    def logout(self):
        self.drawer.dismiss();self.account={};self.drawer.update_account({});self.updater.signed_in=False;self.updater.cancel()
        self.search_timer.stop();self.search_generation+=1;self.search_running=False;self.search_queued=False;self.results.posters.clear();self.epoch+=1;self.busy=False;self.pending_beat=False;self.pending_poll=False;self.login_button.setEnabled(True)
        self.stop();self.tv.session_changed();self.pair_timer.stop();self.vault.clear();self.pending_launch='';self.torrents.reset();self.series.reset();self.clear_catalog();self.pages.setCurrentIndex(0);self.backdrop.set_catalog(False);self.results.clear()
        self.work(self.api.logout,lambda _:self.message.setText('Вы вышли из аккаунта. Сайт также может запросить повторный вход.'))
    def clear_catalog(self):
        """Signed out: forget this account's pages, totals and bookmarks; keep the viewer's filters."""
        self.filters.genre_timer.stop();self.totals={};self.genres_loading=False;self.bookmark_pending.clear();self.found_total=None;self.show_found()
        self.page=1;self.total_pages=1;self.query='';self.search.clear();self.avatar.setText('K');self.avatar.setToolTip(translate('Настройки',self.language));self.render_pager()
    def start_pair(self):
        if self.busy:return
        self.epoch+=1
        self.pair_timer.stop();self.pair=None
        def done(data):
            self.pair=data['device_code'];self.pair_until=time.monotonic()+data['expires_in'];self.message.setText('Подтвердите вход во вкладке браузера — приложение откроет каталог само…')
            # The viewer's own running browser (its signed-in session): one click on the site, no password.
            if not open_url(data['verification_uri']):self.message.setText('Откройте в браузере: '+data['verification_uri'])
            self.pair_timer.start()
        self.work(self.api.pair_start if hasattr(self.api,'pair_start') else (lambda:self.api.request('POST','/desktop/pairing/start',{})),done)
    def poll_pair(self):
        if not self.pair:return
        if time.monotonic()>self.pair_until:self.pair_timer.stop();self.pair=None;self.message.setText('Время подтверждения истекло. Повторите вход через браузер.');return
        if self.pending_poll:return
        self.pending_poll=True;code=self.pair
        def done(data):
            self.pending_poll=False
            if code!=self.pair:return
            if data.get('status')=='authorized':
                self.pair_timer.stop()
                if not getattr(self.api,'refresh_token',''):self.api.token=data['access_token']
                self.work(self.api.access,self.signed_in)
        def fail(e):self.pending_poll=False;self.pair_timer.stop();self.show_error(e)
        self.work((lambda:self.api.pair_exchange(code)) if hasattr(self.api,'pair_exchange') else (lambda:self.api.request('POST','/desktop/pairing/exchange',{'device_code':code})),done,fail)
    def play_torrent(self,choice,force=False,attempt=0,recover_cinema=True,force_commercial=False,resume=None):
        """Torrent title from the «Торренты» page or a website launch: ticket → mpv (--alang)."""
        if self.busy and not force:return
        self.stop(release=False,keep_splash=True,for_resume=bool(attempt));self.busy=True;self.play_button.setEnabled(False)
        self._begin_launch(attempt,resume)
        title=str(choice.get('title') or 'KINOSOTA');self.message.setText('Переподключаемся…' if attempt else 'Открываем фильм…')
        if not attempt and recover_cinema:self._ensure_cinema()  # A reconnect keeps the window it has.
        self._target_intro(choice)
        win_args=self._present_playback_splash('Переподключаем медиапоток…' if attempt else 'Подготовка фильма…')
        if not attempt or force_commercial:self._prepare_preroll(choice)  # A reconnect never replays the ad.
        self.torrent_starting=True;self.start_timer.start()
        epoch=self.epoch;generation=self.play_generation
        def cancelled():return self.closed or epoch!=self.epoch or generation!=self.play_generation
        film_args=[*audio_args(choice.get('audio_lang'),choice.get('audio_track')),*media_title_args(title),*resume_args(self.resume_point if attempt else None)]
        def resolve():
            self.release_pending()
            if cancelled():raise RuntimeError('Cancelled')
            ticket=self.api.torrent_ticket(choice['kind'],choice['tmdb_id'],choice.get('source_id'),choice.get('season'),choice.get('episode'))
            if cancelled():raise RuntimeError('Cancelled')
            # 0.1.8: wake the stream first: a cold torrent may need up to a minute for its first bytes.
            # 0.2.9: not under the cinema surface on the first attempt: libmpv opens the stream at once (warm_in_surface).
            if hasattr(self.api,'warm_stream') and not self._warm_in_surface(attempt):self.api.warm_stream(ticket['stream_url'],cancelled)
            if cancelled():raise RuntimeError('Cancelled')
            return ticket['stream_url'],ticket
        def start():
            return self._start_fallback_or_direct(
                generation,epoch,choice,resolve,
                film_args=film_args,win_args=win_args,attempt=attempt,force_commercial=force_commercial,
            )
        def done(result):
            if generation!=self.play_generation:return
            if isinstance(result,FallbackResult) and result.aborted_by_viewer:
                self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.splash.hide_now();self.message.setText('Воспроизведение завершено.');return
            self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.torrent_playing=True
            self.torrent_choice=dict(choice);self.episode_choice=None;self.torrent_started=time.monotonic();self.torrent_attempt=attempt
            episode=f" · S{choice['season']:02d}E{choice['episode']:02d}" if type(choice.get('season')) is int and type(choice.get('episode')) is int else ''
            self.message.setText('Воспроизводится: '+title+episode)
            self._await_splash_first_frame(generation)
        def fail(error):
            if generation!=self.play_generation:return
            if attempt and self._recovery_failed(error,('torrent',dict(choice)),self.resume_point):return
            self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.splash.hide_now();self.show_error(error)
        self.work(start,done,fail)
    def play_episode(self,choice,attempt=0,recover_cinema=True,force_commercial=False,resume=None):
        """0.2.3: KINOSOTA Telegram series episode → /series_playback/start → mpv, with the intro and
        Pre-roll prestart of a KINOSOTA film. The series flow has no lease; a dropped first connection is
        retried with a fresh URL like a torrent stream (check_process)."""
        series=choice.get('series') or {};episode=choice.get('episode') or {}
        if not episode.get('id'):return
        if self.busy and not attempt:return
        self.stop(release=False,keep_splash=True,for_resume=bool(attempt));self.busy=True;self.play_button.setEnabled(False);self.series.set_busy(True)
        self._begin_launch(attempt,resume)
        name=movie_title(series,self.title_language) if series else 'KINOSOTA'
        season=choice.get('season');number=episode.get('episode_number')
        mark=f" · S{season:02d}E{number:02d}" if type(season) is int and type(number) is int else ''
        title=name+mark;label=episode_label(episode,lambda text:translate(text,self.language))
        self.message.setText('Переподключаемся…' if attempt else 'Открываем серию…')
        if not attempt and recover_cinema:self._ensure_cinema()
        ad_meta={'kind':'episode','id':episode['id']}  # A Telegram episode: player_telegram intro and ad plan.
        self._target_intro(ad_meta)
        win_args=self._present_playback_splash('Переподключаем медиапоток…' if attempt else 'Подготовка серии…')
        if not attempt or force_commercial:self._prepare_preroll(ad_meta)  # A reconnect never replays the ad.
        self.torrent_starting=True;self.start_timer.start()
        epoch=self.epoch;generation=self.play_generation
        def cancelled():return self.closed or epoch!=self.epoch or generation!=self.play_generation
        film_args=[*media_title_args(f'{title} — {label}' if label else title),*resume_args(self.resume_point if attempt else None)]
        def resolve():
            if cancelled():raise RuntimeError('Cancelled')
            data=self.api.start_series_playback(episode['id'])
            return data['media_url'],data
        def start():
            return self._start_fallback_or_direct(
                generation,epoch,ad_meta,resolve,
                film_args=film_args,win_args=win_args,attempt=attempt,force_commercial=force_commercial,
            )
        def done(result):
            if generation!=self.play_generation:return
            if isinstance(result,FallbackResult) and result.aborted_by_viewer:
                self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.series.set_busy(False);self.splash.hide_now();self.message.setText('Воспроизведение завершено.');return
            self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.series.set_busy(False)
            self.torrent_playing=True;self.torrent_choice=None;self.direct_meta=None;self.episode_choice=dict(choice)
            self.torrent_started=time.monotonic();self.torrent_attempt=attempt
            self.message.setText('Воспроизводится: '+title)
            self._await_splash_first_frame(generation)
        def fail(error):
            if generation==self.play_generation:
                if attempt and self._recovery_failed(error,('episode',dict(choice)),self.resume_point):return
                self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.series.set_busy(False)
                self.splash.hide_now();self.show_error(error)
        self.work(start,done,fail)
    def slow_start(self):
        if self.torrent_starting:self.message.setText('Подготавливаем поток… Первый запуск может занять до минуты.')
    def play_stream(self,meta,attempt=0,recover_cinema=True,force_commercial=False,resume=None):
        """Start the ticket returned by /desktop-launch/{id}/open without signing in or requesting another ticket."""
        url=stream_of(meta)
        if not url:
            self.launch_opened(meta);return
        self.stop(release=False,keep_splash=True,for_resume=bool(attempt));self.busy=True;self.play_button.setEnabled(False)
        self._begin_launch(attempt,resume)
        title=str(meta.get('title') or 'KINOSOTA')
        self.message.setText('Переподключаемся…' if attempt else 'Открываем фильм…')
        if not attempt and recover_cinema:self._ensure_cinema()
        self._target_intro(meta)
        win_args=self._present_playback_splash('Переподключаем медиапоток…' if attempt else 'Подготовка фильма…')
        if not attempt or force_commercial:self._prepare_preroll(meta)
        self.torrent_starting=True;self.start_timer.start()
        epoch=self.epoch;generation=self.play_generation
        def cancelled():return self.closed or epoch!=self.epoch or generation!=self.play_generation
        film_args=[*launch_args(meta),*resume_args(self.resume_point if attempt else None)]
        def resolve():
            if hasattr(self.api,'warm_stream') and not self._warm_in_surface(attempt):self.api.warm_stream(url,cancelled)
            if cancelled():raise RuntimeError('Cancelled')
            return url
        def start():
            return self._start_fallback_or_direct(
                generation,epoch,meta,resolve,
                film_args=film_args,win_args=win_args,attempt=attempt,force_commercial=force_commercial,
            )
        def done(result):
            if generation!=self.play_generation:return
            if isinstance(result,FallbackResult) and result.aborted_by_viewer:
                self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()));self.splash.hide_now();self.message.setText('Воспроизведение завершено.');return
            self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()))
            self.torrent_playing=True;self.torrent_choice=None;self.episode_choice=None;self.direct_meta=dict(meta);self.torrent_started=time.monotonic();self.torrent_attempt=attempt
            self.message.setText('Воспроизводится: '+title)
            self._await_splash_first_frame(generation)
        def fail(error):
            if generation==self.play_generation:
                if attempt and self._recovery_failed(error,('stream',dict(meta)),self.resume_point):return
                self.busy=False;self.torrent_starting=False;self.start_timer.stop();self.play_button.setEnabled(bool(self.results.currentItem()))
                self.splash.hide_now()
                self.direct_meta=None;self.surface();self.message.setText(DirectPlayer._explain(error))
        self.work(start,done,fail)
    def surface(self):
        """Bring the full app forward only when an error or legacy fallback needs attention."""
        if self.isMinimized():self.showNormal()
        else:self.show()
        self.raise_();self.activateWindow()
    def open_link(self,link):
        """kinosota://watch?launch=<uuid> from the website «▶ Смотреть» button."""
        if self.closed or self.updater.is_locked:return
        launch=parse_launch(link)
        if not launch:
            self.surface();self.message.setText('Ссылка из браузера не распознана. Нажмите «Смотреть» на сайте ещё раз.');return
        self.splash.set_mode(parse_mode(link),animate=False)
        self.pending_launch=launch
        self.redeem_launch()
    def redeem_launch(self):
        launch=self.pending_launch;self.pending_launch=''
        if not launch:return
        self.stop(release=False,keep_splash=True)
        self._ensure_cinema()
        self._present_playback_splash('Открываем фильм с сайта…')
        self.message.setText('Открываем фильм с сайта…')
        generation=self.play_generation
        def done(meta):
            if generation!=self.play_generation:return
            self.launch_opened(meta)
        def fail(error):
            if generation!=self.play_generation:return
            self.splash.hide_now()
            self.surface()
            if isinstance(error,ApiError) and error.status==401:self.pending_launch=launch;self.show_error(error)
            elif isinstance(error,ApiError) and error.status==404 and 'недоступен' in str(error):self.message.setText(str(error))
            elif isinstance(error,ApiError) and error.status==404:self.message.setText('Этот запуск создан другим аккаунтом. Войдите в приложение тем же аккаунтом, что и на сайте.')
            elif isinstance(error,ApiError) and error.status==410:self.message.setText('Ссылка устарела. Нажмите «Смотреть» на сайте ещё раз.')
            elif isinstance(error,ApiError) and error.status==403:self.message.setText('Для просмотра торрентов нужна подписка PRO.')
            elif isinstance(error,ApiError) and error.code=='DESKTOP_DEVICE_LIMIT_REACHED':self.pending_launch=launch;self.message.setText(str(error))
            elif isinstance(error,ApiError) and error.status==409:self.message.setText('Источник ещё готовится. Попробуйте открыть фильм чуть позже.')
            else:self.show_error(error)
        self.work(lambda:self.api.open_launch(launch),done,fail)
    def launch_opened(self,meta):
        if not isinstance(meta,dict):
            self.splash.hide_now();self.surface();self.message.setText('Не удалось открыть фильм с сайта. Нажмите «Смотреть» ещё раз.');return
        # New backends return the stream ticket with the single-use grant: no account/page/ticket round trip.
        if stream_of(meta):
            self.play_stream(meta,0);return
        self.surface()
        movie_id=meta.get('movie_id')
        is_catalog_movie=isinstance(movie_id,str) and bool(movie_id.strip()) and meta.get('kind')=='movie'
        is_torrent=meta.get('kind') in ('movie','tv') and type(meta.get('tmdb_id')) is int
        if not is_catalog_movie and not is_torrent:
            self.splash.hide_now();self.message.setText('Не удалось открыть фильм с сайта. Нажмите «Смотреть» ещё раз.');return

        # A valid website launch is the authorization grant. Replace an absent,
        # expired or stale local session and persist only through the OS vault.
        token=meta.get('access_token')
        if isinstance(token,str) and token.strip():
            # 0.4.3: a PC session (refresh token) adopted from the link is kept; a plain
            # token from the link never replaces this PC's own long-lived session.
            if not getattr(self.api,'refresh_token','') or meta.get('refresh_token'):self.api.token=token
            self.remember.setChecked(True)
            if self.pages.currentIndex()==0:
                self.signed_in({})
            else:
                self.vault.save(self.session_blob())

        if is_catalog_movie:
            # A KINOSOTA film the browser could not decode: same lease as a catalogue card.
            self.start_movie({'id':movie_id.strip(),**{key:meta.get(key) for key in ('title','original_title','title_en','year','poster')}},force=True);return
        prefs={key:meta.get(key) for key in ('source_id','season','episode','audio_lang','audio_track')}
        section='series' if meta['kind']=='tv' else 'torrents'
        self.show_torrents(section);self.torrents.back_caption=dict(NAV).get(section);self.torrents.open_title(meta,prefs);self.torrents.return_to=lambda:self.show_section(section)
        self.play_torrent({'kind':meta['kind'],'tmdb_id':meta['tmdb_id'],**prefs,'title':movie_title(meta,self.title_language)},force=True)
    # ---- 0.3.0: TV bridge in the tray, sleep lock only while a TV plays ----
    def tray_available(self):return QSystemTrayIcon.isSystemTrayAvailable()
    def ensure_tray(self):
        if self.tray is not None or not self.tray_available():return self.tray
        tray=QSystemTrayIcon(QIcon(str(ASSET)),self);menu=QMenu()
        self.tray_open=menu.addAction('');self.tray_status=menu.addAction('');self.tray_status.setEnabled(False);self.tray_stop=menu.addAction('');menu.addSeparator();self.tray_quit=menu.addAction('')
        self.tray_open.triggered.connect(lambda _=False:self.show_from_tray());self.tray_stop.triggered.connect(lambda _=False:self.stop_tv_bridge());self.tray_quit.triggered.connect(lambda _=False:self.quit_app())
        tray.setContextMenu(menu);self.tray_menu=menu;self.tray=tray
        tray.activated.connect(lambda reason:self.show_from_tray() if reason in (QSystemTrayIcon.ActivationReason.Trigger,QSystemTrayIcon.ActivationReason.DoubleClick) else None)
        self.retranslate_tray();tray.setToolTip('KINOSOTA Player');tray.show();return tray
    def retranslate_tray(self):
        if self.tray is None or not hasattr(self,'tray_status'):return
        self.tray_open.setText(translate('Открыть KINOSOTA Player',self.language));self.tray_stop.setText(translate('Остановить ТВ-мост',self.language));self.tray_quit.setText(translate('Выйти из приложения',self.language))
        self.update_tray_status()
    def update_tray_status(self):
        if self.tray is None or not hasattr(self,'tray_status'):return
        if self.tv_bridge.running:self.tray_status.setText('%s · %s: %d'%(translate('ТВ-мост: запущен',self.language),translate('подключений',self.language),self.tv_bridge.active_connections))
        else:self.tray_status.setText(translate('ТВ-мост: остановлен',self.language))
    def hide_tray(self):
        if self.tray is not None:self.tray.hide()
    def on_tv_bridge_toggled(self,running):
        if running:self.ensure_tray();self.update_tray_status()
        else:
            # 0.4.10: the bridge going off drops only its own share of the lock: a film playing on the desktop keeps
            # the PC and the screen awake without the 1 s gap until the next sync_tv().
            film=not self.closed and self.film_keeps_awake();self.sleep.set_active(film,display=film);self.hide_tray()
            if self._in_tray and not self.closed:self.show_from_tray()
    def stop_tv_bridge(self):
        self.tv_bridge.remember_enabled(False)  # «Остановить» in the tray is the viewer's choice: no autostart next time
        self.tv_bridge.stop();self.tv.refresh();self.on_tv_bridge_toggled(False)
    def film_keeps_awake(self):
        """0.4.10: a film playing (not paused) in the desktop player keeps the PC and its screen awake."""
        monitor=getattr(self,'playback_monitor',None)
        return bool(monitor is not None and monitor.watching())
    def sync_tv(self):
        """Once a second: the PC may sleep unless a TV is really playing; keep the TV page and the tray fresh."""
        if self.closed:return
        film=self.film_keeps_awake();self.sleep.set_active(self.tv_bridge.playing or film,display=film)  # 0.4.10: a desktop film too
        if self.pages.currentIndex()==TV_PAGE:self.tv.refresh()
        self.update_tray_status()
    def hide_to_tray(self):
        QApplication.instance().setQuitOnLastWindowClosed(False);self._in_tray=True;self.hide();tray=self.ensure_tray()
        if tray is not None and not self._tray_told:
            self._tray_told=True;tray.showMessage('KINOSOTA Player',translate('ТВ-мост продолжает работать в трее.',self.language))
    def show_from_tray(self):
        QApplication.instance().setQuitOnLastWindowClosed(True);self._in_tray=False;self.showNormal();self.raise_();self.activateWindow()
    def quit_app(self):
        self._quitting=True;self.close();QApplication.instance().quit()
    def closeEvent(self,event):
        if self.updater.state=='installing' and not self._update_quitting:
            event.ignore();self.update_lock.raise_();return
        if not self._quitting and not self._update_quitting and self.tv_bridge.running and self.tray_available():
            event.ignore();self.hide_to_tray();return  # The TV bridge (and a film playing on the TV) outlive the window.
        self.tv.ip_timer.stop();self.tv_timer.stop();self.tv_bridge.stop();self.sleep.release();self.hide_tray()
        if hasattr(self,'update_lock'):self.update_lock.hide_lock()
        if not self.remember.isChecked():self.vault.clear()
        if hasattr(self,'splash'):self.splash.dismiss()
        self.updater.shutdown();self.search.removeEventFilter(self);self.suggest.dismiss();self.drawer.dismiss();self.drawer.detach();self.torrents.shutdown();self.series.shutdown();self.filters.genre_timer.stop()
        self.search_timer.stop();self.results.posters.clear();self.closed=True;self.pair_timer.stop();self.process_timer.stop();self.stop();self.pool.waitForDone(25000);self.engine.stop();self.api.close()
        if self.cinema is not None:self.splash.dismiss();self.cinema.shutdown()
        self._dispose_retired_cinemas()
        event.accept()

def run(app,instance,link):
    """Route cold website launches through DirectPlayer; keep the catalogue lazy for macOS FileOpen."""
    from .deeplink import LinkEvents, parse_launch
    window=None;direct=None
    create_window_timer=QTimer(app);create_window_timer.setSingleShot(True)

    def create_window():
        nonlocal window
        if window is not None or direct is not None:return
        app.setQuitOnLastWindowClosed(True)
        window=Window(restore=True);release_on_update(window);window.show()

    def release_on_update(win):
        # 0.2.4: the post-update restart must find the single-instance socket free, not wait for our shutdown.
        updater=getattr(win,'updater',None)
        if updater is not None:updater.quitRequested.connect(instance.close)

    def ensure_direct():
        nonlocal direct
        if direct is None:
            app.setQuitOnLastWindowClosed(False)
            direct=DirectPlayer()
            direct.fallback.connect(open_fallback)
            direct.finished.connect(lambda code: app.exit(code) if window is None else None)
            app.aboutToQuit.connect(direct.shutdown)
        return direct

    def open_fallback(meta):
        nonlocal window
        if window is not None:return
        if direct is not None:direct.retire()
        app.setQuitOnLastWindowClosed(True)
        window=Window(restore=True);release_on_update(window);window.show();window.launch_opened(meta)

    def receive_link(value):
        if value==SHOW_COMMAND:
            if window is not None:window.show_from_tray()
            return
        if window is not None:
            window.open_link(value);return
        if not parse_launch(value):
            # Ignore malformed custom-scheme payloads without redeeming them.
            if window is None and direct is None:
                create_window()
            return
        create_window_timer.stop()
        ensure_direct().open_link(value)

    instance.linkReceived.connect(receive_link)
    app.installEventFilter(LinkEvents(receive_link,app))
    if link:
        receive_link(link)
    else:
        delay=400 if sys.platform=='darwin' else 0
        create_window_timer.timeout.connect(create_window)
        create_window_timer.start(delay)
    return app.exec()


def configure_logging():
    """Warnings (cinema fallback / rebuild, update restart) always reach stderr → journalctl; KINOSOTA_DEBUG=1: info."""
    root=logging.getLogger()
    if not root.handlers:
        logging.basicConfig(level=logging.WARNING,format='kinosota-player %(levelname)s %(name)s: %(message)s')
    if os.environ.get('KINOSOTA_DEBUG'):logging.getLogger('kinosota').setLevel(logging.INFO)

def main():
    if '--version' in sys.argv:
        print(f'KINOSOTA Player {__version__}');return 0
    configure_high_dpi()  # 0.2.3: before QApplication (no-op when launcher.py already did it).
    app=QApplication(sys.argv);app.setApplicationName('KINOSOTA Player');app.setOrganizationName('KINOSOTA');app.setDesktopFileName('kinosota-player')
    if '--uninstall' in sys.argv:
        from .installation import show_uninstall
        show_uninstall(language=Preferences().get('interface_language'));return 0
    configure_logging()
    if '--cinema-smoke-test' in sys.argv:
        # 0.2.4: the real in-window path (CinemaSurface + libmpv + bundled intro + Pre-roll), no network, no session.
        from . import cinema_smoke
        return cinema_smoke.run(*cinema_smoke.main_args(sys.argv))
    smoke='--smoke-test' in sys.argv or '--playback-smoke-fixture' in sys.argv
    if smoke:
        # Packaged-app QA drives the external mpv binary; the in-window libmpv is probed separately below.
        window=Window(restore=False,engine=Mpv());window.show()
        if '--playback-smoke-fixture' in sys.argv:
            from .smoke import run_playback_smoke
            try:
                assert not window.windowIcon().isNull()
                assert window.pages.currentIndex()==0
                fixture=sys.argv[sys.argv.index('--playback-smoke-fixture')+1]
                report=sys.argv[sys.argv.index('--playback-smoke-report')+1]
                run_playback_smoke(window.engine,fixture,report)
                return 0
            except Exception as error:
                import json,traceback
                failure={'status':'FAIL','error_type':type(error).__name__,'detail':str(error),'traceback':traceback.format_exc()}
                if '--playback-smoke-report' in sys.argv:
                    destination=Path(sys.argv[sys.argv.index('--playback-smoke-report')+1])
                    destination.parent.mkdir(parents=True,exist_ok=True)
                    destination.write_text(json.dumps(failure,indent=2),encoding='utf-8')
                if sys.stderr:traceback.print_exc()
                return 1
            finally:window.close()
        try:
            assert not window.windowIcon().isNull(), 'Application icon is missing'
            assert window.pages.currentIndex()==0, 'Smoke test must not log in'
            assert window.password.echoMode()==QLineEdit.EchoMode.Password
            assert window.engine.executable, 'mpv is missing'
            if sys.platform.startswith('linux'):
                # The .deb depends on libmpv2 for the intro / seamless prestart; Windows/macOS fall back to the logo still.
                from .libmpv import probe
                assert probe(), 'libmpv is missing'
            with native_loader():
                subprocess.run([window.engine.executable,'--no-config','--version'],env=child_environment(),check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10)
        except Exception:
            import traceback
            if sys.stderr:traceback.print_exc()
            window.close();return 1
        QTimer.singleShot(300,window.close)
        return app.exec()
    from .deeplink import Instance, find_link, forward
    link=find_link(sys.argv)
    if link and forward(link):return 0
    if not link and forward(SHOW_COMMAND):return 0  # 0.3.0: a second launch raises the running (maybe tray-hidden) window.
    instance=Instance(app)
    if not instance.listen():log.warning('Another KINOSOTA Player owns the single-instance socket; links stay with it')
    app.aboutToQuit.connect(instance.close)  # 0.2.4: free the socket at quit, before the process is reaped.
    try:
        return run(app,instance,link)
    finally:
        instance.close()
if __name__=='__main__':raise SystemExit(main())
