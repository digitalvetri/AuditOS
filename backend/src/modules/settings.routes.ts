import { Router } from 'express'
import { z } from 'zod'
import { ApiError, handler, ok } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { addDays } from '../lib/dates.js'
import { can, requireSession, type Session } from '../platform/auth.js'
import { canEditRole } from '../platform/roleRank.js'
import { writeAudit } from '../platform/audit.js'
import type { PermissionCode, Scope } from '../platform/rbac/matrix.js'
import { MODULES, moduleCodes, scopeFor, VISIBLE_ROLE_CODES, type ModuleCode } from '../platform/rbac/modules.js'
import { cleanRoleHiddenPages, pageModule, ROLE_SWITCHABLE_PAGE_KEYS } from '../platform/pages.js'
import { ASSIGNABLE_TEMPLATE_ROLES, templateToApi } from '../platform/accessTemplates.js'
import {
  departmentToApi, designationToApi, expenseCategoryToApi, holidayToApi,
  leaveTypeToApi, permissionToApi, roleToApi, statutoryRateToApi,
  workLocationToApi, workScheduleToApi,
} from '../api/serialize.js'

/**
 * SETTINGS (§8.11). Part 1 owns every configuration table.
 *
 * Reads that other modules depend on (work schedules, departments,
 * designations, leave types, expense categories) are open to any signed-in
 * caller — the Leave form and the Employees filter need them. Every WRITE,
 * and the statutory-rate and role reads, require `settings.manage` at
 * organisation scope.
 *
 * Statutory rates are append-only with effective dating: posting a new row
 * caps the previous one at the day before it starts, so history stays intact
 * and a processed payroll run's snapshot still resolves.
 */
export const settingsRouter = Router()

function requireManage(session: Session) {
  if (!can(session, 'settings.manage', 'organisation')) throw ApiError.forbidden()
}

/**
 * No one hands out access they do not hold themselves: a Senior Associate
 * holds Settings (through HRMS) but not Partner sign-off, so they must not be
 * able to give it to the Associate role. Checked before any write.
 */
function requireHolds(session: Session, grants: { code: string; scope: Scope }[]) {
  const missing = grants.filter((g) => !can(session, g.code as PermissionCode, g.scope))
  if (missing.length) {
    throw ApiError.forbidden('You can only give a role access that your own role holds.')
  }
}

/**
 * The Super Admin role is invisible to everyone but a Super Admin: not
 * listed, and a 404 as a target, so an Admin can never edit its access.
 */
const SUPER_ADMIN_ROLE = 'md'
const seesRole = (session: Session, code: string) => code !== SUPER_ADMIN_ROLE || session.roleCode === SUPER_ADMIN_ROLE

async function orgId(): Promise<string> {
  const org = await prisma.organisation.findFirstOrThrow({ where: { deletedAt: null } })
  return org.id
}

// ── Work schedules ────────────────────────────────────────────────────────
settingsRouter.get('/work-schedules/mine', handler(async (req, res) => {
  const session = requireSession(req)
  if (!session.employeeId) throw ApiError.unprocessable('no_employee', 'No employee record for this account.')
  const employee = await prisma.employee.findUniqueOrThrow({
    where: { id: session.employeeId }, include: { workSchedule: true },
  })
  ok(res, { schedule: workScheduleToApi(employee.workSchedule) })
}))

settingsRouter.get('/work-schedules', handler(async (_req, res) => {
  const rows = await prisma.workSchedule.findMany({ where: { deletedAt: null } })
  ok(res, { items: rows.map(workScheduleToApi) })
}))

/**
 * Office hours (Settings → Office hours). Check-in after start + grace is
 * Late; check-out before end is Left early. Applies to check-ins and
 * corrections from now on — past days keep the status they were given.
 */
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24-hour).')
settingsRouter.patch('/work-schedules/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({
    standard_start: HHMM.optional(),
    standard_end: HHMM.optional(),
    late_grace_minutes: z.number().int().min(0).max(240).optional(),
    half_day_hours: z.number().min(1).max(12).optional(),
    break_minutes: z.number().int().min(0).max(240).optional(),
  }).safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest(b.error.issues[0]?.message ?? 'Invalid office hours.')

  const before = await prisma.workSchedule.findFirst({ where: { id: req.params.id, deletedAt: null } })
  if (!before) throw ApiError.notFound('Work schedule not found.')
  const start = b.data.standard_start ?? before.standardStart
  const end = b.data.standard_end ?? before.standardEnd
  if (end <= start) throw ApiError.badRequest('Check-out time must be after check-in time.')

  const after = await prisma.workSchedule.update({
    where: { id: before.id },
    data: {
      standardStart: start,
      standardEnd: end,
      ...(b.data.late_grace_minutes !== undefined ? { lateGraceMinutes: b.data.late_grace_minutes } : {}),
      ...(b.data.half_day_hours !== undefined ? { halfDayHours: b.data.half_day_hours } : {}),
      ...(b.data.break_minutes !== undefined ? { breakMinutes: b.data.break_minutes } : {}),
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'settings.work_schedule.update',
    entityType: 'WorkSchedule', entityId: after.id,
    before: workScheduleToApi(before), after: workScheduleToApi(after), req,
  })
  ok(res, { schedule: workScheduleToApi(after) })
}))

