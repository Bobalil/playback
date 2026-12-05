# Playback — твоя жизнь в играх

Одностраничное приложение: вставляете ссылку на профиль Steam — получаете страницу-итог
(годы, часы, первая игра, «пожиратель времени», карта годов, брошенные игры, сравнение с другом).

В комплекте два режима:

- **Демо без сервера** — `playback.html` открывается как обычный файл, данные генерируются по seed.
- **Живой режим** — этот проект: Node-сервер ходит в Steam Web API, кэширует ответы и отдаёт обложки через прокси.

## 1. Где взять ключ Steam Web API

1. Войдите в Steam в браузере под своим аккаунтом (нужен аккаунт, с которого была хотя бы одна покупка).
2. Откройте **https://steamcommunity.com/dev/apikey**.
3. В поле «Domain Name» впишите домен сайта (например `playback.example`) — значение служебное, Valve его не проверяет. Локально можно указать `localhost`.
4. Нажмите «Register» и скопируйте ключ вида `32 символа`.
5. Ключ даёт доступ к публичным методам API. Лимит — порядка **100 000 вызовов в сутки** на ключ, ответы кэшируются сервером (`CACHE_TTL_MINUTES`).

Важно для импорта: в Steam → Профиль → Изменить профиль → Приватность пункт
**«Мои игры» должен быть «Открыто»**. Иначе `GetOwnedGames` вернёт пустой ответ и сервер скажет `profile_private`.

Что реально отдаёт Steam:

| Данные | Метод | Точность |
| --- | --- | --- |
| Часы по игре | `IPlayerService/GetOwnedGames` | точные |
| Последний запуск игры | `rtime_last_played` | точный |
| Дата регистрации аккаунта | `ISteamUser/GetPlayerSummaries` | точная |
| Первый запуск игры, распределение часов по годам | — | **Steam не отдаёт**, считается оценкой и помечается в интерфейсе |

## 2. Где взять ключ для обложек (открытая база)

Обложки берутся из открытой базы **SteamGridDB** — https://www.steamgriddb.com/profile/preferences/api
(регистрация, затем «API Key» в настройках профиля). Ключ необязателен: без него сервер отдаёт
заголовочные картинки Steam CDN, а если и их нет — цветные плитки с инициалами.

Картинки **не хранятся у нас**: сервер проксирует их через `/api/art?url=…`, кэш только в памяти на 7 дней,
разрешены лишь домены Steam и SteamGridDB. Это и есть решение риска с правами на арты.

## 3. Локальный запуск

```bash
cd playback-app
cp .env.example .env        # Windows: copy .env.example .env
# впишите STEAM_API_KEY (и при желании STEAMGRIDDB_API_KEY)
node --env-file=.env server.mjs
```

Откройте http://localhost:8787 — сервер сам раздаёт `public/index.html`.

Без ключа сервер работает в демо-режиме: `/api/library` отвечает `503 steam_key_missing`,
а страница честно предупреждает и собирает демо по seed. Ручной ввод работает всегда.

Проверка состояния: `GET /api/health` → `{ ok, steamKey, steamGridDb, currency, time }`.

## 4. API сервера

| Метод | Назначение |
| --- | --- |
| `POST /api/library` | `{ "profile": "https://steamcommunity.com/id/ник" }` → профиль, игры, часы, арты |
| `GET /api/art?url=…` | прокси картинки (белый список доменов, лимит 2 МБ) |
| `GET /api/health` | состояние и наличие ключей |

Ошибки: `bad_profile`, `profile_not_found`, `profile_private`, `steam_key_missing`,
`steam_rate_limited`, `rate_limited` (лимит на IP), `steam_unavailable`.

## 5. Вывод на хостинг

Нужен **Node-хостинг**, статический (GitHub Pages, обычный Netlify) не подойдёт: ключ нельзя отдавать в браузер.

**Вариант А. Docker (VPS, Timeweb, Selectel, Hetzner):**

```bash
docker build -t playback .
docker run -d --name playback -p 80:8787 \
  -e STEAM_API_KEY=ваш_ключ \
  -e STEAMGRIDDB_API_KEY=ваш_ключ \
  --restart unless-stopped playback
```

Дальше — reverse-proxy (Caddy/Nginx) с HTTPS на домен, `proxy_pass http://127.0.0.1:80`.

**Вариант Б. Node напрямую + systemd:**

```ini
[Unit]
Description=Playback
After=network.target
[Service]
WorkingDirectory=/opt/playback
ExecStart=/usr/bin/node --env-file=/opt/playback/.env /opt/playback/server.mjs
Restart=always
User=www-data
[Install]
WantedBy=multi-user.target
```

**Вариант В. PaaS (Railway, Render, Fly.io):** подключите репозиторий, задайте переменные
`STEAM_API_KEY` и `STEAMGRIDDB_API_KEY`, старт — `npm start`, порт берётся из `PORT`.

Чек-лист перед публикацией:

- ключи только в переменных окружения, `.env` в `.gitignore`;
- HTTPS обязателен (иначе ключ утечёт по пути);
- проверьте `/api/health` снаружи;
- включите `STEAM_BUDGET_PER_MIN`, чтобы один человек не выжигал дневной лимит;
- в Steam-профиле тестового аккаунта игры открыты.

## 6. Структура

```
playback-app/
  server.mjs          Node-сервер: API, кэш, прокси артов, статика
  public/index.html   интерфейс (тот же, что в офлайн-демо, плюс живой режим)
  .env.example        переменные окружения
  Dockerfile          образ для хостинга
```

## Ограничения

- Steam не даёт историю по годам: карта годов и «первая игра» в живом режиме — оценка из часов и
  даты последнего запуска. В интерфейсе это подписано.
- Оплата (299 ₽ / 129 ₽ / 149 ₽) — демонстрационная заглушка, платёжный провайдер не подключён.
- Сравнение с другом в живом режиме можно расширить: `POST /api/library` уже принимает любой профиль.

## 7. Ключи и безопасность

Ключи хранятся только в `.env` на сервере (в git не попадает) и в переменных окружения хостинга.
Если ключ стал публичным — отзовите его на https://steamcommunity.com/dev/apikey и в SteamGridDB и выпустите новый.
