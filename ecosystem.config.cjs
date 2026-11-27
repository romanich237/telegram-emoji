module.exports = {
  apps: [
    { name: 'telegram-emoji', script: './src/index.js', cwd: __dirname, interpreter: process.env.TELEGRAM_EMOJI_NODE || process.execPath, instances: 1, exec_mode: 'fork', autorestart: true, watch: false, max_memory_restart: '300M', time: true }
  ]
};