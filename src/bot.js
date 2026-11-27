const { parseDomain } = require('./domain');
const { searchEmojis } = require('./search');

const SCOPE_LABELS = {
  'emoji:read': 'поиск и просмотр эмодзи',
  'emoji:write': 'добавление, описание и удаление наборов',
  offline_access: 'сохранение подключения без повторного входа'
};

function describeScopes(value) {
  return String(value || '').split(/\s+/).filter(Boolean)
    .map(scope => SCOPE_LABELS[scope] || scope);
}

function formatConnectionList(connections) {
  if (!connections.length) return 'Активных OAuth-подключений нет.';
  const rows = connections.map((connection, index) => {
    const name = connection.client_name || 'MCP-клиент';
    const expires = new Date(connection.expires_at).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
    return `${index + 1}. ${name} — доступ активен до ${expires}`;
  });
  return 'Активные подключения:\n\n' + rows.join('\n');
}

function formatPackList(packs) {
  if (!packs.length) return 'Наборов пока нет. Нажми «Добавить набор».';
  return packs.map(pack => {
    const title = String(pack.title).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const shortName = encodeURIComponent(pack.short_name);
    return `<a href="https://t.me/addemoji/${shortName}">${title}</a> (${pack.total_count})`;
  }).join('\n');
}

function startBot({ telegram, db, auth, oauth, domainSetup, onError = console.error }) {
  let running = true;
  let offset = 0;
  const selected = new Map();
  const pending = new Map();
  const hasEmojis = db.prepare('SELECT 1 FROM emojis LIMIT 1');
  function menu(id) {
    const keyboard = [];
    if (!domainSetup.current()) keyboard.push(['Настроить домен']);
    if (domainSetup.current()) {
      keyboard.push(oauth.hasUserConnection(id) ? ['Мои подключения'] : ['Подключить ChatGPT']);
    }
    keyboard.push(['Добавить набор', 'Наборы']);
    if (hasEmojis.get()) keyboard.push(['Поиск']);
    if (pending.has(id)) keyboard.push(['Отмена']);
    return { keyboard, resize_keyboard: true, is_persistent: true };
  }
  const send = (chatId, text, options = {}) => telegram.call('sendMessage', {
    chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...options
  });
  const aliases = new Map([
    ['Наборы', '/packs'], ['Подключить ChatGPT', '/connect'], ['Подключение MCP', '/connect'],
    ['Мои подключения', '/connections'], ['Настроить домен', '/domain'], ['Отмена', '/cancel']
  ]);

  const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  async function sendResults(chatId, id, results, emptyMessage) {
    if (!results.length) return send(chatId, emptyMessage, { reply_markup: menu(id) });
    const rows = results.map(item => {
      const emoji = escapeHtml(item.emoji || '🙂');
      const tag = '<tg-emoji emoji-id="' + escapeHtml(item.custom_emoji_id) + '">' + emoji + '</tg-emoji>';
      return { emoji, tag, code: '<code>' + escapeHtml(tag) + '</code>' };
    });
    const options = { parse_mode: 'HTML', reply_markup: menu(id) };
    try {
      return await send(chatId, rows.map(row => row.tag + ' - ' + row.code).join('\n'), options);
    } catch (error) {
      if (!/custom.?emoji|parse entities/i.test(error.message)) throw error;
      return send(chatId, rows.map(row => row.emoji + ' - ' + row.code).join('\n'), options);
    }
  }

  async function askDomain(chatId, id) {
    pending.set(id, 'domain');
    await send(chatId, 'Введи домен, например emoji.example.com. Его A-запись должна вести на публичный IPv4 сервера. Для выпуска сертификата открой входящие порты 80 и 443.\n\n/cancel — отмена', { reply_markup: menu(id) });
  }

  async function handle(message) {
    if (!message?.from || message.chat?.type !== 'private') return;
    const id = String(message.from.id);
    const chatId = message.chat.id;
    if (!auth.isAllowed(id)) {
      await send(chatId, 'Доступ закрыт. Ваш Telegram ID: ' + id);
      return;
    }
    const text = String(message.text || '').trim();
    let input = aliases.get(text) || text;
    if (!input) return;
    const oauthStart = /^\/start\s+oauth_([A-Za-z0-9_-]{20,100})$/.exec(text);
    if (oauthStart) {
      const request = oauth.getPendingByNonce(oauthStart[1]);
      if (!request) return send(chatId, 'Запрос авторизации не найден или уже истёк. Вернитесь в ChatGPT и начните подключение заново.');
      const permissions = describeScopes(request.scope).map(item => '• ' + item).join('\n');
      return send(chatId, 'Подключение ChatGPT\n\nПриложение: ' + request.client_name + '\n\nЗапрашиваемые разрешения:\n' + permissions + '\n\nЗапрос действует 10 минут. Разрешайте его только если вы сами начали подключение в ChatGPT.', {
        reply_markup: { inline_keyboard: [[
          { text: 'Разрешить подключение', callback_data: 'oauth:approve:' + request.id },
          { text: 'Отклонить', callback_data: 'oauth:deny:' + request.id }
        ]] }
      });
    }
    if (input === '/cancel') {
      pending.delete(id);
      await send(chatId, 'Ввод отменён.', { reply_markup: menu(id) });
      return;
    }
    if (input === '/start' || input === '/help') {
      pending.delete(id);
      const domain = domainSetup.current();
      if (!domain) {
        await send(chatId, 'Telegram Emoji MCP. Начнём с настройки HTTPS.');
        await askDomain(chatId, id);
      } else {
        await send(chatId, 'Telegram Emoji\n\nДобавляй наборы, находи кастомные эмодзи и подключай каталог к ChatGPT через безопасную OAuth-авторизацию.', { reply_markup: menu(id) });
      }
      return;
    }
    if (input === '/domain') {
      await askDomain(chatId, id);
      return;
    }
    if (input === '/connect') {
      const domain = domainSetup.current();
      if (!domain) return askDomain(chatId, id);
      await send(chatId, 'Подключение к ChatGPT\n\n1. Открой раздел Plugins в ChatGPT.\n2. Нажми «+» → Add custom MCP server.\n3. Укажи адрес:\nhttps://' + domain + '/mcp\n4. Выбери OAuth и CIMD, если ChatGPT предложит способ регистрации.\n5. Вернись сюда и подтверди запрос.\n6. После создания установи плагин и выбери его в новом чате.\n\nAPI-ключ и client secret вводить не нужно.', {
        reply_markup: { inline_keyboard: [[{ text: 'Открыть Plugins в ChatGPT', url: 'https://chatgpt.com/plugins' }]] }
      });
      await send(chatId, 'Адрес сервера можно скопировать из сообщения выше.', { reply_markup: menu(id) });
      return;
    }
    if (input === '/connections') {
      pending.delete(id);
      const connections = oauth.userConnections(id);
      await send(chatId, formatConnectionList(connections) + '\n\nДля отключения всех клиентов используй /revoke.', {
        reply_markup: menu(id)
      });
      return;
    }
    const isSearch = input === 'Поиск' || /^\/(?:search|find)(?:\s|$)/.test(input)
      || (!input.startsWith('/') && pending.get(id) === 'search' && input !== 'Добавить набор');
    if (isSearch && !hasEmojis.get()) {
      pending.set(id, 'pack');
      await send(chatId, 'Сначала добавь набор. Пришли ссылку t.me/addemoji/…', { reply_markup: menu(id) });
      return;
    }
    if (input === 'Поиск' || input === 'Добавить набор' || input === '/add' || input === '/search') {
      pending.set(id, isSearch ? 'search' : 'pack');
      await send(chatId, isSearch ? 'Введи эмодзи или слово для поиска по каталогу.' : 'Пришли ссылку на набор t.me/addemoji/…', { reply_markup: menu(id) });
      return;
    }
    if (!input.startsWith('/')) {
      const action = pending.get(id);
      if (action === 'domain') {
        const domain = parseDomain(input);
        pending.delete(id);
        await send(chatId, 'Проверяю DNS и настраиваю HTTPS. Это может занять несколько минут.');
        domainSetup.setup(domain).then(
          () => send(chatId, 'MCP готов: https://' + domain + '/mcp', { reply_markup: menu(id) }),
          error => {
            if (!pending.has(id)) pending.set(id, 'domain');
            onError(error);
            return send(chatId, error.code ? 'Не удалось завершить настройку. Проверь журнал PM2 и повтори попытку.' : error.message, { reply_markup: menu(id) });
          }
        ).catch(onError);
        return;
      }
      if (action === 'pack') input = '/add ' + input;
      if (action === 'search') input = '/search ' + input;
    }
    if (input.startsWith('/search ')) {
      if (pending.get(id) === 'search') pending.delete(id);
      const rows = db.prepare(`SELECT e.custom_emoji_id, e.emoji,
        e.description || ' ' || p.title || ' ' || p.short_name AS description
        FROM emojis e JOIN packs p ON p.id=e.pack_id ORDER BY e.id`).all();
      const results = searchEmojis(rows, input.slice(8), 15);
      await sendResults(chatId, id, results, 'Совпадений нет. Попробуй другой символ или запрос.');
      return;
    }
    if (input === '/token') {
      const domain = domainSetup.current();
      if (!domain) return askDomain(chatId, id);
      await send(chatId, 'Legacy API-ключ нужен только клиентам без OAuth. Для ChatGPT используй кнопку «Подключить ChatGPT».\n\nКлюч бессрочный и даёт полный доступ к MCP, поэтому создавай его только при необходимости.', {
        reply_markup: { inline_keyboard: [[
          { text: 'Создать legacy-ключ', callback_data: 'legacy:issue' },
          { text: 'Отмена', callback_data: 'legacy:cancel' }
        ]] }
      });
      return;
    }
    if (input === '/revoke') {
      const connections = oauth.userConnections(id);
      await send(chatId, formatConnectionList(connections) + '\n\nОтозвать все OAuth-подключения и legacy API-ключ?', {
        reply_markup: { inline_keyboard: [[
          { text: 'Отозвать всё', callback_data: 'access:revoke' },
          { text: 'Отмена', callback_data: 'access:cancel' }
        ]] }
      });
      return;
    }
    if (input === '/packs') {
      pending.delete(id);
      const packs = db.prepare('SELECT title,short_name,total_count FROM packs ORDER BY title').all();
      await send(chatId, formatPackList(packs.slice(0, 50)), { parse_mode: 'HTML', reply_markup: menu(id) });
      return;
    }
    if (input.startsWith('/add ')) {
      const name = input.slice(5).trim().replace(/^https?:\/\/(www\.)?t\.me\/addemoji\//i, '').split(/[?#/]/)[0];
      if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) throw new Error('Некорректная ссылка на набор');
      const set = await telegram.getStickerSet(name);
      if (set.sticker_type !== 'custom_emoji') throw new Error('Это не набор Custom Emoji');
      if (!set.stickers.some(item => item.custom_emoji_id)) throw new Error('В наборе нет кастомных эмодзи');
      const tx = db.transaction(() => {
        db.prepare(`INSERT INTO packs(short_name,title,pack_type,total_count,synced_at)
          VALUES(?,?,?,?,?) ON CONFLICT(short_name) DO UPDATE SET title=excluded.title,total_count=excluded.total_count,synced_at=excluded.synced_at`)
          .run(name,set.title,'custom_emoji',set.stickers.length,new Date().toISOString());
        const pack = db.prepare('SELECT id FROM packs WHERE short_name=?').get(name);
        const descriptions = new Map(db.prepare('SELECT custom_emoji_id, description FROM emojis WHERE pack_id=?')
          .all(pack.id).map(item => [item.custom_emoji_id, item.description]));
        db.prepare('DELETE FROM emojis WHERE pack_id=?').run(pack.id);
        const insert = db.prepare(`INSERT INTO emojis(pack_id,custom_emoji_id,file_id,file_unique_id,emoji,description,is_animated,is_video,width,height)
          VALUES(?,?,?,?,?,?,?,?,?,?)`);
        for (const item of set.stickers) {
          if (!item.custom_emoji_id) continue;
          insert.run(pack.id,item.custom_emoji_id,item.file_id,item.file_unique_id || '',item.emoji || '', descriptions.get(item.custom_emoji_id) || '',Number(!!item.is_animated),Number(!!item.is_video),item.width || null,item.height || null);
        }
      });
      tx();
      pending.delete(id);
      selected.set(id,name);
      await send(chatId,'Добавлен набор: ' + set.title + '\nЭмодзи: ' + set.stickers.length + '\nНажми «Поиск», чтобы найти эмодзи.', { reply_markup: menu(id) });
      return;
    }
    if (input.startsWith('/use ')) {
      const name = input.slice(5).trim();
      const pack = db.prepare('SELECT short_name,title FROM packs WHERE short_name=? OR title=?').get(name,name);
      if (!pack) throw new Error('Набор не найден');
      selected.set(id,pack.short_name);
      await send(chatId,'Выбран набор: ' + pack.title);
      return;
    }
    if (input.startsWith('/find ')) {
      const name = selected.get(id);
      if (!name) throw new Error('Сначала выберите набор: /use PackName');
      const pack = db.prepare('SELECT id,title FROM packs WHERE short_name=?').get(name);
      if (!pack) {
        selected.delete(id);
        return send(chatId, 'Выбранный набор удалён. Выбери другой через /use или нажми «Поиск».', { reply_markup: menu(id) });
      }
      const rows = db.prepare('SELECT custom_emoji_id,emoji,description FROM emojis WHERE pack_id=?').all(pack.id);
      const results = searchEmojis(rows,input.slice(6),20);
      await sendResults(chatId, id, results, 'Совпадений нет. Поиск по смыслу требует описаний эмодзи.');
      return;
    }
    await send(chatId,'Неизвестная команда. Используйте /help');
  }

  async function handleCallback(query) {
    if (!query?.from) return;
    const id = String(query.from.id);
    if (!auth.isAllowed(id) || query.message?.chat?.type !== 'private' || String(query.message.chat.id) !== id) {
      return telegram.call('answerCallbackQuery', { callback_query_id: query.id, text: 'Нет доступа.', show_alert: true }).catch(onError);
    }
    const removeButtons = () => telegram.call('editMessageReplyMarkup', {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      reply_markup: { inline_keyboard: [] }
    }).catch(onError);
    if (query.data === 'access:revoke') {
      auth.revoke(id);
      const revoked = oauth.revokeUser(id);
      await telegram.call('answerCallbackQuery', { callback_query_id: query.id, text: 'Доступ отозван.' }).catch(onError);
      await removeButtons();
      await send(id, revoked ? 'Все OAuth-подключения и legacy API-ключ отозваны.' : 'Активных OAuth-подключений не было. Legacy API-ключ отозван.', { reply_markup: menu(id) }).catch(onError);
      return;
    }
    if (query.data === 'legacy:issue') {
      const domain = domainSetup.current();
      if (!domain) return telegram.call('answerCallbackQuery', { callback_query_id: query.id, text: 'Сначала настройте домен.', show_alert: true }).catch(onError);
      const { token } = auth.issue(id);
      await telegram.call('answerCallbackQuery', { callback_query_id: query.id, text: 'Ключ создан.' }).catch(onError);
      await removeButtons();
      await send(id, 'https://' + domain + '/mcp\n\nLegacy Bearer-ключ:\n<code>' + token + '</code>\n\nНе пересылай его другим. Для отзыва используй /revoke.', { parse_mode: 'HTML', reply_markup: menu(id) }).catch(onError);
      return;
    }
    if (query.data === 'access:cancel' || query.data === 'legacy:cancel') {
      await telegram.call('answerCallbackQuery', { callback_query_id: query.id, text: 'Отменено.' }).catch(onError);
      await removeButtons();
      return;
    }
    const result = oauth.handleBotCallback(query, String(query.from.id));
    await telegram.call('answerCallbackQuery', {
      callback_query_id: query.id,
      text: result.message,
      show_alert: !result.ok
    }).catch(onError);
    if (result.ok) {
      await removeButtons();
      await send(query.from.id, result.message + (query.data.startsWith('oauth:approve:') ? ' Вернитесь в ChatGPT — подключение завершится автоматически.' : ''), { reply_markup: menu(id) }).catch(onError);
    }
  }

  async function poll() {
    while (running) {
      try {
        const updates = await telegram.call('getUpdates',{ offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
        for (const update of updates) {
          offset = update.update_id + 1;
          try {
            if (update.message) await handle(update.message);
            if (update.callback_query) await handleCallback(update.callback_query);
          } catch (error) {
            onError(error);
            const chatId = update.message?.chat?.id || update.callback_query?.from?.id;
            if (chatId) await send(chatId,'Ошибка: ' + error.message).catch(onError);
          }
        }
      } catch (error) {
        if (running) {
          onError(error);
          await new Promise(resolve => setTimeout(resolve,3000));
        }
      }
    }
  }
  poll().catch(onError);
  return () => { running = false; };
}
module.exports = { startBot, describeScopes, formatConnectionList, formatPackList };
