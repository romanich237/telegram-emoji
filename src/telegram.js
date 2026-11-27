const API = 'https://api.telegram.org';

class TelegramClient {
  constructor(token) {
    this.token = token;
  }

  async call(method, payload = {}) {
    const response = await fetch(`${API}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 35000 : 20000)
    });
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('Telegram API вернул некорректный ответ.');
    }
    if (!response.ok || !data.ok) {
      const error = new Error(data.description || `Telegram API error: ${response.status}`);
      error.code = data.error_code || response.status;
      error.retryAfter = data.parameters?.retry_after || null;
      throw error;
    }
    return data.result;
  }

  async getMe() {
    return this.call('getMe');
  }

  async getStickerSet(shortName) {
    return this.call('getStickerSet', { name: shortName });
  }

  async getFileUrl(fileId) {
    const file = await this.call('getFile', { file_id: fileId });
    return `${API}/file/bot${this.token}/${file.file_path}`;
  }

  async downloadFile(fileId) {
    const url = await this.getFileUrl(fileId);
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Не удалось загрузить превью эмодзи');
    return response;
  }
}

module.exports = { TelegramClient };