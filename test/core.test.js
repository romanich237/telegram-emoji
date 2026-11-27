const test = require('node:test');
const assert = require('node:assert/strict');
const { searchEmojis } = require('../src/search');
const { validRedirect } = require('../src/oauth');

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
