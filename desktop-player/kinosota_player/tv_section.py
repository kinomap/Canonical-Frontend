"""«ТВ» section: connect modern Smart TVs directly, or old ones (Samsung Orsay...) through the PC bridge."""
from PySide6.QtCore import Qt, QTimer, Signal
from PySide6.QtWidgets import (QApplication, QCheckBox, QFrame, QHBoxLayout, QLabel, QLineEdit, QPushButton,
                               QScrollArea, QStackedWidget, QVBoxLayout, QWidget)
from .preferences import translate
from .tv_bridge import get_lan_ip

IP_CHECK_MS = 5000
MODERN, LEGACY = 0, 1
MODERN_STEPS = (
    'Установите на телевизор приложение Media Station X (Tizen, webOS, Android TV).',
    'Откройте Media Station X → Настройки → Start Parameter и введите: www.kinosota.devs.surf',
    'Запустите KINOSOTA на экране телевизора и войдите по PIN-коду. Компьютер для этого не нужен.',
)
LEGACY_STEPS = (
    'Компьютер и телевизор должны быть в одной домашней сети Wi-Fi / LAN.',
    'Включите «ТВ-мост» и скопируйте адрес ниже. Приложение должно оставаться запущенным: при закрытии окна оно сворачивается в трей, пока мост включён.',
    'На телевизоре откройте Media Station X → Настройки → Start Parameter, введите этот адрес и войдите в KINOSOTA TV. Повторный PIN-код не нужен: используется ваш вход в плеере.',
)


def _label(text, name='', wrap=True):
    x = QLabel(text)
    x.setObjectName(name)
    x.setWordWrap(wrap)
    x.setTextFormat(Qt.TextFormat.PlainText)
    return x


class TvSection(QWidget):
    bridgeToggled = Signal(bool)

    def __init__(self, bridge, language='ru', lan_ip=None, parent=None):
        super().__init__(parent)
        self.bridge = bridge
        self.language = language
        self.lan_ip = lan_ip or get_lan_ip
        self.shown_ip = ''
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
        v.addStretch(1)
        self.ip_timer = QTimer(self)
        self.ip_timer.setInterval(IP_CHECK_MS)
        self.ip_timer.timeout.connect(self.check_ip)
        self.ip_timer.start()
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
        for step in LEGACY_STEPS:
            inner.addWidget(self._bind(_label(''), step))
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
        self.start_field = QLineEdit()
        self.start_field.setReadOnly(True)
        self.start_field.setAccessibleName('Start Parameter')
        row.addWidget(self.start_field, 1)
        self.copy_button = QPushButton()
        self.copy_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bind(self.copy_button, 'Копировать')
        self.copy_button.clicked.connect(self.copy_start_parameter)
        row.addWidget(self.copy_button)
        box.addLayout(row)
        self.hint = self._bind(_label('', 'hint'), 'Media Station X → Настройки → Start Parameter. Адрес содержит личный ключ: не публикуйте его.')
        box.addWidget(self.hint)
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
            self.bridge.stop()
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
        if not self.bridge.running:
            return ''
        self.shown_ip = self.current_ip()
        return self.bridge.start_parameter('%s:%s' % (self.shown_ip, self.bridge.port))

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
        url = self.start_parameter()
        if self.start_field.text() != url:
            self.start_field.setText(url)
        self.start_field.setPlaceholderText(self.tr_('Включите ТВ-мост, чтобы получить адрес'))
        self.copy_button.setEnabled(bool(url))
        self.reset_button.setEnabled(True)

    def check_ip(self):
        """The home IP can change (DHCP, Wi-Fi switch): the address shown to the user follows it."""
        if self.bridge.running and self.current_ip() != self.shown_ip:
            self.refresh()
            return True
        return False

    def copy_start_parameter(self):
        text = self.start_field.text()
        if text:
            QApplication.clipboard().setText(text)
            self.message.setText(self.tr_('Адрес скопирован.'))

    def reset_key(self):
        self.bridge.reset_key()
        self.message.setText(self.tr_('Ключ сброшен: старый адрес больше не работает. Введите новый на телевизоре.'))
        self.refresh()

    def session_changed(self):
        """Sign-in / sign-out in the player: a signed-out account must not keep streaming to the TV."""
        if not self.bridge.authenticated:
            self.bridge.drop_streams()
        self.refresh()

    def retranslate(self, language):
        self.language = language
        for widget, text in self.bound:
            widget.setText(translate(text, language))
        self.refresh()
