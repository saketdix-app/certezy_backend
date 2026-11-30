// src/modules/chat/chat.service.js
// Team Chat for everyone on the team (Super Admin, Admin, Sub-Admin,
// Consultant, Exam Coordinator) — never students.
//   • Public groups: anyone on the team can find and join them.
//   • Private groups: only the people the group's admins add.
//   • 1-to-1 chats between two team members.
// Files go to a private S3 folder (chat/r<room>/…) and are only reachable
// through short-lived signed links, for members of that chat.

import { randomUUID } from 'node:crypto'
import slugify from 'slugify'
import { pool } from '../../config/db.js'
import { STAFF_ROLES } from '../../constants.js'
import { isAdmin } from '../../utils/access.js'
import { sendPush } from '../../utils/push.js'
import {
  deletePrivateFile,
  isConfigured,
  objectSize,
  presignPrivateGet,
  presignPrivatePut,
} from '../../utils/upload.js'
import { emitToUsers } from './chat.realtime.js'

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })
const MB = 1024 * 1024
export const MAX_FILE = 25 * MB
const PAGE = 50

// What can be sent as a file. Images show as pictures, the rest as files.
export const FILE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
}

const STAFF_SQL = `u.role IN (${STAFF_ROLES.map(() => '?').join(', ')}) AND u.is_active = 1 AND u.deleted_at IS NULL`

export const isStaff = (actor) => STAFF_ROLES.includes(actor?.role)
const assertStaff = (actor) => {
  if (!isStaff(actor)) throw fail(403, 'Team Chat is for the team only')
}
const isGroup = (room) => room.type === 'public' || room.type === 'private'

// ── Lookups ───────────────────────────────────────────────────────────────
const getRoom = async (id) => {
  const [[room]] = await pool.query('SELECT * FROM chat_rooms WHERE id = ? AND archived_at IS NULL LIMIT 1', [
    id,
  ])
  if (!room) throw fail(404, 'Chat not found')
  return room
}

export const membership = async (roomId, userId) => {
  const [[m]] = await pool.query('SELECT * FROM chat_members WHERE room_id = ? AND user_id = ? LIMIT 1', [
    roomId,
    userId,
  ])
  return m ?? null
}

export const memberIds = async (roomId) => {
  const [rows] = await pool.query('SELECT user_id FROM chat_members WHERE room_id = ?', [roomId])
  return rows.map((r) => r.user_id)
}

/** The room, and this person's membership (they must be in it). */
const roomForMember = async (actor, roomId) => {
  assertStaff(actor)
  const room = await getRoom(roomId)
  const me = await membership(room.id, actor.id)
  if (!me)
    throw fail(
      room.type === 'public' ? 403 : 404,
      room.type === 'public' ? 'Join this group to see its messages' : 'Chat not found'
    )
  return { room, me }
}

const groupAdmin = async (actor, roomId) => {
  const { room, me } = await roomForMember(actor, roomId)
  if (!isGroup(room)) throw fail(400, 'This is a 1-to-1 chat')
  if (me.role !== 'admin') throw fail(403, 'Only group admins can do this')
  return { room, me }
}

/** Active team members among these ids. */
const staffIds = async (ids) => {
  const list = [
    ...new Set(
      []
        .concat(ids ?? [])
        .map(Number)
        .filter((x) => Number.isInteger(x) && x > 0)
    ),
  ]
  if (!list.length) return []
  const [rows] = await pool.query(`SELECT u.id FROM users u WHERE u.id IN (?) AND ${STAFF_SQL}`, [
    list,
    ...STAFF_ROLES,
  ])
  return rows.map((r) => r.id)
}

const usersById = async (ids) => {
  const list = [...new Set(ids.filter(Boolean))]
  if (!list.length) return new Map()
  const [rows] = await pool.query('SELECT id, name, role, avatar FROM users WHERE id IN (?)', [list])
  return new Map(rows.map((u) => [u.id, u]))
}

// ── Formatting ────────────────────────────────────────────────────────────
const fileUrlFor = async (m, download = false) => {
  if (!m.file_key || m.deleted_at || !isConfigured()) return null
  try {
    return await presignPrivateGet({
      key: m.file_key,
      expiresIn: 3600,
      mimeType: m.file_mime || undefined,
      ...(download && { downloadName: m.file_name || 'file' }),
    })
  } catch {
    return null
  }
}

