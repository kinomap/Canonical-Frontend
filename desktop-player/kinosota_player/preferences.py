"""Local, non-secret preferences and deterministic RU/EN presentation.

Catalogue providers do not always supply an English translation. Never invent one:
prefer title_en, then provider original_title, then the catalogue title. 0.2.0: in Russian the
Russian title is the heading (as on the website) and the original one goes under it.
"""
import re
from PySide6.QtCore import QSettings

TEXT = {
 'Сессия завершена. Откройте фильм снова.':'Playback session ended. Open the movie again.',
 'Воспроизведение завершено.':'Playback finished.',
 'Проверяем доступность фильма…':'Checking movie availability…',
 'Не удалось воспроизвести видео. Проверьте соединение и повторите позднее.':'Could not play the video. Check your connection and try again later.',
 'Ваш личный\nкинотеатр.':'Your personal\ncinema.',
 'Каталог KINOSOTA и просмотр через mpv.\nВойдите аккаунтом сайта и выбирайте кино.':'Your KINOSOTA library, powered by mpv.\nSign in with your website account.',
 'Вход в KINOSOTA':'Sign in to KINOSOTA',
 'Войдите аккаунтом сайта — подписка не обязательна.':'Sign in with your website account — no subscription needed.',
 'Подтвердите вход во вкладке браузера — приложение откроет каталог само…':'Confirm the sign-in in the browser tab — the app opens the catalogue by itself…',
 'Логин или email':'Username or email','Пароль':'Password','Код 2FA':'2FA code',
 'Если включена двухфакторная защита':'Only if two-factor authentication is enabled',
 'Запомнить вход в защищённом хранилище ОС':'Remember me in the secure OS vault',
 'Войти':'Sign in','или':'or','Войти через аккаунт в браузере  →':'Continue in browser  →',
 '← Назад':'← Previous','Далее →':'Next →','Выйти':'Sign out',
 'Поиск фильмов — название или латиница…':'Search movies by title…',
 'Настройки':'Settings','Закрыть настройки':'Close settings','ПРЕДПОЧТЕНИЯ':'PREFERENCES',
 'Язык интерфейса':'Interface language','Названия фильмов':'Movie titles',
 'Сохраняются на этом устройстве.':'Saved on this device.',
 'EN: английское название, если доступно; иначе — оригинальное или название каталога.':'EN: English when supplied; otherwise the original or catalogue title.',
 'АККАУНТ':'ACCOUNT','Логин':'Username','Почта':'Email','Подписка':'Subscription',
 'Активная платная':'Active · paid','Пробная':'Trial','Бесплатная':'Free','Истекла':'Expired',
 'Не указана':'Not provided','Нет данных':'Unavailable','Обновить аккаунт':'Refresh account',
 'Загружаем аккаунт…':'Loading account…','Не удалось загрузить аккаунт. Повторите.':'Could not load account. Try again.',
 'Введите логин и пароль.':'Enter your username and password.',
 'Проверяем аккаунт…':'Checking your account…','Вход выполнен. Выберите фильм.':'Signed in. Choose a movie.',
 'Вход выполнен. Защищённое хранилище недоступно: сессия останется только в памяти.':'Signed in. Secure vault unavailable; session is kept in memory only.',
 'Ищем фильмы…':'Searching movies…','Загружаем каталог…':'Loading your library…',
 'Ничего не найдено. Попробуйте другое название.':'No results. Try another title.',
 'Выберите фильм':'Choose a movie','Открываем фильм…':'Opening movie…',
 'Не удалось выполнить действие. Проверьте установку mpv и соединение.':'Could not complete the action. Check mpv and your connection.',
 'mpv не установлен. Переустановите KINOSOTA Player.':'mpv is not installed. Reinstall KINOSOTA Player.',
 'Не удалось запустить окно воспроизведения.':'Could not start the playback window.',
 'mpv не отвечает. Попробуйте переустановить приложение.':'mpv is not responding. Try reinstalling the application.',
 'mpv отклонил команду воспроизведения.':'mpv rejected the playback command.',
 'Вы вышли из аккаунта. Сайт также может запросить повторный вход.':'Signed out. The website may also ask you to sign in again.',
 'Подтвердите вход в открывшемся окне браузера.\nВводить код не нужно.':'Confirm sign-in in your browser.\nNo code is needed.',
 'Ожидаем подтверждение входа в браузере…':'Waiting for browser confirmation…',
 'Время подтверждения истекло. Повторите вход через браузер.':'Confirmation expired. Start browser sign-in again.',
 'Сессия истекла. Войдите снова.':'Your session expired. Please sign in again.',
 'Для приложения нужна действующая платная подписка.':'An active paid subscription is required.',
 'Фильм не найден.':'Movie not found.','Сейчас этот источник недоступен.':'This source is currently unavailable.',
 'Слишком много попыток. Подождите и повторите.':'Too many attempts. Please wait and try again.',
 'Сервис временно недоступен.':'Service temporarily unavailable.','Не удалось выполнить запрос.':'Request failed.',
 'Нет соединения. Проверьте интернет и повторите.':'No connection. Check your internet and try again.',
 'Сервер не вернул сессию приложения.':'The server did not return an app session.',
 'Введите код из приложения-аутентификатора.':'Enter the code from your authenticator app.',
 'Фильм больше недоступен на сайте. Попробуйте позднее — возможно, он появится снова.':'This movie is no longer available. Please try again later.',
 'Медиасервер временно недоступен. Приложение продолжает работать — попробуйте открыть фильм чуть позже.':'Media server unavailable. The app is still working; try this movie later.',
}

TEXT.update({'ВАШ КИНОТЕАТР': 'YOUR CINEMA', 'Мой аккаунт': 'My account', 'О приложении': 'About', 'Помощь': 'Help', 'Персонализируйте приложение под себя.': 'Make the player your own.', 'Интерфейс': 'Interface', 'Язык управления приложением.': 'Choose the app interface language.', 'На каком языке показывать названия.': 'Choose how movie titles are displayed.', 'Язык названий': 'Title language', 'Аккаунт': 'Account', 'Информация о текущем аккаунте.': 'Your current account information.', 'Обновить данные аккаунта': 'Refresh account details', 'Управлять подпиской на сайте': 'Manage subscription on website', 'Выйти из аккаунта': 'Sign out', 'Приложение': 'Application', 'Версия и системная информация.': 'Version and system information.', 'Проверить доступные версии': 'Check available versions', 'Удалить приложение…': 'Uninstall application…', 'Удаление потребует подтверждения ОС. Данные аккаунта на сайте останутся.': 'Removal requires OS confirmation. Your website account is preserved.', 'Установка и безопасность.': 'Installation and security.', 'Windows: запуск после установки включён в мастере. macOS: перенесите приложение в Applications и откройте его. Linux: откройте пакет в менеджере приложений, затем нажмите «Открыть» или запустите KINOSOTA из меню.': 'Windows: launch after setup is enabled in the wizard. macOS: drag the app to Applications, then open it. Linux: open the package in your software manager, then choose Open or launch KINOSOTA from the app menu.', 'Не отключайте защиту ОС. Подпись Windows и notarization macOS пока не подтверждены.': 'Do not disable OS security. Windows signing and macOS notarization are not yet verified.', 'Открыть руководство на сайте': 'Open installation guide', 'Копировать': 'Copy', 'Гость': 'Guest', 'Удалить приложение': 'Uninstall application', 'Удалить KINOSOTA Player с этого компьютера? ОС запросит подтверждение. Другие приложения и аккаунт на сайте не будут удалены.': 'Remove KINOSOTA Player from this computer? The OS will ask for confirmation. Other apps and your website account will not be removed.', 'Подтвердите удаление в системном окне.': 'Confirm removal in the system dialog.', 'Закрыть': 'Close', 'Удаление отменено или недоступно. Приложение не удалено. Закройте окно и повторите через менеджер пакетов.': 'Removal was cancelled or unavailable. The app was not removed. Close this dialog and try your package manager.', 'macOS: закройте плеер и переместите KINOSOTA Player из Applications в Корзину.': 'macOS: close the player and move KINOSOTA Player from Applications to the Trash.', 'Удаление доступно для установленного пакета. Откройте системный менеджер приложений.': 'Uninstall is available for the installed package. Open your system software manager.'})

