import { Router } from 'express'
import { AUTO_SOURCE_SERVICE } from '../task/auto.js'
import { prisma, alive } from '../../lib/prisma.js'
import { ApiError, handler, ok } from '../../lib/http.js'
import { requireSession } from '../../platform/auth.js'
import { writeAudit } from '../../platform/audit.js'
import { refreshClientGst } from '../gst/filing.js'
import { notifyEmployee } from '../../platform/notify.js'
import { writeActivity } from '../../platform/workstation/activity.js'
import {
  assertCanSeeClient, clientScopeWhere, requireWorkstation,
} from '../../platform/workstation/scope.js'
import { clientServiceToApi, employeeMap, serviceToApi } from '../../api/workstation.serialize.js'
import { body, FieldErrors, SERVICE_STATUSES } from './validate.js'

/**
 * SERVICES (AUDIT_OS_WORKSTATION.md §7.4).
 *
 * `/api/services` is the cross-client work list. `/api/service-catalog` is the
 * configurable list of things the firm sells — two different nouns, kept apart
 * so nobody assigns a catalog row to an employee by accident.
 */
export const servicesRouter = Router()
export const serviceCatalogRouter = Router()

// GET /api/service-catalog
serviceCatalogRouter.get('/', handler(async (req, res) => {
  const session = requireSession(req)
  requireWorkstation(session, 'workstation.access')
  const rows = await prisma.service.findMany({ where: { ...alive, isActive: true }, orderBy: { sortOrder: 'asc' } })
  ok(res, { items: rows.map(serviceToApi), count: rows.length })
}))

// GET /api/services — every client service the caller may see
servicesRouter.get('/', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.service.read', 'workstation.service.manage')

  const status = typeof req.query.status === 'string' ? req.query.status : null
  const serviceId = typeof req.query.service_id === 'string' ? req.query.service_id : null
  const clientId = typeof req.query.client_id === 'string' ? req.query.client_id : null
  const employeeId = typeof req.query.employee_id === 'string' ? req.query.employee_id : null
  const due = typeof req.query.due === 'string' ? req.query.due : null

  const today = new Date().toISOString().slice(0, 10)
  const inSevenDays = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)

  const rows = await prisma.clientService.findMany({
    where: {
      ...alive,
      ...(await clientScopeWhere(session, scope)),
      ...(status ? { status } : {}),
      ...(serviceId ? { serviceId } : {}),
      ...(clientId ? { clientId } : {}),
      ...(employeeId ? { OR: [{ assignedEmployeeId: employeeId }, { managerId: employeeId }] } : {}),
      // "Overdue" excludes work that is already finished — a completed
      // service with a past due date is not a problem to chase.
      ...(due === 'overdue'
        ? { dueDate: { lt: today }, status: { notIn: ['completed', 'on_hold'] } }
        : {}),
      ...(due === 'soon' ? { dueDate: { gte: today, lte: inSevenDays } } : {}),
    },
    include: { service: true, client: true },
    orderBy: [{ dueDate: 'asc' }],
  })

  const m = await employeeMap(rows.flatMap((r) => [r.assignedEmployeeId, r.managerId]))
  ok(res, { items: rows.map((r) => clientServiceToApi(r, m)), count: rows.length, scope })
}))

/**
 * GET /api/services/by-employee — the Team grid.
 *
 * One row per employee with counts per status, plus an overdue tally and a
 * total. An "Unassigned" bucket is appended when the scope can see any
 * assignee-less service.
 *
 * Counting rule: a service shows up for both its assignee AND its manager.
 * That matches how `/api/services?employee_id=X` already works (OR across
 * assignee and manager) — anything else would make the grid count disagree
 * with the list the user lands on when they click the number.
 *
 * Service and due-date filters are reused from GET /api/services so the grid
 * and the list stay in step when drilled into. At `self` scope the grid is a
 * single row for the caller; otherwise it is every active employee the
 * caller may see (which, with `clients.view_all`, is the whole firm).
 */
