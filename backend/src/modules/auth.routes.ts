import { Router } from 'express'
import { z } from 'zod'
import { env } from '../lib/env.js'
import { ApiError, handler, ok } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { rateLimit } from '../lib/rateLimit.js'
import {
  attemptLogin, authenticate, hashPasswordAsync, optionalSession, passwordMatchesAsync, requireSession, sessionCookie, signToken,
  tokenPayload,
} from '../platform/auth.js'
import { writeAudit } from '../platform/audit.js'
import { passwordProblem } from '../platform/password.js'
import { loginGrants, loginPageAccess } from '../platform/pages.js'
import type { Scope } from '../platform/rbac/matrix.js'

/**
 * AUTH (§9)
 *   POST /api/auth/login   { email, password } → { user, role, employee }
 *   POST /api/auth/logout  204 (ends this device's session only)
 *   GET  /api/auth/me      current session (401 when signed out)
 *   GET  /api/auth/session current session or null (always 200 — the app's boot check)
 *   POST /api/auth/change-password  { current_password, new_password }
 *
 * The response shape is exactly what src/platform/auth/AuthContext.tsx
 * already consumes, so switching VITE_MOCK_MODE off changes nothing in React.
 */
export const authRouter = Router()

const loginSchema = z.object({
  email: z.string().trim().min(1).email('Enter a valid email address.'),
  password: z.string().min(1, 'Enter your password.'),
})

async function sessionPayload(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { role: { include: { permissions: { include: { permission: true } } } }, employee: true, accessTemplate: true },
  })
  const { hidden, extra } = loginPageAccess({
    roleCode: user.role.code, roleHidden: user.role.hiddenPages, template: user.accessTemplate,
    userHidden: user.hiddenPages, userExtra: user.extraPages,
  })
  return {
    user: { id: user.id, email: user.email },
    // An Admin-issued password: the client must route to /set-password.
    must_change_password: user.mustChangePassword,
    role: { id: user.role.id, code: user.role.code, name: user.role.name },
    // The live grants, so the client's menus follow Settings → Roles and
    // this login's page access (platform/pages.ts).
    grants: loginGrants(user.role.code, user.role.permissions
      .filter((rp) => !rp.permission.deletedAt)
      .map((rp) => ({ permission: rp.permission.code, scope: rp.scope as Scope })), hidden, extra),
    hidden_pages: hidden,
    extra_pages: extra,
    employee: user.employee
      ? {
          id: user.employee.id,
          full_name: user.employee.fullName,
          department_id: user.employee.departmentId,
          designation_id: user.employee.designationId,
          photo_url: user.employee.photoUrl,
          employee_code: user.employee.employeeCode,
          // An owner's staff record: in Messages, never in attendance/leave/payroll.
          exclude_from_hr: user.employee.excludeFromHr,
        }
      : null,
  }
}

authRouter.post('/login', handler(async (req, res) => {
  // Throttle by IP: credential stuffing should not get unlimited attempts.
  if (!rateLimit(`login:${req.ip}`, 20, 60_000)) throw ApiError.tooMany()

  const parsed = loginSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    throw ApiError.badRequest('Email and password are required.', parsed.error.flatten().fieldErrors)
  }
  const attempt = await attemptLogin(parsed.data.email, parsed.data.password)
  if (!attempt.ok) {
    // One message for every failure mode — no account enumeration. A locked
    // account (or a locked unknown email — same schedule) only says when to
    // try again, never whether the password was right.
    await writeAudit({
      actorUserId: null,
      action: attempt.lockedForMs > 0 ? 'auth.login_locked' : 'auth.login_failed',
      entityType: 'User',
      entityId: parsed.data.email.toLowerCase(),
      req,
    })
    if (attempt.lockedForMs > 0) {
      const minutes = Math.max(1, Math.ceil(attempt.lockedForMs / 60_000))
      throw new ApiError(429, 'rate_limited', `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`)
    }
    throw new ApiError(401, 'invalid_credentials', 'Invalid email or password.')
  }
  const user = attempt.user

  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } })
  const [name, value, options] = sessionCookie(signToken(user.id, user.sessionVersion))
  res.cookie(name, value, options)
  // Every sign-in is recorded, the Super Admin's included; who may READ
  // those rows is decided in the audit-log reader.
  await writeAudit({
    actorUserId: user.id, action: 'auth.login', entityType: 'User', entityId: user.id, req,
  })
  ok(res, await sessionPayload(user.id))
}))