export const formatMessage = async (m, users) => {
  const u = m.user_id ? users?.get(m.user_id) : null
  const deleted = Boolean(m.deleted_at)
  return {
    id: Number(m.id),
    room_id: m.room_id,
    kind: m.kind,
    body: deleted ? null : m.body,
    user: u
      ? { id: u.id, name: u.name, avatar: u.avatar ?? null }
      : m.user_id
        ? { id: m.user_id, name: 'Former member', avatar: null }
        : null,
    file:
      !deleted && m.file_key
        ? { name: m.file_name, mime: m.file_mime, size: m.file_size, url: await fileUrlFor(m) }
        : null,
    created_at: m.created_at,
    edited_at: m.edited_at,
    deleted,
  }
}

const formatMessages = async (rows) => {
  const users = await usersById(rows.map((r) => r.user_id))
  return Promise.all(rows.map((r) => formatMessage(r, users)))
}

/** A short line for the chat list and phone notifications. */
const preview = (m) => {
  if (!m) return null
  if (m.deleted_at) return 'Message deleted'
  if (m.kind === 'image') return `📷 ${m.body?.trim() || 'Photo'}`
  if (m.kind === 'file') return `📎 ${m.body?.trim() || m.file_name || 'File'}`
  return (m.body ?? '').replace(/\s+/g, ' ').slice(0, 140)
}

// ── People ────────────────────────────────────────────────────────────────
/** Everyone on the team (to start a chat or add to a group). */
export const listPeople = async (actor, q = {}) => {
  assertStaff(actor)
  const search = String(q.search ?? '').trim()
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.role, u.avatar FROM users u
     WHERE ${STAFF_SQL} ${search ? 'AND (u.name LIKE ? OR u.email LIKE ?)' : ''}
     ORDER BY u.name LIMIT 500`,
    [...STAFF_ROLES, ...(search ? [`%${search}%`, `%${search}%`] : [])]
  )
  return rows
}

// ── Chat list ─────────────────────────────────────────────────────────────
const roomViews = async (actor, rows) => {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const [last] = await pool.query(
    `SELECT m.* FROM chat_messages m
     JOIN (SELECT room_id, MAX(id) AS id FROM chat_messages WHERE room_id IN (?) GROUP BY room_id) t ON t.id = m.id`,
    [ids]
  )
  const lastBy = new Map(last.map((m) => [m.room_id, m]))
  // 1-to-1 chats: the other person
  const directIds = rows.filter((r) => r.type === 'direct').map((r) => r.id)
  const otherBy = new Map()
  if (directIds.length) {
    const [others] = await pool.query(
      `SELECT c.room_id, u.id, u.name, u.role, u.avatar, u.is_active FROM chat_members c JOIN users u ON u.id = c.user_id
       WHERE c.room_id IN (?) AND c.user_id <> ?`,
      [directIds, actor.id]
    )
    others.forEach((o) =>
      otherBy.set(o.room_id, {
        id: o.id,
        name: o.name,
        role: o.role,
        avatar: o.avatar,
        active: Boolean(o.is_active),
      })
    )
  }
  const senders = await usersById(last.map((m) => m.user_id))
  return rows.map((r) => {
    const m = lastBy.get(r.id)
    const other = otherBy.get(r.id) ?? null
    return {
      id: r.id,
      type: r.type,
      name: r.type === 'direct' ? (other?.name ?? 'Former member') : r.name,
      description: r.description,
      other_user: other,
      my_role: r.my_role,
      muted: Boolean(r.muted),
      unread: Number(r.unread ?? 0),
      member_count: Number(r.member_count ?? 0),
      last_read_id: Number(r.last_read_id ?? 0),
      last_message: m
        ? {
            id: Number(m.id),
            text: preview(m),
            kind: m.kind,
            user_id: m.user_id,
            user_name: senders.get(m.user_id)?.name ?? null,
            created_at: m.created_at,
          }
        : null,
      last_message_at: r.last_message_at ?? r.created_at,
      created_at: r.created_at,
    }
  })
}

const MY_ROOMS_SQL = `
  SELECT r.*, m.role AS my_role, m.last_read_id, m.muted,
    (SELECT COUNT(*) FROM chat_messages x WHERE x.room_id = r.id AND x.id > m.last_read_id
       AND x.deleted_at IS NULL AND x.kind <> 'system' AND x.user_id <> m.user_id) AS unread,
    (SELECT COUNT(*) FROM chat_members c WHERE c.room_id = r.id) AS member_count
  FROM chat_members m JOIN chat_rooms r ON r.id = m.room_id
  WHERE m.user_id = ? AND r.archived_at IS NULL`

/** My chats, newest activity first, with unread counts. */
export const listRooms = async (actor) => {
  assertStaff(actor)
  const [rows] = await pool.query(
    `${MY_ROOMS_SQL} ORDER BY COALESCE(r.last_message_at, r.created_at) DESC, r.id DESC`,
    [actor.id]
  )
  return roomViews(actor, rows)
}

const roomViewFor = async (actor, roomId) => {
  const [rows] = await pool.query(`${MY_ROOMS_SQL} AND r.id = ?`, [actor.id, roomId])
  return (await roomViews(actor, rows))[0] ?? null
}

/** Total unread messages (for the menu badge). */
export const unreadTotal = async (actor) => {
  assertStaff(actor)
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS n FROM chat_members m
     JOIN chat_rooms r ON r.id = m.room_id AND r.archived_at IS NULL
     JOIN chat_messages x ON x.room_id = m.room_id AND x.id > m.last_read_id
       AND x.deleted_at IS NULL AND x.kind <> 'system' AND x.user_id <> m.user_id
     WHERE m.user_id = ? AND m.muted = 0`,
    [actor.id]
  )
  return { unread: Number(row?.n ?? 0) }
}

