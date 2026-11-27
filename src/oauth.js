const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ACCESS_TTL = 60 * 60 * 1000;
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000;
const AUTH_TTL = 10 * 60 * 1000;
const CODE_TTL = 60 * 1000;
const RESOURCE_SCOPES = ['emoji:read', 'emoji:write'];
const SCOPES = new Set([...RESOURCE_SCOPES, 'offline_access']);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const random = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

function validRedirect(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return ((!loopback && url.protocol === 'https:') || (loopback && ['http:', 'https:'].includes(url.protocol))) &&
    !url.username && !url.password && !url.hash;
}

function authorizationServerMetadata(base) {
  return {
    issuer: base,
    authorization_endpoint: base + '/oauth/authorize',
    token_endpoint: base + '/oauth/token',
    registration_endpoint: base + '/oauth/register',
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...RESOURCE_SCOPES, 'offline_access']
  };
}

function authorizationRedirect(redirectUri, code, state, issuer) {
  const redirect = new URL(redirectUri);
  redirect.searchParams.set('code', code);
  redirect.searchParams.set('state', state);
  redirect.searchParams.set('iss', issuer);
  return redirect.toString();
}

function createOAuth({ db, auth, telegram, domainSetup }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_transactions (
      id TEXT PRIMARY KEY,
      nonce_hash TEXT NOT NULL UNIQUE,
      nonce_used INTEGER NOT NULL DEFAULT 0,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      state TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scope TEXT NOT NULL,
      resource TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      user_id TEXT,
      expires_at INTEGER NOT NULL,
      code_hash TEXT,
      code_expires_at INTEGER,
      code_ciphertext TEXT,
      delivered_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_access_tokens (
      token_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      resource TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      resource TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_transactions_expiry ON oauth_transactions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user ON oauth_access_tokens(user_id, revoked_at);
    CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_user ON oauth_refresh_tokens(user_id, revoked_at);
  `);

  const columns = new Set(db.prepare('PRAGMA table_info(oauth_transactions)').all().map(column => column.name));
  if (!columns.has('code_ciphertext')) db.exec('ALTER TABLE oauth_transactions ADD COLUMN code_ciphertext TEXT');

  const dataDirectory = path.resolve(process.cwd(), 'data');
  fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(path.join(dataDirectory, 'oauth-secret'), crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const secretPath = path.join(dataDirectory, 'oauth-secret');
  fs.chmodSync(secretPath, 0o600);
  const encryptionKey = fs.readFileSync(secretPath);
  if (encryptionKey.length !== 32) throw new Error('Некорректный OAuth server secret.');

  function encryptCode(code) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), encrypted].map(value => value.toString('base64url')).join('.');
  }

  function decryptCode(value) {
    const parts = String(value).split('.');
    if (parts.length !== 3) throw new Error('Некорректный authorization code.');
    const [iv, tag, encrypted] = parts.map(part => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  }

  function rateLimit({ windowMs, max }) {
    const buckets = new Map();
    return (req, res, next) => {
      const now = Date.now();
      const key = req.ip || req.socket.remoteAddress || 'unknown';
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      if (buckets.size > 5000) {
        for (const [address, value] of buckets) if (value.resetAt <= now) buckets.delete(address);
      }
      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
      if (bucket.count > max) {
        res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
        return res.status(429).json({ error: 'rate_limit_exceeded' });
      }
      next();
    };
  }

  let botInfoPromise;
  const issuer = () => {
    const domain = domainSetup.current();
    if (!domain) throw new Error('Сначала настройте домен и HTTPS через Telegram-бота.');
    return 'https://' + domain;
  };
  const clientById = db.prepare('SELECT * FROM oauth_clients WHERE client_id=?');
  const insertClient = db.prepare('INSERT OR REPLACE INTO oauth_clients(client_id,client_name,redirect_uris,created_at) VALUES(?,?,?,?)');

  async function getClient(clientId) {
    const existing = clientById.get(clientId);
    if (existing) return existing;

    let metadataUrl;
    try { metadataUrl = new URL(clientId); } catch { return null; }
    const allowedDocument = metadataUrl.protocol === 'https:' &&
      metadataUrl.hostname === 'chatgpt.com' && !metadataUrl.port &&
      (metadataUrl.pathname === '/oauth/client.json' ||
       /^\/oauth\/[A-Za-z0-9_-]{1,100}\/client\.json$/.test(metadataUrl.pathname)) &&
      !metadataUrl.search && !metadataUrl.hash && !metadataUrl.username && !metadataUrl.password;
    if (!allowedDocument) return null;

    const response = await fetch(metadataUrl, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) throw new Error('Не удалось получить CIMD клиента.');
    if (Number(response.headers.get('content-length') || 0) > 65536) throw new Error('CIMD клиента слишком большой.');
    const raw = await response.text();
    if (raw.length > 65536) throw new Error('CIMD клиента слишком большой.');
    let metadata;
    try { metadata = JSON.parse(raw); } catch { throw new Error('Некорректный CIMD клиента.'); }
    if (metadata.client_id !== clientId || !Array.isArray(metadata.redirect_uris) ||
        !metadata.redirect_uris.length || metadata.redirect_uris.length > 10 ||
        metadata.redirect_uris.some(uri => !validRedirect(uri))) {
      throw new Error('CIMD клиента не прошёл проверку.');
    }
    const methods = metadata.token_endpoint_auth_methods_supported ||
      (metadata.token_endpoint_auth_method ? [metadata.token_endpoint_auth_method] : []);
    if (!methods.includes('none')) throw new Error('Клиент не поддерживает публичную OAuth PKCE-авторизацию.');
    const client = {
      client_id: clientId,
      client_name: String(metadata.client_name || 'ChatGPT').slice(0, 100),
      redirect_uris: JSON.stringify([...new Set(metadata.redirect_uris)])
    };
    insertClient.run(client.client_id, client.client_name, client.redirect_uris, Date.now());
    return client;
  }

  function register(req, res) {
    const body = req.body || {};
    const redirects = body.redirect_uris;
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 10 ||
        redirects.some(uri => !validRedirect(uri))) {
      return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Invalid redirect_uris' });
    }
    const requestedGrants = body.grant_types || ['authorization_code', 'refresh_token'];
    if (!Array.isArray(requestedGrants) || !requestedGrants.includes('authorization_code') ||
        requestedGrants.some(grant => !['authorization_code', 'refresh_token'].includes(grant))) {
      return res.status(400).json({ error: 'invalid_client_metadata' });
    }
    if (body.response_types && (body.response_types.length !== 1 || body.response_types[0] !== 'code')) {
      return res.status(400).json({ error: 'invalid_client_metadata' });
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
      return res.status(400).json({ error: 'invalid_client_metadata' });
    }
    const clientId = random(24);
    const name = String(body.client_name || 'MCP client').slice(0, 100);
    const redirectUris = [...new Set(redirects)];
    insertClient.run(clientId, name, JSON.stringify(redirectUris), Date.now());
    return res.status(201).json({
      client_id: clientId,
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    });
  }

  async function authorize(req, res) {
    const params = req.query;
    if (typeof params.client_id !== 'string') return res.status(400).send('Не указан OAuth client_id.');
    let client;
    try { client = await getClient(params.client_id); }
    catch (error) {
      console.error('OAuth client metadata error:', error.message);
      return res.status(400).send('Не удалось проверить метаданные OAuth-клиента.');
    }
    if (!client) return res.status(400).send('Неизвестный OAuth-клиент. Повторите подключение из приложения.');
    const redirects = JSON.parse(client.redirect_uris);
    if (!redirects.includes(params.redirect_uri)) return res.status(400).send('Redirect URI не зарегистрирован.');
    if (params.response_type !== 'code' || typeof params.state !== 'string' || !params.state ||
        params.state.length > 1024 || params.code_challenge_method !== 'S256' ||
        typeof params.code_challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)) {
      return res.status(400).send('Некорректный OAuth-запрос. Требуется Authorization Code + PKCE S256.');
    }

    const base = issuer();
    const resource = params.resource || base + '/mcp';
    if (resource !== base + '/mcp') return res.status(400).send('Запрошен неизвестный MCP resource.');
    const scopes = String(params.scope || 'emoji:read emoji:write offline_access').split(/\s+/).filter(Boolean);
    if (!scopes.length || scopes.some(scope => !SCOPES.has(scope))) {
      return res.status(400).send('Запрошены неподдерживаемые разрешения.');
    }
    if (scopes.includes('emoji:write') && !scopes.includes('emoji:read')) scopes.push('emoji:read');

    const id = random(18);
    const nonce = random(32);
    db.prepare(`INSERT INTO oauth_transactions
      (id,nonce_hash,client_id,redirect_uri,state,code_challenge,scope,resource,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(id, hash(nonce), client.client_id, params.redirect_uri, params.state,
        params.code_challenge, scopes.join(' '), resource, Date.now() + AUTH_TTL);

    try {
      botInfoPromise ||= telegram.getMe().catch(error => { botInfoPromise = null; throw error; });
      const bot = await botInfoPromise;
      if (!bot?.username) throw new Error('Telegram bot username is unavailable');
      const link = 'https://t.me/' + bot.username + '?start=oauth_' + nonce;
      const safeName = client.client_name.replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
      const safeLink = link.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      res.setHeader('cache-control', 'no-store');
      res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
      res.type('html').send(`<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Подключение Telegram Emoji</title>
<style>
body{font:16px system-ui,sans-serif;background:#f4f5f7;color:#202124;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:white;max-width:440px;margin:20px;padding:28px;border-radius:18px;box-shadow:0 8px 30px #0001}
h1{font-size:22px;margin-top:0}p{line-height:1.5;color:#555}.button{display:block;text-align:center;background:#229ed9;color:white;text-decoration:none;padding:14px;border-radius:10px;font-weight:600}
small{display:block;margin-top:18px;color:#777}
</style>
<main><h1>Подключение Telegram Emoji</h1>
<p>Приложение <b>${safeName}</b> запрашивает доступ к вашему каталогу эмодзи.</p>
<p><b>Разрешения:</b> ${scopes.join(', ')}</p>
<p>Нажмите кнопку и подтвердите подключение в личном чате с Telegram-ботом. Не подтверждайте запрос, который вы не начинали.</p>
<a class="button" href="${safeLink}" target="_blank" rel="noopener noreferrer">Продолжить в Telegram</a>
<p id="status">Ожидаем подтверждения в Telegram…</p>
<small>Запрос действует 10 минут. Страницу можно закрыть после завершения.</small></main>
<script>
const statusNode=document.getElementById('status');
const timer=setInterval(async()=>{try{
 const response=await fetch('/oauth/status/${id}',{cache:'no-store'});
 const data=await response.json();
 if(data.status==='approved'&&data.redirect){clearInterval(timer);statusNode.textContent='Подключение подтверждено. Возвращаемся…';location.assign(data.redirect);}
 else if(data.status==='denied'||data.status==='expired'){clearInterval(timer);statusNode.textContent=data.status==='denied'?'Запрос отклонён.':'Время запроса истекло. Запустите подключение заново.';}
}catch{statusNode.textContent='Проверяем подтверждение…';}},2000);
</script></html>`);
    } catch (error) {
      console.error('OAuth Telegram bot error:', error.message);
      return res.status(503).send('Не удалось связаться с Telegram-ботом. Попробуйте позже.');
    }
  }

  function status(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('pragma', 'no-cache');
    res.setHeader('referrer-policy', 'no-referrer');
    const row = db.prepare('SELECT * FROM oauth_transactions WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.expires_at < Date.now()) return res.json({ status: 'expired' });
    if (row.status === 'denied' || row.status === 'revoked') return res.json({ status: 'denied' });
    if (row.status === 'exchanged') return res.json({ status: 'completed' });
    if (row.status !== 'approved') return res.json({ status: 'pending' });

    const now = Date.now();
    let code;
    if (row.code_hash && row.code_ciphertext && row.code_expires_at > now) {
      code = decryptCode(row.code_ciphertext);
    } else {
      code = random(32);
      const result = db.prepare(`UPDATE oauth_transactions
        SET code_hash=?,code_ciphertext=?,code_expires_at=?,delivered_at=?
        WHERE id=? AND status='approved' AND (code_hash IS NULL OR code_expires_at<=?)`)
        .run(hash(code), encryptCode(code), now + CODE_TTL, now, row.id, now);
      if (!result.changes) {
        const latest = db.prepare('SELECT * FROM oauth_transactions WHERE id=?').get(row.id);
        if (!latest || latest.status !== 'approved' || !latest.code_ciphertext) {
          return res.json({ status: latest?.status === 'exchanged' ? 'completed' : 'pending' });
        }
        code = decryptCode(latest.code_ciphertext);
      }
    }

    return res.json({ status: 'approved', redirect: authorizationRedirect(row.redirect_uri, code, row.state, issuer()) });
  }

  function token(req, res) {
    const body = req.body || {};
    if (typeof body.client_id !== 'string') return res.status(400).json({ error: 'invalid_request' });
    const client = clientById.get(body.client_id);
    if (!client) return res.status(400).json({ error: 'invalid_client' });
    if (body.grant_type === 'refresh_token') return refresh(body, client, res);
    if (body.grant_type !== 'authorization_code') return res.status(400).json({ error: 'unsupported_grant_type' });
    if (typeof body.resource !== 'string') return res.status(400).json({ error: 'invalid_request' });
    const redirectUris = JSON.parse(client.redirect_uris);
    if (!redirectUris.includes(body.redirect_uri)) return res.status(400).json({ error: 'invalid_grant' });
    if (typeof body.code !== 'string' || typeof body.code_verifier !== 'string' ||
        body.code_verifier.length < 43 || body.code_verifier.length > 128 ||
        !/^[A-Za-z0-9._~-]+$/.test(body.code_verifier)) return res.status(400).json({ error: 'invalid_grant' });

    const row = db.prepare('SELECT * FROM oauth_transactions WHERE code_hash=? AND client_id=?')
      .get(hash(body.code), client.client_id);
    if (!row || row.status !== 'approved' || !auth.isAllowed(row.user_id) || row.code_expires_at < Date.now() ||
        row.delivered_at === null || row.redirect_uri !== body.redirect_uri ||
        body.resource !== row.resource) {
      return res.status(400).json({ error: 'invalid_grant' });
    }
    const challenge = crypto.createHash('sha256').update(body.code_verifier).digest('base64url');
    if (!safeEqual(challenge, row.code_challenge)) return res.status(400).json({ error: 'invalid_grant' });

    const accessToken = random(32);
    const refreshToken = row.scope.split(/\s+/).includes('offline_access') ? random(32) : null;
    const now = Date.now();
    const expiresAt = now + ACCESS_TTL;
    const consume = db.transaction(() => {
      const result = db.prepare(`UPDATE oauth_transactions
        SET status='exchanged',code_hash=NULL,code_ciphertext=NULL
        WHERE id=? AND status='approved' AND code_hash=?`)
        .run(row.id, hash(body.code));
      if (result.changes !== 1) return false;
      db.prepare(`INSERT INTO oauth_access_tokens
        (token_hash,client_id,user_id,scope,resource,expires_at,created_at)
        VALUES(?,?,?,?,?,?,?)`)
        .run(hash(accessToken), row.client_id, row.user_id, row.scope, row.resource, expiresAt, now);
      if (refreshToken) {
        db.prepare(`INSERT INTO oauth_refresh_tokens
          (token_hash,client_id,user_id,scope,resource,expires_at,created_at)
          VALUES(?,?,?,?,?,?,?)`)
          .run(hash(refreshToken), row.client_id, row.user_id, row.scope, row.resource, now + REFRESH_TTL, now);
      }
      return true;
    });
    if (!consume()) return res.status(400).json({ error: 'invalid_grant' });
    res.setHeader('cache-control', 'no-store');
    res.setHeader('pragma', 'no-cache');
    return res.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL / 1000),
      scope: row.scope,
      ...(refreshToken ? { refresh_token: refreshToken } : {})
    });
  }

  function refresh(body, client, res) {
    if (typeof body.refresh_token !== 'string') return res.status(400).json({ error: 'invalid_grant' });
    const row = db.prepare(`SELECT * FROM oauth_refresh_tokens
      WHERE token_hash=? AND client_id=? AND revoked_at IS NULL`)
      .get(hash(body.refresh_token), client.client_id);
    if (!row || row.expires_at <= Date.now() || (body.resource && row.resource !== body.resource) ||
        !auth.isAllowed(row.user_id)) return res.status(400).json({ error: 'invalid_grant' });

    const accessToken = random(32);
    const refreshToken = random(32);
    const now = Date.now();
    const rotate = db.transaction(() => {
      const result = db.prepare(`UPDATE oauth_refresh_tokens SET revoked_at=?
        WHERE token_hash=? AND revoked_at IS NULL`).run(now, hash(body.refresh_token));
      if (result.changes !== 1) return false;
      db.prepare(`INSERT INTO oauth_access_tokens
        (token_hash,client_id,user_id,scope,resource,expires_at,created_at)
        VALUES(?,?,?,?,?,?,?)`)
        .run(hash(accessToken), row.client_id, row.user_id, row.scope, row.resource, now + ACCESS_TTL, now);
      db.prepare(`INSERT INTO oauth_refresh_tokens
        (token_hash,client_id,user_id,scope,resource,expires_at,created_at)
        VALUES(?,?,?,?,?,?,?)`)
        .run(hash(refreshToken), row.client_id, row.user_id, row.scope, row.resource, now + REFRESH_TTL, now);
      return true;
    });
    if (!rotate()) return res.status(400).json({ error: 'invalid_grant' });
    res.setHeader('cache-control', 'no-store');
    res.setHeader('pragma', 'no-cache');
    return res.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL / 1000),
      scope: row.scope
    });
  }

  function verify(tokenValue) {
    if (typeof tokenValue !== 'string' || !tokenValue) return null;
    const row = db.prepare(`SELECT client_id,user_id,scope,resource,expires_at FROM oauth_access_tokens
      WHERE token_hash=? AND revoked_at IS NULL`).get(hash(tokenValue));
    if (!row || row.expires_at <= Date.now() || row.resource !== issuer() + '/mcp' ||
        !auth.isAllowed(row.user_id)) return null;
    return { ...row, scopes: row.scope.split(/\s+/).filter(Boolean) };
  }

  function revokeUser(userId) {
    const now = Date.now();
    const revokeTokens = db.prepare('UPDATE oauth_access_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL')
      .run(now, String(userId)).changes;
    const revokeRefreshTokens = db.prepare('UPDATE oauth_refresh_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL')
      .run(now, String(userId)).changes;
    db.prepare("UPDATE oauth_transactions SET status='revoked' WHERE user_id=? AND status='approved'")
      .run(String(userId));
    return revokeTokens + revokeRefreshTokens;
  }

  function userConnections(userId) {
    const now = Date.now();
    return db.prepare(`SELECT c.client_name, active.client_id, MAX(active.expires_at) AS expires_at
      FROM (
        SELECT client_id, expires_at FROM oauth_access_tokens
          WHERE user_id=? AND revoked_at IS NULL AND expires_at>?
        UNION ALL
        SELECT client_id, expires_at FROM oauth_refresh_tokens
          WHERE user_id=? AND revoked_at IS NULL AND expires_at>?
      ) active
      LEFT JOIN oauth_clients c ON c.client_id=active.client_id
      GROUP BY active.client_id, c.client_name
      ORDER BY expires_at DESC`).all(String(userId), now, String(userId), now);
  }

  function hasUserConnection(userId) {
    const now = Date.now();
    const activeToken = db.prepare(`SELECT 1 FROM oauth_access_tokens
      WHERE user_id=? AND revoked_at IS NULL AND expires_at>? LIMIT 1`).get(String(userId), now);
    if (activeToken) return true;
    const activeRefresh = db.prepare(`SELECT 1 FROM oauth_refresh_tokens
      WHERE user_id=? AND revoked_at IS NULL AND expires_at>? LIMIT 1`).get(String(userId), now);
    if (activeRefresh) return true;
    return Boolean(db.prepare(`SELECT 1 FROM oauth_transactions
      WHERE user_id=? AND status IN ('approved','exchanged') LIMIT 1`).get(String(userId)));
  }

  function getPendingByNonce(nonce) {
    if (typeof nonce !== 'string' || nonce.length < 20 || nonce.length > 100) return null;
    const row = db.prepare(`SELECT t.id,t.client_id,t.scope,t.expires_at,c.client_name
      FROM oauth_transactions t JOIN oauth_clients c ON c.client_id=t.client_id
      WHERE t.nonce_hash=? AND t.nonce_used=0 AND t.status='pending'`).get(hash(nonce));
    if (!row || row.expires_at <= Date.now()) return null;
    const consumed = db.prepare('UPDATE oauth_transactions SET nonce_used=1 WHERE id=? AND nonce_used=0').run(row.id);
    return consumed.changes === 1 ? row : null;
  }

  function handleBotCallback(query, userId) {
    const match = /^oauth:(approve|deny):([A-Za-z0-9_-]{20,30})$/.exec(query.data || '');
    if (!match || !auth.isAllowed(userId) || query.message?.chat?.type !== 'private' || String(query.message.chat.id) !== String(userId)) {
      return { ok: false, message: 'Нет доступа или запрос уже недействителен.' };
    }
    const statusValue = match[1] === 'approve' ? 'approved' : 'denied';
    const result = db.prepare(`UPDATE oauth_transactions SET status=?,user_id=?
      WHERE id=? AND status='pending' AND expires_at>?`)
      .run(statusValue, String(userId), match[2], Date.now());
    if (!result.changes) return { ok: false, message: 'Запрос истёк или уже обработан.' };
    return { ok: true, message: statusValue === 'approved' ? 'Подключение подтверждено.' : 'Запрос отклонён.' };
  }

  function metadata(req, res) {
    const base = issuer();
    res.setHeader('cache-control', 'public, max-age=300');
    res.json(authorizationServerMetadata(base));
  }

  function resourceMetadata(req, res) {
    const base = issuer();
    res.setHeader('cache-control', 'public, max-age=300');
    res.json({
      resource: base + '/mcp',
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: [...RESOURCE_SCOPES, 'offline_access']
    });
  }

  function middlewareChallenge(res) {
    const base = issuer();
    res.setHeader('WWW-Authenticate', 'Bearer resource_metadata="' + base +
      '/.well-known/oauth-protected-resource/mcp", scope="emoji:read"');
  }

  function mount(app) {
    app.get('/.well-known/oauth-authorization-server', metadata);
    app.get('/.well-known/oauth-protected-resource/mcp', resourceMetadata);
    app.get('/.well-known/oauth-protected-resource', resourceMetadata);
    app.post('/oauth/register', rateLimit({ windowMs: 60000, max: 20 }), register);
    app.get('/oauth/authorize', rateLimit({ windowMs: 60000, max: 30 }), (req, res) => authorize(req, res).catch(error => {
      console.error('OAuth authorize error:', error.message);
      if (!res.headersSent) res.status(500).send('Не удалось начать авторизацию.');
    }));
    app.get('/oauth/status/:id', rateLimit({ windowMs: 60000, max: 90 }), status);
    app.post('/oauth/token', rateLimit({ windowMs: 60000, max: 30 }), token);
  }

  function cleanup() {
    const now = Date.now();
    db.prepare('DELETE FROM oauth_transactions WHERE expires_at<?').run(now - 24 * 60 * 60 * 1000);
    db.prepare('DELETE FROM oauth_access_tokens WHERE expires_at<? OR revoked_at<?')
      .run(now - 7 * 24 * 60 * 60 * 1000, now - 7 * 24 * 60 * 60 * 1000);
    db.prepare('DELETE FROM oauth_refresh_tokens WHERE expires_at<? OR revoked_at<?')
      .run(now - 7 * 24 * 60 * 60 * 1000, now - 7 * 24 * 60 * 60 * 1000);
  }

  return { mount, verify, revokeUser, userConnections, hasUserConnection, getPendingByNonce, handleBotCallback, cleanup, issuer, middlewareChallenge };
}

module.exports = { createOAuth, validRedirect, authorizationServerMetadata, authorizationRedirect };