// ── Departments ───────────────────────────────────────────────────────────
settingsRouter.get('/departments', handler(async (_req, res) => {
  const rows = await prisma.department.findMany({ where: { deletedAt: null }, orderBy: { name: 'asc' } })
  ok(res, { items: rows.map(departmentToApi) })
}))

settingsRouter.post('/departments', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({ name: z.string().trim().min(1), code: z.string().trim().min(1) })
    .safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest('name and code are required.')
  const existing = await prisma.department.findFirst({
    where: { code: b.data.code.toUpperCase(), deletedAt: null },
  })
  if (existing) throw ApiError.conflict('duplicate', 'A department with this code already exists.')

  const row = await prisma.department.create({
    data: {
      organisationId: await orgId(),
      name: b.data.name.trim(),
      code: b.data.code.trim().toUpperCase(),
      createdBy: session.userId,
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'department.created',
    entityType: 'Department', entityId: row.id, after: departmentToApi(row), req,
  })
  ok(res, { department: departmentToApi(row) })
}))

settingsRouter.patch('/departments/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const before = await prisma.department.findUnique({ where: { id: req.params.id } })
  if (!before || before.deletedAt) throw ApiError.notFound('Department not found.')
  const b = z.object({ name: z.string().trim().optional(), code: z.string().trim().optional() })
    .parse(req.body ?? {})

  const row = await prisma.department.update({
    where: { id: before.id },
    data: {
      ...(b.name ? { name: b.name } : {}),
      ...(b.code ? { code: b.code.toUpperCase() } : {}),
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'department.updated', entityType: 'Department', entityId: row.id,
    before: departmentToApi(before), after: departmentToApi(row), req,
  })
  ok(res, { department: departmentToApi(row) })
}))

settingsRouter.delete('/departments/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const target = await prisma.department.findUnique({ where: { id: req.params.id } })
  if (!target || target.deletedAt) throw ApiError.notFound('Department not found.')
  const inUse = await prisma.employee.count({ where: { departmentId: target.id, deletedAt: null } })
  if (inUse > 0) throw ApiError.conflict('in_use', 'Department has employees; reassign first.')

  // `code` is unique, so a tombstoned row would hold its code forever and the
  // same code could never be created again. Release it on delete; the audit
  // entry keeps the original value.
  await prisma.department.update({
    where: { id: target.id },
    data: {
      deletedAt: new Date(),
      code: `${target.code}-deleted-${Date.now().toString(36)}`,
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'department.deleted',
    entityType: 'Department', entityId: target.id, before: departmentToApi(target), req,
  })
  ok(res, { ok: true })
}))

// ── Designations ──────────────────────────────────────────────────────────
settingsRouter.get('/designations', handler(async (_req, res) => {
  const rows = await prisma.designation.findMany({ where: { deletedAt: null }, orderBy: { name: 'asc' } })
  ok(res, { items: rows.map(designationToApi) })
}))

settingsRouter.post('/designations', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({ name: z.string().trim().min(1) }).safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest('name is required.')
  const row = await prisma.designation.create({
    data: {
      organisationId: await orgId(), name: b.data.name,
      createdBy: session.userId, updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'designation.created',
    entityType: 'Designation', entityId: row.id, after: designationToApi(row), req,
  })
  ok(res, { designation: designationToApi(row) })
}))

settingsRouter.patch('/designations/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const before = await prisma.designation.findUnique({ where: { id: req.params.id } })
  if (!before || before.deletedAt) throw ApiError.notFound('Designation not found.')
  const b = z.object({ name: z.string().trim().optional() }).parse(req.body ?? {})
  const row = await prisma.designation.update({
    where: { id: before.id },
    data: { ...(b.name ? { name: b.name } : {}), updatedBy: session.userId },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'designation.updated', entityType: 'Designation', entityId: row.id,
    before: designationToApi(before), after: designationToApi(row), req,
  })
  ok(res, { designation: designationToApi(row) })
}))

settingsRouter.delete('/designations/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const target = await prisma.designation.findUnique({ where: { id: req.params.id } })
  if (!target || target.deletedAt) throw ApiError.notFound('Designation not found.')
  const inUse = await prisma.employee.count({ where: { designationId: target.id, deletedAt: null } })
  if (inUse > 0) throw ApiError.conflict('in_use', 'Designation is in use.')
  await prisma.designation.update({
    where: { id: target.id }, data: { deletedAt: new Date(), updatedBy: session.userId },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'designation.deleted',
    entityType: 'Designation', entityId: target.id, before: designationToApi(target), req,
  })
  ok(res, { ok: true })
}))

// ── Work locations ────────────────────────────────────────────────────────
settingsRouter.get('/work-locations', handler(async (_req, res) => {
  const rows = await prisma.workLocation.findMany({ where: { deletedAt: null }, orderBy: { name: 'asc' } })
  ok(res, { items: rows.map(workLocationToApi) })
}))

