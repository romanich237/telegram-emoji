const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');
const run = promisify(execFile);
const cwd = path.resolve(__dirname, '..');
const interval = 60000;

function startUpdater(restart) {
  let stopped = false;
  let timer;
  let pendingInstall = false;
  let previousCommit = null;

  async function git(...args) {
    const { stdout } = await run('git', args, { cwd, encoding: 'utf8', timeout: 30000 });
    return stdout.trim();
  }

  async function check() {
    try {
      if (await git('branch', '--show-current') !== 'main') return;
      if (await git('status', '--porcelain')) return;
      if (!pendingInstall) {
        await git('fetch', '--prune', 'origin', 'main');
        const local = await git('rev-parse', 'HEAD');
        const remote = await git('rev-parse', 'origin/main');
        if (local === remote || await git('merge-base', local, remote) !== local || stopped) return;
        previousCommit = local;
        await git('merge', '--ff-only', remote);
        pendingInstall = true;
      }
      if (stopped) return;
      const nodeDirectory = path.dirname(process.execPath);
      const env = { ...process.env, PATH: nodeDirectory + path.delimiter + process.env.PATH };
      await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--package-lock=false'], { cwd, timeout: 180000, env });
      await run('npm', ['run', 'check'], { cwd, timeout: 30000 });
      if (stopped) return;
      console.log('Автообновление установлено. PM2 перезапустит сервис.');
      stopped = true;
      restart();
    } catch (error) {
      console.error('Ошибка автообновления:', error.message);
      if (pendingInstall && previousCommit) {
        try {
          await git('reset', '--hard', previousCommit);
          pendingInstall = false;
          previousCommit = null;
          console.error('Неудачное обновление отменено, предыдущая версия исходников восстановлена.');
        } catch (rollbackError) {
          console.error('Не удалось откатить обновление:', rollbackError.message);
        }
      }
    } finally {
      if (!stopped) timer = setTimeout(check, interval);
    }
  }

  timer = setTimeout(check, 10000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

module.exports = { startUpdater };