/** Groups I can join (public ones I'm not in). Super Admins / Admins also see private groups' names. */
export const discoverRooms = async (actor) => {
  assertStaff(actor)
  const types = isAdmin(actor) ? ['public', 'private'] : ['public']
  const [rows] = await pool.query(
    `SELECT r.id, r.type, r.name, r.description, r.last_message_at, r.created_at,
       (SELECT COUNT(*) FROM chat_members c WHERE c.room_id = r.id) AS member_count
     FROM chat_rooms r
     WHERE r.type IN (?) AND r.archived_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM chat_members c WHERE c.room_id = r.id AND c.user_id = ?)
     ORDER BY r.name`,
    [types, actor.id]
  )
  return rows.map((r) => ({ ...r, member_count: Number(r.member_count), can_join: r.type === 'public' }))
}

// ── Room details ──────────────────────────────────────────────────────────
const membersOf = async (roomId) => {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.role AS user_role, u.avatar, u.is_active, c.role, c.joined_at
     FROM chat_members c JOIN users u ON u.id = c.user_id WHERE c.room_id = ?
     ORDER BY c.role = 'admin' DESC, u.name`,
    [roomId]
  )
  return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }))
}

export const getRoomDetail = async (actor, roomId) => {
  assertStaff(actor)
  const room = await getRoom(roomId)
  const me = await membership(room.id, actor.id)
  // Public groups can be looked at before joining; private ones only by members (and Admins: names, members)
  if (!me && room.type === 'direct') throw fail(404, 'Chat not found')
  if (!me && room.type === 'private' && !isAdmin(actor)) throw fail(404, 'Chat not found')
  const view = me
    ? await roomViewFor(actor, room.id)
    : { id: room.id, type: room.type, name: room.name, description: room.description }
  return {
    ...view,
    is_member: Boolean(me),
    can_join: !me && room.type === 'public',
    members: await membersOf(room.id),
  }
}

// ── System lines ("Asha created the group") ───────────────────────────────
const systemLine = async (room, text) => {
  const [r] = await pool.query(
    "INSERT INTO chat_messages (room_id, user_id, kind, body) VALUES (?, NULL, 'system', ?)",
    [room.id, text]
  )
  await pool.query('UPDATE chat_rooms SET last_message_at = UTC_TIMESTAMP() WHERE id = ?', [room.id])
  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [r.insertId])
  const msg = await formatMessage(row, new Map())
  emitToUsers(await memberIds(room.id), 'chat:message', msg)
  return msg
}

/** Tell these people their chat list changed (a chat was added or updated). */
const announceRoom = async (roomId, userIds) => {
  emitToUsers(userIds, 'chat:room', { room_id: roomId })
}

// ── Groups ────────────────────────────────────────────────────────────────
export const createGroup = async (actor, body) => {
  assertStaff(actor)
  const type = body.type === 'private' ? 'private' : 'public'
  const name = String(body.name ?? '')
    .trim()
    .slice(0, 80)
  if (!name) throw fail(422, 'Give the group a name')
  const description =
    String(body.description ?? '')
      .trim()
      .slice(0, 300) || null
  const others = (await staffIds(body.member_ids)).filter((id) => id !== actor.id)

  const [r] = await pool.query(
    'INSERT INTO chat_rooms (type, name, description, created_by, last_message_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())',
    [type, name, description, actor.id]
  )
  const roomId = r.insertId
  const values = [[roomId, actor.id, 'admin'], ...others.map((id) => [roomId, id, 'member'])]
  await pool.query('INSERT INTO chat_members (room_id, user_id, role) VALUES ?', [values])
  const room = await getRoom(roomId)
  await systemLine(room, `${actor.name} created the group`)
  await announceRoom(roomId, [actor.id, ...others])
  return getRoomDetail(actor, roomId)
}

export const updateGroup = async (actor, roomId, body) => {
  const { room } = await groupAdmin(actor, roomId)
  const sets = []
  const values = []
  const changes = []
  if (body.name !== undefined) {
    const name = String(body.name).trim().slice(0, 80)
    if (!name) throw fail(422, 'Give the group a name')
    if (name !== room.name) {
      sets.push('name = ?')
      values.push(name)
      changes.push(`renamed the group to “${name}”`)
    }
  }
  if (body.description !== undefined) {
    sets.push('description = ?')
    values.push(
      String(body.description ?? '')
        .trim()
        .slice(0, 300) || null
    )
  }
  if (body.type && ['public', 'private'].includes(body.type) && body.type !== room.type) {
    sets.push('type = ?')
    values.push(body.type)
    changes.push(
      body.type === 'public' ? 'made the group public (anyone can join)' : 'made the group private'
    )
  }
  if (sets.length)
    await pool.query(`UPDATE chat_rooms SET ${sets.join(', ')} WHERE id = ?`, [...values, room.id])
  for (const c of changes) await systemLine(room, `${actor.name} ${c}`)
  await announceRoom(room.id, await memberIds(room.id))
  return getRoomDetail(actor, room.id)
}

export const joinGroup = async (actor, roomId) => {
  assertStaff(actor)
  const room = await getRoom(roomId)
  if (room.type !== 'public') throw fail(403, 'This group is private. Ask a group admin to add you.')
  if (await membership(room.id, actor.id)) return getRoomDetail(actor, room.id)
  await pool.query("INSERT IGNORE INTO chat_members (room_id, user_id, role) VALUES (?, ?, 'member')", [
    room.id,
    actor.id,
  ])
  await systemLine(room, `${actor.name} joined`)
  await announceRoom(room.id, await memberIds(room.id))
  return getRoomDetail(actor, room.id)
}

/** After someone leaves or is removed: keep at least one admin; close an empty group. */
const keepAnAdmin = async (room) => {
  const [rows] = await pool.query(
    'SELECT user_id, role FROM chat_members WHERE room_id = ? ORDER BY joined_at, user_id',
    [room.id]
  )
  if (!rows.length) {
    await pool.query('UPDATE chat_rooms SET archived_at = UTC_TIMESTAMP() WHERE id = ?', [room.id])
    return
  }
  if (!rows.some((r) => r.role === 'admin')) {
    await pool.query("UPDATE chat_members SET role = 'admin' WHERE room_id = ? AND user_id = ?", [
      room.id,
      rows[0].user_id,
    ])
  }
}

export const leaveGroup = async (actor, roomId) => {
  const { room } = await roomForMember(actor, roomId)
  if (!isGroup(room)) throw fail(400, "You can't leave a 1-to-1 chat")
  await pool.query('DELETE FROM chat_members WHERE room_id = ? AND user_id = ?', [room.id, actor.id])
  await keepAnAdmin(room)
  emitToUsers([actor.id], 'chat:room_removed', { room_id: room.id })
  const left = await memberIds(room.id)
  if (left.length) {
    await systemLine(room, `${actor.name} left`)
    await announceRoom(room.id, left)
  }
  return { left: true }
}

export const addMembers = async (actor, roomId, body) => {
  const { room, me } = await roomForMember(actor, roomId)
  if (!isGroup(room)) throw fail(400, 'This is a 1-to-1 chat')
  // Private groups: only group admins add people. Public: any member may.
  if (room.type === 'private' && me.role !== 'admin')
    throw fail(403, 'Only group admins can add people to a private group')
  const current = new Set(await memberIds(room.id))
  const add = (await staffIds(body.user_ids)).filter((id) => !current.has(id))
  if (!add.length) return getRoomDetail(actor, room.id)
  await pool.query('INSERT IGNORE INTO chat_members (room_id, user_id, role) VALUES ?', [
    add.map((id) => [room.id, id, 'member']),
  ])
  const users = await usersById(add)
  const names = add.map((id) => users.get(id)?.name).filter(Boolean)
  await systemLine(room, `${actor.name} added ${names.join(', ')}`)
  await announceRoom(room.id, await memberIds(room.id))
  return getRoomDetail(actor, room.id)
}

export const removeMember = async (actor, roomId, userId) => {
  const { room } = await groupAdmin(actor, roomId)
  if (Number(userId) === actor.id) throw fail(400, 'Use “Leave group” to leave')
  const target = await membership(room.id, userId)
  if (!target) throw fail(404, 'Not in this group')
  await pool.query('DELETE FROM chat_members WHERE room_id = ? AND user_id = ?', [room.id, userId])
  await keepAnAdmin(room)
  const users = await usersById([Number(userId)])
  await systemLine(room, `${actor.name} removed ${users.get(Number(userId))?.name ?? 'a member'}`)
  emitToUsers([Number(userId)], 'chat:room_removed', { room_id: room.id })
  await announceRoom(room.id, await memberIds(room.id))
  return getRoomDetail(actor, room.id)
}

export const setMemberRole = async (actor, roomId, userId, role) => {
  const { room } = await groupAdmin(actor, roomId)
  if (!['admin', 'member'].includes(role)) throw fail(422, 'Role must be admin or member')
  const target = await membership(room.id, userId)
  if (!target) throw fail(404, 'Not in this group')
  if (target.role === role) return getRoomDetail(actor, room.id)
  if (role === 'member') {
    const [[{ n }]] = await pool.query(
      "SELECT COUNT(*) AS n FROM chat_members WHERE room_id = ? AND role = 'admin'",
      [room.id]
    )
    if (Number(n) <= 1) throw fail(400, 'A group needs at least one admin')
  }
  await pool.query('UPDATE chat_members SET role = ? WHERE room_id = ? AND user_id = ?', [
    role,
    room.id,
    userId,
  ])
  const users = await usersById([Number(userId)])
  const name = users.get(Number(userId))?.name ?? 'A member'
  await systemLine(
    room,
    role === 'admin' ? `${actor.name} made ${name} a group admin` : `${name} is no longer a group admin`
  )
  await announceRoom(room.id, await memberIds(room.id))
  return getRoomDetail(actor, room.id)
}

export const setMuted = async (actor, roomId, muted) => {
  const { room } = await roomForMember(actor, roomId)
  await pool.query('UPDATE chat_members SET muted = ? WHERE room_id = ? AND user_id = ?', [
    muted ? 1 : 0,
    room.id,
    actor.id,
  ])
  emitToUsers([actor.id], 'chat:room', { room_id: room.id })
  return { muted: Boolean(muted) }
}

// ── 1-to-1 ────────────────────────────────────────────────────────────────
export const openDirect = async (actor, body) => {
  assertStaff(actor)
  const otherId = Number(body.user_id)
  if (otherId === actor.id) throw fail(400, "You can't start a chat with yourself")
  const [ok] = await staffIds([otherId])
  if (!ok) throw fail(404, 'That person is not on the team')
  const key = [actor.id, otherId].sort((a, b) => a - b).join(':')
  await pool.query("INSERT IGNORE INTO chat_rooms (type, direct_key, created_by) VALUES ('direct', ?, ?)", [
    key,
    actor.id,
  ])
  const [[room]] = await pool.query('SELECT * FROM chat_rooms WHERE direct_key = ? LIMIT 1', [key])
  if (room.archived_at) await pool.query('UPDATE chat_rooms SET archived_at = NULL WHERE id = ?', [room.id])
  await pool.query(
    "INSERT IGNORE INTO chat_members (room_id, user_id, role) VALUES (?, ?, 'member'), (?, ?, 'member')",
    [room.id, actor.id, room.id, otherId]
  )
  return getRoomDetail(actor, room.id)
}

// ── Messages ──────────────────────────────────────────────────────────────
export const listMessages = async (actor, roomId, q = {}) => {
  const { room } = await roomForMember(actor, roomId)
  const limit = Math.min(Math.max(Number(q.limit) || PAGE, 1), 100)
  const before = Number(q.before) > 0 ? Number(q.before) : null
  const after = Number(q.after) > 0 ? Number(q.after) : null
  let rows
  if (after) {
    ;[rows] = await pool.query(
      'SELECT * FROM chat_messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
      [room.id, after, limit]
    )
  } else {
    ;[rows] = await pool.query(
      `SELECT * FROM chat_messages WHERE room_id = ? ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
      before ? [room.id, before, limit] : [room.id, limit]
    )
    rows.reverse()
  }
  return { items: await formatMessages(rows), has_more: !after && rows.length === limit }
}