# 0.1.6: «Торренты» section and website «▶ Смотреть» launches.
TEXT.update({
 'Каталог':'Catalogue','Торренты':'Torrents','Кинотека':'Library','Фильмы':'Movies','Сериалы':'Series',
 'Поиск фильмов и сериалов — название…':'Search movies and series by title…','← К списку':'← Back to list',
 'КАЧЕСТВО':'QUALITY','ЯЗЫК':'LANGUAGE','Русская озвучка':'Russian audio','Украинская озвучка':'Ukrainian audio',
 'Английская дорожка':'English audio','Сериал':'Series','Фильм':'Movie','Выбрано':'Selected','сид':'seeds',
 'Подождите…':'Please wait…','Загружаем…':'Loading…','Повторить':'Retry','Нужна подписка PRO':'PRO subscription required',
 '▶  Смотреть':'▶  Watch','Серия не найдена':'Episode not found','Подготовить раздачу':'Prepare release',
 'Готовим раздачу…':'Preparing release…','Найти раздачи':'Find releases','Добавить в кинотеку':'Add to library',
 'Сезон':'Season','Серия':'Episode','Спецвыпуски':'Specials','Загружаем кинотеку…':'Loading your library…',
 'В кинотеке пока пусто. Найдите фильм или сериал и добавьте его.':'Your library is empty. Find a movie or series and add it.',
 'Раздача поставлена в очередь на проверку':'The release is queued for checking',
 'Повторный поиск станет доступен чуть позже':'Another search will be available a little later',
 'Добавьте запись в кинотеку, чтобы начать поиск':'Add the title to your library to start the search',
 'Ищем раздачи…':'Searching releases…','Добавлено в кинотеку — ищем раздачи':'Added to your library — searching releases',
 'Не удалось выполнить действие. Повторите попытку.':'Could not complete the action. Please try again.',
 'Ссылка из браузера не распознана. Нажмите «Смотреть» на сайте ещё раз.':'The browser link was not recognised. Press “Watch” on the website again.',
 'Войдите в аккаунт — фильм с сайта откроется сразу после входа.':'Sign in — the title from the website opens right after.',
 'Открываем фильм с сайта…':'Opening the title from the website…',
 'Не удалось открыть фильм с сайта. Нажмите «Смотреть» ещё раз.':'Could not open the title from the website. Press “Watch” again.',
 'Этот запуск создан другим аккаунтом. Войдите в приложение тем же аккаунтом, что и на сайте.':'This launch belongs to another account. Sign in to the app with the same account as on the website.',
 'Ссылка устарела. Нажмите «Смотреть» на сайте ещё раз.':'The link has expired. Press “Watch” on the website again.',
 'Для просмотра торрентов нужна подписка PRO.':'A PRO subscription is required for torrents.',
 'Раздача ещё готовится. Попробуйте через минуту.':'The release is still being prepared. Try again in a minute.',
 'Такой серии нет в выбранной раздаче.':'This episode is not in the selected release.',
 'Медиасервер временно недоступен. Попробуйте открыть фильм чуть позже.':'Media server unavailable. Try this title a little later.',
})

# 0.1.7: header sections, «Фильтры» panel, found counter, pages and bookmarks.
TEXT.update({
 'Главная':'Home','Поиск фильмов и сериалов...':'Search movies and series...','Сетка':'Grid','Список':'List',
 'Найдено:':'Found:','Страница':'Page','Вперёд →':'Next →','Торрент':'Torrent',
 'Фильтры':'Filters','Показать фильтры':'Show filters','Скрыть фильтры':'Hide filters',
 'Жанры':'Genres','Рейтинг':'Rating','Год выпуска':'Release year','Источник':'Source','Сортировка':'Sort by',
 'Сбросить':'Reset','Все жанры':'All genres','Выбрать жанры':'Choose genres','Убрать жанр':'Remove genre',
 'Сбросить жанры':'Clear genres','Загружаем жанры…':'Loading genres…',
 'Не удалось загрузить жанры. Откройте список ещё раз.':'Could not load genres. Open the list again.',
 'Любой':'Any','от':'from','С любого':'From any','По любой':'To any',
 'Все источники':'All sources','KINOSOTA':'KINOSOTA','По популярности':'Most popular','По рейтингу':'Top rated',
 'Новинки':'Newest','По названию':'Title A–Z','Сериалы доступны только из торрентов':'Series come from torrents only',
 'Ничего не найдено. Измените или сбросьте фильтры.':'Nothing found. Change or reset the filters.',
 'Добавлено в кинотеку':'Added to your library','Удалено из кинотеки':'Removed from your library',
 'Фильм больше недоступен':'This movie is no longer available','Загружаем каталог…':'Loading the catalogue…',
})

# 0.1.8: title page as on the website (facts, «О фильме», «В ролях»), search suggestions, stream warm-up.
TEXT.update({
 'Готово':'Ready','ОЗВУЧКА':'VOICE-OVER','СЕРИЯ':'EPISODE','В РОЛЯХ':'CAST',
 'О ФИЛЬМЕ':'ABOUT THE MOVIE','О СЕРИАЛЕ':'ABOUT THE SERIES',
 'Описание на русском языке пока недоступно.':'No Russian description yet.',
 'Режиссёр':'Director','Режиссёры':'Directors','Создатель':'Creator','Создатели':'Creators',
 'Студия':'Studio','Студии':'Studios','Страна':'Country','Страны':'Countries',
 'Подготавливаем поток… Первый запуск может занять до минуты.':'Preparing the stream… The first start can take up to a minute.',
 'Переподключаемся…':'Reconnecting…',
 'Ссылка на поток устарела. Откройте фильм снова.':'The stream link has expired. Open the title again.',
 'Раздача пока не отдаёт видео. Попробуйте ещё раз через минуту.':'The release is not sending video yet. Try again in a minute.',
 'Ищем':'Searching for','Смотреть':'Watch','Найти':'Search',
})

