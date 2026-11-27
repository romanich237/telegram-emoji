const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');
const { searchEmojis } = require('../src/search');
const { createOAuth, validRedirect, authorizationServerMetadata, authorizationRedirect } = require('../src/oauth');
const { describeScopes, formatConnectionList, formatPackList } = require('../src/bot');

test('search finds exact fallback emoji and description matches', () => {
  const rows = [
    { custom_emoji_id: '1', emoji: '❤️', description: 'любовь сердце' },
    { custom_emoji_id: '2', emoji: '🔥', description: 'огонь' }
  ];
  assert.equal(searchEmojis(rows, '❤️')[0].custom_emoji_id, '1');
  assert.equal(searchEmojis(rows, 'любовь')[0].custom_emoji_id, '1');
});

test('search normalizes Russian ё and respects result limit', () => {
  const rows = [
    { custom_emoji_id: '1', emoji: '🙂', description: 'весёлый' },
    { custom_emoji_id: '2', emoji: '😄', description: 'веселый' }
  ];
  assert.equal(searchEmojis(rows, 'веселый', 1).length, 1);
});

test('redirect URI accepts HTTPS and loopback callbacks', () => {
  assert.equal(validRedirect('https://client.example/callback'), true);
  assert.equal(validRedirect('http://127.0.0.1:8765/callback'), true);
  assert.equal(validRedirect('http://localhost/callback'), true);
});

test('redirect URI rejects insecure public endpoints and credential tricks', () => {
  assert.equal(validRedirect('http://client.example/callback'), false);
  assert.equal(validRedirect('https://user:pass@client.example/callback'), false);
  assert.equal(validRedirect('https://client.example/callback#fragment'), false);
  assert.equal(validRedirect('javascript:alert(1)'), false);
});

test('OAuth metadata advertises refresh tokens, offline access and issuer identification', () => {
  const metadata = authorizationServerMetadata('https://mcp.example');
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(metadata.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.ok(metadata.scopes_supported.includes('offline_access'));
});

test('authorization response preserves callback query and includes state and issuer', () => {
  const redirect = new URL(authorizationRedirect(
    'https://chatgpt.com/connector_platform_oauth_redirect?existing=1',
    'code-value', 'state-value', 'https://mcp.example'
  ));
  assert.equal(redirect.searchParams.get('existing'), '1');
  assert.equal(redirect.searchParams.get('code'), 'code-value');
  assert.equal(redirect.searchParams.get('state'), 'state-value');
  assert.equal(redirect.searchParams.get('iss'), 'https://mcp.example');
});

test('bot presents OAuth permissions and active connections in human-readable form', () => {
  assert.deepEqual(describeScopes('emoji:read emoji:write offline_access'), [
    'поиск и просмотр эмодзи',
    'добавление, описание и удаление наборов',
    'сохранение подключения без повторного входа'
  ]);
  assert.match(formatConnectionList([]), /нет/);
  assert.match(formatConnectionList([{
    client_name: 'ChatGPT',
    expires_at: Date.now() + 86400000
  }]), /ChatGPT/);
  assert.equal(formatPackList([{ title: 'Android & Icons', short_name: 'TgAndroidIcons', total_count: 515 }]),
    '<a href="https://t.me/addemoji/TgAndroidIcons">Android &amp; Icons</a> (515)');
});

test('OAuth code exchange issues and rotates a refresh token', async () => {
  const previousDirectory = process.cwd();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-emoji-oauth-'));
  const db = new Database(':memory:');
  const auth = { isAllowed: () => true };
  process.chdir(directory);
  const oauth = createOAuth({
    db,
    auth,
    telegram: { getMe: async () => ({ username: 'test_bot' }) },
    domainSetup: { current: () => 'mcp.example' }
  });
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  oauth.mount(app);
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const registration = await fetch(base + '/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Test client',
        redirect_uris: ['https://client.example/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      })
    }).then(response => response.json());
    const verifier = 'v'.repeat(43);
    const challenge = require('node:crypto').createHash('sha256').update(verifier).digest('base64url');
    const authorizationUrl = new URL(base + '/oauth/authorize');
    authorizationUrl.search = new URLSearchParams({
      client_id: registration.client_id,
      redirect_uri: 'https://client.example/callback',
      response_type: 'code',
      state: 'state-value',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'emoji:read offline_access',
      resource: 'https://mcp.example/mcp'
    });
    const page = await fetch(authorizationUrl).then(response => response.text());
    const nonce = page.match(/oauth_([A-Za-z0-9_-]{20,100})/)[1];
    const statusId = page.match(/\/oauth\/status\/([A-Za-z0-9_-]{20,30})/)[1];
    const pending = oauth.getPendingByNonce(nonce);
    assert.ok(oauth.handleBotCallback({
      data: 'oauth:approve:' + pending.id,
      message: { chat: { type: 'private', id: '1' } }
    }, '1').ok);
    const status = await fetch(base + '/oauth/status/' + statusId).then(response => response.json());
    const code = new URL(status.redirect).searchParams.get('code');
    const token = await fetch(base + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: registration.client_id,
        redirect_uri: 'https://client.example/callback',
        code,
        code_verifier: verifier,
        resource: 'https://mcp.example/mcp'
      })
    }).then(response => response.json());
    assert.ok(token.access_token);
    assert.ok(token.refresh_token);
    assert.equal(oauth.userConnections('1').length, 1);
    assert.equal(oauth.hasUserConnection('1'), true);

    const refreshed = await fetch(base + '/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: registration.client_id,
        refresh_token: token.refresh_token,
        resource: 'https://mcp.example/mcp'
      })
    }).then(response => response.json());
    assert.ok(refreshed.access_token);
    assert.ok(refreshed.refresh_token);
    assert.notEqual(refreshed.refresh_token, token.refresh_token);
    assert.equal(oauth.userConnections('1').length, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
    process.chdir(previousDirectory);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