/** A signed upload link for a file to send in this chat. */
export const startAttachment = async (actor, roomId, body) => {
  const { room } = await roomForMember(actor, roomId)
  if (!isConfigured()) throw fail(503, 'File storage (S3) is not set up on the server')
  const mime = String(body.mime ?? '').toLowerCase()
  const ext = FILE_TYPES[mime]
  if (!ext)
    throw fail(
      400,
      'This kind of file can’t be sent. Send a photo, PDF, Word, Excel, PowerPoint, CSV, text or ZIP file.'
    )
  if (Number(body.size) > MAX_FILE) throw fail(400, 'Files can be up to 25 MB')
  const name = String(body.file_name ?? 'file')
  const base = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name
  const clean = slugify(base, { lower: true, strict: true }).slice(0, 60) || 'file'
  const now = new Date()
  const key = `chat/r${room.id}/u${actor.id}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}-${clean}.${ext}`
  const { signedUrl, headers } = await presignPrivatePut({ key, mimeType: mime })
  return { key, upload_url: signedUrl, headers }
}

const notifyMembers = async (room, sender, msg, rowText) => {
  try {
    const [rows] = await pool.query(
      'SELECT user_id FROM chat_members WHERE room_id = ? AND user_id <> ? AND muted = 0',
      [room.id, sender.id]
    )
    if (!rows.length) return
    const text = rowText || 'New message'
    const group = isGroup(room)
    await sendPush(
      rows.map((r) => r.user_id),
      {
        type: 'chat',
        title: group ? room.name : sender.name,
        body: group ? `${sender.name}: ${text}` : text,
        link: `/chat/${room.id}`,
        data: { room_id: room.id, message_id: msg.id },
      }
    )
  } catch (err) {
    console.error('Chat push failed:', err.message)
  }
}