# 0.1.9: title page laid out as on the website (sticky poster, quality and language pickers), in-app updates.
TEXT.update({
 'Назад':'Back','Выбрано:':'Selected:','Релиз:':'Release:','Бюджет:':'Budget:',
 'Убрать из кинотеки':'Remove from library',
 'Обновления':'Updates','Проверить обновления':'Check for updates','Проверяем обновления…':'Checking for updates…',
 'Установлена последняя версия':'You have the latest version','Доступна версия':'Version available',
 'Обновить до':'Update to','Скачиваем обновление…':'Downloading the update…','Отмена':'Cancel',
 'Обновление отменено':'Update cancelled','Проверяем файл…':'Verifying the file…',
 'Устанавливаем обновление…':'Installing the update…',
 'Подтвердите установку в системном окне. Плеер перезапустится сам.':'Confirm the installation in the system dialog. The player restarts by itself.',
 'Установка отменена. Текущая версия продолжает работать.':'Installation cancelled. The current version keeps working.',
 'Не удалось установить обновление. Скачайте пакет на сайте.':'Could not install the update. Download the package from the website.',
 'Файл обновления повреждён. Повторите попытку.':'The update file is damaged. Please try again.',
 'Не удалось проверить обновления':'Could not check for updates',
 'Сборка для этой системы пока не опубликована':'A build for this system is not published yet',
 'Обновления доступны с подпиской PRO':'Updates are available with a PRO subscription',
 'Войдите, чтобы скачать обновление':'Sign in to download the update',
 'Обновление из приложения работает для установленного пакета. Скачайте новую версию на сайте.':'In-app updates work for the installed package. Download the new version from the website.',
 'Открыть страницу загрузки':'Open the download page',
 'Откройте образ и перенесите KINOSOTA Player в Applications с заменой.':'Open the disk image and drag KINOSOTA Player to Applications, replacing the old copy.',
 'Установщик запущен. Плеер закроется, чтобы обновиться.':'The installer is running. The player closes to update.',
 'Текущая версия':'Current version',
 'Новая версия устанавливается поверх текущей: вход и настройки сохраняются.':'A new version installs over this one: your sign-in and settings stay.',
 'Доступно обновление KINOSOTA Player — откройте настройки, раздел «О приложении».':'A KINOSOTA Player update is available: open Settings → About.',
 'Не удалось сохранить обновление. Освободите место на диске и повторите.':'Could not save the update. Free some disk space and try again.',
})

# 0.2.0: one «Аудио» button and the audio track dialog on the title page.
TEXT.update({
 'Аудио':'Audio','АУДИО':'AUDIO','Аудио:':'Audio:','Выбор аудиодорожки':'Choose an audio track','Выбрать':'Select',
 'Русский':'Russian','Украинский':'Ukrainian','Английский':'English',
 'Дубляж':'Dubbing','Многоголосый':'Multi-voice','Двухголосый':'Two-voice','Одноголосый':'Single-voice',
 'Авторский':'Author voice-over',
 'Быстро переключить звуковую дорожку во время просмотра можно прямо в плеере (кнопка 💬 на нижней панели управления)':
  'You can switch the audio track while watching right in the player (the 💬 button on the bottom control bar)',
 'Срок действия сессии истек. Пожалуйста, войдите снова.':'Your session has expired. Please sign in again.',
 'Запоминать вход на этом компьютере':'Remember sign-in on this computer',
 'Авторизован':'Authorized',
 'Вы вошли как':'Signed in as',
 'Запуск отменён.':'Launch cancelled.',
})

