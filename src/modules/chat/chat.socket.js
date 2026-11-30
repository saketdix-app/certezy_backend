// src/modules/chat/chat.socket.js
// Live Team Chat: Socket.io on the API server at /api/socket.io (WebSocket only,
// so no sticky sessions are needed). Each signed-in device joins "user:<id>";
// services send new messages there (see chat.realtime.js). With Redis, events
// reach devices connected to any API process.
//
// Sign-in: the website sends its accessToken cookie; the phone app sends its
// access token in `auth.token`. Only active team members can connect.

import { Server } from 'socket.io'
import { createAdapter } from '@socket.io/redis-adapter'
import env from '../../config/env.js'
import { pool } from '../../config/db.js'
import tokenUtil from '../../utils/token.js'
import * as authQueries from '../auth/auth.queries.js'
import { setIo, emitToUsers } from './chat.realtime.js'
import { isStaff, membership, memberIds } from './chat.service.js'

export const SOCKET_PATH = '/api/socket.io'

const cookieValue = (header, name) => {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim())
      } catch {
        return null
      }
    }
  }
  return null
}

/** The signed-in team member for a connection, or an error. */
export const authenticateSocket = async (handshake) => {
  const token = handshake.auth?.token || cookieValue(handshake.headers?.cookie, 'accessToken')
  if (!token) throw Object.assign(new Error('unauthorized'), { data: { code: 'NO_TOKEN' } })
  let decoded
  try {
    decoded = tokenUtil.verifyAccessToken(token)
  } catch (e) {
    throw Object.assign(new Error('unauthorized'), {
      data: { code: e.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'BAD_TOKEN' },
    })
  }
  const user = await authQueries.findById(decoded.id)
  if (!user || !user.is_active || !isStaff(user))
    throw Object.assign(new Error('forbidden'), { data: { code: 'NOT_TEAM' } })
  if (decoded.sid) {
    const [[s]] = await pool.query('SELECT id FROM refresh_tokens WHERE id = ? AND user_id = ? LIMIT 1', [
      decoded.sid,
      user.id,
    ])
    if (!s) throw Object.assign(new Error('unauthorized'), { data: { code: 'SESSION_ENDED' } })
  }
  return { id: user.id, name: user.name, role: user.role }
}

export const initChatSocket = async (httpServer, redisClient) => {
  const io = new Server(httpServer, {
    path: SOCKET_PATH,
    transports: ['websocket'],
    serveClient: false,
    cors: { origin: env.corsOrigins, credentials: true },
    pingInterval: 25000,
    pingTimeout: 20000,
  })

  if (redisClient?.isOpen) {
    try {
      const pub = redisClient.duplicate()
      const sub = redisClient.duplicate()
      pub.on('error', () => {})
      sub.on('error', () => {})
      await Promise.all([pub.connect(), sub.connect()])
      io.adapter(createAdapter(pub, sub))
    } catch (err) {
      console.error('⚠️  Chat: Redis adapter not started (single process only):', err.message)
    }
  }

  io.use(async (socket, next) => {
    try {
      socket.data.user = await authenticateSocket(socket.handshake)
      next()
    } catch (err) {
      next(err)
    }
  })

  io.on('connection', (socket) => {
    const me = socket.data.user
    socket.join(`user:${me.id}`)
    const checked = new Set() // chats this connection is known to be in
    let lastTyping = 0

    // "Asha is typing…" — at most once a second per connection
    socket.on('chat:typing', async (payload) => {
      try {
        const roomId = Number(payload?.room_id)
        if (!Number.isInteger(roomId) || roomId <= 0) return
        const now = Date.now()
        if (now - lastTyping < 1000) return
        lastTyping = now
        if (!checked.has(roomId)) {
          if (!(await membership(roomId, me.id))) return
          checked.add(roomId)
        }
        const others = (await memberIds(roomId)).filter((id) => id !== me.id)
        emitToUsers(others, 'chat:typing', { room_id: roomId, user_id: me.id, name: me.name })
      } catch {
        // typing is best-effort
      }
    })
  })

  setIo(io)
  console.log(`💬 Team Chat live updates on ${SOCKET_PATH}`)
  return io
}
