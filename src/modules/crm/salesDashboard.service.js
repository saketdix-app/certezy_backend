// src/modules/crm/salesDashboard.service.js
// Sales dashboard (new CRM design): KPI strip, won by month, pipeline by
// stage, activity by consultant and the upcoming exam forecast.
// Admins see the whole team (or one consultant); consultants see their own.
// Money (ticket sizes and revenue) is shown to Super Admins only, as on the
// CRM dashboard.

import { pool } from '../../config/db.js'
import { isCrmManager } from '../../utils/access.js'
import { istMonthStart } from '../../utils/ist.js'
import { STAGES } from './crm.constants.js'
import { PAYMENT_ALERT_SQL, TICKET_EARNED_SQL } from './leads.service.js'

const RANGES = [3, 6, 12]
const LOGGED_TYPES = ['call', 'note', 'message', 'whatsapp', 'email']
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })
const num = (v) => Number(v ?? 0)

/** "2026-11" for the India-time month a UTC Date falls in */
const istMonthKey = (d) => {
  const ist = new Date(d.getTime() + 330 * 60e3)
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`
}

export const salesDashboard = async (actor, q = {}) => {
  if (!actor) throw fail(401, 'Sign in again')
  const manager = isCrmManager(actor)
  const months = RANGES.includes(Number(q.months)) ? Number(q.months) : 12
  const now = new Date()
  const from = istMonthStart(now, months - 1)
  const moneyVisible = actor.role === 'super_admin'

  // Whose leads: a consultant sees their own; Admins everyone or one consultant
  let ownerId = null
  if (!manager) ownerId = actor.id
  else if (q.owner_id && /^\d+$/.test(String(q.owner_id))) ownerId = Number(q.owner_id)
  const own = (alias) => (ownerId ? { sql: ` AND ${alias}.owner_id = ?`, values: [ownerId] } : { sql: '', values: [] })

  // Won: ticket sizes earned (paid or Course Done) in the range
  const ow = own('t')
  const [won] = await pool.query(
    `SELECT t.currency, t.amount, t.earned_at, l2.created_at
     FROM (${TICKET_EARNED_SQL}) t JOIN leads l2 ON l2.id = t.id
     WHERE t.earned_at >= ? AND t.earned_at < '9999-01-01'${ow.sql}`,
    [from, ...ow.values]
  )
  const monthKeys = Array.from({ length: months }, (_, i) => istMonthKey(istMonthStart(now, months - 1 - i)))
  const byMonth = Object.fromEntries(monthKeys.map((m) => [m, { month: m, deals: 0, INR: 0, USD: 0 }]))
  const wonTotals = { INR: 0, USD: 0 }
  let closeDays = 0
  for (const r of won) {
    const key = istMonthKey(new Date(r.earned_at))
    const amount = Number(r.amount ?? 0)
    if (byMonth[key]) {
      byMonth[key].deals += 1
      if (r.currency in wonTotals) byMonth[key][r.currency] += amount
    }
    if (r.currency in wonTotals) wonTotals[r.currency] += amount
    closeDays += Math.max(0, (new Date(r.earned_at) - new Date(r.created_at)) / 86400e3)
  }

  // Open pipeline and leads per stage (Backlog counted on its own)
  const ol = own('l')
  const [stageRows] = await pool.query(
    `SELECT l.stage, l.ticket_currency AS currency, COUNT(*) AS n, SUM(l.ticket_size) AS amount
     FROM leads l WHERE l.archived_at IS NULL${ol.sql}
     GROUP BY l.stage, l.ticket_currency`,
    ol.values
  )
  const byStage = STAGES.map((stage) => {
    const rows = stageRows.filter((r) => r.stage === stage)
    return {
      stage,
      count: rows.reduce((a, r) => a + num(r.n), 0),
      totals: moneyVisible
        ? rows.filter((r) => r.currency && r.amount != null).map((r) => ({ currency: r.currency, amount: Number(r.amount) }))
        : null,
    }
  })
  const OPEN = ['new', 'attempting_contact', 'in_conversation', 'prospect', 'application', 'exam_scheduled', 'no_response', 'on_hold']
  const openRows = byStage.filter((s) => OPEN.includes(s.stage))
  const openTotals = { INR: 0, USD: 0 }
  for (const s of openRows) for (const t of s.totals ?? []) if (t.currency in openTotals) openTotals[t.currency] += t.amount

  // Win rate: of the leads closed in the range, how many were won
  const [[wr]] = await pool.query(
    `SELECT SUM(l.stage = 'course_done') AS won, SUM(l.stage IN ('not_interested', 'junk')) AS lost
     FROM leads l WHERE l.archived_at IS NULL AND l.stage_changed_at >= ?
       AND l.stage IN ('course_done', 'not_interested', 'junk')${ol.sql}`,
    [from, ...ol.values]
  )
  const closed = num(wr.won) + num(wr.lost)

  // What each consultant logged in the last 30 days
  const actorSql = ownerId ? ' AND a.actor_id = ?' : ''
  const [acts] = await pool.query(
    `SELECT a.actor_id, u.name, a.type, COUNT(*) AS n
     FROM lead_activities a JOIN users u ON u.id = a.actor_id
     WHERE a.created_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY AND a.type IN (?)${actorSql}
     GROUP BY a.actor_id, u.name, a.type`,
    [LOGGED_TYPES, ...(ownerId ? [ownerId] : [])]
  )
  const reps = new Map()
  for (const r of acts) {
    const rep = reps.get(r.actor_id) ?? { id: r.actor_id, name: r.name, total: 0, ...Object.fromEntries(LOGGED_TYPES.map((t) => [t, 0])) }
    rep[r.type] = num(r.n)
    rep.total += num(r.n)
    reps.set(r.actor_id, rep)
  }

  // Forecast: Application and Exam Scheduled leads, soonest exam first
  const [forecast] = await pool.query(
    `SELECT l.id, l.name, l.stage, l.ticket_size, l.ticket_currency, l.exam_scheduled_at, l.payment_status,
            ${PAYMENT_ALERT_SQL} AS payment_alert, u.name AS owner_name, c.title AS course_title
     FROM leads l LEFT JOIN users u ON u.id = l.owner_id LEFT JOIN courses c ON c.id = l.course_id
     WHERE l.archived_at IS NULL AND l.stage IN ('application', 'exam_scheduled')${ol.sql}
     ORDER BY (l.exam_scheduled_at IS NULL), l.exam_scheduled_at ASC, l.stage_changed_at DESC
     LIMIT 15`,
    ol.values
  )

  return {
    months,
    money_visible: moneyVisible,
    owner_id: ownerId,
    kpis: {
      won_deals: won.length,
      won: moneyVisible ? wonTotals : null,
      open_leads: openRows.reduce((a, s) => a + s.count, 0),
      open_pipeline: moneyVisible ? openTotals : null,
      win_rate: closed ? Math.round((num(wr.won) / closed) * 100) : null,
      closed,
      avg_days_to_close: won.length ? Math.round(closeDays / won.length) : null,
    },
    won_by_month: monthKeys.map((m) => {
      const row = byMonth[m]
      return moneyVisible ? row : { month: m, deals: row.deals }
    }),
    by_stage: byStage,
    activity_by_rep: [...reps.values()].sort((a, b) => b.total - a.total).slice(0, 12),
    forecast: forecast.map((r) => ({
      ...r,
      ticket_size: moneyVisible && r.ticket_size != null ? Number(r.ticket_size) : null,
      payment_alert: Boolean(r.payment_alert),
    })),
  }
}