settingsRouter.post('/work-locations', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({
    name: z.string().trim().min(1),
    address: z.string().optional(),
    latitude: z.number(),
    longitude: z.number(),
    radius_m: z.number().int().positive().optional(),
    is_active: z.boolean().optional(),
  }).safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest('name, latitude, longitude are required.')

  const row = await prisma.workLocation.create({
    data: {
      organisationId: await orgId(),
      name: b.data.name,
      address: b.data.address ?? '',
      latitude: b.data.latitude,
      longitude: b.data.longitude,
      radiusM: b.data.radius_m ?? 150,
      isActive: b.data.is_active ?? true,
      createdBy: session.userId,
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'work_location.created',
    entityType: 'WorkLocation', entityId: row.id, after: workLocationToApi(row), req,
  })
  ok(res, { workLocation: workLocationToApi(row) })
}))

settingsRouter.patch('/work-locations/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const before = await prisma.workLocation.findUnique({ where: { id: req.params.id } })
  if (!before || before.deletedAt) throw ApiError.notFound('Work location not found.')
  const b = z.object({
    name: z.string().trim().optional(),
    address: z.string().optional(),
    latitude: z.number().optional(),
    longitude: z.number().optional(),
    radius_m: z.number().int().positive().optional(),
    is_active: z.boolean().optional(),
  }).parse(req.body ?? {})

  const row = await prisma.workLocation.update({
    where: { id: before.id },
    data: {
      ...(b.name ? { name: b.name } : {}),
      ...(b.address !== undefined ? { address: b.address } : {}),
      ...(b.latitude !== undefined ? { latitude: b.latitude } : {}),
      ...(b.longitude !== undefined ? { longitude: b.longitude } : {}),
      ...(b.radius_m !== undefined ? { radiusM: b.radius_m } : {}),
      ...(b.is_active !== undefined ? { isActive: b.is_active } : {}),
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'work_location.updated', entityType: 'WorkLocation', entityId: row.id,
    before: workLocationToApi(before), after: workLocationToApi(row), req,
  })
  ok(res, { workLocation: workLocationToApi(row) })
}))

// ── Holidays ──────────────────────────────────────────────────────────────
settingsRouter.get('/holidays', handler(async (_req, res) => {
  const rows = await prisma.holiday.findMany({ where: { deletedAt: null }, orderBy: { date: 'asc' } })
  ok(res, { items: rows.map(holidayToApi) })
}))

settingsRouter.post('/holidays', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    name: z.string().trim().min(1),
    is_optional: z.boolean().optional(),
  }).safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest('date and name are required.')

  const clash = await prisma.holiday.findFirst({ where: { date: b.data.date, deletedAt: null } })
  if (clash) throw ApiError.conflict('duplicate', 'A holiday already exists on this date.')

  const row = await prisma.holiday.create({
    data: {
      organisationId: await orgId(),
      date: b.data.date,
      name: b.data.name,
      isOptional: b.data.is_optional ?? false,
      createdBy: session.userId,
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'holiday.created',
    entityType: 'Holiday', entityId: row.id, after: holidayToApi(row), req,
  })
  ok(res, { holiday: holidayToApi(row) })
}))

settingsRouter.delete('/holidays/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const target = await prisma.holiday.findUnique({ where: { id: req.params.id } })
  if (!target || target.deletedAt) throw ApiError.notFound('Holiday not found.')
  await prisma.holiday.update({
    where: { id: target.id }, data: { deletedAt: new Date(), updatedBy: session.userId },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'holiday.deleted',
    entityType: 'Holiday', entityId: target.id, before: holidayToApi(target), req,
  })
  ok(res, { ok: true })
}))

// ── Leave types (read + patch; never deleted — history references them) ──
settingsRouter.get('/leave-types', handler(async (_req, res) => {
  const rows = await prisma.leaveType.findMany({ where: { deletedAt: null }, orderBy: { code: 'asc' } })
  ok(res, { items: rows.map(leaveTypeToApi) })
}))

settingsRouter.patch('/leave-types/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const before = await prisma.leaveType.findUnique({ where: { id: req.params.id } })
  if (!before || before.deletedAt) throw ApiError.notFound('Leave type not found.')
  const b = z.object({
    name: z.string().trim().optional(),
    annual_entitlement: z.number().nullable().optional(),
    carry_forward_max: z.number().optional(),
    half_day_allowed: z.boolean().optional(),
    min_notice_days: z.number().int().min(0).optional(),
    accrue_during_probation: z.boolean().optional(),
  }).parse(req.body ?? {})

  const row = await prisma.leaveType.update({
    where: { id: before.id },
    data: {
      ...(b.name ? { name: b.name } : {}),
      ...(b.annual_entitlement !== undefined ? { annualEntitlement: b.annual_entitlement } : {}),
      ...(b.carry_forward_max !== undefined ? { carryForwardMax: b.carry_forward_max } : {}),
      ...(b.half_day_allowed !== undefined ? { halfDayAllowed: b.half_day_allowed } : {}),
      ...(b.min_notice_days !== undefined ? { minNoticeDays: b.min_notice_days } : {}),
      ...(b.accrue_during_probation !== undefined ? { accrueDuringProbation: b.accrue_during_probation } : {}),
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'leave_type.updated', entityType: 'LeaveType', entityId: row.id,
    before: leaveTypeToApi(before), after: leaveTypeToApi(row), req,
  })
  ok(res, { leaveType: leaveTypeToApi(row) })
}))

