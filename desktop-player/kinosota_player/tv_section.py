"""«ТВ» section: modern Smart TVs connect directly; old ones (Samsung Orsay...) go through the PC bridge.

Old TVs: Media Station X Start Parameter ``www.kinosota.devs.surf`` (no slashes) + a 6-digit one-time code shown here.
The TV types the code on the Launcher screen; the server answers with this PC's private LAN address. The raw
``http://192.168.x.x:port/tv/<key>/...`` URL is never shown; the only address shown is ``IP:port`` for the
fallback block. The account has 2 TV slots for every plan: they are listed here and can be unlinked.
"""
import logging
import time

from PySide6.QtCore import Qt, QTimer, Signal
from PySide6.QtWidgets import (QApplication, QCheckBox, QFrame, QHBoxLayout, QLabel, QLineEdit, QPushButton,
                               QScrollArea, QStackedWidget, QVBoxLayout, QWidget)
from .firewall import FirewallStatus, apply_fix, inspect_firewall, open_settings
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
    'Компьютер и телевизор должны быть в одной домашней сети Wi-Fi / LAN. Приложение должно оставаться запущенным: при закрытии окна оно сворачивается в трей, пока мост включён.',
    'Включите «ТВ-мост». На телевизоре: Media Station X → Настройки → Start Parameter → www.kinosota.devs.surf, затем откройте KINOSOTA.',
    'Введите на телевизоре 6-значный код с этого экрана. Повторный вход в аккаунт не нужен: используется ваш вход в плеере.',
)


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