# 0.3.8 «ТВ»: managed bridge — three cards, one honest verdict from the rules, the live HTTP probe and the network.
TEXT.update({
    'Мост и JSON': 'Bridge & JSON', 'Файрвол ОС': 'OS firewall', 'Связь с ТВ': 'Link to the TV',
    'Обнаружен VPN ({names}) — если ТВ не видит ПК, разрешите доступ к локальной сети в VPN или отключите его на время просмотра.':
        'VPN detected ({names}) — if the TV cannot see the PC, allow local network access in the VPN or turn it off while watching.',
    'Не проверено': 'Not checked', 'Мост готов к работе · порт {port} открыт': 'Bridge is ready · port {port} is open',
    'Настройки ОС': 'OS settings', 'Открыть доступ в Windows': 'Open access in Windows', 'Открыть доступ для ТВ': 'Open access for the TV',
    'Разрешить в macOS': 'Allow in macOS',
    'Брандмауэр macOS блокирует KINOSOTA Player': 'The macOS firewall blocks KINOSOTA Player',
    'KINOSOTA Player нет в списке разрешённых брандмауэра macOS': 'KINOSOTA Player is not in the macOS firewall allow list',
    'Мост выключен — порт {port} не прослушивается': 'Bridge is off — port {port} is not listening',
    'ТВ-мост выключен — порт {port} не прослушивается': 'TV bridge is off — port {port} is not listening',
    'Телевизор уже подключался к мосту': 'A TV has already connected to the bridge',
    'Запрос из домашней сети дошёл до моста: файрвол пропускает подключения.': 'A request from the home network reached the bridge: the firewall lets connections through.',
    'nftables: запретов нет': 'nftables: nothing blocks it',
    'Нажмите «Открыть доступ для ТВ» и подтвердите системный пароль: плеер разрешит TCP {port} только для домашней сети и сразу перепроверит правила.':
        'Click «Open access for the TV» and confirm the system password: the player allows TCP {port} for the home network only and re-checks the rules right away.',
    'Правило в отдельной защите nftables действует до её перезапуска: чтобы сохранить его навсегда, добавьте такое же разрешение в её конфигурацию.':
        'The rule in a separate nftables guard lasts until it restarts: to keep it, add the same allow rule to its configuration.',
    'То, что плеер не меняет сам, разрешите командой в терминале:': 'Allow what the player does not change itself with a terminal command:',
    'Порт {port} блокирует: {names}': 'Port {port} is blocked by: {names}',
    'Телевизор не сможет подключиться к мосту, пока TCP {port} из домашней сети запрещён.': 'The TV cannot connect to the bridge while TCP {port} from the home network is blocked.',
    'Правила файрвола не проверены': 'Firewall rules not checked',
    'Без системного помощника KINOSOTA (пакет .deb) плеер не может прочитать правила файрвола Linux, поэтому не обещает, что порт {port} открыт.':
        'Without the KINOSOTA system helper (.deb package) the player cannot read the Linux firewall rules, so it does not promise that port {port} is open.',
    'Нет разрешающего правила для порта {port}': 'No allow rule for port {port}',
    'Брандмауэр Windows молча отбрасывает входящие подключения без правила: ТВ не подключится.': 'Windows Firewall silently drops incoming connections without a rule: the TV will not connect.',
    'Правила Брандмауэра Windows не проверены': 'Windows Firewall rules not checked',
    'Не удалось прочитать правила брандмауэра. Создайте правило для порта {port}, чтобы ТВ мог подключиться.': 'Could not read the firewall rules. Create a rule for port {port} so the TV can connect.',
    'Без разрешения брандмауэр macOS не пустит ТВ к порту {port}.': 'Without permission the macOS firewall will not let the TV reach port {port}.',
    'порт {preferred} был занят': 'port {preferred} was busy',
    'Телевизор уже подключался из домашней сети': 'A TV has already connected from the home network',
    'Телевизор в вашей Wi-Fi / LAN может подключиться к {ip}:{port}.': 'A TV on your Wi-Fi / LAN can connect to {ip}:{port}.',
    'UFW разрешает порт': 'UFW allows the port', 'firewalld разрешает порт': 'firewalld allows the port',
    'Правила nftables не прочитаны': 'nftables rules not read',
    'Системный помощник не смог прочитать nftables, поэтому плеер не может гарантировать, что порт {port} открыт.':
        'The system helper could not read nftables, so the player cannot guarantee that port {port} is open.',
    'Файрвол Linux пропускает порт {port}': 'The Linux firewall lets port {port} through',
    'Система не разрешила проверку без пароля, поэтому плеер не обещает, что порт {port} открыт.':
        'The system did not allow the check without a password, so the player does not promise that port {port} is open.',
    'Установите плеер из пакета .deb: тогда проверка станет автоматической.': 'Install the player from the .deb package: then the check becomes automatic.',
    'Или проверьте и разрешите TCP {port} из домашней сети вручную:': 'Or check and allow TCP {port} from the home network manually:',
    'Брандмауэр Windows отключён для текущей сети': 'Windows Firewall is off for the current network',
    'Входящие подключения от ТВ не блокируются.': 'Incoming connections from the TV are not blocked.',
    'В Windows включено «Блокировать все входящие подключения»': 'Windows has «Block all incoming connections» turned on',
    'Для профиля сети «{profile}» Windows игнорирует любые разрешающие правила, поэтому ТВ не подключится.':
        'For the «{profile}» network profile Windows ignores every allow rule, so the TV will not connect.',
    'Локальные правила брандмауэра отключены политикой': 'Local firewall rules are disabled by policy',
    'Групповая политика запрещает локальные правила (профиль «{profile}»): разрешение KINOSOTA не будет действовать.':
        'Group Policy forbids local rules (profile «{profile}»): the KINOSOTA permission will not apply.',
    'Найдено запрещающее правило для программы или порта {port} (обычно после «Отмена» в окне Windows). Запрет сильнее любого разрешения.':
        'A block rule for the program or port {port} was found (usually after «Cancel» in the Windows prompt). A block beats any allow.',
    'Брандмауэр Windows пропускает порт {port}': 'Windows Firewall lets port {port} through',
    'Разрешающее правило для локальной подсети действует в текущем профиле сети.': 'The allow rule for the local subnet applies to the current network profile.',
    'Входящие подключения в текущем профиле разрешены по умолчанию.': 'Incoming connections are allowed by default in the current profile.',
    'Разрешение дано только для «Частной сети», поэтому текущая сеть блокирует ТВ.': 'Permission was given for «Private network» only, so the current network blocks the TV.',
    'Нажмите «Открыть доступ в Windows» и подтвердите запрос администратора (UAC): правило действует только для локальной подсети.':
        'Click «Open access in Windows» and confirm the administrator prompt (UAC): the rule applies to the local subnet only.',
    'Нажмите «Открыть доступ в Windows» и подтвердите запрос администратора (UAC).': 'Click «Open access in Windows» and confirm the administrator prompt (UAC).',
    'Брандмауэр macOS выключен': 'The macOS firewall is off', 'Брандмауэр macOS не проверен': 'The macOS firewall was not checked',
    'Не удалось прочитать состояние брандмауэра macOS.': 'Could not read the macOS firewall state.',
    'В macOS включено «Блокировать все входящие подключения»': 'macOS has «Block all incoming connections» turned on',
    'В этом режиме macOS не пускает ТВ ни к одному приложению, разрешения не действуют.': 'In this mode macOS lets the TV reach no app at all; permissions do not apply.',
    'Брандмауэр macOS включён': 'The macOS firewall is on',
    'Плеер запущен не из приложения .app, поэтому его разрешение не проверить.': 'The player was not started from the .app, so its permission cannot be checked.',
    'Брандмауэр macOS пропускает KINOSOTA Player': 'The macOS firewall lets KINOSOTA Player through',
    'Входящие подключения для приложения разрешены.': 'Incoming connections are allowed for the app.',
    'Нажмите «Разрешить в macOS» и подтвердите пароль системы: плеер добавит себя в разрешённые приложения.':
        'Click «Allow in macOS» and confirm the system password: the player adds itself to the allowed apps.',
    'Правила обновлены, но порт {port} всё ещё блокирует: {names}': 'Rules updated, but port {port} is still blocked by: {names}',
    'Включите мост: плеер сразу проверит порт, сеть и файрвол.': 'Turn on the bridge: the player checks the port, network and firewall right away.',
    'Порт {port} слушается ({ip}) — локальный JSON отвечает': 'Port {port} is listening ({ip}) — local JSON answers',
    'На порту {port} отвечает другая программа': 'Another program answers on port {port}',
    'Ошибка ответа: мост не отвечает на 127.0.0.1:{port}': 'Response error: the bridge does not answer on 127.0.0.1:{port}',
    'Компьютер не подключён к домашней сети Wi-Fi / LAN': 'The computer is not connected to a home Wi-Fi / LAN',
    'Запрос из домашней сети уже дошёл до моста.': 'A request from the home network has already reached the bridge.',
    'Подключите компьютер к тому же Wi-Fi или роутеру, что и телевизор.': 'Connect the computer to the same Wi-Fi or router as the TV.',
    'Проблема с подсетью/VPN: адрес {ip} не в домашней сети': 'Subnet/VPN problem: address {ip} is not on the home network',
    'Телевизор не увидит компьютер по этому адресу. Отключите VPN или подключите компьютер к домашнему Wi-Fi напрямую.':
        'The TV will not see the computer at this address. Turn off the VPN or connect the computer to the home Wi-Fi directly.',
    'Входящие подключения из сети к {ip}:{port} блокируются': 'Incoming connections from the network to {ip}:{port} are blocked',
    'Мост отвечает на 127.0.0.1, но не по адресу в домашней сети: входящие подключения режет файрвол, сетевой адаптер или локальный маршрут.':
        'The bridge answers on 127.0.0.1 but not on the home-network address: a firewall, network adapter or local route cuts incoming connections.',
    'Ни одно правило не блокирует порт {port}.': 'No rule blocks port {port}.',
    'Откройте «Настройки ОС» → «Брандмауэр и защита сети» → активная сеть и снимите галочку «Блокирует все входящие подключения».':
        'Open «OS settings» → «Firewall & network protection» → the active network and clear «Blocks all incoming connections».',
    'Если параметр недоступен, его задаёт политика организации: обратитесь к администратору.': 'If the option is unavailable, an organization policy sets it: contact your administrator.',
    'Попросите администратора разрешить входящий TCP {port} из локальной подсети для kinosota-player.exe.': 'Ask the administrator to allow inbound TCP {port} from the local subnet for kinosota-player.exe.',
    'Нажмите «Открыть доступ в Windows» и подтвердите запрос администратора (UAC): плеер уберёт запрет и разрешит порт только для локальной подсети.':
        'Click «Open access in Windows» and confirm the administrator prompt (UAC): the player removes the block and allows the port for the local subnet only.',
    'Или откройте «Настройки ОС» → «Разрешение взаимодействия с приложением» и отметьте kinosota-player.exe для «Частной» и «Публичной» сети.':
        'Or open «OS settings» → «Allow an app through firewall» and tick kinosota-player.exe for «Private» and «Public» networks.',
    'Нажмите «Открыть доступ в Windows»: разрешение для локальной подсети добавится для всех профилей.': 'Click «Open access in Windows»: the local-subnet permission is added for all profiles.',
    'Либо переключите профиль этой сети Wi-Fi в Windows на «Частная».': 'Or switch this Wi-Fi network profile in Windows to «Private».',
    'Откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и выключите «Блокировать все входящие подключения».':
        'Open «System Settings» → «Network» → «Firewall» → «Options» and turn off «Block all incoming connections».',
    'Если ТВ не подключается в macOS 15+, откройте «Конфиденциальность и безопасность» → «Локальная сеть» и включите KINOSOTA Player.':
        'If the TV does not connect on macOS 15+, open «Privacy & Security» → «Local Network» and turn on KINOSOTA Player.',
    'Порт {port} открыт для домашней сети: правила перепроверены.': 'Port {port} is open for the home network: rules re-checked.',
    'Брандмауэр macOS всё ещё блокирует KINOSOTA Player. Разрешите его в «Системных настройках» → «Сеть» → «Брандмауэр».':
        'The macOS firewall still blocks KINOSOTA Player. Allow it in «System Settings» → «Network» → «Firewall».',
    'Адрес {ip}{where} принадлежит {label}': 'Address {ip}{where} belongs to {label}',
    'Порт {port} занят другой программой': 'Port {port} is used by another program', 'Мост не отвечает на порту {port}': 'The bridge does not answer on port {port}',
    'На порту отвечает не KINOSOTA. Закройте программу, которая его заняла, и перезапустите мост.': 'Something other than KINOSOTA answers on the port. Close the program that took it and restart the bridge.',
    'Мост запущен, но не отвечает даже на этом компьютере. Выключите и снова включите мост.': 'The bridge is running but does not answer even on this computer. Turn the bridge off and on again.',
    'виртуальному адаптеру': 'a virtual adapter', 'не домашней сети': 'a non-home network',
    'Готов к подключению телевизора в вашей Wi-Fi / LAN ({ip}{where})': 'Ready for a TV on your Wi-Fi / LAN ({ip}{where})',
    'Нет ответа по адресу {ip}:{port}': 'No answer at {ip}:{port}',
    'Проверьте, что сеть в системе включена, и нажмите «Проверить».': 'Make sure the network is on in the system and click «Check».',
    '1. Компьютер и телевизор — в одной сети Wi-Fi / LAN, плеер запущен.': '1. The computer and the TV are on the same Wi-Fi / LAN, the player is running.',
    '2. На ТВ: Media Station X → Настройки → Start Parameter → www.kinosota.devs.surf.': '2. On the TV: Media Station X → Settings → Start Parameter → www.kinosota.devs.surf.',
    '3. Откройте KINOSOTA на ТВ и введите код слева.': '3. Open KINOSOTA on the TV and enter the code on the left.',
    'Мост выключен': 'Bridge off', 'Проверка…': 'Checking…', 'Доступ из сети закрыт': 'Network access closed',
    'Проблема с подсетью/VPN': 'Subnet/VPN problem', 'Порт занят': 'Port busy', 'Нужна проверка': 'Needs a check',
    'ТВ-мост': 'TV bridge',
    'Компьютер раздаёт каталог телевизору по домашней сети. Плеер должен оставаться запущенным.': 'The computer serves the catalogue to the TV over the home network. Keep the player running.',
    'Сеть и доступ для ТВ': 'Network & access for the TV', 'ПК-мост и код для ТВ': 'PC bridge & TV code',
    'Шаг 1. Включите «ТВ-мост».': 'Step 1. Turn on «TV bridge».',
    'В системе нет трея: если закрыть окно плеера, ТВ-мост остановится. Сверните окно, а не закрывайте его.':
        'There is no system tray: closing the player window stops the TV bridge. Minimize the window instead of closing it.',
    'Проверяем мост, сеть и файрвол…': 'Checking the bridge, network and firewall…',
    'Прямой адрес (если код не сработал)': 'Direct address (if the code did not work)',
    'Последнее подключение:': 'Last connection:',
    'Шаг 2. Устраните проблему в блоке «Сеть и доступ для ТВ» ниже, затем нажмите «Проверить».': 'Step 2. Fix the problem in «Network & access for the TV» below, then click «Check».',
    'Проверяем…': 'Checking…', 'Подключений:': 'Connections:', 'Работает': 'Running',
    'Готово: ТВ привязан. В следующий раз код не нужен: просто откройте KINOSOTA в Media Station X, плеер должен быть запущен.':
        'Done: the TV is linked. Next time no code is needed: just open KINOSOTA in Media Station X while the player is running.',
    'Шаг 2. На телевизоре: Media Station X → Start Parameter → www.kinosota.devs.surf → введите код с этого экрана.':
        'Step 2. On the TV: Media Station X → Start Parameter → www.kinosota.devs.surf → enter the code from this screen.',
    'Закройте программу, которая заняла порт, и включите мост снова.': 'Close the program that took the port and turn the bridge on again.',
    'Отвязываем…': 'Unlinking…',
    'Отвязываем телевизор…': 'Unlinking the TV…',
})

