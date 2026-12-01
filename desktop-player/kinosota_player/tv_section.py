"""«ТВ» section: modern Smart TVs connect directly; old ones (Samsung Orsay...) go through the PC bridge.

Old TVs: Media Station X Start Parameter ``www.kinosota.devs.surf`` (no slashes) + a 6-digit one-time code shown here.
The TV types the code on the Launcher screen; the server answers with this PC's private LAN address. The raw
``http://192.168.x.x:port/tv/<key>/...`` URL is never shown; the only address shown is ``IP:port`` for the
fallback block. The account has 2 TV slots for every plan: they are listed here and can be unlinked.
"""
import time

from PySide6.QtCore import Qt, QTimer, Signal
from PySide6.QtWidgets import (QApplication, QCheckBox, QFrame, QHBoxLayout, QLabel, QLineEdit, QPushButton,
                               QScrollArea, QStackedWidget, QVBoxLayout, QWidget)
from .preferences import translate
from .tv_bridge import MSX_START_PARAMETER, PIN_REFRESH_MARGIN, get_lan_ip

IP_CHECK_MS = 5000
DEVICES_REFRESH_MS = 10000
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

    def __init__(self, bridge, language='ru', lan_ip=None, run=None, clock=None, parent=None):
        super().__init__(parent)
        self.bridge = bridge
        self.language = language
        self.lan_ip = lan_ip or get_lan_ip
        self.run = run or _sync_run
        self.clock = clock or time.monotonic
        self.shown_ip = ''
        self.pin = ''
        self.pin_expires = 0.0
        self.registering = False
        self.devices = []
        self.device_limit = TV_DEVICE_LIMIT
        self.device_rows = []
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
        actions.addStretch(1)
        box.addLayout(actions)
        self.message = _label('', 'hint')
        box.addWidget(self.message)
        v.addWidget(control)
        v.addStretch(1)
        return page

    def _devices_card(self):
        card, inner = self._card()
        self.devices_card = card
        self.devices_title = _label('', 'sectionCaption', False)
        inner.addWidget(self.devices_title)
        self.devices_box = QVBoxLayout()
        self.devices_box.setSpacing(6)
        inner.addLayout(self.devices_box)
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
                self.register(new_pin=True)
                self.refresh_devices()
        else:
            self._forget_pin()
            if self.bridge.authenticated:
                self.run(self.bridge.close_session, None, lambda error: None)
            self.bridge.stop()
            self.devices_timer.stop()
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

    # ----- one-time code -----
    def register(self, new_pin=False):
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
            self.message.setText(str(error) if getattr(error, 'status', None) in (401, 403, 409, 422, 429) and str(error) else self.tr_('Не удалось получить код. Проверьте соединение и нажмите «Новый код».'))
            self.render_pin()

        self.run(lambda: self.bridge.register_session(ip, new_pin), done, failed)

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

        def done(data):
            rows = (data or {}).get('devices')
            self.devices = rows if isinstance(rows, list) else []
            limit = (data or {}).get('limit')
            self.device_limit = limit if isinstance(limit, int) and limit > 0 else TV_DEVICE_LIMIT
            self.render_devices()

        self.run(self.bridge.list_tv_devices, done, lambda error: None)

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
            button = QPushButton(self.tr_('Отвязать'))
            button.setCursor(Qt.CursorShape.PointingHandCursor)
            button.clicked.connect(lambda checked=False, d=device.get('id'): self.unlink(d))
            row.addWidget(label, 1)
            row.addWidget(button)
            self.devices_box.addLayout(row)
            self.device_rows.append((label, button))

    def _kind(self, kind):
        return self.tr_({'tv_web': 'Smart TV (/tv)', 'msx': 'Media Station X', 'tv_bridge': 'Старый ТВ через ПК-мост'}.get(kind, 'ТВ'))

    def unlink(self, device_id):
        if not device_id:
            return

        def done(_):
            self.message.setText(self.tr_('Телевизор отвязан.'))
            self.refresh_devices()

        def failed(error):
            self.message.setText(str(error) or self.tr_('Не удалось отвязать телевизор.'))

        self.run(lambda: self.bridge.revoke_tv_device(device_id), done, failed)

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
        self.status.setProperty('tone', 'ready' if running else 'idle')
        self.status.style().unpolish(self.status)
        self.status.style().polish(self.status)
        self.connections.setText('%s %d' % (self.tr_('Активных подключений:'), self.bridge.active_connections))
        self.start_field.setText(self.start_parameter())
        self.copy_button.setEnabled(True)
        direct = self.direct_address()
        if self.direct_field.text() != direct:
            self.direct_field.setText(direct)
        self.direct_field.setPlaceholderText(self.tr_('Включите ТВ-мост, чтобы получить адрес'))
        self.direct_copy.setEnabled(bool(direct))
        self.reset_button.setEnabled(True)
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