class TvSection(QWidget):
    bridgeToggled = Signal(bool)

    def __init__(self, bridge, language='ru', lan_ip=None, run=None, clock=None, auth_failed=None,
                 firewall_check=None, firewall_fix=None, firewall_settings=None, parent=None):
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
        scroll.setStyleSheet('QScrollArea{background:transparent}')
        scroll.viewport().setStyleSheet('background:transparent')
        outer.addWidget(scroll)
        body = QWidget()
        body.setObjectName('tvBody')
        body.setStyleSheet('#tvBody{background:transparent}')
        scroll.setWidget(body)
        v = QVBoxLayout(body)
        v.setContentsMargins(24, 16, 24, 16)
        v.setSpacing(12)
        self.heading = self._bind(_label('', 'torrentTitle', False), 'Смотреть на телевизоре')
        v.addWidget(self.heading)
        tabs = QHBoxLayout()
        tabs.setSpacing(6)
        self.tab_buttons = []
        for index, title in ((MODERN, 'Современные ТВ (Tizen, webOS, Android TV)'), (LEGACY, 'Старые ТВ (Samsung Orsay и аналоги — через ПК-мост)')):
            b = QPushButton()
            b.setObjectName('nav')
            b.setCheckable(True)
            b.setCursor(Qt.CursorShape.PointingHandCursor)
            b.clicked.connect(lambda checked=False, i=index: self.set_tab(i))
            self._bind(b, title)
            tabs.addWidget(b)
            self.tab_buttons.append(b)
        tabs.addStretch(1)
        v.addLayout(tabs)
        self.stack = QStackedWidget()
        v.addWidget(self.stack)
        self.stack.addWidget(self._modern_page())
        self.stack.addWidget(self._legacy_page())
        v.addWidget(self._devices_card())
        v.addStretch(1)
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

    def _card(self):
        frame = QFrame()
        frame.setObjectName('card')
        inner = QVBoxLayout(frame)
        inner.setContentsMargins(18, 16, 18, 16)
        inner.setSpacing(10)
        return frame, inner

    def _modern_page(self):
        page = QWidget()
        v = QVBoxLayout(page)
        v.setContentsMargins(0, 0, 0, 0)
        card, inner = self._card()
        inner.addWidget(self._bind(_label('', 'hint'), 'Подключение напрямую, без компьютера: телевизор берёт видео прямо с медиасервера.'))
        self.modern_steps = []
        for step in MODERN_STEPS:
            label = self._bind(_label(''), step)
            self.modern_steps.append(label)
            inner.addWidget(label)
        v.addWidget(card)
        v.addStretch(1)
        return page

    def _legacy_page(self):
        page = QWidget()
        v = QVBoxLayout(page)
        v.setContentsMargins(0, 0, 0, 0)
        card, inner = self._card()
        self.legacy_steps = []
        for step in LEGACY_STEPS:
            label = self._bind(_label(''), step)
            self.legacy_steps.append(label)
            inner.addWidget(label)
        v.addWidget(card)
        control, box = self._card()
        self.toggle = QCheckBox()
        self.toggle.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bind(self.toggle, 'Включить ТВ-мост')
        self.toggle.toggled.connect(self._toggled)
        box.addWidget(self.toggle)
        self.status = _label('', 'progress')
        self.status.setProperty('tone', 'ready')
        box.addWidget(self.status)
        self.next_step = _label('', 'progress')
        self.next_step.setProperty('tone', 'active')
        box.addWidget(self.next_step)
        self.connections = _label('', 'hint')
        box.addWidget(self.connections)
        box.addWidget(self._bind(_label('', 'sectionCaption'), 'Start Parameter для Media Station X'))
        row = QHBoxLayout()
        self.start_field = QLineEdit(MSX_START_PARAMETER)
        self.start_field.setReadOnly(True)
        self.start_field.setAccessibleName('Start Parameter')
        row.addWidget(self.start_field, 1)
        self.copy_button = QPushButton()
        self.copy_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bind(self.copy_button, 'Копировать')
        self.copy_button.clicked.connect(self.copy_start_parameter)
        row.addWidget(self.copy_button)
        box.addLayout(row)
        box.addWidget(self._bind(_label('', 'sectionCaption'), 'Код для телевизора'))
        self.pin_label = QLabel('')
        self.pin_label.setObjectName('torrentTitle')
        self.pin_label.setAlignment(Qt.AlignmentFlag.AlignLeft)
        self.pin_label.setStyleSheet('font-size:38px;font-weight:700;letter-spacing:6px')
        self.pin_label.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        box.addWidget(self.pin_label)
        prow = QHBoxLayout()
        self.timer_label = _label('', 'hint', False)
        prow.addWidget(self.timer_label, 1)
        self.new_pin_button = QPushButton()
        self.new_pin_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bind(self.new_pin_button, 'Новый код')
        self.new_pin_button.clicked.connect(self.new_pin)
        prow.addWidget(self.new_pin_button)
        box.addLayout(prow)
        # Fallback: Media Station X can also take IP:port (no slashes); the bridge answers /msx/start.json.
        self.direct_toggle = QPushButton()
        self.direct_toggle.setCheckable(True)
        self.direct_toggle.setCursor(Qt.CursorShape.PointingHandCursor)
        self.direct_toggle.toggled.connect(self._direct_toggled)
        box.addWidget(self.direct_toggle)
        self.direct_frame = QFrame()
        dbox = QVBoxLayout(self.direct_frame)
        dbox.setContentsMargins(0, 0, 0, 0)
        drow = QHBoxLayout()
        self.direct_field = QLineEdit()
        self.direct_field.setReadOnly(True)
        self.direct_field.setAccessibleName('Direct address')
        drow.addWidget(self.direct_field, 1)
        self.direct_copy = QPushButton()
        self.direct_copy.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bind(self.direct_copy, 'Копировать')
        self.direct_copy.clicked.connect(self.copy_direct_address)
        drow.addWidget(self.direct_copy)
        dbox.addLayout(drow)
        dbox.addWidget(self._bind(_label('', 'hint'), 'Введите это в Media Station X → Start Parameter, если не получается по коду. Телевизор привяжется к аккаунту одним подтверждением на экране.'))
        self.direct_frame.setVisible(False)
        box.addWidget(self.direct_frame)
        actions = QHBoxLayout()
        self.reset_button = QPushButton()
        self.reset_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bind(self.reset_button, 'Сбросить ключ')
        self.reset_button.clicked.connect(self.reset_key)
        actions.addWidget(self.reset_button)
        self.diag_button = QPushButton()
        self.diag_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self.diag_button.setAccessibleName('Copy TV log')
        self._bind(self.diag_button, 'Скопировать лог ТВ')
        self.diag_button.clicked.connect(self.copy_tv_log)
        actions.addWidget(self.diag_button)
        actions.addStretch(1)
        box.addLayout(actions)
        self.message = _label('', 'hint')
        box.addWidget(self.message)
        v.addWidget(control)
        v.addWidget(self._firewall_card())
        v.addStretch(1)
        return page

    def _firewall_card(self):
        card, inner = self._card()
        self.fw_card = card
        head = QHBoxLayout()
        head.setSpacing(8)
        self.fw_heading = self._bind(_label('', 'sectionCaption', False), 'Сеть и файрвол')
        head.addWidget(self.fw_heading, 1)
        self.fw_check_button = QPushButton()
        self.fw_check_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bind(self.fw_check_button, 'Проверить')
        self.fw_check_button.clicked.connect(lambda _=False: self.refresh_firewall(force=True, deep=True))  # only this click may ask for the system password
        head.addWidget(self.fw_check_button)
        inner.addLayout(head)
        self.fw_status = _label('', 'progress')
        self.fw_status.setProperty('tone', 'muted')
        inner.addWidget(self.fw_status)
        self.fw_contact = _label('', 'hint')
        inner.addWidget(self.fw_contact)
        self.fw_probe_field = QLineEdit()
        self.fw_probe_field.setReadOnly(True)
        self.fw_probe_field.setAccessibleName('Phone check address')
        self.fw_probe_field.setVisible(False)
        inner.addWidget(self.fw_probe_field)
        self.fw_detail = _label('', 'hint')
        inner.addWidget(self.fw_detail)
        self.fw_steps = _label('', 'hint')
        self.fw_steps.setVisible(False)
        inner.addWidget(self.fw_steps)
        self.fw_cmd_frame = QFrame()
        crow = QHBoxLayout(self.fw_cmd_frame)
        crow.setContentsMargins(0, 0, 0, 0)
        self.fw_cmd_field = QLineEdit()
        self.fw_cmd_field.setReadOnly(True)
        self.fw_cmd_field.setAccessibleName('Firewall command')
        crow.addWidget(self.fw_cmd_field, 1)
        self.fw_cmd_copy = QPushButton()
        self.fw_cmd_copy.setCursor(Qt.CursorShape.PointingHandCursor)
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
        self.fw_fix_button.clicked.connect(self.fix_firewall)
        self.fw_fix_button.setVisible(False)
        actions.addWidget(self.fw_fix_button)
        self.fw_settings_button = QPushButton()
        self.fw_settings_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self.fw_settings_button.clicked.connect(self.open_firewall_settings)
        self.fw_settings_button.setVisible(False)
        actions.addWidget(self.fw_settings_button)
        actions.addStretch(1)
        inner.addLayout(actions)
        self._render_firewall(None)
        return card

    def _devices_card(self):
        card, inner = self._card()
        self.devices_card = card
        self.devices_title = _label('', 'sectionCaption', False)
        inner.addWidget(self.devices_title)
        self.devices_box = QVBoxLayout()
        self.devices_box.setSpacing(6)
        inner.addLayout(self.devices_box)
        self.devices_message = _label('', 'hint')
        inner.addWidget(self.devices_message)
        self.devices_hint = self._bind(_label('', 'hint'), 'Одинаково для всех тарифов. Компьютер и браузер место не занимают. Лишний телевизор можно отвязать прямо здесь.')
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
        self.message.setText('')
        if checked:
            try:
                self.bridge.start()
            except OSError:
                self.toggle.blockSignals(True)
                self.toggle.setChecked(False)
                self.toggle.blockSignals(False)
                self.message.setText(self.tr_('Не удалось запустить ТВ-мост: порт недоступен.'))
            else:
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
            self.devices_timer.stop()
            self.status_timer.stop()
            self.keepalive_timer.stop()
        self.shown_ip = ''
        self.refresh()
        self.bridgeToggled.emit(self.bridge.running)

    def set_bridge_enabled(self, enabled):
        self.toggle.setChecked(bool(enabled))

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
            self.message.setText(self.tr_('Войдите в аккаунт в KINOSOTA Player: без этого код не выдаётся.'))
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
            self.message.setText(str(error) if getattr(error, 'status', None) in (401, 403, 409, 422, 429) and str(error) else self.tr_('Не удалось получить код. Проверьте соединение и нажмите «Новый код».'))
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
        """The only proof that the home network can really reach the bridge: another device already did."""
        contact = getattr(self.bridge, 'last_lan_contact', None) if self.bridge.running else None
        port = self._bridge_port()
        if not self.bridge.running:
            self.fw_contact.setText('')
            self.fw_probe_field.setVisible(False)
        elif contact:
            when = time.strftime('%H:%M:%S', time.localtime(contact[0]))
            self.fw_contact.setText('%s %s (%s)' % (self.tr_('Последнее обращение из сети:'), when, contact[1]))
            self.fw_probe_field.setVisible(False)
        else:
            self.fw_contact.setText(self.tr_('Пока ни один другой устройство не достучалось до моста. Быстрая проверка: откройте на телефоне в этой же Wi-Fi адрес:'))
            self.fw_probe_field.setText('http://%s:%d/msx/start.json' % (self.current_ip(), port))
            self.fw_probe_field.setVisible(True)
        self.render_next_step()

    def render_next_step(self):
        """One plain sentence: what to do now."""
        contact = getattr(self.bridge, 'last_lan_contact', None)
        blocked = bool(self.fw_info is not None and self.fw_info.state == 'blocked')
        if not self.bridge.running:
            text, tone = 'Шаг 1. Включите «ТВ-мост».', 'muted'
        elif not self.bridge.authenticated:
            text, tone = 'Войдите в аккаунт в KINOSOTA Player: без этого код не выдаётся.', 'error'
        elif blocked:
            text, tone = 'Шаг 2. Разрешите порт в файрволе (см. ниже), потом нажмите «Проверить».', 'error'
        elif self.devices:
            text, tone = 'Готово: ТВ привязан. В следующий раз код не нужен: просто откройте KINOSOTA в Media Station X, плеер должен быть запущен.', 'ready'
        elif contact:
            text, tone = 'Связь с сетью есть. Шаг 3. На телевизоре: Media Station X → Start Parameter → www.kinosota.devs.surf → введите код с этого экрана.', 'active'
        else:
            text, tone = 'Шаг 2. Проверьте сеть: откройте на телефоне адрес из блока «Сеть и файрвол». Дальше введите код на телевизоре.', 'active'
        self.next_step.setText(self.tr_(text))
        self._set_tone(self.next_step, tone)

    def new_pin(self):
        self.message.setText('')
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
            if item.layout():
                while item.layout().count():
                    sub = item.layout().takeAt(0)
                    if sub.widget():
                        sub.widget().deleteLater()
                item.layout().deleteLater()
        self.devices_title.setText('%s (%d %s %d)' % (self.tr_('Привязанные ТВ'), len(self.devices), self.tr_('из'), self.device_limit))
        for device in self.devices:
            row = QHBoxLayout()
            label = _label('%s · %s' % (device.get('name') or 'TV', self._kind(device.get('kind'))), 'hint', False)
            busy = device.get('id') in self.unlinking
            button = QPushButton(self.tr_('Отвязываем…' if busy else 'Отвязать'))
            button.setEnabled(not busy)
            button.setCursor(Qt.CursorShape.PointingHandCursor)
            button.clicked.connect(lambda checked=False, d=device.get('id'): self.unlink(d))
            row.addWidget(label, 1)
            row.addWidget(button)
            self.devices_box.addLayout(row)
            self.device_rows.append((label, button))
        self.render_next_step()

    def _kind(self, kind):
        return self.tr_({'tv_web': 'Smart TV (/tv)', 'msx': 'Media Station X', 'tv_bridge': 'Старый ТВ через ПК-мост'}.get(kind, 'ТВ'))

    def unlink(self, device_id):
        if not device_id or device_id in self.unlinking:
            return
        self.unlinking.add(device_id)
        self.devices_gen += 1  # answers of listings that were already in flight are stale now
        self.devices_message.setText(self.tr_('Отвязываем телевизор…'))
        self.render_devices()

        def done(_):
            self.unlinking.discard(device_id)
            self.devices = [d for d in self.devices if d.get('id') != device_id]
            self.devices_message.setText(self.tr_('Телевизор отвязан.'))
            self.render_devices()
            self.refresh_devices()

        def failed(error):
            self.unlinking.discard(device_id)
            self.devices_message.setText(str(error) or self.tr_('Не удалось отвязать телевизор.'))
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

    def _render_firewall(self, info):
        self.fw_info = info
        self.render_next_step()
        if info is None:
            self._set_tone(self.fw_status, 'muted')
            self.fw_status.setText(self.tr_('Нажмите «Проверить» или включите «ТВ-мост», чтобы проверить доступность порта для ТВ.'))
            self.fw_detail.setText('')
            self.fw_steps.setVisible(False)
            self.fw_cmd_frame.setVisible(False)
            self.fw_fix_button.setVisible(False)
            self.fw_settings_button.setVisible(False)
            return
        tone = {'ready': 'ready', 'prompt': 'active', 'blocked': 'error'}.get(info.state, 'muted')
        self._set_tone(self.fw_status, tone)
        self.fw_status.setText(info.title)
        self.fw_detail.setText(info.detail)
        if info.steps:
            numbered = '\n'.join('%d. %s' % (idx, step) for idx, step in enumerate(info.steps, 1))
            self.fw_steps.setText(numbered)
            self.fw_steps.setVisible(True)
        else:
            self.fw_steps.setVisible(False)
        if info.manual_command:
            self.fw_cmd_field.setText(info.manual_command)
            self.fw_cmd_frame.setVisible(True)
        else:
            self.fw_cmd_frame.setVisible(False)
        self.fw_fix_button.setText(info.action_label or self.tr_('Открыть порт в файрволе'))
        self.fw_fix_button.setVisible(bool(info.can_fix))
        self.fw_fix_button.setEnabled(bool(info.can_fix) and not self.fw_fixing)
        self.fw_settings_button.setText(info.settings_label or self.tr_('Открыть настройки сети'))
        self.fw_settings_button.setVisible(bool(info.can_open_settings))

    def refresh_firewall(self, force=False, deep=False):
        if self.fw_checking or self.fw_fixing:
            return
        port = self._bridge_port()
        ext = int(getattr(self.bridge, 'external_requests', 0) or 0)
        if not force and self.fw_info is not None and self.fw_port == port and ext == 0:
            return
        self.fw_checking = True
        self.fw_check_button.setEnabled(False)
        lang = self.language

        def done(info):
            self.fw_checking = False
            self.fw_check_button.setEnabled(True)
            if isinstance(info, FirewallStatus):
                self.fw_port = port
                self._render_firewall(info)

        def failed(_error):
            self.fw_checking = False
            self.fw_check_button.setEnabled(True)

        options = {'deep': True} if deep else {}  # the full (password-protected) kernel-rules check only on the viewer's own click
        self.run(lambda: self.firewall_check(port=port, external_requests=ext, language=lang, **options), done, failed)

    def fix_firewall(self):
        if self.fw_fixing:
            return
        self.fw_fixing = True
        self.fw_fix_button.setEnabled(False)
        port = self._bridge_port()
        lang = self.language

        def done(result):
            self.fw_fixing = False
            ok, msg = result if isinstance(result, tuple) and len(result) == 2 else (bool(result), '')
            if msg:
                self.message.setText(msg)
            self.refresh_firewall(force=True)
            if not ok:
                self.fw_fix_button.setEnabled(bool(self.fw_info and self.fw_info.can_fix))

        def failed(_error):
            self.fw_fixing = False
            self.fw_fix_button.setEnabled(bool(self.fw_info and self.fw_info.can_fix))

        self.run(lambda: self.firewall_fix(port=port, language=lang), done, failed)

    def open_firewall_settings(self):
        try:
            self.firewall_settings()
        except Exception:
            pass

    def copy_firewall_command(self):
        text = self.fw_cmd_field.text()
        if text:
            QApplication.clipboard().setText(text)
            self.message.setText(self.tr_('Команда скопирована.'))

    # ----- display -----
    def _direct_toggled(self, shown):
        self.direct_frame.setVisible(bool(shown))
        self._retitle_direct()

    def _retitle_direct(self):
        arrow = '▾ ' if self.direct_toggle.isChecked() else '▸ '
        self.direct_toggle.setText(arrow + self.tr_('Прямой локальный адрес для MSX (без /)'))

    def refresh(self):
        running = self.bridge.running
        if self.toggle.isChecked() != running:
            self.toggle.blockSignals(True)
            self.toggle.setChecked(running)
            self.toggle.blockSignals(False)
        self.status.setText(self.tr_('Запущен') if running else self.tr_('Остановлен'))
        self._set_tone(self.status, 'ready' if running else 'idle')
        self.connections.setText('%s %d' % (self.tr_('Активных подключений:'), self.bridge.active_connections))
        self.start_field.setText(self.start_parameter())
        self.copy_button.setEnabled(True)
        direct = self.direct_address()
        if self.direct_field.text() != direct:
            self.direct_field.setText(direct)
        self.direct_field.setPlaceholderText(self.tr_('Включите ТВ-мост, чтобы получить адрес'))
        self.direct_copy.setEnabled(bool(direct))
        self.reset_button.setEnabled(True)
        if running and int(getattr(self.bridge, 'external_requests', 0) or 0) > 0:
            verified_title = self.tr_('Связь с ТВ в домашней сети работает')
            if self.fw_info is None or self.fw_info.title != verified_title:
                self._render_firewall(FirewallStatus(
                    state='ready',
                    title=verified_title,
                    detail=self.tr_('Телевизор или телефон уже обращался к мосту — файрвол пропускает подключения.'),
                ))
        self.render_pin()

    def check_ip(self):
        """The home IP can change (DHCP, Wi-Fi switch): the fallback address follows it and the server is told quietly."""
        if self.bridge.running and self.current_ip() != self.shown_ip:
            self.refresh()
            self.register(new_pin=False)
            return True
        return False

    def copy_start_parameter(self):
        QApplication.clipboard().setText(self.start_field.text())
        self.message.setText(self.tr_('Адрес скопирован.'))

    def copy_direct_address(self):
        text = self.direct_field.text()
        if text:
            QApplication.clipboard().setText(text)
            self.message.setText(self.tr_('Адрес скопирован.'))

    def copy_tv_log(self):
        """``bridge.diag`` (the event timeline the TV player sent) to the clipboard and to the PC log; no URLs, no tokens."""
        count = len(self.bridge.diag.events())
        text = self.bridge.diag_text()
        QApplication.clipboard().setText(text)
        diag_log.info('TV log copied by the viewer (%d events)\n%s', count, text)
        if count:
            self.message.setText(self.tr_('Лог ТВ скопирован, событий: %d.') % count)
        else:
            self.message.setText(self.tr_('Лог ТВ пока пуст: запустите фильм на телевизоре и скопируйте снова.'))

    def reset_key(self):
        self.bridge.reset_key()
        self.message.setText(self.tr_('Ключ сброшен: старый адрес больше не работает. Введите новый код на телевизоре.'))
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
        if self.fw_info is None:
            self._render_firewall(None)
        else:
            self.refresh_firewall(force=True)