# 0.3.9 «ТВ»: pure UI polish strings (tabs, headers, direct-setup card, empty-state copy).
TEXT.update({
    'Подключите телевизор по коду за минуту — современные ТВ работают напрямую, старые через ПК-мост.':
        'Connect your TV with a quick code — modern TVs stream directly, older ones go through the PC bridge.',
    'Прямое подключение без компьютера': 'Direct connection without a PC',
    'Без ПК': 'No PC needed',
    'Пока нет привязанных телевизоров. После ввода кода он появится в этом списке.':
        'No linked TVs yet. Once you enter a code on the TV, it appears here.',
    'Секретный ключ и лог:': 'Key & diagnostics:',
})


def translate(text, language):
    if language != 'en': return text
    if text in TEXT: return TEXT[text]
    for prefix, replacement in [('Найдено: ', 'Found: '), ('Воспроизводится: ', 'Playing: ')]:
        if text.startswith(prefix): return replacement + text[len(prefix):]
    return text

class Preferences:
    def __init__(self, settings=None):
        self.settings=settings if settings is not None else QSettings('KINOSOTA','Player')
    def get(self,key):
        value=self.settings.value(key,'ru')
        return value if value in ('ru','en') else 'ru'
    def set(self,key,value):
        if key not in ('interface_language','title_language') or value not in ('ru','en'):
            raise ValueError('Unsupported preference')
        self.settings.setValue(key,value);self.settings.sync()
    def get_value(self,key,default=''):
        if not str(key).startswith('tv_bridge_'):raise ValueError('Unsupported preference')
        value=self.settings.value(key,default)
        return default if value is None else value
    def set_value(self,key,value):
        if not str(key).startswith('tv_bridge_'):raise ValueError('Unsupported preference')
        self.settings.setValue(key,str(value));self.settings.sync()
    def get_remember_session(self):
        val=self.settings.value('remember_session','true')
        return str(val).lower() not in ('false','0','no')
    def set_remember_session(self,remember):
        self.settings.setValue('remember_session','true' if remember else 'false')
        self.settings.sync()
    def peek_device_id(self):
        """The stored PC id, or '' (never creates or writes one)."""
        value=str(self.settings.value('desktop_device_id','') or '')
        return value if re.fullmatch(r'kp-[0-9a-f]{32}',value) else ''
    def get_device_id(self):
        """A stable random id of this PC install (0.4.3: the account's single PC slot)."""
        value=str(self.settings.value('desktop_device_id','') or '')
        if not re.fullmatch(r'kp-[0-9a-f]{32}',value):
            import uuid
            value='kp-'+uuid.uuid4().hex
            self.settings.setValue('desktop_device_id',value);self.settings.sync()
        return value