export const sendMessage = async (actor, roomId, body) => {
  const { room } = await roomForMember(actor, roomId)
  const text = String(body.body ?? '')
    .trim()
    .slice(0, 4000)
  const a = body.attachment
  let file = null
  if (a?.key) {
    // Only a file this person uploaded for this chat
    if (!String(a.key).startsWith(`chat/r${room.id}/u${actor.id}/`) || String(a.key).includes('..'))
      throw fail(400, 'That file does not belong to this chat')
    const mime = String(a.mime ?? '').toLowerCase()
    if (!FILE_TYPES[mime]) throw fail(400, 'This kind of file can’t be sent')
    const size = isConfigured() ? await objectSize(a.key) : null
    if (isConfigured() && !size) throw fail(409, 'The file has not finished uploading')
    if (size && size > MAX_FILE) throw fail(400, 'Files can be up to 25 MB')
    file = {
      key: a.key,
      name: String(a.name ?? 'file').slice(0, 255),
      mime,
      size: size ?? Number(a.size ?? 0),
    }
  }
  if (!text && !file) throw fail(422, 'Write a message')
  const kind = file ? (file.mime.startsWith('image/') ? 'image' : 'file') : 'text'

  const [r] = await pool.query(
    'INSERT INTO chat_messages (room_id, user_id, kind, body, file_key, file_name, file_mime, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      room.id,
      actor.id,
      kind,
      text || null,
      file?.key ?? null,
      file?.name ?? null,
      file?.mime ?? null,
      file?.size ?? null,
    ]
  )
  await pool.query('UPDATE chat_rooms SET last_message_at = UTC_TIMESTAMP() WHERE id = ?', [room.id])
  await pool.query(
    'UPDATE chat_members SET last_read_id = GREATEST(last_read_id, ?) WHERE room_id = ? AND user_id = ?',
    [r.insertId, room.id, actor.id]
  )

  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [r.insertId])
  const msg = await formatMessage(row, new Map([[actor.id, actor]]))
  const out = { ...msg, client_id: body.client_id ?? null }
  emitToUsers(await memberIds(room.id), 'chat:message', out)
  notifyMembers(room, actor, msg, preview(row)) // in the background
  return out
}