// ── Expense categories ────────────────────────────────────────────────────
settingsRouter.get('/expense-categories', handler(async (_req, res) => {
  const rows = await prisma.expenseCategory.findMany({ where: { deletedAt: null }, orderBy: { name: 'asc' } })
  ok(res, { items: rows.map(expenseCategoryToApi) })
}))

settingsRouter.post('/expense-categories', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({
    name: z.string().trim().min(1),
    code: z.string().trim().min(1),
    is_active: z.boolean().optional(),
    requires_receipt: z.boolean().optional(),
    gl_account: z.string().nullable().optional(),
  }).safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest('name and code required.')

  const clash = await prisma.expenseCategory.findFirst({
    where: { code: b.data.code.toUpperCase(), deletedAt: null },
  })
  if (clash) throw ApiError.conflict('duplicate', 'A category with this code already exists.')

  const row = await prisma.expenseCategory.create({
    data: {
      organisationId: await orgId(),
      name: b.data.name,
      code: b.data.code.toUpperCase(),
      isActive: b.data.is_active ?? true,
      requiresReceipt: b.data.requires_receipt ?? true,
      glAccount: b.data.gl_account ?? null,
      createdBy: session.userId,
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'expense_category.created',
    entityType: 'ExpenseCategory', entityId: row.id, after: expenseCategoryToApi(row), req,
  })
  ok(res, { category: expenseCategoryToApi(row) })
}))

settingsRouter.patch('/expense-categories/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const before = await prisma.expenseCategory.findUnique({ where: { id: req.params.id } })
  if (!before || before.deletedAt) throw ApiError.notFound('Category not found.')
  const b = z.object({
    name: z.string().trim().optional(),
    code: z.string().trim().optional(),
    is_active: z.boolean().optional(),
    requires_receipt: z.boolean().optional(),
    gl_account: z.string().nullable().optional(),
  }).parse(req.body ?? {})

  const row = await prisma.expenseCategory.update({
    where: { id: before.id },
    data: {
      ...(b.name ? { name: b.name } : {}),
      ...(b.code ? { code: b.code.toUpperCase() } : {}),
      ...(b.is_active !== undefined ? { isActive: b.is_active } : {}),
      ...(b.requires_receipt !== undefined ? { requiresReceipt: b.requires_receipt } : {}),
      ...(b.gl_account !== undefined ? { glAccount: b.gl_account } : {}),
      updatedBy: session.userId,
    },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'expense_category.updated',
    entityType: 'ExpenseCategory', entityId: row.id,
    before: expenseCategoryToApi(before), after: expenseCategoryToApi(row), req,
  })
  ok(res, { category: expenseCategoryToApi(row) })
}))

// ── Statutory rates (append-only, effective-dated) ───────────────────────
settingsRouter.get('/statutory-rates', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const code = typeof req.query.code === 'string' ? req.query.code : undefined
  const rows = await prisma.statutoryRate.findMany({
    where: { deletedAt: null, ...(code ? { code } : {}) },
    orderBy: [{ code: 'asc' }, { effectiveFrom: 'desc' }],
  })
  ok(res, { items: rows.map(statutoryRateToApi) })
}))

settingsRouter.post('/statutory-rates', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({
    code: z.string().trim().min(1),
    value: z.string(),
    effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    effective_to: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
  }).safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest('code, value (string), effective_from required.')
  const { code, value, effective_from } = b.data

  const row = await prisma.$transaction(async (tx) => {
    // Cap the currently-effective row at the day before the new one starts.
    const superseded = await tx.statutoryRate.findMany({
      where: { code, effectiveTo: null, deletedAt: null, effectiveFrom: { lt: effective_from } },
    })
    for (const s of superseded) {
      await tx.statutoryRate.update({
        where: { id: s.id },
        data: { effectiveTo: addDays(effective_from, -1), updatedBy: session.userId },
      })
    }
    return tx.statutoryRate.create({
      data: {
        organisationId: await orgId(),
        code,
        value,
        effectiveFrom: effective_from,
        effectiveTo: b.data.effective_to ?? null,
        notes: b.data.notes ?? null,
        createdBy: session.userId,
        updatedBy: session.userId,
      },
    })
  })

  await writeAudit({
    actorUserId: session.userId, action: 'statutory_rate.superseded',
    entityType: 'StatutoryRate', entityId: row.id, after: statutoryRateToApi(row), req,
  })
  ok(res, { rate: statutoryRateToApi(row) })
}))