_CYRILLIC = re.compile('[а-яёіїєґ]', re.IGNORECASE)


def cyrillic(text):
    """True for a Russian / Ukrainian title («Терминатор»), False for «The Terminator»."""
    return isinstance(text, str) and bool(_CYRILLIC.search(text))


def _titles(movie, keys):
    found = []
    for key in keys:
        value = (movie or {}).get(key)
        value = value.strip() if isinstance(value, str) else ''
        if value and value not in found:
            found.append(value)
    return found


def movie_title(movie, language='ru'):
    """The heading. EN: title_en, original_title, title. RU: title_ru, title, original_title with a Cyrillic
    one first, as on the website («Терминатор», not «The Terminator»)."""
    if language == 'en':
        titles = _titles(movie, ('title_en', 'original_title', 'title'))
    else:
        titles = sorted(_titles(movie, ('title_ru', 'title', 'original_title')), key=lambda value: not cyrillic(value))
    return titles[0] if titles else 'KINOSOTA'


def secondary_title(movie, language='ru'):
    """The other title under the heading: the original in Russian, the Russian one in English; '' if none."""
    shown = movie_title(movie, language).casefold()
    keys = (('original_title', 'title_ru', 'title') if language == 'en'
            else ('original_title', 'title_en', 'title', 'title_ru'))
    return next((value for value in _titles(movie, keys) if value.casefold() != shown), '')
# 0.2.3: KINOSOTA Telegram series page, the year drum and series playback.
TEXT.update({
 'Сезонов':'Seasons','О сериале':'About the series','недоступна':'unavailable','Не удалось загрузить сериал.':'Could not load the series.',
 'Серии этого сериала ещё загружаются. Загляните позже.':'Episodes of this series are still being added. Check back later.',
 'Эта серия пока недоступна.':'This episode is not available yet.','Запускаем…':'Starting…',
 'KINOSOTA — сериалы из Telegram, Торренты — из раздач':'KINOSOTA: series from Telegram; Torrents: series from torrent releases',
 'Открываем серию…':'Opening the episode…','Подготовка серии…':'Preparing the episode…','Переподключаем медиапоток…':'Reconnecting the media stream…',
 'Новее':'Newer','Старше':'Older',
 'Серия не найдена. Обновите страницу сериала.':'Episode not found. Refresh the series page.',
 'Для этой серии пока нет доступного источника.':'There is no available source for this episode yet.',
 'Медиасервер временно недоступен. Попробуйте открыть серию чуть позже.':'The media server is temporarily unavailable. Try opening the episode a bit later.',
 'Эта серия пока недоступна для воспроизведения.':'This episode cannot be played yet.',
 'Сервер вернул неверную ссылку на серию. Попробуйте позже.':'The server returned an invalid episode link. Try again later.',
})
# 0.2.6: blocking update installation and forced restart overlay.
TEXT.update({
 'Перезапускаем KINOSOTA Player…':'Restarting KINOSOTA Player…',
 'Устанавливаем обновление и перезапускаем плеер…':'Installing the update and restarting the player…',
 'Обновление KINOSOTA Player':'KINOSOTA Player update',
 'Не закрывайте приложение':'Do not close the application',
 'Идёт установка обновления и перезапуск. Управление временно заблокировано до завершения процесса.':'Installing the update and restarting. Controls are locked until the process finishes.',
})

# 0.3.0 (unreleased): «ТВ» section and the local LAN TV bridge for legacy Smart TVs.
TEXT.update({
 'ТВ':'TV','Смотреть на телевизоре':'Watch on your TV',
 'Современные ТВ (Tizen, webOS, Android TV)':'Modern TVs (Tizen, webOS, Android TV)',
 'Старые ТВ (Samsung Orsay и аналоги — через ПК-мост)':'Older TVs (Samsung Orsay and similar, via the PC bridge)',
 'Подключение напрямую, без компьютера: телевизор берёт видео прямо с медиасервера.':'Direct connection, no computer needed: the TV takes video straight from the media server.',
 'Установите на телевизор приложение Media Station X (Tizen, webOS, Android TV).':'Install Media Station X on your TV (Tizen, webOS, Android TV).',
 'Откройте Media Station X → Настройки → Start Parameter и введите: www.kinosota.devs.surf':'Open Media Station X → Settings → Start Parameter and enter: www.kinosota.devs.surf',
 'Запустите KINOSOTA на экране телевизора и войдите по PIN-коду. Компьютер для этого не нужен.':'Start KINOSOTA on the TV screen and sign in with the PIN code. No computer is needed.',
 'Компьютер и телевизор должны быть в одной домашней сети Wi-Fi / LAN.':'The computer and the TV must be on the same home Wi-Fi / LAN network.',
 'Включите «ТВ-мост» и скопируйте адрес ниже. Приложение должно оставаться запущенным: при закрытии окна оно сворачивается в трей, пока мост включён.':'Turn on the TV bridge and copy the address below. The app must stay running: closing the window minimises it to the tray while the bridge is on.',
 'На телевизоре откройте Media Station X → Настройки → Start Parameter, введите этот адрес и войдите в KINOSOTA TV. Повторный PIN-код не нужен: используется ваш вход в плеере.':'On the TV open Media Station X → Settings → Start Parameter, enter this address and open KINOSOTA TV. No second PIN is needed: your sign-in in the player is used.',
 'Включить ТВ-мост':'Turn on the TV bridge','Запущен':'Running','Остановлен':'Stopped',
 'Активных подключений:':'Active connections:','Start Parameter для Media Station X':'Start Parameter for Media Station X',
 'Включите ТВ-мост, чтобы получить адрес':'Turn on the TV bridge to get the address',
 'Media Station X → Настройки → Start Parameter. Адрес содержит личный ключ: не публикуйте его.':'Media Station X → Settings → Start Parameter. The address contains your personal key: do not share it.',
 'Сбросить ключ':'Reset key','Скопировать лог ТВ':'Copy TV log','Лог ТВ скопирован, событий: %d.':'TV log copied, events: %d.','Лог ТВ пока пуст: запустите фильм на телевизоре и скопируйте снова.':'The TV log is empty: start a film on the TV and copy again.','Адрес скопирован.':'Address copied.',
 'Ключ сброшен: старый адрес больше не работает. Введите новый на телевизоре.':'Key reset: the old address no longer works. Enter the new one on the TV.',
 'Не удалось запустить ТВ-мост: порт недоступен.':'Could not start the TV bridge: the port is unavailable.',
 'Открыть KINOSOTA Player':'Open KINOSOTA Player','Остановить ТВ-мост':'Stop the TV bridge','Выйти из приложения':'Quit',
 'ТВ-мост продолжает работать в трее.':'The TV bridge keeps running in the tray.',
 'ТВ-мост: запущен':'TV bridge: running','ТВ-мост: остановлен':'TV bridge: stopped','подключений':'connections',
})

