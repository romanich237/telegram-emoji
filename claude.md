# Инструкция для Claude: реализация OAuth 2.1 для Telegram Emoji MCP

Этот файл задаёт требования к работе Claude над репозиторием `romanich237/telegram-emoji`. Цель — добавить полноценную OAuth 2.1-авторизацию для MCP-клиентов ChatGPT и Claude, сохранив Telegram как источник подтверждения личности и текущий allowlist.

## Контекст проекта

- Node.js, CommonJS, PM2.
- Telegram Bot API polling уже реализован в `src/bot.js`.
- MCP реализован через `@modelcontextprotocol/sdk` и Streamable HTTP в `src/server.js`.
- SQLite: `better-sqlite3`.
- Основные файлы: `src/index.js`, `src/server.js`, `src/auth.js`, `src/bot.js`, `src/database.js`, `src/config.js`, `src/domain.js`, `src/updater.js`, `install.sh`, `ecosystem.config.cjs`.
- Production MCP URL: `https://mcpp.cyxap.top/mcp`.
- Существующий механизм `/token` выдаёт legacy Bearer API key. Он не является OAuth authorization flow.
- MCP tools: `search_emojis`, `add_emoji_pack`, `list_emoji_packs`, `list_pack_emojis`, `search_pack_emojis`, `annotate_emoji`, `remove_emoji_pack`.

## Главная задача

Реализовать стандартный MCP OAuth flow, чтобы ChatGPT/Claude могли нажать Connect, открыть авторизацию, подтвердить её через Telegram и автоматически получить access token. Не просить пользователя копировать API key в конфиг и не вшивать его в plugin manifest.

## Перед изменениями

1. Прочитай README, AGENTS.md (если есть), весь исходный код авторизации, сервера, базы, бота, конфигурации, установщика и PM2.
2. Проверь актуальную MCP Authorization specification, OAuth 2.1, RFC 9728 (Protected Resource Metadata), RFC 8414 (Authorization Server Metadata), RFC 7591 (Dynamic Client Registration) и актуальные требования поддерживаемых клиентов.
3. Составь план с указанием endpoints, SQLite migrations, Telegram consent flow, scope model и тестов.
4. Проверь текущие маршруты, Nginx reverse proxy и то, как приложение узнаёт внешний HTTPS URL.

## OAuth требования

### Протокол

- Authorization Code Grant + PKCE S256 (только S256).
- Точный allowlist redirect URI на каждый client_id; никаких wildcard и open redirects.
- Одноразовые короткоживущие authorization codes.
- Проверять PKCE verifier, client_id, redirect_uri, state, code expiry и одноразовость.
- Короткоживущие access tokens, ограниченные MCP resource/audience.
- Если выдаются refresh tokens — rotation, reuse detection и отзыв предыдущего токена.
- Не реализовывать самодельный упрощённый протокол вместо стандартного OAuth.
- Не ослаблять требования безопасности ради прохождения подключения.

### Discovery и регистрации

Реализовать Protected Resource Metadata (RFC 9728) для MCP resource и Authorization Server Metadata (RFC 8414). Поддержать Dynamic Client Registration (RFC 7591), если этого требуют актуальные клиенты/спецификация. Внимательно проверить точные well-known URL и resource metadata URL по действующей MCP Authorization specification. Metadata должны ссылаться друг на друга согласованно и объявлять поддерживаемые grant/response types, PKCE S256, scopes и token endpoint auth methods.

### Telegram consent

Использовать Telegram-бота как механизм подтверждения разрешённого пользователя:

1. На `/authorize` создать OAuth transaction, содержащую client_id, redirect_uri, state, PKCE challenge, scopes и срок действия.
2. Показать страницу с названием клиента и запрошенными разрешениями.
3. Предложить перейти в Telegram-бот по deep link с криптографически случайным одноразовым nonce.
4. Бот должен показать детали запроса и спросить явное подтверждение/отказ.
5. Принимать подтверждение только от `from.id`, входящего в текущий allowlist.
6. Связать Telegram user ID только с исходной OAuth transaction, затем вернуть браузер на точный redirect_uri с authorization code и исходным state.
7. Не принимать Telegram username или ID, введённый в форме, как доказательство личности.