/**
 * CORRECT a rate row in place.
 *
 * Superseding is still the right move when a rate genuinely CHANGES — that
 * is what keeps the history true. This is for the other case: the row was
 * typed wrong. Superseding a typo would record a rate that never applied and
 * a change that never happened, which is a worse lie than the edit.
 *
 * Two things make it safe to allow:
 *  - A processed payroll run reads `statutorySnapshotJson`, not this table,
 *    so no completed run moves underneath anyone.
 *  - The audit entry carries BEFORE and AFTER under its own action, so a
 *    correction is never mistaken for a supersession when the log is read.
 *
 * Moving `effective_from` re-caps the neighbouring rows so the chain has no
 * gap and no overlap.
 */
settingsRouter.patch('/statutory-rates/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const b = z.object({
    value: z.string().optional(),
    effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    notes: z.string().nullable().optional(),
  }).safeParse(req.body ?? {})
  if (!b.success) throw ApiError.badRequest('value, effective_from (YYYY-MM-DD) or notes expected.')
  if (b.data.value === undefined && b.data.effective_from === undefined && b.data.notes === undefined) {
    throw ApiError.badRequest('Nothing to change.')
  }

  const existing = await prisma.statutoryRate.findFirst({
    where: { id: req.params.id, deletedAt: null },
  })
  if (!existing) throw ApiError.notFound()
  const before = statutoryRateToApi(existing)

  const row = await prisma.$transaction(async (tx) => {
    const updated = await tx.statutoryRate.update({
      where: { id: existing.id },
      data: {
        ...(b.data.value !== undefined ? { value: b.data.value } : {}),
        ...(b.data.effective_from !== undefined ? { effectiveFrom: b.data.effective_from } : {}),
        ...(b.data.notes !== undefined ? { notes: b.data.notes } : {}),
        updatedBy: session.userId,
      },
    })
    if (b.data.effective_from === undefined) return updated

    // Re-cap around the moved row: the row immediately before it ends the
    // day before it starts, and this row ends the day before whatever now
    // follows it (or stays open when nothing does).
    const siblings = await tx.statutoryRate.findMany({
      where: { code: updated.code, deletedAt: null, id: { not: updated.id } },
      orderBy: { effectiveFrom: 'asc' },
    })
    const prev = [...siblings].reverse().find((s) => s.effectiveFrom < updated.effectiveFrom)
    const next = siblings.find((s) => s.effectiveFrom > updated.effectiveFrom)
    if (prev) {
      await tx.statutoryRate.update({
        where: { id: prev.id },
        data: { effectiveTo: addDays(updated.effectiveFrom, -1), updatedBy: session.userId },
      })
    }
    return tx.statutoryRate.update({
      where: { id: updated.id },
      data: { effectiveTo: next ? addDays(next.effectiveFrom, -1) : null, updatedBy: session.userId },
    })
  })

  await writeAudit({
    actorUserId: session.userId, action: 'statutory_rate.corrected',
    entityType: 'StatutoryRate', entityId: row.id,
    before, after: statutoryRateToApi(row), req,
  })
  ok(res, { rate: statutoryRateToApi(row) })
}))

// ── Roles + permission matrix ────────────────────────────────────────────
// The matrix is derived from RolePermission rows, not from the hard-coded
// MATRIX constant, so what a caller reads here is what `can()` enforces on
// the next request. MATRIX is only the seed source for these rows.

const SCOPES = ['self', 'department', 'organisation'] as const
const scopeSchema = z.enum(SCOPES)

async function loadMatrixFromDb(): Promise<Record<string, { permission: string; scope: Scope }[]>> {
  const grants = await prisma.rolePermission.findMany({
    include: { role: true, permission: true },
  })
  const matrix: Record<string, { permission: string; scope: Scope }[]> = {}
  for (const g of grants) {
    if (g.role.deletedAt || g.permission.deletedAt) continue
    const list = matrix[g.role.code] ?? []
    list.push({ permission: g.permission.code, scope: g.scope as Scope })
    matrix[g.role.code] = list
  }
  for (const code of Object.keys(matrix)) {
    matrix[code].sort((a, b) => a.permission.localeCompare(b.permission))
  }
  return matrix
}

settingsRouter.get('/roles', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const [roles, permissions, matrix] = await Promise.all([
    prisma.role.findMany({ where: { deletedAt: null }, orderBy: { code: 'asc' } }),
    prisma.permission.findMany({ where: { deletedAt: null }, orderBy: { code: 'asc' } }),
    loadMatrixFromDb(),
  ])
  const visible = roles.filter((r) => seesRole(session, r.code))
  ok(res, {
    roles: visible.map(roleToApi),
    permissions: permissions.map(permissionToApi),
    matrix: Object.fromEntries(Object.entries(matrix).filter(([code]) => seesRole(session, code))),
  })
}))

/**
 * Grant or revoke a single (role, permission) pair. A missing row means the
 * role does not hold the permission; `scope: null` in the body means "remove
 * the row." Any other body sets or upserts the scope.
 *
 * Lockout guards, both non-negotiable:
 *   - The caller cannot remove `settings.manage` from their own role — one
 *     click would strip their ability to undo the click.
 *   - The last role holding `settings.manage` cannot lose it — the firm must
 *     always have someone who can reach Settings.
 */