# 0.3.1: short Start Parameter + 6-digit code for old TVs, linked TVs (2 per account).
TEXT.update({
 'Компьютер и телевизор должны быть в одной домашней сети Wi-Fi / LAN. Приложение должно оставаться запущенным: при закрытии окна оно сворачивается в трей, пока мост включён.':'The computer and the TV must be on the same home Wi-Fi / LAN network. The app must stay running: closing the window minimises it to the tray while the bridge is on.',
 'Включите «ТВ-мост». На телевизоре: Media Station X → Настройки → Start Parameter → www.kinosota.devs.surf, затем откройте KINOSOTA.':'Turn on the TV bridge. On the TV: Media Station X → Settings → Start Parameter → www.kinosota.devs.surf, then open KINOSOTA.',
 'Введите на телевизоре 6-значный код с этого экрана. Повторный вход в аккаунт не нужен: используется ваш вход в плеере.':'Enter the 6-digit code from this screen on the TV. No second sign-in is needed: your sign-in in the player is used.',
 'Код для телевизора':'Code for the TV','Новый код':'New code','Код действует ещё':'Code valid for',
 'Включите ТВ-мост, чтобы получить код':'Turn on the TV bridge to get a code',
 'Прямой локальный адрес для MSX (без /)':'Direct local address for MSX (no /)',
 'Введите это в Media Station X → Start Parameter, если не получается по коду. Телевизор привяжется к аккаунту одним подтверждением на экране.':'Enter this in Media Station X → Start Parameter if the code does not work. The TV is linked to the account with one confirmation on its screen.',
 'Привязанные ТВ':'Linked TVs','из':'of','Отвязать':'Unlink','Телевизор отвязан.':'TV unlinked.',
 'Не удалось отвязать телевизор.':'Could not unlink the TV.',
 'Одинаково для всех тарифов. Компьютер и браузер место не занимают. Лишний телевизор можно отвязать прямо здесь.':'The same for every plan. Your computer and browser do not take a slot. You can unlink an extra TV right here.',
 'Старый ТВ через ПК-мост':'Older TV via PC bridge','ТВ':'TV',
 'Войдите в аккаунт в KINOSOTA Player: без этого код не выдаётся.':'Sign in to KINOSOTA Player: no code is issued without it.',
 'Не удалось получить код. Проверьте соединение и нажмите «Новый код».':'Could not get a code. Check the connection and press “New code”.',
 'Ключ сброшен: старый адрес больше не работает. Введите новый код на телевизоре.':'Key reset: the old address no longer works. Enter the new code on the TV.',
})

