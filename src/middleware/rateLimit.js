// src/middleware/rateLimit.js

import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import env from '../config/env.js'
import tokenUtil from '../utils/token.js'

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.isProd ? 5 : 500,
  message: { success: false, message: 'Too many login attempts. Try after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
})

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.isProd ? 10 : 500,
  message: { success: false, message: 'Too many registrations from this IP.' },
  standardHeaders: true,
  legacyHeaders: false,
})

/** The signed-in user's id from a valid access token (cookie or Bearer), else null. */
const signedInUserId = (req) => {
  const header = req.headers?.authorization
  const token = req.cookies?.accessToken || (header?.startsWith('Bearer ') ? header.slice(7) : null)
  if (!token) return null
  try {
    return tokenUtil.verifyAccessToken(token)?.id ?? null
  } catch {
    return null
  }
}

// General API limit. Signed-in people are counted one by one (a whole office
// shares one IP address, and Team Chat is busy); visitors are counted per IP.
const API_PER_USER = 600
const API_PER_IP = 300
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  keyGenerator: (req) => {
    const id = signedInUserId(req)
    return id ? `u:${id}` : `ip:${ipKeyGenerator(req.ip ?? '')}`
  },
  max: (req) => (signedInUserId(req) ? API_PER_USER : API_PER_IP),
  message: { success: false, message: 'Too many requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
})

// Forgot-password emails: a few per hour per IP (stops inbox flooding)
const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.isProd ? 5 : 500,
  message: { success: false, message: 'Too many reset requests. Try again in an hour.' },
  standardHeaders: true,
  legacyHeaders: false,
})

// Course-page enquiry forms: enough for a real person (and a shared office IP), not for a bot
const enquiryLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.isProd ? 12 : 500,
  message: { success: false, message: 'Too many requests. Please try again later or contact us by email.' },
  standardHeaders: true,
  legacyHeaders: false,
})

// Guest checkout: starting / finishing payments without a login
const guestCheckoutLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: env.isProd ? 30 : 500,
  message: { success: false, message: 'Too many checkout attempts. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
})

export { loginLimiter, registerLimiter, apiLimiter, passwordResetLimiter, enquiryLimiter, guestCheckoutLimiter }