settingsRouter.put('/roles/:roleId/permissions/:permissionCode', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)

  const body = z.object({ scope: scopeSchema.nullable() }).safeParse(req.body ?? {})
  if (!body.success) {
    throw ApiError.badRequest('scope must be self, department, organisation, or null.')
  }
  const nextScope = body.data.scope

  const [role, permission] = await Promise.all([
    prisma.role.findUnique({ where: { id: req.params.roleId } }),
    prisma.permission.findUnique({ where: { code: req.params.permissionCode } }),
  ])
  // Only roles the caller outranks (Admin: every role but Super Admin).
  if (!role || role.deletedAt || !canEditRole(session, role.code)) throw ApiError.notFound('Role not found.')
  if (!permission || permission.deletedAt) throw ApiError.notFound('Permission not found.')

  const before = await prisma.rolePermission.findUnique({
    where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
  })

  const isRevoke = nextScope === null
  if (isRevoke && permission.code === 'settings.manage') {
    if (role.id === session.roleId) {
      throw ApiError.conflict(
        'self_lockout',
        'You cannot remove settings.manage from your own role.',
      )
    }
    const otherHolders = await prisma.rolePermission.count({
      where: {
        permissionId: permission.id,
        roleId: { not: role.id },
        role: { deletedAt: null },
      },
    })
    if (otherHolders === 0) {
      throw ApiError.conflict(
        'last_admin',
        'At least one role must keep settings.manage.',
      )
    }
  }

  if (!isRevoke) requireHolds(session, [{ code: permission.code, scope: nextScope }])

  let after: { permission: string; scope: Scope } | null
  if (isRevoke) {
    if (before) {
      await prisma.rolePermission.delete({ where: { id: before.id } })
    }
    after = null
  } else {
    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
      update: { scope: nextScope },
      create: { roleId: role.id, permissionId: permission.id, scope: nextScope },
    })
    after = { permission: permission.code, scope: nextScope }
  }

  await writeAudit({
    actorUserId: session.userId,
    action: isRevoke ? 'role_permission.revoked' : 'role_permission.granted',
    entityType: 'RolePermission',
    entityId: `${role.id}:${permission.id}`,
    before: before ? { permission: permission.code, scope: before.scope as Scope } : null,
    after,
    req,
  })

  ok(res, {
    role: roleToApi(role),
    grant: after,
  })
}))

// ── Role modules (Settings → Roles & permissions) ────────────────────────
// The screen edits access per module (HRMS / Workstation / Tools / Books /
// Integrations), not per code. "Full" = every code in the module at the
// scope `scopeFor` gives the role (organisation, except an Associate's or
// Intern's own tool documents); "none" = no code in it. A role whose rows were edited
// one by one reads back as "partial". "selected" = full, with some of the
// module's pages switched off for the role (Role.hiddenPages): only the ticked
// pages open for everyone holding it.

type ModuleAccess = 'full' | 'none' | 'partial' | 'selected'

/** The role-switchable pages of one module, in catalogue order. */
const modulePages = (module: ModuleCode) => ROLE_SWITCHABLE_PAGE_KEYS.filter((k) => pageModule(k) === module)

settingsRouter.get('/role-modules', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const roles = await prisma.role.findMany({
    where: { code: { in: VISIBLE_ROLE_CODES }, deletedAt: null },
    include: { permissions: { include: { permission: true } } },
  })
  const byCode = new Map(roles.map((r) => [r.code, r]))
  const out = VISIBLE_ROLE_CODES.flatMap((code) => {
    const r = byCode.get(code)
    if (!r || !seesRole(session, code)) return []
    const held = new Map(r.permissions.map((rp) => [rp.permission.code, rp.scope]))
    const modules = Object.fromEntries(MODULES.map((m) => {
      const codes = moduleCodes(m.code)
      const full = codes.every((c) => held.get(c) === scopeFor(code, c))
      const none = codes.every((c) => !held.has(c))
      const pagesOff = full && modulePages(m.code).some((k) => r.hiddenPages.includes(k))
      return [m.code, (pagesOff ? 'selected' : full ? 'full' : none ? 'none' : 'partial') as ModuleAccess]
    }))
    return [{ ...roleToApi(r), modules, hidden_pages: cleanRoleHiddenPages(r.hiddenPages) }]
  })
  // The pages each module's "Selected" lists.
  const pages = Object.fromEntries(MODULES.map((m) => [m.code, modulePages(m.code)]))
  ok(res, { modules: MODULES, roles: out, pages })
}))

/**
 * Give a role a module in full, or take it away. Same lockout guards as the
 * per-code route: HRMS carries `settings.manage`, so the caller cannot drop
 * HRMS from their own role, and the last role holding it keeps it.
 */