# 0.3.3: two-phase TV pairing (no ghost TVs), reconnect without a code, honest firewall check, first-run guidance.
# 0.3.5: Orsay seamless prestart: PC-bridge RAM pre-fetch, intro >= 5 s from its first frame, fade before the decoder stops, no buffering text before the first frame.
# 0.3.6: Orsay true seamless prestart: honest intro gate (>= 5 s of live clip or the full clip), stepped JS fades on every seam, 8 MiB + tail RAM readiness, HEAD/tail from RAM, "Copy TV log".
# 0.3.7: Orsay seamless seams: a full intro hands over straight to the pre-roll, film_wait under the veil, one gate for every line over the player, rgba / dither veil, volume fade with the veil, reused AVPlay, bridge HTTP log.
# 0.3.4: tv-lite (Samsung Orsay): ad and film warm-up, rewind cursor, season/episode pickers with next-episode, real file size on the catalogue card.
# 0.3.2: cross-platform firewall diagnostics, OS rules and clear viewer guidance.
TEXT.update({
 'Сеть и файрвол':'Network & firewall','Проверить':'Check',
 'Открыть порт в файрволе':'Open port in firewall',
 'Разрешить в брандмауэре Windows':'Allow in Windows Firewall',
 'Разрешить в брандмауэре macOS':'Allow in macOS Firewall',
 'Параметры брандмауэра':'Firewall settings','Открыть настройки сети':'Open Network Settings',
 'Проверяем настройки файрвола…':'Checking firewall settings…',
 'Нажмите «Проверить» или включите «ТВ-мост», чтобы проверить доступность порта для ТВ.':'Click “Check” or turn on the TV bridge to verify port reachability for your TV.',
 'Команда скопирована.':'Command copied.',
 'Связь с ТВ в домашней сети работает':'TV connection on home network works',
 'Телевизор или телефон уже обращался к мосту — файрвол пропускает подключения.':'Your TV or phone has already reached the bridge — the firewall lets connections through.',
 'Файрвол Linux не активен':'Linux firewall is inactive',
 'UFW и firewalld отключены — входящие подключения от ТВ открыты.':'UFW and firewalld are off — incoming connections from your TV are open.',
 'Порт {port} разрешён для домашней сети':'Port {port} is open for the home network',
 'Правило для локальной сети добавлено. Если ТВ всё же не подключается — нажмите «Открыть порт {port}» ещё раз и проверьте Wi-Fi.':'The home-network rule is configured. If the TV still cannot connect, click “Open port {port}” again and check Wi-Fi.',
 'Перепроверить порт {port}':'Re-apply port {port}',
 'Открыть порт {port} в файрволе':'Open port {port} in firewall',
 'Файрвол Linux ({names}) может блокировать порт {port}':'Linux firewall ({names}) may block port {port}',
 'На Linux входящие запросы с телевизора и телефона блокируются молча без всплывающего окна.':'On Linux, incoming requests from your TV and phone are blocked silently without a popup.',
 'Нажмите «Открыть порт {port} в файрволе» и подтвердите системный пароль.':'Click “Open port {port} in firewall” and enter your system password.',
 'Разрешение действует только для вашей домашней сети (192.168.x.x / 10.x.x.x / 172.16-31.x.x).':'Access is opened only for your private home network (192.168.x.x / 10.x.x.x / 172.16-31.x.x).',
 'Откройте порт {port} для домашней сети командой в терминале:':'Open port {port} for your home network in Terminal:',
 'Брандмауэр Windows отключён':'Windows Firewall is turned off',
 'Входящие подключения для ТВ не блокируются.':'Incoming connections from your TV are not blocked.',
 'Брандмауэр Windows блокирует KINOSOTA Player':'Windows Firewall is blocking KINOSOTA Player',
 'Обнаружено запрещающее правило (обычно появляется после нажатия «Отмена» в окне Windows). ТВ не сможет подключиться.':'A blocking rule was found (usually created when clicking Cancel in the Windows prompt). Your TV cannot connect.',
 'Нажмите «Разрешить в брандмауэре Windows» и подтвердите запрос администратора (UAC).':'Click “Allow in Windows Firewall” and approve the administrator (UAC) prompt.',
 'Или откройте «Параметры брандмауэра» → «Разрешение взаимодействия с приложением» → найдите kinosota-player.exe и поставьте обе галочки («Частная» и «Публичная»).':'Or open “Firewall settings” → “Allow an app through firewall” → find kinosota-player.exe and tick both checkboxes (“Private” and “Public”).',
 'Wi-Fi в Windows отмечен как «Общественная сеть»':'Wi-Fi is set to “Public network” in Windows',
 'Разрешение дано только для «Частной сети», поэтому текущая домашняя сеть блокирует ТВ.':'Access is currently allowed only for Private networks, so your current Wi-Fi blocks the TV.',
 'Нажмите «Разрешить в брандмауэре Windows», чтобы разрешить домашнюю подсеть для текущей сети.':'Click “Allow in Windows Firewall” to allow your home subnet on the current network.',
 'Либо в параметрах брандмауэра поставьте галочку «Публичные» для KINOSOTA Player (или переключите профиль Wi-Fi в Windows на «Частный»).':'Or in Firewall settings tick the “Public” checkbox for KINOSOTA Player (or switch your Wi-Fi profile to Private).',
 'Брандмауэр Windows: доступ для ТВ разрешён':'Windows Firewall: TV access allowed',
 'Разрешающее правило для локальной сети активно.':'The home-network allow rule is active.',
 'Потребуется разрешение Брандмауэра Windows':'Windows Firewall confirmation will be required',
 'При включении «ТВ-моста» Windows покажет окно безопасности для порта {port}.':'When you turn on the TV bridge, Windows will show a security dialog for port {port}.',
 'Когда появится окно Windows — поставьте галочки (для вашей текущей сети: Частной и/или Публичной) и нажмите «Разрешить».':'When the Windows prompt opens, check the boxes (for your network: Private and/or Public) and click “Allow access”.',
 'Или нажмите «Разрешить в брандмауэре Windows» ниже, чтобы добавить правило заранее.':'Or click “Allow in Windows Firewall” below to add the rule in advance.',
 'Проверьте Брандмауэр Windows при включении моста':'Check Windows Firewall when turning on the bridge',
 'Проверьте Брандмауэр Windows для KINOSOTA Player':'Check Windows Firewall for KINOSOTA Player',
 'При запуске моста Windows обычно просит подтвердить доступ в домашней сети.':'When starting the bridge, Windows usually asks you to allow access on your home network.',
 'Если ТВ не подключается — разрешите входящие подключения для kinosota-player.exe.':'If your TV cannot connect, allow incoming connections for kinosota-player.exe.',
 'Откройте «Параметры брандмауэра» → «Разрешение взаимодействия с приложением».':'Open “Firewall settings” → “Allow an app through firewall”.',
 'Найдите kinosota-player.exe, нажмите «Изменить параметры» и поставьте галочки («Частная» / «Публичная»).':'Find kinosota-player.exe, click “Change settings” and tick the checkboxes (“Private” / “Public”).',
 'В появившемся окне поставьте галочки (для вашей сети) и нажмите «Разрешить».':'In the popup dialog, check the boxes (for your network) and click “Allow access”.',
 'Если окно не появилось или вы нажали «Отмена» — нажмите «Разрешить в брандмауэре Windows».':'If no dialog appeared or you clicked Cancel, click “Allow in Windows Firewall”.',
 'Брандмауэр macOS может блокировать ТВ':'macOS Firewall may block your TV',
 'Включён встроенный брандмауэр macOS: без разрешения ТВ не достучится к порту {port}.':'macOS Application Firewall is enabled: without permission your TV cannot reach port {port}.',
 'Нажмите «Разрешить в брандмауэре macOS» и подтвердите пароль системы, либо откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и разрешите KINOSOTA Player.':'Click “Allow in macOS Firewall” and confirm your password, or open System Settings → Network → Firewall → Options and allow KINOSOTA Player.',
 'Откройте «Системные настройки» → «Сеть» → «Брандмауэр» → «Параметры» и разрешите входящие подключения для KINOSOTA Player.':'Open System Settings → Network → Firewall → Options and allow incoming connections for KINOSOTA Player.',
 'В macOS 15+ также проверьте «Конфиденциальность и безопасность» → «Локальная сеть» и включите тумблер для KINOSOTA Player.':'On macOS 15+, also check Privacy & Security → Local Network and turn on KINOSOTA Player.',
 'Брандмауэр macOS не блокирует мост':'macOS Firewall does not block the bridge',
 'Если macOS покажет окно «Разрешить поиск и подключение к устройствам в локальной сети» — обязательно нажмите «Разрешить».':'If macOS asks “Allow KINOSOTA Player to find and connect to devices on your local network”, be sure to click “Allow”.',
 'Если ТВ не находит ПК в macOS 15+, откройте «Системные настройки» → «Конфиденциальность и безопасность» → «Локальная сеть» и включите KINOSOTA Player.':'If the TV cannot reach your Mac on macOS 15+, open System Settings → Privacy & Security → Local Network and enable KINOSOTA Player.',
 'Порт {port} открыт для домашней сети.':'Port {port} is open for your home network.',
 'Операция отменена. Вы можете открыть порт {port} вручную в настройках файрвола.':'Action cancelled. You can still open port {port} manually in firewall settings.',
 'Правило брандмауэра Windows добавлено для домашней сети.':'Windows Firewall rule added for the home network.',
 'Входящие подключения в брандмауэре macOS разрешены.':'Incoming connections in macOS Firewall are allowed.',
 'Не удалось обновить правило файрвола. Проверьте настройки UFW / firewalld.':'Could not update firewall rule. Check UFW / firewalld settings.',
 'Не удалось открыть системное окно подтверждения (pkexec).':'Could not open the system password dialog (pkexec).',
 'Запрос прав администратора отменён. Вы можете поставить галочки вручную в параметрах брандмауэра.':'Administrator permission cancelled. You can tick the checkboxes manually in Firewall settings.',
 'Не удалось обновить правило брандмауэра Windows. Откройте параметры и поставьте галочки для kinosota-player.exe.':'Could not update Windows Firewall rule. Open Firewall settings and tick checkboxes for kinosota-player.exe.',
 'Операция отменена. Разрешите KINOSOTA Player в «Системных настройках» → «Сеть» → «Брандмауэр».':'Action cancelled. Allow KINOSOTA Player in System Settings → Network → Firewall.',
 'Проверьте настройки сети':'Check network settings',
 'Разрешите входящий TCP-порт {port} в домашней сети вручную.':'Allow incoming TCP port {port} on your home network manually.',
})