const ownMessage = async (actor, messageId) => {
  assertStaff(actor)
  const [[m]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [messageId])
  if (!m || m.deleted_at) throw fail(404, 'Message not found')
  const me = await membership(m.room_id, actor.id)
  if (!me) throw fail(404, 'Message not found')
  return { m, me }
}

export const editMessage = async (actor, messageId, body) => {
  const { m } = await ownMessage(actor, messageId)
  if (m.user_id !== actor.id) throw fail(403, 'You can only edit your own messages')
  if (m.kind === 'system') throw fail(400, "This message can't be edited")
  const text = String(body.body ?? '')
    .trim()
    .slice(0, 4000)
  if (!text && !m.file_key) throw fail(422, 'Write a message')
  await pool.query('UPDATE chat_messages SET body = ?, edited_at = UTC_TIMESTAMP() WHERE id = ?', [
    text || null,
    m.id,
  ])
  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [m.id])
  const msg = await formatMessage(row, new Map([[actor.id, actor]]))
  emitToUsers(await memberIds(m.room_id), 'chat:message_updated', msg)
  return msg
}

export const deleteMessage = async (actor, messageId) => {
  const { m, me } = await ownMessage(actor, messageId)
  const [[room]] = await pool.query('SELECT * FROM chat_rooms WHERE id = ?', [m.room_id])
  const mayDelete = m.user_id === actor.id || (isGroup(room) && me.role === 'admin')
  if (!mayDelete || m.kind === 'system') throw fail(403, 'You can only delete your own messages')
  await pool.query('UPDATE chat_messages SET deleted_at = UTC_TIMESTAMP(), body = NULL WHERE id = ?', [m.id])
  if (m.file_key && isConfigured()) deletePrivateFile(m.file_key).catch(() => {})
  const [[row]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [m.id])
  const users = await usersById([m.user_id])
  const msg = await formatMessage(row, users)
  emitToUsers(await memberIds(m.room_id), 'chat:message_updated', msg)
  return msg
}

export const markRead = async (actor, roomId, body) => {
  const { room } = await roomForMember(actor, roomId)
  const [[{ maxId }]] = await pool.query(
    'SELECT COALESCE(MAX(id), 0) AS maxId FROM chat_messages WHERE room_id = ?',
    [room.id]
  )
  const upTo = Math.min(Number(body.message_id) || Number(maxId), Number(maxId))
  await pool.query(
    'UPDATE chat_members SET last_read_id = GREATEST(last_read_id, ?) WHERE room_id = ? AND user_id = ?',
    [upTo, room.id, actor.id]
  )
  emitToUsers([actor.id], 'chat:read', { room_id: room.id, last_read_id: upTo })
  return { room_id: room.id, last_read_id: upTo }
}

/** A fresh signed link for a file (images expire after an hour; downloads on demand). */
export const fileLink = async (actor, messageId, download) => {
  const { m } = await ownMessage(actor, messageId)
  if (!m.file_key) throw fail(404, 'No file on this message')
  const url = await fileUrlFor(m, download)
  if (!url) throw fail(503, 'File storage is not available')
  return { url }
}