settingsRouter.put('/roles/:roleId/modules/:module', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)

  const module = MODULES.find((m) => m.code === req.params.module)?.code
  if (!module) throw ApiError.notFound('Module not found.')
  const body = z.object({ access: z.enum(['full', 'none']) }).safeParse(req.body ?? {})
  if (!body.success) throw ApiError.badRequest('access must be full or none.')

  const role = await prisma.role.findUnique({ where: { id: req.params.roleId } })
  if (!role || role.deletedAt || !canEditRole(session, role.code)) throw ApiError.notFound('Role not found.')

  const codes: string[] = moduleCodes(module)
  if (body.data.access === 'none' && codes.includes('settings.manage')) {
    if (role.id === session.roleId) {
      throw ApiError.conflict('self_lockout', 'You cannot remove HRMS from your own role — it holds Settings.')
    }
    const otherHolders = await prisma.rolePermission.count({
      where: { permission: { code: 'settings.manage' }, roleId: { not: role.id }, role: { deletedAt: null } },
    })
    if (otherHolders === 0) {
      throw ApiError.conflict('last_admin', 'At least one role must keep HRMS — it holds Settings.')
    }
  }

  const permissions = await prisma.permission.findMany({ where: { code: { in: codes }, deletedAt: null } })
  if (body.data.access === 'full') requireHolds(session, permissions.map((p) => ({ code: p.code, scope: scopeFor(role.code, p.code) })))
  const ids = permissions.map((p) => p.id)
  // Full or No access is the whole module: drop any page switched off in it.
  const inModule = new Set(modulePages(module))
  const hiddenPages = cleanRoleHiddenPages(role.hiddenPages).filter((k) => !inModule.has(k))
  await prisma.$transaction([
    prisma.role.update({ where: { id: role.id }, data: { hiddenPages, updatedBy: session.userId } }),
    prisma.rolePermission.deleteMany({ where: { roleId: role.id, permissionId: { in: ids } } }),
    ...(body.data.access === 'full'
      ? [prisma.rolePermission.createMany({
          data: permissions.map((p) => ({ roleId: role.id, permissionId: p.id, scope: scopeFor(role.code, p.code) })),
        })]
      : []),
  ])

  await writeAudit({
    actorUserId: session.userId,
    action: body.data.access === 'full' ? 'role_module.granted' : 'role_module.revoked',
    entityType: 'Role',
    entityId: role.id,
    after: { module, access: body.data.access },
    req,
  })
  ok(res, { role: roleToApi(role), module, access: body.data.access })
}))

/**
 * "Selected" on the Roles screen: the module's pages switched off for every
 * login with this role. The role must hold the module in full; Settings is
 * never switchable here (cleanRoleHiddenPages drops it). Only this module's
 * pages change; the role's other modules keep theirs.
 */
settingsRouter.put('/roles/:roleId/modules/:module/pages', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)

  const module = MODULES.find((m) => m.code === req.params.module)?.code
  if (!module) throw ApiError.notFound('Module not found.')
  const body = z.object({ hidden_pages: z.array(z.string()).max(200) }).safeParse(req.body ?? {})
  if (!body.success) throw ApiError.badRequest('hidden_pages must be a list of page keys.')

  const role = await prisma.role.findUnique({
    where: { id: req.params.roleId },
    include: { permissions: { include: { permission: true } } },
  })
  if (!role || role.deletedAt || !canEditRole(session, role.code)) throw ApiError.notFound('Role not found.')

  const inModule = modulePages(module)
  const unknown = body.data.hidden_pages.filter((k) => !inModule.includes(k))
  if (unknown.length) throw ApiError.badRequest(`Not a page of this module: ${unknown.join(', ')}.`)
  if (inModule.length && body.data.hidden_pages.length >= inModule.length) {
    throw ApiError.badRequest('Leave at least one page ticked, or choose No access.')
  }
  const held = new Map(role.permissions.map((rp) => [rp.permission.code, rp.scope]))
  if (!moduleCodes(module).every((c) => held.get(c) === scopeFor(role.code, c))) {
    throw ApiError.conflict('module_not_full', 'Give the role this module (Full access) before choosing its pages.')
  }

  const before = cleanRoleHiddenPages(role.hiddenPages)
  const hiddenPages = cleanRoleHiddenPages([...before.filter((k) => !inModule.includes(k)), ...body.data.hidden_pages])
  await prisma.role.update({ where: { id: role.id }, data: { hiddenPages, updatedBy: session.userId } })
  await writeAudit({
    actorUserId: session.userId,
    action: 'role_pages.changed',
    entityType: 'Role',
    entityId: role.id,
    before: { module, hidden_pages: before.filter((k) => inModule.includes(k)) },
    after: { module, hidden_pages: hiddenPages.filter((k) => inModule.includes(k)) },
    req,
  })
  ok(res, { role: roleToApi(role), module, hidden_pages: hiddenPages })
}))

// ── Access templates (Settings → Access templates) ───────────────────────
// Named page sets for a role (Intern): "GST intern", "Audit intern". A login
// on a template opens the template's pages instead of the role's; editing a
// template changes every login on it; deleting one returns them to the role.