authRouter.post('/logout', authenticate, handler(async (req, res) => {
  const session = requireSession(req)
  // This browser must stop receiving the signed-out user's notifications.
  const pushEndpoint = typeof req.body?.push_endpoint === 'string' ? req.body.push_endpoint : null
  if (pushEndpoint) {
    await prisma.pushSubscription.deleteMany({ where: { endpoint: pushEndpoint, userId: session.userId } })
  }
  // End this login server-side, not just in this browser: a copied cookie or
  // JWT stops working the moment the user signs out. Only this device's
  // session ends — an idle phone or forgotten tab timing out must not sign
  // the user out of the PC they are working on.
  const payload = tokenPayload(req)
  if (payload && typeof payload.sid === 'string') {
    const expiresAt = new Date((typeof payload.exp === 'number' ? payload.exp : Date.now() / 1000 + env.sessionTtlSeconds) * 1000)
    await prisma.revokedSession.upsert({
      where: { sid: payload.sid }, create: { sid: payload.sid, userId: session.userId, expiresAt }, update: {},
    })
    await prisma.revokedSession.deleteMany({ where: { expiresAt: { lt: new Date() } } })
  } else {
    // A token from before per-device sessions: the old way, every device.
    await prisma.user.update({ where: { id: session.userId }, data: { sessionVersion: { increment: 1 } } })
  }
  res.clearCookie(env.cookieName, { path: '/' })
  await writeAudit({
    actorUserId: session.userId, action: 'auth.logout', entityType: 'User', entityId: session.userId, req,
  })
  res.status(204).end()
}))

// The app's boot check. A signed-out visitor is the normal case on the sign-in
// page, so it is a 200 with null rather than a 401 the browser logs as an error.
authRouter.get('/session', handler(async (req, res) => {
  const session = await optionalSession(req)
  ok(res, session ? await sessionPayload(session.userId) : null)
}))

authRouter.get('/me', authenticate, handler(async (req, res) => {
  ok(res, await sessionPayload(requireSession(req).userId))
}))

const changeSchema = z.object({
  current_password: z.string().min(1, 'Enter your current password.'),
  new_password: z.string().min(1, 'Enter a new password.'),
})

// POST /api/auth/change-password — every user, including the forced first change.
authRouter.post('/change-password', authenticate, handler(async (req, res) => {
  const session = requireSession(req)
  if (!rateLimit(`pwchange:${session.userId}`, 10, 60_000)) throw ApiError.tooMany()
  const parsed = changeSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    throw ApiError.badRequest('Enter your current and new password.', parsed.error.flatten().fieldErrors)
  }
  const { current_password: current, new_password: next } = parsed.data
  const user = await prisma.user.findUniqueOrThrow({ where: { id: session.userId } })
  if (!(await passwordMatchesAsync(user.passwordHash, current))) {
    const m = 'Your current password is incorrect.'
    throw ApiError.badRequest(m, { current_password: [m] })
  }
  const problem = passwordProblem(next)
  if (problem) throw ApiError.badRequest(problem, { new_password: [problem] })
  if (next === current) {
    const m = 'Choose a password different from your current one.'
    throw ApiError.badRequest(m, { new_password: [m] })
  }

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash: await hashPasswordAsync(next), mustChangePassword: false,
      sessionVersion: { increment: 1 }, updatedBy: user.id,
    },
  })
  // This browser stays signed in; every other session ends with the old version.
  const [name, value, options] = sessionCookie(signToken(updated.id, updated.sessionVersion))
  res.cookie(name, value, options)
  await writeAudit({
    actorUserId: user.id, action: 'auth.password_changed', entityType: 'User', entityId: user.id, req,
  })
  ok(res, await sessionPayload(user.id))
}))
