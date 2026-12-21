# Дашборд часов по задачам разработчика

Приложение для компании Аллсан Интеграция. Берёт данные из 1С и показывает часы по задачам разработчика и активность в чате.

Стабильная версия: [v2.21.0](https://github.com/lvovserg7-beep/developer-hours-dashboard/releases/tag/v2.21.0)

Тестовая версия (не для боевого): [v1.7.12-test](https://github.com/lvovserg7-beep/developer-hours-dashboard/releases/tag/v1.7.12-test) — файл `TESTING`. Клон: `git clone --branch v1.7.12-test …`. На боевую ставить только стабильный тег из `STABLE`.

Репозиторий: [https://github.com/lvovserg7-beep/developer-hours-dashboard](https://github.com/lvovserg7-beep/developer-hours-dashboard)

В обычном режиме данные не обновляются сами: отчёты — по кнопке «Сформировать», часы и активность — при открытии вкладки. Вход по логину и паролю. Вкладки: **Часы**, **Активность**, **Доходы и расходы** (Аллсан и Первый интегратор), **Сводка юнитов**, **Исполнение плана**, **Бюджет**, **Bitrix**, **Чистота ведения Битрикс**, **Озон ДРР**, **Отгрузки ФБС ozon**, **Отгрузки ФБО Озон**, **Поставки ФБО с фильтрами**, **Остатки по складам Озон** (снимок в 22:00 МСК, без очистки), **Таймер акций Озон** (продление «Ограничения для акций» EcoTIDY, планово 3-го и 19-го в 15:00 МСК), **WB**, **Поставки ФБС WB**, **Расчёт поставки ВБ** (сколько отгрузить на склады WB по кластерам), **Задолженность клиентов**, **Управленческий баланс**, **Реестр оплат клиентов** (в шапке — дата загрузки из банка), **Прогноз закупок**, **Качество работы с клиентами**, **Качество работы с клиентами TV**, SEO-доски (на «Поиск SEO» — ИКС Яндекса), у администратора — **Админка** и **Кэш** (очистка и перечитывание данных за выбранный период). При старте перечитывается SEO-кэш за последние 7 дней; первый вход за день — SEO за вчера. `start.cmd` при выходе процесса перезапускает сервер. Режим «На весь экран» с перелистыванием слайдов (кнопки и ← →); в нём данные слайдов обновляются по таймеру. Клик по номеру задачи копирует навигационную ссылку 1С. На самой странице адрес сервиса 1С не показывается. Перед запуском `start.cmd` / `start.sh` сам останавливает старый процесс на порту 8787. На Linux та же программа: `dashboard/start.sh` или systemd (см. ниже).

## Правила отбора

- Статусы — по реквизиту **Порядок**, не по названию.
- В работе: номера 1–6. Выполненные: 7 и выше.
- Отложенные часы в работу не входят. В блоке «Отложено» — только задачи со статусом 1–6.
- «Часов в работе по статусам» — реквизит **Часы**.
- «Часов в работе по разработчикам» — реквизит **Часы разработки**, не общие «Часы» задачи.
- Задачи с флагом **Попадос** — не клиентские; в выполненные часы (в т.ч. по клиентам) не входят.

Вкладка **Доходы и расходы** собирается отдельно, по кнопке «Сформировать», без кэша часов. Формулы как в отчёте 1С: выручка и себестоимость — регистр «Выручка и себестоимость продаж» (весь месяц продажи — ОП, если дата «ОкончанияБонусовОП» у контрагента не раньше 1-го числа этого месяца), статьи — справочник «НастройкаДИР», расходы — регистр «Прочие расходы», прочие доходы — регистр «Прочие доходы». Закрытые часы в «Справочно» — количество по номенклатуре настройки с порядком 1, не задачи разработчика. Организация — «Аллсан Интеграция». По умолчанию период как в 1С: с начала месяца три месяца назад по конец текущего.

Вкладка **ДИР Первый интегратор** — типовой отчёт 1С из базы ecotidy (ПЕРВЫЙ ИНТЕГРАТОР ООО). Комиссионное вознаграждение берётся из ресурса «Расходы на продажу»; в прочие расходы входят только статьи с вариантом распределения «на направления деятельности» или «не распределять» (статьи на себестоимость товаров, в том числе «Сертификация», в отчёт не попадают).

## Запуск на управляемом компьютере с Windows

На той машине это обычная программа на Node.js: код с GitHub, доступ в 1С и запуск `start.cmd`. Cursor ставить не нужно.

### Что должно быть на компьютере

1. **Windows 10/11** с интернетом до `https://trade.alsn.ru` (DNS и порт 443).
2. **Node.js LTS** с [https://nodejs.org](https://nodejs.org) — при установке оставьте галочку «Add to PATH». Проверка в командной строке: `node -v`.
3. **Git** с [https://git-scm.com](https://git-scm.com) (удобно для копии с GitHub). Можно вместо этого скачать ZIP релиза.

IIS не обязателен. Дашборд сам слушает порт **8787**.

### Что положить на диск

Стабильная версия:

https://github.com/lvovserg7-beep/developer-hours-dashboard/releases/tag/v2.21.0

В PowerShell:

```powershell
cd C:\Apps
git clone --branch v2.21.0 https://github.com/lvovserg7-beep/developer-hours-dashboard.git
```

Или скачайте Source code (zip) у релиза и распакуйте, например в `C:\Apps\developer-hours-dashboard`.

Паролей в репозитории нет. Их задаёте на этой машине сами.

### Доступ к 1С (обязательно)

На чистой Windows **нет** файла Cursor `%USERPROFILE%\.cursor\mcp.json`. Самый простой способ — файл рядом с программой:

1. Скопируйте `dashboard\.env.example` в `dashboard\.env`.
2. Откройте `.env` в блокноте и укажите логин и пароль OData:

```
ODATA_DB_TRADE_BASE_URL=https://trade.alsn.ru/trade/odata/standard.odata/
ODATA_DB_TRADE_USERNAME=логин
ODATA_DB_TRADE_PASSWORD=пароль
```

Если запустить `start.cmd` без `.env`, скрипт сам создаст файл из образца и откроет блокнот.

Можно вместо файла задать переменные среды Windows:

| Имя | Значение |
|---|---|
| `ODATA_DB_TRADE_BASE_URL` | `https://trade.alsn.ru/trade/odata/standard.odata/` |
| `ODATA_DB_TRADE_USERNAME` | логин OData из 1С |
| `ODATA_DB_TRADE_PASSWORD` | пароль OData из 1С |

Путь: Параметры Windows → Система → О программе → Дополнительные параметры системы → Переменные среды.

Если на компьютере уже стоит Cursor и есть `%USERPROFILE%\.cursor\mcp.json` с сервером `1c-odata`, программа возьмёт данные оттуда.

Логин и пароль — те же, что у публикации OData 1С. Файл `.env` в git не попадает. Не подставляйте Windows-учётку компьютера.

### Запуск

1. Закройте и снова откройте командную строку (чтобы подхватились переменные среды).
2. Запустите:

```
C:\Apps\developer-hours-dashboard\dashboard\start.cmd
```

или:

```
cd C:\Apps\developer-hours-dashboard\dashboard
node server.mjs
```

3. Окно не закрывайте — это и есть сервер.
4. В браузере **Google Chrome или Microsoft Edge**: http://localhost:8787/

Откроется страница входа. Первый администратор создаётся при первом запуске:

- логин — `DASHBOARD_ADMIN_LOGIN` из `dashboard\.env`, иначе `admin`;
- пароль — `DASHBOARD_ADMIN_PASSWORD`, если задан; иначе одноразовый пароль печатается в консоли (`First admin password: …`).

Пользователи хранятся в `dashboard\users.json` (в git не попадает). В админке можно завести обычных пользователей, включить им вкладки **Часы**, **Активность**, **Доходы и расходы** и выдать права администратора.

Не открывайте в Internet Explorer — графики там не обновляются.

Если в консоли `Dashboard http://localhost:8787/` — всё хорошо. Если ошибка про `mcp.json` — нет файла `.env` (или пустые логин/пароль). Если `401` или таймаут — нет доступа к 1С (логин, пароль или сеть).

### Чтобы открывалось с других компьютеров в сети

Адрес вида `http://192.168.10.240:8787/` работает только **в той же локальной сети** (или по VPN). Из интернета этот адрес не открывается.

На компьютере, где запущен дашборд, один раз от администратора:

```
C:\Apps\developer-hours-dashboard\dashboard\open-firewall.cmd
```

Или вручную в PowerShell от администратора:

```
netsh advfirewall firewall add rule name="Developer hours dashboard 8787" dir=in action=allow protocol=TCP localport=8787 profile=any
```

Окно `start.cmd` не закрывайте. С другого компьютера откройте в Chrome или Edge: `http://192.168.10.240:8787/`

### Чтобы поднималось после перезагрузки

Планировщик заданий Windows:

- Триггер: «При входе в систему» или «При запуске компьютера».
- Действие: запуск `C:\Apps\developer-hours-dashboard\dashboard\start.cmd`.
- Галочка «Выполнять независимо от регистрации пользователя», если нужно без входа.
- Рабочая папка: `...\dashboard`.

Либо ярлык `start.cmd` в автозагрузке пользователя.

### Что ставить не нужно

- Cursor
- npm-пакеты (`npm install` нет)
- SQL, Python, IIS — для этой версии не требуются

Коротко: Node.js → клон репозитория → файл `dashboard\.env` с логином и паролем 1С → `dashboard\start.cmd` → браузер на порт 8787.

### Обновить боевой компьютер (вместо ZIP)

Краткая пошаговая инструкция: [`dashboard/ОБНОВЛЕНИЕ.md`](dashboard/ОБНОВЛЕНИЕ.md) (Windows и Linux).

Рабочая папка в Cursor и боевой каталог — разные копии. На боевую **не** копировать архив с рабочего стола. Берут стабильный тег из этого руководства (файл `STABLE`, сейчас **v2.21.0**).

Репозиторий публичный: для `git clone` / `git fetch` вход в GitHub обычно не нужен. Нужны Git и сеть до GitHub.

**Один раз**, если сейчас там распакованный ZIP:

1. Остановите `start.cmd`.
2. Скопируйте в сторону `dashboard\.env` и `dashboard\users.json` (если уже есть вход в дашборд).
3. Переименуйте старую папку, например в `C:\Apps\developer-hours-dashboard.bak`.
4. Клон стабильной версии:

```powershell
cd C:\Apps
git clone --branch v2.21.0 https://github.com/lvovserg7-beep/developer-hours-dashboard.git
```

5. Верните `.env` и `users.json` в `C:\Apps\developer-hours-dashboard\dashboard\`.
6. Запустите `C:\Apps\developer-hours-dashboard\dashboard\start.cmd`.

**Дальше**, когда в руководстве новая стабильная версия:

```
C:\Apps\developer-hours-dashboard\dashboard\update-stable.cmd
```

Скрипт берёт тег из файла `STABLE`, подтягивает его с GitHub и перезапускает сервер. `.env` и `users.json` git не трогает. Другой тег вручную: `update-stable.cmd v2.21.0`.

Если Git на боевой недоступен — только ZIP **релиза** (Source code у страницы стабильной версии), распаковать поверх той же папки, не затирая `.env` и `users.json`. Не использовать ZIP рабочей копии Cursor.

## Запуск на Linux

То же ядро Node.js, что на Windows. IIS не используется. В репозитории рядом лежат `start.cmd` (Windows) и `start.sh` / systemd (Linux).

### Что нужно

1. **Linux** с доступом к `https://trade.alsn.ru` (DNS, порт 443).
2. **Node.js LTS** (`node -v`).
3. **Git**.

### Установка

```bash
sudo mkdir -p /opt
cd /opt
sudo git clone --branch v2.21.0 https://github.com/lvovserg7-beep/developer-hours-dashboard.git
cd developer-hours-dashboard/dashboard
sudo cp .env.example .env
sudo nano .env   # ODATA_DB_TRADE_* / ODATA_DB_ECOTIDY_* и прочие ключи
chmod +x start.sh update-stable.sh
```

`.env` и `users.json` в git не попадают — храните только на сервере.

### Запуск вручную

```bash
cd /opt/developer-hours-dashboard/dashboard
./start.sh
```

или: `node server.mjs`. Браузер: `http://localhost:8787/` (или IP сервера и порт `PORT` из окружения).

### systemd (после перезагрузки)

Пример unit: [`dashboard/deploy/developer-hours-dashboard.service`](dashboard/deploy/developer-hours-dashboard.service).

1. Создайте пользователя `dashboard` (или поправьте `User=` / пути в unit).
2. Выдайте ему права на `/opt/developer-hours-dashboard/dashboard` (в т.ч. `data/`, `users.json`).
3. Установите unit:

```bash
sudo cp /opt/developer-hours-dashboard/dashboard/deploy/developer-hours-dashboard.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now developer-hours-dashboard
sudo systemctl status developer-hours-dashboard
```

Порт по умолчанию **8787**. При необходимости откройте его в firewall (`ufw allow 8787/tcp`) или поставьте nginx/caddy на 80/443 с прокси на `127.0.0.1:8787`.

### Обновление на Linux

Подробно: [`dashboard/ОБНОВЛЕНИЕ.md`](dashboard/ОБНОВЛЕНИЕ.md).

```bash
/opt/developer-hours-dashboard/dashboard/update-stable.sh
```

Тег из `STABLE`, либо явно: `./update-stable.sh v2.21.0`. Если сервис systemd активен — скрипт перезапустит его; иначе запустите снова `./start.sh`.
