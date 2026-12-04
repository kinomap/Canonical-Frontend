"""«ТВ» section: modern Smart TVs connect directly; old ones (Samsung Orsay...) go through the PC bridge.

Old TVs: Media Station X Start Parameter ``www.kinosota.devs.surf`` (no slashes) + a 6-digit one-time code shown here.
The TV types the code on the Launcher screen; the server answers with this PC's private LAN address. The raw
``http://192.168.x.x:port/tv/<key>/...`` URL is never shown; the only address shown is ``IP:port`` for the
fallback block. The account has 2 TV slots for every plan: they are listed here and can be unlinked.
"""
import logging
import time

from PySide6.QtCore import QEasingCurve, QRectF, QSize, Qt, QTimer, QVariantAnimation, Signal
from PySide6.QtGui import QColor, QFont, QFontMetrics, QLinearGradient, QPainter, QPen
from PySide6.QtWidgets import (QApplication, QCheckBox, QFrame, QHBoxLayout, QLabel, QLineEdit, QPushButton,
                               QScrollArea, QSizePolicy, QVBoxLayout, QWidget)
from . import icons as _icons
from . import tv_bridge as _tv_bridge
from .firewall import CHECK_ROWS, FirewallStatus, apply_fix, diagnose, inspect_firewall, open_settings, vpn_warning
from .preferences import translate
from .tv_bridge import DEFAULT_PORT, MSX_START_PARAMETER, PIN_REFRESH_MARGIN, get_lan_ip

diag_log = logging.getLogger('kinosota.tv_diag')

IP_CHECK_MS = 5000
DEVICES_REFRESH_MS = 10000
STATUS_POLL_MS = 5000
KEEPALIVE_MS = 240000  # the server keeps the bridge 'alive' for 15 minutes: a heartbeat every 4 keeps reconnect (no code) working
TV_DEVICE_LIMIT = 2
MODERN, LEGACY = 0, 1
MODERN_STEPS = (
    'Установите на телевизор приложение Media Station X (Tizen, webOS, Android TV).',
    'Откройте Media Station X → Настройки → Start Parameter и введите: www.kinosota.devs.surf',
    'Запустите KINOSOTA на экране телевизора и войдите по PIN-коду. Компьютер для этого не нужен.',
)
LEGACY_STEPS = (
    '1. Компьютер и телевизор — в одной сети Wi-Fi / LAN, плеер запущен.',
    '2. На ТВ: Media Station X → Настройки → Start Parameter → www.kinosota.devs.surf.',
    '3. Откройте KINOSOTA на ТВ и введите код слева.',
)

DIRECT_HINT = 'Введите это в Media Station X → Start Parameter, если не получается по коду. Телевизор привяжется к аккаунту одним подтверждением на экране.'


def _label(text, name='', wrap=True):
    x = QLabel(text)
    x.setObjectName(name)
    x.setWordWrap(wrap)
    x.setTextFormat(Qt.TextFormat.PlainText)
    return x


def _sync_run(fn, done=None, fail=None):
    """Default executor (tests): the Window passes its thread-pool ``work`` instead."""
    try:
        value = fn()
    except Exception as error:
        if fail:
            fail(error)
        return
    if done:
        done(value)


def group_pin(pin):
    return pin[:3] + ' ' + pin[3:] if len(pin) == 6 else pin


class BridgeSwitch(QCheckBox):
    """Crisp vector toggle switch with a sliding sphere thumb while preserving the QCheckBox API."""

    TRACK_W, TRACK_H, KNOB, PAD, GAP = 48, 26, 18, 4, 12

    def __init__(self, text='', parent=None):
        super().__init__(text, parent)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self._pos = 1.0 if self.isChecked() else 0.0
        self._anim = QVariantAnimation(self)
        self._anim.setDuration(135)
        self._anim.setEasingCurve(QEasingCurve.Type.OutCubic)
        self._anim.valueChanged.connect(self._step)
        self.toggled.connect(self._animate_to)

    def _step(self, value):
        self._pos = float(value)
        self.update()

    def _animate_to(self, checked):
        target = 1.0 if checked else 0.0
        app = QApplication.instance()
        if not self.isVisible() or (app is not None and app.platformName() == 'offscreen'):
            self._anim.stop()
            self._pos = target
            self.update()
            return
        self._anim.stop()
        self._anim.setStartValue(self._pos)
        self._anim.setEndValue(target)
        self._anim.start()

    def setChecked(self, checked):
        super().setChecked(checked)
        if self.signalsBlocked():
            self._anim.stop()
            self._pos = 1.0 if self.isChecked() else 0.0
            self.update()

    def _label_font(self):
        font = QFont(self.font())
        font.setPixelSize(15)
        font.setWeight(QFont.Weight.Bold)
        return font

    def sizeHint(self):
        fm = QFontMetrics(self._label_font())
        text_w = fm.horizontalAdvance(self.text()) if self.text() else 0
        width = self.TRACK_W + 4 + (self.GAP + text_w if text_w else 0) + 6
        height = max(self.TRACK_H + 6, fm.height() + 6)
        return QSize(width, height)

    def minimumSizeHint(self):
        return self.sizeHint()

    def hitButton(self, pos):
        return self.rect().contains(pos)

    def paintEvent(self, _event):
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        t = max(0.0, min(1.0, self._pos))
        enabled = self.isEnabled()
        hovered = self.underMouse() and enabled
        track = QRectF(1.0, (self.height() - self.TRACK_H) / 2.0, self.TRACK_W, self.TRACK_H)
        radius = self.TRACK_H / 2.0
        p.setOpacity(1.0 if enabled else 0.55)
        if t > 0.01:
            off_c = QColor('#18222b')
            on_top, on_bot = QColor('#ffe36e'), QColor('#ff9e1b')
            r1 = round(off_c.red() + (on_top.red() - off_c.red()) * t)
            g1 = round(off_c.green() + (on_top.green() - off_c.green()) * t)
            b1 = round(off_c.blue() + (on_top.blue() - off_c.blue()) * t)
            r2 = round(off_c.red() + (on_bot.red() - off_c.red()) * t)
            g2 = round(off_c.green() + (on_bot.green() - off_c.green()) * t)
            b2 = round(off_c.blue() + (on_bot.blue() - off_c.blue()) * t)
            grad = QLinearGradient(track.topLeft(), track.bottomRight())
            grad.setColorAt(0.0, QColor(r1, g1, b1))
            grad.setColorAt(1.0, QColor(r2, g2, b2))
            p.setBrush(grad)
        else:
            p.setBrush(QColor('#18222b'))
        if self.hasFocus():
            border = QColor('#fff1b8')
        elif t > 0.5:
            border = QColor(255, 244, 196, 210 if hovered else 165)
        else:
            border = QColor('#ffd24d') if hovered else QColor('#526270')
        p.setPen(QPen(border, 1.2))
        p.drawRoundedRect(track, radius, radius)

        kx = track.left() + self.PAD + t * (self.TRACK_W - 2 * self.PAD - self.KNOB)
        ky = track.top() + (self.TRACK_H - self.KNOB) / 2.0
        p.setPen(Qt.PenStyle.NoPen)
        p.setBrush(QColor(0, 0, 0, 88))
        p.drawEllipse(QRectF(kx, ky + 1.0, self.KNOB, self.KNOB))
        knob = QLinearGradient(kx, ky, kx, ky + self.KNOB)
        if t > 0.5:
            knob.setColorAt(0.0, QColor('#ffffff'))
            knob.setColorAt(1.0, QColor('#eef3f7'))
            rim = QColor(17, 18, 14, 95)
        else:
            knob.setColorAt(0.0, QColor('#e6edf4'))
            knob.setColorAt(1.0, QColor('#c5d0dc'))
            rim = QColor(7, 11, 15, 115)
        p.setBrush(knob)
        p.setPen(QPen(rim, 0.9))
        p.drawEllipse(QRectF(kx, ky, self.KNOB, self.KNOB))

        if self.text():
            p.setFont(self._label_font())
            p.setPen(QColor('#f5f6f7' if enabled else '#8c96a0'))
            text_rect = QRectF(track.right() + self.GAP, 0.0,
                               max(0.0, self.width() - (track.right() + self.GAP)), self.height())
            p.drawText(text_rect, Qt.AlignmentFlag.AlignVCenter | Qt.AlignmentFlag.AlignLeft, self.text())
        p.end()