servicesRouter.get('/by-employee', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.service.read', 'workstation.service.manage')

  const serviceId = typeof req.query.service_id === 'string' ? req.query.service_id : null
  const due = typeof req.query.due === 'string' ? req.query.due : null
  const today = new Date().toISOString().slice(0, 10)
  const inSevenDays = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)

  const where = {
    ...alive,
    ...(await clientScopeWhere(session, scope)),
    ...(serviceId ? { serviceId } : {}),
    ...(due === 'overdue'
      ? { dueDate: { lt: today }, status: { notIn: ['completed', 'on_hold'] } }
      : {}),
    ...(due === 'soon' ? { dueDate: { gte: today, lte: inSevenDays } } : {}),
  }

  // Select-only read, tallied in JS. A groupBy can't express "either assignee
  // OR manager" without double work, so this is simpler AND matches the
  // Services list's OR filter exactly (same service counted for both roles).
  const [services, visibleEmployees] = await Promise.all([
    prisma.clientService.findMany({
      where,
      select: { assignedEmployeeId: true, managerId: true, status: true, dueDate: true },
    }),
    // At self scope the grid is just the caller; at any wider scope we list
    // every active employee so an empty row shows for anyone with nothing on
    // their plate (which is often exactly who the admin is looking for).
    scope === 'self'
      ? session.employeeId
        ? prisma.employee.findMany({
            where: { id: session.employeeId, ...alive },
            select: { id: true, fullName: true, employeeCode: true, designation: { select: { name: true } } },
          })
        : Promise.resolve([])
      : prisma.employee.findMany({
          where: { ...alive, status: { not: 'inactive' } },
          select: { id: true, fullName: true, employeeCode: true, designation: { select: { name: true } } },
          orderBy: { employeeCode: 'asc' },
        }),
  ])

  type Row = { counts: Record<string, number>; total: number; overdue: number }
  const emptyCounts = (): Record<string, number> => {
    const c: Record<string, number> = {}
    for (const s of SERVICE_STATUSES) c[s] = 0
    return c
  }
  const perEmployee = new Map<string, Row>()
  const touch = (id: string): Row => {
    let row = perEmployee.get(id)
    if (!row) { row = { counts: emptyCounts(), total: 0, overdue: 0 }; perEmployee.set(id, row) }
    return row
  }
  for (const e of visibleEmployees) touch(e.id)

  for (const s of services) {
    const isOverdue = !!s.dueDate && s.dueDate < today && s.status !== 'completed' && s.status !== 'on_hold'
    // Every employee with a role on the service: a service with assignee=A
    // and manager=B counts for both A and B. De-duplicated so a service that
    // names the same person twice (assignee = manager) is only counted once.
    const keys = new Set<string>()
    if (s.assignedEmployeeId) keys.add(s.assignedEmployeeId)
    else if (!s.managerId) keys.add('__unassigned__')
    if (s.managerId) keys.add(s.managerId)

    for (const k of keys) {
      const row = touch(k)
      if (row.counts[s.status] !== undefined) row.counts[s.status]! += 1
      row.total += 1
      if (isOverdue) row.overdue += 1
    }
  }

  const rows = visibleEmployees.map((e) => {
    const r = perEmployee.get(e.id) ?? { counts: emptyCounts(), total: 0, overdue: 0 }
    return {
      employee_id: e.id,
      full_name: e.fullName,
      employee_code: e.employeeCode,
      designation: e.designation?.name ?? '',
      counts: r.counts,
      total: r.total,
      overdue: r.overdue,
    }
  })
  const unassigned = perEmployee.get('__unassigned__')
  if (unassigned && unassigned.total > 0) {
    rows.push({
      employee_id: '',
      full_name: 'Unassigned',
      employee_code: '',
      designation: '',
      counts: unassigned.counts,
      total: unassigned.total,
      overdue: unassigned.overdue,
    })
  }

  // Totals row. Summed across visible people — so if a service lists the
  // same person as both assignee and manager it is counted once, but a
  // service with assignee=A and manager=B is counted twice in the total.
  // That matches the per-row tallies above and reads as "staff-touches",
  // which is what the admin cares about on this screen.
  const totals = emptyCounts()
  let grandTotal = 0
  let grandOverdue = 0
  for (const r of rows) {
    for (const s of SERVICE_STATUSES) totals[s]! += r.counts[s] ?? 0
    grandTotal += r.total
    grandOverdue += r.overdue
  }

  ok(res, {
    statuses: [...SERVICE_STATUSES],
    rows,
    totals,
    grand_total: grandTotal,
    grand_overdue: grandOverdue,
    scope,
  })
}))