Nonce хранить только в виде хеша, с коротким TTL и атомарным одноразовым потреблением. Не создавать второй Telegram getUpdates poller: интегрировать callback в существующий bot polling. Не логировать nonce, code или токены.

### SQLite и секреты

Сделать версионируемые, идемпотентные миграции. Сохранить старые таблицы, ключи, наборы и описания. Хранить хеши authorization codes, access/refresh tokens и deep-link nonce, а не открытые значения. Секрет клиенту показывать только один раз. Хранить scopes, Telegram user ID, client ID, resource/audience, expires_at, revoked_at и timestamps. Добавить индексы и очистку истёкших транзакций.

Server-side signing/encryption secret должен генерироваться криптографически, сохраняться с правами 0600 и не перезаписываться при обновлении. Не класть секреты в Git, plugin manifest, документацию, stdout или PM2 logs.

### MCP resource protection

- Защищать `POST /mcp` валидным OAuth access token.
- Проверять срок действия, revoke state, audience/resource, client/grant и scopes.
- Read scopes для search/list; write scopes для add/annotate/remove.
- Проверять destructive remove отдельно: не расширять полномочия незаметно.
- Сохранять Streamable HTTP и корректный lifecycle transport.
- В ответе 401 возвращать корректную ссылку на Protected Resource Metadata в соответствии со спецификацией.
- Сохранять legacy API-key auth на период миграции, если это необходимо, но разделять token types и пути проверки.

### Telegram bot management

Добавить просмотр активных OAuth-сессий/клиентов, отзыв одной сессии и отзыв всех сессий. Добавить approve/deny для ожидающего OAuth-запроса. При удалении Telegram ID из allowlist отозвать связанные grants/tokens. Не раскрывать данные других пользователей.

### Production и установка

Обновить `install.sh`, config validation и миграции. Установщик должен:
- сохранять существующий config и SQLite;
- не перегенерировать существующие секреты;
- установить нужные зависимости;
- выполнять миграции до PM2 restart;
- проверять синтаксис и тесты до переключения;
- останавливать установку при ошибке, не оставляя сервис в частично обновлённом состоянии.

Проверить Nginx и доверенные proxy headers. Production только HTTPS. Не считать `X-Forwarded-Proto` достоверным от произвольного клиента.

## Тесты

Покрыть:
- resource и authorization server metadata;
- client registration и redirect URI validation;
- PKCE S256 success/failure;
- state, code expiry, replay protection;
- token expiry/revocation/audience;
- scope checks и scope escalation;
- Telegram allowlist, nonce expiry/replay, approve/deny;
- legacy key compatibility;
- MCP initialize/tools/list и фактический tool call;
- 401 для отсутствующего/невалидного токена.

Запусти `npm run check`, unit/integration tests и миграцию на копии существующей БД. Не удаляй тесты, чтобы скрыть ошибки.

## Правила репозитория

- Node.js + PM2; не переписывать на Python.
- Не использовать GitHub deploy keys.
- Сохранить текущие функции и обратную совместимость на период миграции.
- Все изменения — одним коммитом в `main`.
- Короткое человекопонятное сообщение коммита на русском.
- Не делать push, если проверки не пройдены.
- Не заявлять об успешной OAuth-интеграции без проверки реального подключения ChatGPT и Claude.

## Критерии готовности

ChatGPT и Claude должны подключаться штатным OAuth-потоком к `https://mcpp.cyxap.top/mcp`, подтверждать доступ через Telegram, получать ограниченные по времени и scope токены и успешно вызывать MCP tools. Пользователь должен иметь возможность отозвать подключение через бота. Существующие наборы, описания, настройки и API не должны быть потеряны.
