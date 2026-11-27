# Telegram Emoji MCP

MCP-сервер для поиска и управления Telegram Custom Emoji. Каталог хранится в SQLite, доступ подтверждается через Telegram-бота.

**Node.js 22.x** · **Telegram Bot API** · **MCP Streamable HTTP** · **OAuth 2.1** · **SQLite** · **PM2** · **Nginx**

## Установка

Поддерживаются Ubuntu 22.04+ и Debian 12+. Нужны Node.js 22.x, npm, git и Nginx. Для `better-sqlite3` установщик использует ту же версию Node.js, что и работающий процесс PM2. Установщик ставит инструменты сборки нативных модулей, Certbot и PM2.

```bash
git clone https://github.com/romanich237/telegram-emoji.git
cd telegram-emoji
sudo bash install.sh
```

Установщик запросит токен бота и разрешённые Telegram ID. Затем открой личный чат с ботом и отправь `/start`. Мастер попросит домен, проверит A-запись и выпустит сертификат Let's Encrypt. Требуются публичный IPv4 и открытые входящие порты 80 и 443.

## Возможности

- Добавление публичных Telegram Emoji Packs по ссылке.
- Поиск эмодзи по символам и сохранённым описаниям.
- Получение `custom_emoji_id`, ссылки на набор и HTML для Telegram.
- Просмотр и удаление наборов.
- OAuth 2.1 Authorization Code + PKCE S256, issuer identification и ротация refresh token для MCP-клиентов.
- Подтверждение нового подключения в Telegram.
- Отзыв OAuth-доступов и legacy API-ключей через бота.
- Совместимость с legacy Bearer API-ключами на время перехода.

## Подключение ChatGPT

MCP endpoint:

```text
https://ВАШ_ДОМЕН/mcp
```

В ChatGPT добавь удалённый MCP-сервер с этим адресом и OAuth-аутентификацией. Сервер публикует Protected Resource Metadata и OAuth Authorization Server Metadata, поддерживает Client ID Metadata Documents (CIMD) для ChatGPT и Dynamic Client Registration (DCR) как fallback.

При первом подключении:

1. ChatGPT открывает страницу авторизации Telegram Emoji.
2. На странице нажми «Продолжить в Telegram».
3. В личном чате с ботом проверь имя клиента и список разрешений.
4. Нажми «Разрешить» или «Отклонить».
5. После подтверждения браузер автоматически вернётся в ChatGPT.

Вставлять API-ключ вручную не требуется. OAuth access token выдаётся на ограниченное время и привязан к resource `https://ВАШ_ДОМЕН/mcp`; scope `offline_access` позволяет ChatGPT безопасно обновлять доступ с ротацией refresh token. Для отзыва всех подключений отправь боту `/revoke`.

## Подключение других MCP-клиентов

Клиенты с поддержкой MCP OAuth используют тот же URL:

```text
https://ВАШ_ДОМЕН/mcp
```

Сервер поддерживает Authorization Code Grant, PKCE S256, CIMD для ChatGPT и DCR для совместимых клиентов. Для клиента, который не поддерживает OAuth, временно доступен legacy Bearer key через `/token`. Новый ключ можно отозвать через `/revoke`.

## OAuth endpoints

| Endpoint | Назначение |
|---|---|
| `/.well-known/oauth-protected-resource` | Protected Resource Metadata |
| `/.well-known/oauth-protected-resource/mcp` | Metadata для MCP resource |
| `/.well-known/oauth-authorization-server` | Authorization Server Metadata |
| `/oauth/authorize` | Запуск авторизации |
| `/oauth/token` | Обмен кода на access token |
| `/oauth/register` | Dynamic Client Registration |
| `/oauth/status/:id` | Ожидание подтверждения Telegram |

Поддерживаемые scopes: `emoji:read` и `emoji:write`. Запись требует `emoji:write`; доступ к каталогу и поиску требует `emoji:read`.

## Команды бота

| Команда | Назначение |
|---|---|
| `/start`, `/help` | Главное меню |
| `/domain` | Настроить домен и HTTPS |
| `/connect` | Показать MCP URL и инструкцию подключения |
| `/connections` | Показать активные OAuth-подключения |
| `/search сердце` | Поиск по каталогу |
| `/add https://t.me/addemoji/PackName` | Добавить набор |
| `/packs` | Список наборов |
| `/use PackName` | Выбрать набор |
| `/find сердце` | Поиск в выбранном наборе |
| `/token` | С предупреждением выдать legacy Bearer-ключ для клиента без OAuth |
| `/revoke` | После подтверждения отозвать legacy-ключи и все OAuth-доступы |
| `/cancel` | Отменить ввод |

## Инструменты MCP

- `search_emojis`
- `add_emoji_pack`
- `list_emoji_packs`
- `list_pack_emojis`
- `search_pack_emojis`
- `annotate_emoji`
- `remove_emoji_pack`

## Обслуживание

Основной процесс работает под PM2 с именем `telegram-emoji`. Автообновление проверяет `origin/main`, устанавливает зависимости под ABI работающего Node.js и откатывает исходники, если установка или проверка завершается ошибкой.

```bash
cd /root/telegram-emoji
git pull --ff-only origin main
sudo bash install.sh
pm2 status
pm2 logs telegram-emoji --lines 100
```

Проверка OAuth metadata:

```bash
curl -fsS https://ВАШ_ДОМЕН/.well-known/oauth-protected-resource
curl -fsS https://ВАШ_ДОМЕН/.well-known/oauth-authorization-server
```

Проверка локального сервиса:

```bash
curl -fsS http://127.0.0.1:3210/health
npm run check
```

Конфигурация бота, SQLite и OAuth server secret хранятся локально на сервере. `config.json` и каталог `data/` исключены из Git. Не добавляйте токены Telegram, OAuth-коды, access tokens и резервные копии базы в публичный репозиторий.

## Безопасность

- MCP endpoint требует Bearer-токен; права чтения и записи проверяются отдельно.
- OAuth использует Authorization Code + PKCE S256 и RFC 9207 `iss`. Authorization code хранится в виде хеша и зашифрованной копии для безопасного повторного перенаправления при сетевом сбое.
- Refresh token хранится только в виде хеша, ограничен сроком жизни и ротируется при каждом обмене.
- OAuth endpoints ограничены по частоте запросов.
- SQLite и OAuth server secret создаются с ограниченными правами доступа.
- Legacy `/token` оставлен для обратной совместимости; не публикуйте его значение.

## Ограничения

Telegram Bot API не предоставляет готовые текстовые описания изображений кастомных эмодзи. Поиск по смыслу использует сохранённые описания, fallback-символы и названия наборов. Визуальный ИИ-поиск можно добавить отдельно.