/**
 * PATCH /api/services/:id — the service lifecycle (§7.4).
 *
 * Reaching `completed` also updates the parent client's status, in the same
 * transaction, so "Client Status Updated" is a consequence of the work
 * finishing rather than a separate chore someone has to remember.
 */
servicesRouter.patch('/:id', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.service.manage')
  const b = body(req)

  const before = await prisma.clientService.findFirst({
    where: { id: req.params.id, ...alive },
    include: { service: true, client: true },
  })
  if (!before) throw ApiError.notFound('Service not found.')
  await assertCanSeeClient(session, scope, before.clientId)

  const v = new FieldErrors()
  const data: Record<string, unknown> = {}
  if ('assigned_employee_id' in b) data.assignedEmployeeId = v.str('assigned_employee_id', b.assigned_employee_id)
  if ('manager_id' in b) data.managerId = v.str('manager_id', b.manager_id, { required: false }) ?? null
  if ('due_date' in b) data.dueDate = v.date('due_date', b.due_date, false) ?? null
  if ('notes' in b) data.notes = v.str('notes', b.notes, { required: false, max: 2000 }) ?? null
  const nextStatus = 'status' in b ? v.oneOf('status', b.status, SERVICE_STATUSES) : undefined
  v.throwIfAny()

  if (nextStatus && nextStatus !== before.status) {
    data.status = nextStatus
    if (nextStatus !== 'not_started' && !before.startedAt) data.startedAt = new Date()
    data.completedAt = nextStatus === 'completed' ? new Date() : null
  }
  data.updatedBy = session.userId

  const row = await prisma.$transaction(async (tx) => {
    const updated = await tx.clientService.update({
      where: { id: before.id }, data, include: { service: true, client: true },
    })

    if (nextStatus === 'completed') {
      // Does the client still have open work? If not, they are simply Active.
      const open = await tx.clientService.count({
        where: { clientId: updated.clientId, deletedAt: null, status: { notIn: ['completed'] } },
      })
      const pendingDocs = await tx.clientDocument.count({
        where: { clientId: updated.clientId, deletedAt: null, status: { in: ['requested', 'pending'] } },
      })
      const nextClientStatus = pendingDocs > 0 ? 'pending_documents' : open > 0 ? 'active' : 'active'
      // A former client stays former: finishing leftover work is not a
      // reactivation (that would also keep a stale exit date).
      if (updated.client.status !== nextClientStatus && updated.client.status !== 'inactive') {
        await tx.client.update({ where: { id: updated.clientId }, data: { status: nextClientStatus } })
      }
    }
    return updated
  })
  if (before.service.code === 'GST_FILING') await refreshClientGst(prisma, before.clientId, session.userId)

  if (nextStatus && nextStatus !== before.status) {
    await writeActivity({
      session, subjectType: 'client', subjectId: row.clientId,
      action: `service.${nextStatus}`,
      description: `${row.service.name}: ${before.status.replace(/_/g, ' ')} → ${nextStatus.replace(/_/g, ' ')}.`,
      entityType: 'ClientService', entityId: row.id,
    })
  }
  if (data.assignedEmployeeId && data.assignedEmployeeId !== before.assignedEmployeeId) {
    await writeActivity({
      session, subjectType: 'client', subjectId: row.clientId,
      action: 'service.reassigned',
      description: `${row.service.name} reassigned.`,
      entityType: 'ClientService', entityId: row.id,
    })
    await notifyEmployee(String(data.assignedEmployeeId), {
      type: 'service.assigned', module: 'system',
      title: 'Service assigned',
      body: `${row.service.name} · ${row.client.companyName}`,
      entityType: 'ClientService', entityId: row.id,
      actionUrl: `/workstation/clients/${row.clientId}/services`,
    })
  }
  await writeAudit({
    actorUserId: session.userId, action: 'client_service.update',
    entityType: 'ClientService', entityId: row.id, before, after: row, req,
  })

  const m = await employeeMap([row.assignedEmployeeId, row.managerId])
  ok(res, clientServiceToApi(row, m))
}))

