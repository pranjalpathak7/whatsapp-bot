module.exports = {
  apps: [
    {
      name: 'rashi-bot',
      script: 'bot.js',
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      node_args: '--max-old-space-size=180',
      max_memory_restart: '220M',
      restart_delay: 5000,
      exp_backoff_restart_delay: 1000,
      time: true
    },
    {
      name: 'bot4',
      script: 'bot4.js',
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      node_args: '--max-old-space-size=180',
      max_memory_restart: '220M',
      restart_delay: 5000,
      exp_backoff_restart_delay: 1000,
      time: true
    }
  ]
};