class AdaptiveStack(QWidget):
    """Tab page container that keeps inactive pages hidden and excluded from size calculations."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self._pages = []
        self._index = 0
        self._box = QVBoxLayout(self)
        self._box.setContentsMargins(0, 0, 0, 0)
        self._box.setSpacing(0)

    def addWidget(self, widget):
        self._pages.append(widget)
        # 0.4.5: parent first. setVisible(True) on a still parentless page mapped it as a stray top-level
        # window for a moment (GNOME Wayland: an xdg-activation start that never completes, the busy cursor).
        self._box.addWidget(widget)
        widget.setVisible(len(self._pages) - 1 == self._index)
        return len(self._pages) - 1

    def count(self):
        return len(self._pages)

    def widget(self, index):
        return self._pages[index]

    def currentIndex(self):
        return self._index

    def currentWidget(self):
        return self._pages[self._index] if 0 <= self._index < len(self._pages) else None

    def setCurrentIndex(self, index):
        self._index = index
        for i, page in enumerate(self._pages):
            page.setVisible(i == index)
        self.updateGeometry()


class TvSection(QWidget):
    bridgeToggled = Signal(bool)

    def __init__(self, bridge, language='ru', lan_ip=None, run=None, clock=None, auth_failed=None,
                 firewall_check=None, firewall_fix=None, firewall_settings=None, probe=None, network=None, parent=None):
        super().__init__(parent)
        self.bridge = bridge
        self.language = language
        self.lan_ip = lan_ip or get_lan_ip
        self.run = run or _sync_run
        self.clock = clock or time.monotonic
        self.auth_failed = auth_failed
        self.firewall_check = firewall_check or inspect_firewall
        self.firewall_fix = firewall_fix or apply_fix
        self.firewall_settings = firewall_settings or open_settings
        # live self-check of the bridge and of the network (resolved at call time: tests patch the module functions)
        self.probe = probe or (lambda port, ip: _tv_bridge.probe_bridge_connectivity(port, ip))
        self.network = network or (lambda ip: _tv_bridge.network_snapshot(ip))
        self._lan_contact_seen = False
        self._autostarted = False
        self.tray_available = None  # set by the window: without a tray, closing the window stops the bridge
        self.shown_ip = ''
        self.pin = ''
        self.pin_expires = 0.0
        self.registering = False
        self.fw_info = None
        self.fw_port = 0
        self.fw_checking = False
        self.fw_fixing = False
        self._auth_notifying = False
        self.devices = []
        self.device_limit = TV_DEVICE_LIMIT
        self.device_rows = []
        self.devices_gen = 0
        self.unlinking = set()
        self.polling = False
        self.bound = []
        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        # Scoped selectors: a selector-less sheet here cascades into every child and beats the window's
        # QPushButton#primary (the yellow button lost its own colours in 0.3.7).
        scroll.setObjectName('tvScroll')
        scroll.setStyleSheet('QScrollArea#tvScroll{background:transparent}')
        scroll.viewport().setObjectName('tvViewport')
        scroll.viewport().setStyleSheet('QWidget#tvViewport{background:transparent}')
        outer.addWidget(scroll)
        body = QWidget()
        body.setObjectName('tvBody')
        body.setStyleSheet('#tvBody{background:transparent}')
        scroll.setWidget(body)
        shell_v = QVBoxLayout(body)
        shell_v.setContentsMargins(24, 18, 24, 24)
        shell_v.setSpacing(0)
        shell_h = QHBoxLayout()
        shell_h.setContentsMargins(0, 0, 0, 0)
        shell_h.addStretch(1)
        wrap = QWidget()
        wrap.setObjectName('tvWrap')
        wrap.setMaximumWidth(1040)
        wrap.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Preferred)
        v = QVBoxLayout(wrap)
        v.setContentsMargins(0, 0, 0, 0)
        v.setSpacing(14)

        hero = QFrame()
        hero.setObjectName('tvHero')
        hv = QVBoxLayout(hero)
        hv.setContentsMargins(22, 18, 22, 18)
        hv.setSpacing(12)
        self.heading = self._bind(_label('', 'tvHeroTitle', False), 'Смотреть на телевизоре')
        hv.addWidget(self.heading)
        self.hero_subtitle = self._bind(
            _label('', 'tvSubtitle'),
            'Подключите телевизор по коду за минуту — современные ТВ работают напрямую, старые через ПК-мост.',
        )
        hv.addWidget(self.hero_subtitle)
        tab_bar = QFrame()
        tab_bar.setObjectName('tvTabBar')
        tabs = QHBoxLayout(tab_bar)
        tabs.setContentsMargins(4, 4, 4, 4)
        tabs.setSpacing(4)
        self.tab_buttons = []
        for index, title, glyph in (
            (MODERN, 'Современные ТВ (Tizen, webOS, Android TV)', 'tv'),
            (LEGACY, 'Старые ТВ (Samsung Orsay и аналоги — через ПК-мост)', 'wifi'),
        ):
            b = QPushButton()
            b.setObjectName('tvTab')
            b.setCheckable(True)
            b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.setIcon(_icons.icon(glyph, '#c4ced8', 15, checked='#11120e'))
            b.setIconSize(QSize(15, 15))
            b.clicked.connect(lambda checked=False, i=index: self.set_tab(i))
            self._bind(b, title)
            tabs.addWidget(b)
            self.tab_buttons.append(b)
        tab_row = QHBoxLayout()
        tab_row.setContentsMargins(0, 2, 0, 0)
        tab_row.addWidget(tab_bar)
        tab_row.addStretch(1)
        hv.addLayout(tab_row)
        v.addWidget(hero)

        self.stack = AdaptiveStack()
        self.stack.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Preferred)
        v.addWidget(self.stack)
        self.stack.addWidget(self._modern_page())
        self.stack.addWidget(self._legacy_page())
        v.addWidget(self._devices_card())
        shell_h.addWidget(wrap, 100)
        shell_h.addStretch(1)
        shell_v.addLayout(shell_h)
        shell_v.addStretch(1)
        self.ip_timer = QTimer(self)
        self.ip_timer.setInterval(IP_CHECK_MS)
        self.ip_timer.timeout.connect(self.check_ip)
        self.ip_timer.start()
        self.pin_timer = QTimer(self)
        self.pin_timer.setInterval(1000)
        self.pin_timer.timeout.connect(self.tick)
        self.devices_timer = QTimer(self)
        self.devices_timer.setInterval(DEVICES_REFRESH_MS)
        self.devices_timer.timeout.connect(self.refresh_devices)
        self.status_timer = QTimer(self)
        self.status_timer.setInterval(STATUS_POLL_MS)
        self.status_timer.timeout.connect(self.poll_status)
        self.keepalive_timer = QTimer(self)
        self.keepalive_timer.setInterval(KEEPALIVE_MS)
        self.keepalive_timer.timeout.connect(self.keepalive)
        self.set_tab(MODERN)
        self.retranslate(language)
        self.refresh()

    # ----- construction -----
    def _bind(self, widget, text):
        self.bound.append((widget, text))
        return widget

    def _card(self, name='tvCard'):
        frame = QFrame()
        frame.setObjectName(name)
        inner = QVBoxLayout(frame)
        inner.setContentsMargins(22, 18, 22, 18)
        inner.setSpacing(12)
        return frame, inner

    @staticmethod
    def _icon_badge(name, obj='tvCardIcon', color='#ffd24d', size=16):
        badge = QLabel()
        badge.setObjectName(obj)
        badge.setAlignment(Qt.AlignmentFlag.AlignCenter)
        badge.setPixmap(_icons.glyph(name, color, size))
        return badge

    @staticmethod
    def _button(name='tvBtn', icon_name=None, icon_color='#d5dbe0'):
        button = QPushButton()
        button.setObjectName(name)
        button.setCursor(Qt.CursorShape.PointingHandCursor)
        if icon_name:
            button.setIcon(_icons.icon(icon_name, icon_color, 15))
            button.setIconSize(QSize(15, 15))
        return button

    @staticmethod
    def _divider():
        line = QFrame()
        line.setObjectName('tvRowDivider')
        line.setFrameShape(QFrame.Shape.HLine)
        return line

    def _set_message(self, label, text):
        label.setText(text)
        label.setVisible(bool(text))

    def _modern_page(self):
        page = QWidget()
        v = QVBoxLayout(page)
        v.setContentsMargins(0, 0, 0, 0)
        card, inner = self._card('tvCard')
        head = QHBoxLayout()
        head.setSpacing(10)
        head.addWidget(self._icon_badge('tv'), 0, Qt.AlignmentFlag.AlignVCenter)
        head.addWidget(self._bind(_label('', 'tvCardTitle', False), 'Прямое подключение без компьютера'), 0, Qt.AlignmentFlag.AlignVCenter)
        badge = self._bind(_label('', 'tvBadge', False), 'Без ПК')
        badge.setProperty('tone', 'ready')
        badge.setSizePolicy(QSizePolicy.Policy.Fixed, QSizePolicy.Policy.Fixed)
        self.modern_badge = badge
        head.addWidget(badge, 0, Qt.AlignmentFlag.AlignVCenter)
        head.addStretch(1)
        inner.addLayout(head)
        inner.addWidget(self._bind(_label('', 'tvMuted'), 'Подключение напрямую, без компьютера: телевизор берёт видео прямо с медиасервера.'))
        self.modern_steps = []
        for idx, step in enumerate(MODERN_STEPS, 1):
            step_box = QFrame()
            step_box.setObjectName('tvStepRow')
            srow = QHBoxLayout(step_box)
            srow.setContentsMargins(14, 11, 14, 11)
            srow.setSpacing(12)
            num = QLabel(str(idx))
            num.setObjectName('tvStepNum')
            num.setAlignment(Qt.AlignmentFlag.AlignCenter)
            label = self._bind(_label('', 'tvText'), step)
            self.modern_steps.append(label)
            srow.addWidget(num, 0, Qt.AlignmentFlag.AlignVCenter)
            srow.addWidget(label, 1)
            inner.addWidget(step_box)
        well = QFrame()
        well.setObjectName('tvWell')
        wv = QVBoxLayout(well)
        wv.setContentsMargins(14, 12, 14, 12)
        wv.setSpacing(8)
        wv.addWidget(self._bind(_label('', 'tvCaption', False), 'Start Parameter для Media Station X'))
        row = QHBoxLayout()
        row.setSpacing(10)
        self.modern_field = QLineEdit(MSX_START_PARAMETER)
        self.modern_field.setObjectName('tvField')
        self.modern_field.setReadOnly(True)
        row.addWidget(self.modern_field, 1)
        self.modern_copy = self._button('tvBtn', 'copy')
        self._bind(self.modern_copy, 'Копировать')
        self.modern_copy.clicked.connect(self.copy_start_parameter)
        row.addWidget(self.modern_copy)
        wv.addLayout(row)
        inner.addWidget(well)
        v.addWidget(card)
        v.addStretch(1)
        return page

    def _legacy_page(self):
        """0.3.9: two premium cards — «ПК-мост и код для ТВ» and «Сеть и доступ для ТВ» (linked TVs follow)."""
        page = QWidget()
        v = QVBoxLayout(page)
        v.setContentsMargins(0, 0, 0, 0)
        v.setSpacing(14)
        v.addWidget(self._bridge_card())
        v.addWidget(self._network_card())
        return page

    def _bridge_card(self):
        card, box = self._card('tvCard')
        self.pair_card = card
        head = QHBoxLayout()
        head.setSpacing(10)
        head.addWidget(self._icon_badge('wifi'), 0, Qt.AlignmentFlag.AlignVCenter)
        head.addWidget(self._bind(_label('', 'tvCardTitle', False), 'ПК-мост и код для ТВ'), 0, Qt.AlignmentFlag.AlignVCenter)
        head.addStretch(1)
        self.status = _label('', 'tvBadge', False)
        self.status.setProperty('tone', 'muted')
        self.status.setSizePolicy(QSizePolicy.Policy.Fixed, QSizePolicy.Policy.Fixed)
        head.addWidget(self.status, 0, Qt.AlignmentFlag.AlignVCenter)
        box.addLayout(head)

        control_bar = QFrame()
        control_bar.setObjectName('tvControlBar')
        top = QHBoxLayout(control_bar)
        top.setContentsMargins(14, 10, 14, 10)
        top.setSpacing(12)
        self.toggle = BridgeSwitch()
        self.toggle.setObjectName('bridgeSwitch')
        self.toggle.setAccessibleName('TV bridge')
        self._bind(self.toggle, 'ТВ-мост')
        self.toggle.toggled.connect(self._toggled)
        top.addWidget(self.toggle)
        top.addStretch(1)
        self.connections = _label('', 'tvBadge', False)
        self.connections.setProperty('tone', 'muted')
        self.connections.setSizePolicy(QSizePolicy.Policy.Fixed, QSizePolicy.Policy.Fixed)
        top.addWidget(self.connections, 0, Qt.AlignmentFlag.AlignVCenter)
        box.addWidget(control_bar)

        self.bridge_hint = self._bind(_label('', 'tvMuted'), 'Компьютер раздаёт каталог телевизору по домашней сети. Плеер должен оставаться запущенным.')
        box.addWidget(self.bridge_hint)

        columns = QHBoxLayout()
        columns.setSpacing(14)

        left_well = QFrame()
        left_well.setObjectName('tvWell')
        left = QVBoxLayout(left_well)
        left.setContentsMargins(16, 14, 16, 14)
        left.setSpacing(6)
        left.addWidget(self._bind(_label('', 'tvCaption', False), 'Код для телевизора'))
        self.pin_label = QLabel('')
        self.pin_label.setObjectName('tvPin')
        self.pin_label.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        left.addWidget(self.pin_label)
        self.timer_label = _label('', 'tvMuted', False)
        left.addWidget(self.timer_label)
        left.addSpacing(4)
        self.new_pin_button = self._button('tvBtn', 'refresh-cw')
        self._bind(self.new_pin_button, 'Новый код')
        self.new_pin_button.clicked.connect(self.new_pin)
        left.addWidget(self.new_pin_button, 0, Qt.AlignmentFlag.AlignLeft)
        left.addStretch(1)
        columns.addWidget(left_well, 4)

        right_well = QFrame()
        right_well.setObjectName('tvWell')
        right = QVBoxLayout(right_well)
        right.setContentsMargins(16, 14, 16, 14)
        right.setSpacing(8)
        right.addWidget(self._bind(_label('', 'tvCaption', False), 'Start Parameter для Media Station X'))
        row = QHBoxLayout()
        row.setSpacing(8)
        self.start_field = QLineEdit(MSX_START_PARAMETER)
        self.start_field.setObjectName('tvField')
        self.start_field.setReadOnly(True)
        self.start_field.setAccessibleName('Start Parameter')
        row.addWidget(self.start_field, 1)
        self.copy_button = self._button('tvBtn', 'copy')
        self._bind(self.copy_button, 'Копировать')
        self.copy_button.clicked.connect(self.copy_start_parameter)
        row.addWidget(self.copy_button)
        right.addLayout(row)
        right.addWidget(self._divider())
        self.legacy_steps = []
        for step in LEGACY_STEPS:
            label = self._bind(_label('', 'tvMuted'), step)
            self.legacy_steps.append(label)
            right.addWidget(label)
        right.addStretch(1)
        columns.addWidget(right_well, 7)
        box.addLayout(columns)

        self.next_box = QFrame()
        self.next_box.setObjectName('tvCallout')
        self.next_box.setProperty('tone', 'muted')
        callout = QVBoxLayout(self.next_box)
        callout.setContentsMargins(14, 10, 14, 10)
        self.next_step = _label('', 'tvMuted')
        self.next_step.setProperty('tone', 'active')
        callout.addWidget(self.next_step)
        box.addWidget(self.next_box)

        self.message = _label('', 'tvMuted')
        self.message.setVisible(False)
        box.addWidget(self.message)

        actions = QHBoxLayout()
        actions.setSpacing(8)
        self.reset_button = self._button('tvBtn', 'rotate-ccw')
        self._bind(self.reset_button, 'Сбросить ключ')
        self.reset_button.clicked.connect(self.reset_key)
        actions.addWidget(self.reset_button)
        self.diag_button = self._button('tvBtn', 'terminal')
        self.diag_button.setAccessibleName('Copy TV log')
        self._bind(self.diag_button, 'Скопировать лог ТВ')
        self.diag_button.clicked.connect(self.copy_tv_log)
        actions.addWidget(self.diag_button)
        actions.addStretch(1)
        # Fallback: Media Station X also takes IP:port (no slashes); the bridge answers /msx/start.json.
        self.direct_toggle = QPushButton()
        self.direct_toggle.setObjectName('linkToggle')
        self.direct_toggle.setCheckable(True)
        self.direct_toggle.setCursor(Qt.CursorShape.PointingHandCursor)
        self.direct_toggle.toggled.connect(self._direct_toggled)
        actions.addWidget(self.direct_toggle)
        box.addLayout(actions)

        self.direct_frame = QFrame()
        self.direct_frame.setObjectName('tvWell')
        dbox = QVBoxLayout(self.direct_frame)
        dbox.setContentsMargins(14, 12, 14, 12)
        dbox.setSpacing(8)
        drow = QHBoxLayout()
        drow.setSpacing(8)
        self.direct_field = QLineEdit()
        self.direct_field.setObjectName('tvField')
        self.direct_field.setReadOnly(True)
        self.direct_field.setAccessibleName('Direct address')
        drow.addWidget(self.direct_field, 1)
        self.direct_copy = self._button('tvBtn', 'copy')
        self._bind(self.direct_copy, 'Копировать')
        self.direct_copy.clicked.connect(self.copy_direct_address)
        drow.addWidget(self.direct_copy)
        dbox.addLayout(drow)
        dbox.addWidget(self._bind(_label('', 'tvMuted'), DIRECT_HINT))
        self.direct_frame.setVisible(False)
        box.addWidget(self.direct_frame)
        return card

    def _network_card(self):
        """Port, firewall and the home network: three rows of facts and the one button that fixes what is wrong."""
        card, inner = self._card('tvCard')
        self.fw_card = card
        head = QHBoxLayout()
        head.setSpacing(10)
        head.addWidget(self._icon_badge('shield-check'), 0, Qt.AlignmentFlag.AlignVCenter)
        self.fw_heading = self._bind(_label('', 'tvCardTitle', False), 'Сеть и доступ для ТВ')
        head.addWidget(self.fw_heading, 0, Qt.AlignmentFlag.AlignVCenter)
        self.fw_state = _label('', 'tvBadge', False)
        self.fw_state.setProperty('tone', 'muted')
        self.fw_state.setSizePolicy(QSizePolicy.Policy.Fixed, QSizePolicy.Policy.Fixed)
        head.addWidget(self.fw_state, 0, Qt.AlignmentFlag.AlignVCenter)
        head.addStretch(1)
        self.fw_check_button = self._button('tvBtn', 'refresh-cw')
        self._bind(self.fw_check_button, 'Проверить')
        self.fw_check_button.clicked.connect(lambda _=False: self.refresh_firewall(force=True))
        head.addWidget(self.fw_check_button)
        inner.addLayout(head)
        self.fw_status = _label('', 'tvText')
        self.fw_status.setProperty('tone', 'muted')
        inner.addWidget(self.fw_status)
        self.fw_detail = _label('', 'tvMuted')
        inner.addWidget(self.fw_detail)

        panel = QFrame()
        panel.setObjectName('tvCheckPanel')
        pv = QVBoxLayout(panel)
        pv.setContentsMargins(14, 10, 14, 10)
        pv.setSpacing(8)
        self.fw_rows = []
        for idx, title in enumerate(CHECK_ROWS):
            if idx > 0:
                pv.addWidget(self._divider())
            row = QHBoxLayout()
            row.setSpacing(10)
            icon = _label('•', 'tvCheckIcon', False)
            icon.setAlignment(Qt.AlignmentFlag.AlignCenter)
            icon.setProperty('tone', 'muted')
            name = self._bind(_label('', 'tvCheckName', False), title)
            text = _label('', 'tvText')
            text.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
            row.addWidget(icon, 0, Qt.AlignmentFlag.AlignVCenter)
            row.addWidget(name, 0, Qt.AlignmentFlag.AlignVCenter)
            row.addWidget(text, 1)
            pv.addLayout(row)
            self.fw_rows.append((icon, name, text))
        inner.addWidget(panel)

        self.fw_warning = _label('', 'tvMuted')
        self.fw_warning.setProperty('tone', 'active')
        self.fw_warning.setVisible(False)
        inner.addWidget(self.fw_warning)
        self.fw_steps = _label('', 'tvMuted')
        self.fw_steps.setVisible(False)
        inner.addWidget(self.fw_steps)
        self.fw_cmd_frame = QFrame()
        self.fw_cmd_frame.setObjectName('tvWell')
        crow = QHBoxLayout(self.fw_cmd_frame)
        crow.setContentsMargins(12, 8, 12, 8)
        crow.setSpacing(8)
        self.fw_cmd_field = QLineEdit()
        self.fw_cmd_field.setObjectName('tvField')
        self.fw_cmd_field.setReadOnly(True)
        self.fw_cmd_field.setAccessibleName('Firewall command')
        crow.addWidget(self.fw_cmd_field, 1)
        self.fw_cmd_copy = self._button('tvBtn', 'copy')
        self._bind(self.fw_cmd_copy, 'Копировать')
        self.fw_cmd_copy.clicked.connect(self.copy_firewall_command)
        crow.addWidget(self.fw_cmd_copy)
        self.fw_cmd_frame.setVisible(False)
        inner.addWidget(self.fw_cmd_frame)
        actions = QHBoxLayout()
        actions.setSpacing(8)
        self.fw_fix_button = QPushButton()
        self.fw_fix_button.setObjectName('primary')
        self.fw_fix_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self.fw_fix_button.clicked.connect(self.primary_action)
        self.fw_fix_button.setVisible(False)
        actions.addWidget(self.fw_fix_button)
        self.fw_settings_button = self._button('tvBtn', 'settings')
        self.fw_settings_button.clicked.connect(self.open_firewall_settings)
        self.fw_settings_button.setVisible(False)
        actions.addWidget(self.fw_settings_button)
        actions.addStretch(1)
        inner.addLayout(actions)
        return card

    def _devices_card(self):
        card, inner = self._card('tvCard')
        self.devices_card = card
        head = QHBoxLayout()
        head.setSpacing(10)
        head.addWidget(self._icon_badge('tv'))
        self.devices_title = _label('', 'tvCardTitle', False)
        head.addWidget(self.devices_title, 1)
        inner.addLayout(head)
        self.devices_box = QVBoxLayout()
        self.devices_box.setSpacing(8)
        inner.addLayout(self.devices_box)
        self.devices_empty = self._bind(
            _label('', 'tvMuted'),
            'Пока нет привязанных телевизоров. После ввода кода он появится в этом списке.',
        )
        inner.addWidget(self.devices_empty)
        self.devices_message = _label('', 'tvMuted')
        self.devices_message.setVisible(False)
        inner.addWidget(self.devices_message)
        self.devices_hint = self._bind(_label('', 'tvMuted'), 'Одинаково для всех тарифов. Компьютер и браузер место не занимают. Лишний телевизор можно отвязать прямо здесь.')
        inner.addWidget(self.devices_hint)
        return card

    # ----- behaviour -----
    def tr_(self, text):
        return translate(text, self.language)

    def set_tab(self, index):
        self.stack.setCurrentIndex(index)
        for i, b in enumerate(self.tab_buttons):
            b.setChecked(i == index)

    def _toggled(self, checked):
        self._set_message(self.message, '')
        if hasattr(self.bridge, 'remember_enabled'):
            self.bridge.remember_enabled(bool(checked))  # the choice survives a restart of the player
        if checked:
            try:
                self.bridge.start()
            except OSError:
                self.toggle.blockSignals(True)
                self.toggle.setChecked(False)
                self.toggle.blockSignals(False)
                self._set_message(self.message, self.tr_('Не удалось запустить ТВ-мост: порт недоступен.'))
                port = self._bridge_port()
                self._render_firewall(FirewallStatus(
                    state='busy',
                    title=self.tr_('Порт {port} занят другой программой').replace('{port}', str(port)),
                    detail=self.tr_('Закройте программу, которая заняла порт, и включите мост снова.'),
                    checks=((False, self.tr_('Не удалось запустить ТВ-мост: порт недоступен.')), (None, self.tr_('Не проверено')), (None, self.tr_('Не проверено'))),
                    reason='port_busy',
                ))
            else:
                self._lan_contact_seen = False
                self.fw_info = None
                self.shown_ip = self.current_ip()
                self.devices_timer.start()
                self.status_timer.start()
                self.keepalive_timer.start()
                self.register(new_pin=True)
                self.refresh_devices()
                self.refresh_firewall()
        else:
            self._forget_pin()
            if self.bridge.authenticated:
                self.run(self.bridge.close_session, None, lambda error: None)
            self.bridge.stop()
            self.fw_info = None
            self.devices_timer.stop()
            self.status_timer.stop()
            self.keepalive_timer.stop()
        self.shown_ip = ''
        self.refresh()
        self.bridgeToggled.emit(self.bridge.running)

    def set_bridge_enabled(self, enabled):
        want = bool(enabled)
        if self.toggle.isChecked() == want:
            # QCheckBox.setChecked() does not emit toggled() when the box already shows the wanted state,
            # yet the server may disagree (stopped behind the UI, or a failed start): run the toggle logic
            # explicitly so the server, timers, PIN registration and diagnostics follow the wanted state.
            if bool(self.bridge.running) != want:
                self._toggled(want)
            return
        self.toggle.setChecked(want)

    def autostart_if_enabled(self):
        """0.3.8: after a successful sign-in the bridge comes back by itself if the viewer left it on."""
        if self._autostarted or self.bridge.running or not self.bridge.authenticated:
            return False
        if not (hasattr(self.bridge, 'enabled_preference') and self.bridge.enabled_preference()):
            return False
        self._autostarted = True
        self.set_bridge_enabled(True)
        return self.bridge.running

    def current_ip(self):
        try:
            return self.lan_ip() or '127.0.0.1'
        except Exception:
            return '127.0.0.1'

    def start_parameter(self):
        """Always the short host: the same for every TV, no slashes, no key."""
        return MSX_START_PARAMETER

    def direct_address(self):
        if not self.bridge.running:
            return ''
        self.shown_ip = self.current_ip()
        return self.bridge.direct_address(self.shown_ip)

    def _notify_auth_failed(self, error):
        if self._auth_notifying or not callable(self.auth_failed):
            return False
        self._auth_notifying = True
        try:
            self.auth_failed(error)
        finally:
            self._auth_notifying = False
        return True

    # ----- one-time code -----
    def register(self, new_pin=False, keepalive=False):
        """Tell the server where this bridge lives (private LAN address) and get the 6-digit code."""
        if not self.bridge.running or self.registering:
            return
        if not self.bridge.authenticated:
            self._set_message(self.message, self.tr_('Войдите в аккаунт в KINOSOTA Player: без этого код не выдаётся.'))
            return
        self.registering = True
        ip = self.current_ip()

        def done(data):
            self.registering = False
            pin = str((data or {}).get('pin') or '')
            if len(pin) == 6 and pin.isdigit():
                self.pin = pin
                self.bridge.set_pin(pin)
                self.pin_expires = self.clock() + max(1, int((data or {}).get('expires_in') or 600))
                self.pin_timer.start()
            self.render_pin()

        def failed(error):
            self.registering = False
            self.pin = ''
            self.pin_timer.stop()
            if getattr(error, 'status', None) == 401 and self._notify_auth_failed(error):
                return
            self._set_message(self.message, str(error) if getattr(error, 'status', None) in (401, 403, 409, 422, 429) and str(error) else self.tr_('Не удалось получить код. Проверьте соединение и нажмите «Новый код».'))
            self.render_pin()

        self.run(lambda: self.bridge.register_session(ip, new_pin, keepalive), done, failed)

    def keepalive(self):
        """Heartbeat: the server learns the PC bridge is alive (and its current LAN address), so a bound TV reconnects without a code."""
        if self.bridge.running and self.bridge.authenticated:
            self.register(new_pin=False, keepalive=True)

    def poll_status(self):
        """Every few seconds: a code the server burnt (a TV was confirmed) is replaced at once; the live LAN contact is shown."""
        self.render_contact()
        if not (self.bridge.running and self.bridge.authenticated) or self.polling:
            return
        self.polling = True

        def done(data):
            self.polling = False
            data = data if isinstance(data, dict) else {}
            devices = data.get('devices')
            if isinstance(devices, int) and devices != len(self.devices):
                self.refresh_devices()
            if self.pin and data.get('pin_active') is False and self.bridge.running:
                self.pin = ''
                self.register(new_pin=True)
                self.render_pin()
            elif data.get('bridge_registered') is False and not self.registering:
                self.register(new_pin=False, keepalive=True)

        def failed(error):
            self.polling = False
            if getattr(error, 'status', None) == 401:
                self._notify_auth_failed(error)

        self.run(self.bridge.session_status, done, failed)

    def render_contact(self):
        """The strongest proof that the home network reaches the bridge: a TV (or another device) already did."""
        if self.fw_info is not None:
            self._render_rows(self.fw_info)
        self.render_next_step()

    def _contact_row(self):
        contact = getattr(self.bridge, 'last_lan_contact', None) if self.bridge.running else None
        if not contact:
            return None
        when = time.strftime('%H:%M:%S', time.localtime(contact[0]))
        return True, '%s %s (%s)' % (self.tr_('Последнее подключение:'), when, contact[1])

    def render_next_step(self):
        """One plain sentence: what to do now."""
        state = self.fw_info.state if self.fw_info is not None else ''
        if not self.bridge.running:
            text, tone = 'Шаг 1. Включите «ТВ-мост».', 'muted'
        elif not self.bridge.authenticated:
            text, tone = 'Войдите в аккаунт в KINOSOTA Player: без этого код не выдаётся.', 'error'
        elif state in ('blocked', 'network', 'busy'):
            text, tone = 'Шаг 2. Устраните проблему в блоке «Сеть и доступ для ТВ» ниже, затем нажмите «Проверить».', 'error'
        elif self.devices:
            text, tone = 'Готово: ТВ привязан. В следующий раз код не нужен: просто откройте KINOSOTA в Media Station X, плеер должен быть запущен.', 'ready'
        else:
            text, tone = 'Шаг 2. На телевизоре: Media Station X → Start Parameter → www.kinosota.devs.surf → введите код с этого экрана.', 'active'
        self.next_step.setText(self.tr_(text))
        self._set_tone(self.next_step, tone)
        if hasattr(self, 'next_box'):
            self._set_tone(self.next_box, tone)

    def new_pin(self):
        self._set_message(self.message, '')
        self.register(new_pin=True)

    def remaining(self):
        return max(0, int(self.pin_expires - self.clock())) if self.pin else 0

    def tick(self):
        """Once a second: the countdown; a spent code is replaced by a fresh one while the bridge is on."""
        if not self.pin:
            self.pin_timer.stop()
            return
        if self.bridge.pin_consumed and self.bridge.running:  # a TV used the code at the bridge: never reuse it
            self.pin = ''
            self.register(new_pin=True)
            self.render_pin()
            return
        if self.remaining() <= 0 and self.bridge.running:
            self.pin = ''
            self.register(new_pin=True)
        self.render_pin()

    def _forget_pin(self):
        self.pin = ''
        self.bridge.set_pin('')
        self.pin_expires = 0.0
        self.pin_timer.stop()

    def render_pin(self):
        if self.pin and self.bridge.running:
            left = self.remaining()
            self.pin_label.setText(group_pin(self.pin))
            self.timer_label.setText('%s %d:%02d' % (self.tr_('Код действует ещё'), left // 60, left % 60))
        else:
            self.pin_label.setText('— — —  — — —')
            self.timer_label.setText(self.tr_('Включите ТВ-мост, чтобы получить код'))
        self.new_pin_button.setEnabled(self.bridge.running and self.bridge.authenticated)

    # ----- linked TVs -----
    def refresh_devices(self):
        if not self.bridge.authenticated:
            self.devices = []
            self.render_devices()
            return

        self.devices_gen += 1
        gen = self.devices_gen

        def done(data):
            if gen != self.devices_gen:
                return  # an older answer must not bring back a TV that was just unlinked
            rows = (data or {}).get('devices')
            self.devices = rows if isinstance(rows, list) else []
            limit = (data or {}).get('limit')
            self.device_limit = limit if isinstance(limit, int) and limit > 0 else TV_DEVICE_LIMIT
            self.unlinking &= {d.get('id') for d in self.devices}
            self.render_devices()

        def failed(error):
            if getattr(error, 'status', None) == 401:
                self._notify_auth_failed(error)

        self.run(self.bridge.list_tv_devices, done, failed)

    def render_devices(self):
        for label, button in self.device_rows:
            label.setParent(None)
            button.setParent(None)
            label.deleteLater()
            button.deleteLater()
        self.device_rows = []
        while self.devices_box.count():
            item = self.devices_box.takeAt(0)
            if item.widget():
                w = item.widget()
                w.setParent(None)
                w.deleteLater()
            elif item.layout():
                while item.layout().count():
                    sub = item.layout().takeAt(0)
                    if sub.widget():
                        sub.widget().deleteLater()
                item.layout().deleteLater()
        self.devices_title.setText('%s (%d %s %d)' % (self.tr_('Привязанные ТВ'), len(self.devices), self.tr_('из'), self.device_limit))
        self.devices_empty.setVisible(not self.devices)
        for device in self.devices:
            row_frame = QFrame()
            row_frame.setObjectName('tvDeviceRow')
            row = QHBoxLayout(row_frame)
            row.setContentsMargins(14, 10, 14, 10)
            row.setSpacing(12)
            row.addWidget(self._icon_badge('tv', 'tvDeviceIcon', '#c4ced8', 15))
            label = _label('%s · %s' % (device.get('name') or 'TV', self._kind(device.get('kind'))), 'tvText', False)
            busy = device.get('id') in self.unlinking
            button = QPushButton(self.tr_('Отвязываем…' if busy else 'Отвязать'))
            button.setObjectName('tvBtn')
            button.setEnabled(not busy)
            button.setCursor(Qt.CursorShape.PointingHandCursor)
            button.clicked.connect(lambda checked=False, d=device.get('id'): self.unlink(d))
            row.addWidget(label, 1)
            row.addWidget(button)
            self.devices_box.addWidget(row_frame)
            self.device_rows.append((label, button))
        self.render_next_step()

    def _kind(self, kind):
        return self.tr_({'tv_web': 'Smart TV (/tv)', 'msx': 'Media Station X', 'tv_bridge': 'Старый ТВ через ПК-мост'}.get(kind, 'ТВ'))

    def unlink(self, device_id):
        if not device_id or device_id in self.unlinking:
            return
        self.unlinking.add(device_id)
        self.devices_gen += 1  # answers of listings that were already in flight are stale now
        self._set_message(self.devices_message, self.tr_('Отвязываем телевизор…'))
        self.render_devices()

        def done(_):
            self.unlinking.discard(device_id)
            self.devices = [d for d in self.devices if d.get('id') != device_id]
            self._set_message(self.devices_message, self.tr_('Телевизор отвязан.'))
            self.render_devices()
            self.refresh_devices()

        def failed(error):
            self.unlinking.discard(device_id)
            self._set_message(self.devices_message, str(error) or self.tr_('Не удалось отвязать телевизор.'))
            self.render_devices()

        self.run(lambda: self.bridge.revoke_tv_device(device_id), done, failed)

    # ----- firewall diagnostics & one-click setup -----
    @staticmethod
    def _set_tone(label, tone):
        if label.property('tone') != tone:
            label.setProperty('tone', tone)
            label.style().unpolish(label)
            label.style().polish(label)

    def _bridge_port(self):
        return self.bridge.port or (self.bridge.preferred_port() if hasattr(self.bridge, 'preferred_port') else DEFAULT_PORT)

    STATE_LABELS = {
        'stopped': 'Мост выключен',
        'checking': 'Проверка…',
        'ready': 'Готово',
        'blocked': 'Доступ из сети закрыт',
        'network': 'Проблема с подсетью/VPN',
        'busy': 'Порт занят',
        'prompt': 'Нужна проверка',
        'unknown': 'Нужна проверка',
    }
    STATE_TONES = {'ready': 'ready', 'checking': 'active', 'prompt': 'active', 'unknown': 'active',
                   'blocked': 'error', 'network': 'error', 'busy': 'error', 'stopped': 'muted'}

    def _stopped_status(self):
        return diagnose(None, None, None, running=False, port=self._bridge_port(), language=self.language)

    def _render_rows(self, info):
        rows = list(info.checks or ()) if info is not None else []
        rows += [(None, '')] * (len(CHECK_ROWS) - len(rows))
        contact = self._contact_row()
        if contact and self.bridge.running and info is not None and info.state not in ('busy', 'stopped'):
            rows[2] = contact
        pending = self.tr_('Не проверено')
        for (icon, _name, text), (ok, line) in zip(self.fw_rows, rows[:len(CHECK_ROWS)]):
            if info is None:
                mark, tone, line = '…', 'active', self.tr_('Проверяем…')
            elif ok is True:
                mark, tone = '✓', 'ready'
            elif ok is False:
                mark, tone = '✕', 'error'
            elif line and line != pending:
                mark, tone = '!', 'active'
            else:
                mark, tone, line = '•', 'muted', line or pending
            icon.setText(mark)
            self._set_tone(icon, tone)
            text.setText(line)

    def _render_warning(self, info):
        lines = []
        warn = vpn_warning(getattr(info, 'vpn', ()) or (), self.language) if info is not None else ''
        if warn:
            lines.append(warn)
        if self.bridge.running and callable(self.tray_available) and not self.tray_available():
            lines.append(self.tr_('В системе нет трея: если закрыть окно плеера, ТВ-мост остановится. Сверните окно, а не закрывайте его.'))
        text = '\n'.join(lines)
        if self.fw_warning.text() != text:
            self.fw_warning.setText(text)
        self.fw_warning.setVisible(bool(text))

    def _render_firewall(self, info):
        """``None`` while a check runs; a FirewallStatus (from diagnose) otherwise."""
        if info is None and not self.bridge.running:
            info = self._stopped_status()
        self.fw_info = info
        if info is None:
            self.fw_state.setText(self.tr_(self.STATE_LABELS['checking']))
            self._set_tone(self.fw_state, self.STATE_TONES['checking'])
            self._set_tone(self.fw_status, 'muted')
            self.fw_status.setText(self.tr_('Проверяем мост, сеть и файрвол…'))
            self.fw_detail.setText('')
            self.fw_steps.setVisible(False)
            self.fw_cmd_frame.setVisible(False)
            self.fw_fix_button.setVisible(False)
            self.fw_settings_button.setVisible(False)
            self._render_rows(None)
            self._render_warning(None)
            self.render_next_step()
            return
        state = info.state if info.state in self.STATE_LABELS else 'unknown'
        tone = self.STATE_TONES[state]
        self.fw_state.setText(self.tr_(self.STATE_LABELS[state]))
        self._set_tone(self.fw_state, tone)
        self._set_tone(self.fw_status, tone)
        self.fw_status.setText(info.title)
        self.fw_detail.setText(info.detail)
        self.fw_detail.setVisible(bool(info.detail))
        self._render_rows(info)
        self._render_warning(info)
        if info.steps:
            self.fw_steps.setText('\n'.join(info.steps))
            self.fw_steps.setVisible(True)
        else:
            self.fw_steps.setVisible(False)
        if info.manual_command:
            self.fw_cmd_field.setText(info.manual_command)
            self.fw_cmd_frame.setVisible(True)
        else:
            self.fw_cmd_frame.setVisible(False)
        self.fw_fix_button.setText(info.action_label or self.tr_('Открыть доступ для ТВ'))
        self.fw_fix_button.setVisible(bool(info.can_fix) and state != 'ready')
        self.fw_fix_button.setEnabled(bool(info.can_fix) and not self.fw_fixing)
        self.fw_settings_button.setText(info.settings_label or self.tr_('Настройки ОС'))
        self.fw_settings_button.setVisible(bool(info.can_open_settings) and state != 'ready')
        self.render_next_step()

    def _diagnose(self, port, ext, lang, running, options):
        """Worker thread: OS rules + live HTTP probe + network check -> one honest verdict."""
        rules = self.firewall_check(port=port, external_requests=ext, language=lang, **options)
        if not isinstance(rules, FirewallStatus):
            return rules
        if not running:
            return diagnose(rules, None, None, running=False, port=port, language=lang)
        ip = self.current_ip()
        try:
            network = self.network(ip)
        except Exception:
            network = {'lan_ip': ip}
        try:
            probe = self.probe(port, ip)
        except Exception:
            probe = {'lan_ip': ip, 'loopback': 'error', 'lan': 'error'}
        preferred = self.bridge.preferred_port() if hasattr(self.bridge, 'preferred_port') else DEFAULT_PORT
        return diagnose(rules, probe, network, running=True, port=port, preferred_port=preferred,
                        external_requests=ext, language=lang)

    def refresh_firewall(self, force=False):
        """Port + firewall + network in a worker. With the .deb helper the Linux rules are read without a password."""
        if self.fw_checking or self.fw_fixing:
            return
        port = self._bridge_port()
        ext = int(getattr(self.bridge, 'external_requests', 0) or 0)
        if not force and self.fw_info is not None and self.fw_port == port:
            return
        running = bool(self.bridge.running)
        if not running:
            self.fw_port = port
            self._render_firewall(self._stopped_status())
            return
        self.fw_checking = True
        self.fw_check_button.setEnabled(False)
        lang = self.language
        options = {}
        if self.fw_info is None or self.fw_info.state == 'stopped':
            self._render_firewall(None)

        def done(info):
            self.fw_checking = False
            self.fw_check_button.setEnabled(True)
            if isinstance(info, FirewallStatus):
                self.fw_port = port
                self._render_firewall(info)

        def failed(_error):
            self.fw_checking = False
            self.fw_check_button.setEnabled(True)

        self.run(lambda: self._diagnose(port, ext, lang, running, options), done, failed)

    def primary_action(self):
        """The yellow button: «Включить ТВ-мост» while the bridge is off, otherwise the OS fix for the port."""
        if not self.bridge.running or (self.fw_info is not None and self.fw_info.state == 'stopped'):
            self.set_bridge_enabled(True)
            return
        self.fix_firewall()

    def fix_firewall(self):
        if self.fw_fixing:
            return
        self.fw_fixing = True
        self.fw_fix_button.setEnabled(False)
        port = self._bridge_port()
        lang = self.language
        chains = tuple(getattr(self.fw_info, 'fix_args', ()) or ())

        def done(result):
            self.fw_fixing = False
            ok, msg = result if isinstance(result, tuple) and len(result) == 2 else (bool(result), '')
            if msg:
                self._set_message(self.message, msg)
            self.refresh_firewall(force=True)
            if not ok:
                self.fw_fix_button.setEnabled(bool(self.fw_info and self.fw_info.can_fix))

        def failed(_error):
            self.fw_fixing = False
            self.fw_fix_button.setEnabled(bool(self.fw_info and self.fw_info.can_fix))

        extra = {'chains': chains} if chains else {}
        self.run(lambda: self.firewall_fix(port=port, language=lang, **extra), done, failed)

    def open_firewall_settings(self):
        try:
            self.firewall_settings()
        except Exception:
            pass

    def copy_firewall_command(self):
        text = self.fw_cmd_field.text()
        if text:
            QApplication.clipboard().setText(text)
            self._set_message(self.message, self.tr_('Команда скопирована.'))

    # ----- display -----
    def _direct_toggled(self, shown):
        self.direct_frame.setVisible(bool(shown))
        self._retitle_direct()

    def _retitle_direct(self):
        arrow = '▾ ' if self.direct_toggle.isChecked() else '▸ '
        self.direct_toggle.setText(arrow + self.tr_('Прямой адрес (если код не сработал)'))

    def refresh(self):
        running = self.bridge.running
        if self.toggle.isChecked() != running:
            self.toggle.blockSignals(True)
            self.toggle.setChecked(running)
            self.toggle.blockSignals(False)
        direct = self.direct_address()  # also remembers the shown home IP
        if running:
            self.status.setText('%s · %s:%d' % (self.tr_('Работает'), self.shown_ip or self.current_ip(), self.bridge.port))
        else:
            self.status.setText(self.tr_('Остановлен'))
        self._set_tone(self.status, 'ready' if running else 'muted')
        self.connections.setText('%s %d' % (self.tr_('Подключений:'), self.bridge.active_connections))
        self.start_field.setText(self.start_parameter())
        self.copy_button.setEnabled(True)
        if self.direct_field.text() != direct:
            self.direct_field.setText(direct)
        self.direct_field.setPlaceholderText(self.tr_('Включите ТВ-мост, чтобы получить адрес'))
        self.direct_copy.setEnabled(bool(direct))
        self.reset_button.setEnabled(True)
        if running and int(getattr(self.bridge, 'external_requests', 0) or 0) > 0 and not self._lan_contact_seen:
            self._lan_contact_seen = True
            self.refresh_firewall(force=True)
        elif not running and (self.fw_info is None or (self.fw_info.state != 'stopped' and self.fw_info.reason != 'port_busy')):
            self.fw_info = None  # stopped (also from the tray): the card says so instead of an old verdict
            self.refresh_firewall(force=True)
        self._render_warning(self.fw_info)
        self.render_pin()

    def check_ip(self):
        """The home IP can change (DHCP, Wi-Fi switch): the fallback address follows it and the server is told quietly."""
        if self.bridge.running and self.current_ip() != self.shown_ip:
            self.refresh()
            self.register(new_pin=False)
            self.refresh_firewall(force=True)  # a new address must be probed again
            return True
        return False

    def copy_start_parameter(self):
        QApplication.clipboard().setText(self.start_field.text())
        self._set_message(self.message, self.tr_('Адрес скопирован.'))

    def copy_direct_address(self):
        text = self.direct_field.text()
        if text:
            QApplication.clipboard().setText(text)
            self._set_message(self.message, self.tr_('Адрес скопирован.'))

    def copy_tv_log(self):
        """``bridge.diag`` (the event timeline the TV player sent) to the clipboard and to the PC log; no URLs, no tokens."""
        count = len(self.bridge.diag.events())
        text = self.bridge.diag_text()
        QApplication.clipboard().setText(text)
        diag_log.info('TV log copied by the viewer (%d events)\n%s', count, text)
        if count:
            self._set_message(self.message, self.tr_('Лог ТВ скопирован, событий: %d.') % count)
        else:
            self._set_message(self.message, self.tr_('Лог ТВ пока пуст: запустите фильм на телевизоре и скопируйте снова.'))

    def reset_key(self):
        self.bridge.reset_key()
        self._set_message(self.message, self.tr_('Ключ сброшен: старый адрес больше не работает. Введите новый код на телевизоре.'))
        self.register(new_pin=True)
        self.refresh()

    def session_changed(self):
        """Sign-in / sign-out in the player: a signed-out account must not keep streaming to the TV."""
        if not self.bridge.authenticated:
            self.bridge.drop_streams()
            self._forget_pin()
            self.devices = []
            self.render_devices()
        elif self.bridge.running and not self.pin:
            self.register(new_pin=True)
        self.refresh()
        if self.bridge.authenticated:
            self.refresh_devices()

    def retranslate(self, language):
        self.language = language
        for widget, text in self.bound:
            widget.setText(translate(text, language))
        self._retitle_direct()
        self.refresh()
        self.render_devices()
        self.refresh_firewall(force=True)