// DELETE /api/services/:id — take a service off a client (soft delete).
// Refused while work hangs off it: open tasks, a live incorporation or
// partnership case, or an invoice billed against it. Those are finished or
// cancelled first; finished work stays on record either way.
servicesRouter.delete('/:id', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.service.manage')
  const row = await prisma.clientService.findFirst({
    where: { id: req.params.id, ...alive },
    include: { service: true },
  })
  if (!row) throw ApiError.notFound('Service not found.')
  await assertCanSeeClient(session, scope, row.clientId)

  const [openTasks, incCases, pfrCases, invoices] = await Promise.all([
    // The task raised automatically when the service was added does not
    // count while nobody has started it — it is cancelled with the service.
    prisma.task.count({ where: { clientServiceId: row.id, deletedAt: null, status: { notIn: ['completed', 'cancelled', 'done'] }, OR: [{ source: null }, { source: { not: AUTO_SOURCE_SERVICE } }, { startedAt: { not: null } }] } }),
    prisma.incorporationCase.count({ where: { clientServiceId: row.id, deletedAt: null } }),
    prisma.partnershipCase.count({ where: { clientServiceId: row.id, deletedAt: null } }),
    prisma.invoice.count({ where: { clientServiceId: row.id, deletedAt: null } }),
  ])
  const blockers = [
    openTasks ? `${openTasks} open task${openTasks === 1 ? '' : 's'}` : '',
    incCases ? 'an incorporation case' : '',
    pfrCases ? 'a partnership registration case' : '',
    invoices ? `${invoices} invoice${invoices === 1 ? '' : 's'}` : '',
  ].filter(Boolean)
  if (blockers.length) {
    throw ApiError.conflict('SERVICE_IN_USE', `${row.service.name} can't be removed: it has ${blockers.join(', ')}. Finish or cancel that work first, or mark the service Completed instead.`)
  }

  await prisma.$transaction([
    prisma.clientService.update({ where: { id: row.id }, data: { deletedAt: new Date(), updatedBy: session.userId } }),
    prisma.task.updateMany({
      where: { clientServiceId: row.id, deletedAt: null, source: AUTO_SOURCE_SERVICE, startedAt: null, status: { notIn: ['completed', 'cancelled', 'done'] } },
      data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: 'Service removed from the client.', updatedBy: session.userId },
    }),
  ])
  // GST Filing removed: the client's GST profile is deactivated (past periods kept).
  if (row.service.code === 'GST_FILING') await refreshClientGst(prisma, row.clientId, session.userId)

  await writeActivity({
    session, subjectType: 'client', subjectId: row.clientId,
    action: 'service.removed',
    description: `${row.service.name} removed from the client.`,
    entityType: 'ClientService', entityId: row.id,
  })
  await writeAudit({ req, actorUserId: session.userId, action: 'client_service.removed', entityType: 'ClientService', entityId: row.id, before: { serviceCode: row.service.code, status: row.status } })
  ok(res, { id: row.id })
}))
