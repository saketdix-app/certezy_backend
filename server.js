// server.js — process entry point

import env from './src/config/env.js'
import testConnection, { pool } from './src/config/db.js'
import runMigrations from './src/config/migrate.js'
import { primeFxRate } from './src/utils/fx.js'
import { schedulePurge } from './src/modules/auth/userDeletion.js'
import { scheduleBackups } from './src/modules/backups/backups.service.js'
import { connectRedis, client as redisClient } from './src/config/redis.js'
import './src/jobs/emailWorker.js'
import './src/jobs/leadIngestWorker.js'
import './src/jobs/crmScheduler.js'
import app from './src/app.js'
import { initChatSocket } from './src/modules/chat/chat.socket.js'

const start = async () => {
  await testConnection()
  await runMigrations()
  primeFxRate() // USD→INR for India prices (background)
  schedulePurge() // erase users deleted more than 30 days ago (every 6 h)
  scheduleBackups() // database backup to S3 once a day; newest 7 kept
  await connectRedis()

  const server = app.listen(env.PORT, () => {
    console.log(`\n🚀 ${env.appName} API running on port ${env.PORT} [${env.NODE_ENV}]\n`)
  })

  // Team Chat live updates (Socket.io on the same port)
  await initChatSocket(server, redisClient).catch((err) => console.error('⚠️  Team Chat live updates not started:', err.message))

  const shutdown = (signal) => {
    console.log(`\n${signal} received — shutting down gracefully`)
    server.close(async () => {
      await Promise.allSettled([pool.end(), redisClient.isOpen && redisClient.quit()])
      process.exit(0)
    })
    // Force exit if connections don't close in time
    setTimeout(() => process.exit(1), 10_000).unref()
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

start().catch((err) => {
  console.error('Failed to start server:', err)
  process.exit(1)
})
