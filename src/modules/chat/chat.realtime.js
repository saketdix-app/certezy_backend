// src/modules/chat/chat.realtime.js
// The Socket.io server, once started (see chat.socket.js). Services call
// emitToUsers(); before the server starts (tests, scripts) it does nothing.

let io = null

export const setIo = (server) => {
  io = server
}

/** Send an event to every signed-in device of these users. */
export const emitToUsers = (userIds, event, payload) => {
  if (!io) return
  const rooms = [...new Set([].concat(userIds).filter(Boolean))].map((id) => `user:${id}`)
  if (rooms.length) io.to(rooms).emit(event, payload)
}
