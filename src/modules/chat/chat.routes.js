// src/modules/chat/chat.routes.js
// Team Chat API (/api/v1/chat). Team members only; the service checks who is
// in which chat. New messages also arrive live over Socket.io (chat.socket.js).

import { Router } from 'express'
import Joi from 'joi'
import authenticate from '../../middleware/auth.js'
import { validate } from '../../middleware/validate.js'
import { success } from '../../utils/response.js'
import * as chat from './chat.service.js'

const router = Router()

const teamOnly = (req, res, next) => {
  if (chat.isStaff(req.user)) return next()
  return next(Object.assign(new Error('Team Chat is for the team only'), { statusCode: 403 }))
}
router.use(authenticate, teamOnly)

const ids = Joi.array().items(Joi.number().integer().positive()).max(500)
const schemas = {
  createGroup: Joi.object({
    type: Joi.string().valid('public', 'private').required(),
    name: Joi.string().trim().min(1).max(80).required(),
    description: Joi.string().trim().max(300).allow('', null),
    member_ids: ids.default([]),
  }),
  updateGroup: Joi.object({
    name: Joi.string().trim().min(1).max(80),
    description: Joi.string().trim().max(300).allow('', null),
    type: Joi.string().valid('public', 'private'),
  }).min(1),
  direct: Joi.object({ user_id: Joi.number().integer().positive().required() }),
  members: Joi.object({ user_ids: ids.min(1).required() }),
  memberRole: Joi.object({ role: Joi.string().valid('admin', 'member').required() }),
  mute: Joi.object({ muted: Joi.boolean().required() }),
  message: Joi.object({
    body: Joi.string().allow('', null).max(4000),
    client_id: Joi.string().max(64).allow(null),
    attachment: Joi.object({
      key: Joi.string().max(400).required(),
      name: Joi.string().max(255).required(),
      mime: Joi.string().max(100).required(),
      size: Joi.number().integer().min(0),
    }).allow(null),
  }),
  edit: Joi.object({ body: Joi.string().allow('').max(4000).required() }),
  read: Joi.object({ message_id: Joi.number().integer().min(0) }),
  attachment: Joi.object({
    file_name: Joi.string().max(255).required(),
    mime: Joi.string().max(100).required(),
    size: Joi.number().integer().min(1).max(chat.MAX_FILE).required(),
  }),
}

const id = (v) => {
  const n = Number(v)
  if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error('Not found'), { statusCode: 404 })
  return n
}
const send =
  (fn, status = 200) =>
  async (req, res, next) => {
    try {
      return success(res, { data: await fn(req), statusCode: status })
    } catch (err) {
      next(err)
    }
  }

router.get(
  '/people',
  send((req) => chat.listPeople(req.user, req.query))
)
router.get(
  '/rooms',
  send((req) => chat.listRooms(req.user))
)
router.get(
  '/rooms/discover',
  send((req) => chat.discoverRooms(req.user))
)
router.get(
  '/unread',
  send((req) => chat.unreadTotal(req.user))
)
router.post(
  '/rooms',
  validate(schemas.createGroup),
  send((req) => chat.createGroup(req.user, req.body), 201)
)
router.post(
  '/direct',
  validate(schemas.direct),
  send((req) => chat.openDirect(req.user, req.body))
)

router.get(
  '/rooms/:id',
  send((req) => chat.getRoomDetail(req.user, id(req.params.id)))
)
router.patch(
  '/rooms/:id',
  validate(schemas.updateGroup),
  send((req) => chat.updateGroup(req.user, id(req.params.id), req.body))
)
router.post(
  '/rooms/:id/join',
  send((req) => chat.joinGroup(req.user, id(req.params.id)))
)
router.post(
  '/rooms/:id/leave',
  send((req) => chat.leaveGroup(req.user, id(req.params.id)))
)
router.post(
  '/rooms/:id/members',
  validate(schemas.members),
  send((req) => chat.addMembers(req.user, id(req.params.id), req.body))
)
router.delete(
  '/rooms/:id/members/:userId',
  send((req) => chat.removeMember(req.user, id(req.params.id), id(req.params.userId)))
)
router.patch(
  '/rooms/:id/members/:userId',
  validate(schemas.memberRole),
  send((req) => chat.setMemberRole(req.user, id(req.params.id), id(req.params.userId), req.body.role))
)
router.put(
  '/rooms/:id/mute',
  validate(schemas.mute),
  send((req) => chat.setMuted(req.user, id(req.params.id), req.body.muted))
)
router.post(
  '/rooms/:id/read',
  validate(schemas.read),
  send((req) => chat.markRead(req.user, id(req.params.id), req.body))
)

router.get(
  '/rooms/:id/messages',
  send((req) => chat.listMessages(req.user, id(req.params.id), req.query))
)
router.post(
  '/rooms/:id/messages',
  validate(schemas.message),
  send((req) => chat.sendMessage(req.user, id(req.params.id), req.body), 201)
)
router.post(
  '/rooms/:id/attachments',
  validate(schemas.attachment),
  send((req) => chat.startAttachment(req.user, id(req.params.id), req.body))
)
router.patch(
  '/messages/:id',
  validate(schemas.edit),
  send((req) => chat.editMessage(req.user, id(req.params.id), req.body))
)
router.delete(
  '/messages/:id',
  send((req) => chat.deleteMessage(req.user, id(req.params.id)))
)
router.get(
  '/messages/:id/file',
  send((req) => chat.fileLink(req.user, id(req.params.id), req.query.download === '1'))
)

export default router