const templateBody = z.object({
  name: z.string().trim().min(1, 'Give the template a name.').max(60),
  pages: z.array(z.string()).max(200),
})

async function roleForTemplates(roleCode: string) {
  if (!ASSIGNABLE_TEMPLATE_ROLES.includes(roleCode)) throw ApiError.badRequest('Templates are for Intern logins.')
  const role = await prisma.role.findUnique({
    where: { code: roleCode },
    include: { permissions: { include: { permission: true } } },
  })
  if (!role || role.deletedAt) throw ApiError.notFound('Role not found.')
  return role
}

function cleanTemplatePages(pages: string[]) {
  const unknown = pages.filter((k) => !ROLE_SWITCHABLE_PAGE_KEYS.includes(k))
  if (unknown.length) throw ApiError.badRequest(`Not a page a template can hold: ${unknown.join(', ')}.`, { pages: ['Unknown page.'] })
  const clean = cleanRoleHiddenPages(pages)
  if (!clean.length) throw ApiError.badRequest('Tick at least one page.', { pages: ['Tick at least one page.'] })
  return clean
}

settingsRouter.get('/access-templates', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const roleCode = typeof req.query.role === 'string' ? req.query.role : 'intern'
  const role = await roleForTemplates(roleCode)
  const templates = await prisma.accessTemplate.findMany({
    where: { roleCode },
    orderBy: { name: 'asc' },
    include: { _count: { select: { users: { where: { deletedAt: null, roleId: role.id } } } } },
  })
  ok(res, {
    role: { id: role.id, code: role.code, name: role.name },
    // The role's own pages, so a new template can start from them.
    role_grants: role.permissions.filter((rp) => !rp.permission.deletedAt)
      .map((rp) => ({ permission: rp.permission.code, scope: rp.scope })),
    role_hidden_pages: cleanRoleHiddenPages(role.hiddenPages),
    switchable_pages: ROLE_SWITCHABLE_PAGE_KEYS,
    templates: templates.map((t) => ({ ...templateToApi(t), login_count: t._count.users })),
  })
}))

settingsRouter.post('/access-templates', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const body = templateBody.extend({ role_code: z.string().default('intern') }).safeParse(req.body ?? {})
  if (!body.success) throw ApiError.badRequest(body.error.issues[0]?.message ?? 'name and pages are required.', body.error.flatten().fieldErrors)
  await roleForTemplates(body.data.role_code)
  const pages = cleanTemplatePages(body.data.pages)
  const org = await prisma.organisation.findFirstOrThrow({ where: { deletedAt: null } })
  const clash = await prisma.accessTemplate.findFirst({
    where: { organisationId: org.id, roleCode: body.data.role_code, name: { equals: body.data.name, mode: 'insensitive' } },
  })
  if (clash) throw ApiError.conflict('name_taken', 'A template with this name already exists.')
  const t = await prisma.accessTemplate.create({
    data: { organisationId: org.id, roleCode: body.data.role_code, name: body.data.name, pages, createdBy: session.userId, updatedBy: session.userId },
  })
  await writeAudit({ actorUserId: session.userId, action: 'access_template.created', entityType: 'AccessTemplate', entityId: t.id, after: { name: t.name, pages }, req })
  ok(res, templateToApi(t))
}))

settingsRouter.put('/access-templates/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const body = templateBody.safeParse(req.body ?? {})
  if (!body.success) throw ApiError.badRequest(body.error.issues[0]?.message ?? 'name and pages are required.', body.error.flatten().fieldErrors)
  const before = await prisma.accessTemplate.findUnique({ where: { id: req.params.id } })
  if (!before) throw ApiError.notFound('Template not found.')
  const pages = cleanTemplatePages(body.data.pages)
  const clash = await prisma.accessTemplate.findFirst({
    where: { organisationId: before.organisationId, roleCode: before.roleCode, id: { not: before.id }, name: { equals: body.data.name, mode: 'insensitive' } },
  })
  if (clash) throw ApiError.conflict('name_taken', 'A template with this name already exists.')
  const t = await prisma.accessTemplate.update({
    where: { id: before.id }, data: { name: body.data.name, pages, updatedBy: session.userId },
  })
  await writeAudit({
    actorUserId: session.userId, action: 'access_template.updated', entityType: 'AccessTemplate', entityId: t.id,
    before: { name: before.name, pages: before.pages }, after: { name: t.name, pages }, req,
  })
  ok(res, templateToApi(t))
}))

/** Logins on it go back to their role's pages (the relation is SET NULL). */
settingsRouter.delete('/access-templates/:id', handler(async (req, res) => {
  const session = requireSession(req)
  requireManage(session)
  const t = await prisma.accessTemplate.findUnique({ where: { id: req.params.id } })
  if (!t) throw ApiError.notFound('Template not found.')
  await prisma.accessTemplate.delete({ where: { id: t.id } })
  await writeAudit({
    actorUserId: session.userId, action: 'access_template.deleted', entityType: 'AccessTemplate', entityId: t.id,
    before: { name: t.name, pages: t.pages }, req,
  })
  ok(res, { id: t.id })
}))
