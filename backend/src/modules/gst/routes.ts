/**
 * GST COMPLIANCE SERVICE — Workstation → Services → Registration → GST.
 *
 * IT FILES NOTHING. Audit OS has no GSTN connectivity (§31): an employee
 * files on the government portal in another tab and records the outcome
 * here, so every filed row carries `filed_manually: true` and the screens
 * say "Filed — manually recorded".
 *
 * Permissions are the EXISTING workstation.gst.read / .manage pair — this
 * module adds no permission code. Client scoping goes through the GST
 * profile, so an employee only ever sees periods for clients assigned to
 * them (§38) — enforced in the query, never as a post-fetch filter.
 */
import { branchLabel, gstClientName } from './branch.js'
import { Router } from 'express'
import { Prisma } from '@prisma/client'
import { prisma, alive } from '../../lib/prisma.js'
import { ApiError, handler, ok } from '../../lib/http.js'
import { requireSession, type Session } from '../../platform/auth.js'
import { notifyEmployees } from '../../platform/notify.js'
import { requireWorkstation, assignedClientIds, assertCanSeeClient, seesAllClients } from '../../platform/workstation/scope.js'
import { writeAudit } from '../../platform/audit.js'
import { addDays, istDateOf } from '../../lib/dates.js'
import { employeeMap } from '../../api/workstation.serialize.js'
import { onGstRegistrationGranted } from '../compliance/clockEvents.js'
import { periodDueFor, periodToApi, profileToApi, stagesOf, type PeriodRow } from './serialize.js'
import {
  backfillPeriods, daysRemaining, deriveOverall, financialYearOf,
  nextDueOf, today, writeGstAudit,
} from './service.js'
import { env } from '../../lib/env.js'
import { setDataStatus, dataReminderBody, previousPeriod, realignOpenJobs, GST_FILING_SERVICE_CODE } from './filing.js'
import { openCase } from '../partnership/service.js'
import { TaskService } from '../task/service.js'
import {
  createRuleResolver, dueForProfile, isComposition, kindsOwed, stateGroupOf, type FilingFrequency, type ReturnKind,
} from './dueDate.js'
import {
  clientAddresses, computeUpcoming, sendClientReminder, defaultReminderSubject, defaultReminderBody, DUE_SOON_DAYS,
} from './reminders.js'
import {
  assertDate, assertFilingRecord, assertGstin, assertPastDate, optionalText, assertGstinMatchesPan, assertGstr1Transition,
  assertGstr2bTransition, assertGstr3bTransition, assertOneOf, assertPan,
  normaliseFilingStatus, toPaise,
  FILING_FREQUENCIES, PAYMENT_STATUSES, REGISTRATION_STATUSES, REGISTRATION_TYPES,
} from './validate.js'

export const gstRouter = Router()

const READ = ['workstation.gst.read', 'workstation.gst.manage'] as const
const periodInclude = Prisma.validator<Prisma.GstCompliancePeriodInclude>()({
  gstProfile: { include: { client: { select: { id: true, companyName: true } } } },
  filings: { where: alive },
  r2b: true,
  reconciliation: true,
  _count: { select: { exceptions: { where: { status: { not: 'resolved' } } } } },
})

/** Scope as a GstCompliancePeriod `where` — the client lives two hops away. */
export async function periodScopeWhere(session: ReturnType<typeof requireSession>, scope: 'self' | 'department' | 'organisation') {
  const ids = await assignedClientIds(session, scope)
  return ids === 'ALL' ? {} : { gstProfile: { clientId: { in: ids } } }
}

const str = (q: unknown) => (typeof q === 'string' && q ? q : null)

// GST-CLIENT-DASHBOARD-TASKS §5: statutory calendar moved to
// `GstDueDateRule` + `GstDueDateOverride`. `createRuleResolver(prisma)`
// preloads the rule set once per request; QRMP quarterly filers now get
// the right day (13/22, not 11/20).

// ── Dashboard ──────────────────────────────────────────────────────────────

/** GET /api/gst/filing-board?period=YYYY-MM — Services → GST Filing. */
gstRouter.get('/filing-board', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const t = today()
  const q = typeof req.query.period === 'string' ? req.query.period : ''
  const period = /^\d{4}-(0[1-9]|1[0-2])$/.test(q) ? q : previousPeriod(t)
  const ids = await assignedClientIds(session, scope)
  const clientWhere = ids === 'ALL' ? {} : { clientId: { in: ids } }

  const periods = await prisma.gstCompliancePeriod.findMany({
    where: { ...alive, period, gstProfile: { ...clientWhere, deletedAt: null, active: true } },
    include: { gstProfile: { include: { client: { select: { id: true, companyName: true } } } }, filings: { where: alive } },
    orderBy: [{ gstProfile: { client: { companyName: 'asc' } } }, { gstProfile: { isMain: 'desc' } }, { gstProfile: { createdAt: 'asc' } }],
  })
  const emp = await employeeMap(periods.flatMap((p) => [p.assignedEmployeeId, p.gstProfile.assignedEmployeeId]))
  const DONE = ['filed', 'payment_pending', 'completed']
  const cell = (f: (typeof periods)[number]['filings'][number] | undefined) => {
    if (!f) return null
    const status = normaliseFilingStatus(f.status, f.returnType)
    const days = daysRemaining(f.dueDate, t)
    return {
      status, due_date: f.dueDate, days_left: days, overdue: !DONE.includes(status) && days !== null && days < 0,
      arn: f.arn, filed_at: f.filedAt ? istDateOf(f.filedAt) : null,
      net_payable_paise: f.netPayable === null ? null : Number(f.netPayable),
      challan_ref: f.challanRef, payment_status: f.paymentStatus,
      has_ack: !!f.ackDocumentId,
    }
  }
  const rows = periods.map((p) => {
    const a = p.assignedEmployeeId ? emp.get(p.assignedEmployeeId) : null
    const pa = p.gstProfile.assignedEmployeeId ? emp.get(p.gstProfile.assignedEmployeeId) : null
    return {
      period_id: p.id, client_id: p.gstProfile.client.id, client_name: p.gstProfile.client.companyName,
      // The client's GST assignee (the Assign select); `assigned` is this period's preparer.
      gst_profile_id: p.gstProfile.id,
      // Set on a client's other GST registrations (branches); null on the main one.
      branch_name: p.gstProfile.isMain ? null : (p.gstProfile.branchName ?? p.gstProfile.state ?? 'Branch'),
      profile_assigned: pa ? { id: pa.id, name: pa.full_name } : null,
      gstin: p.gstProfile.gstin, frequency: p.periodType === 'quarterly' ? 'quarterly' as const : 'monthly' as const,
      assigned: a ? { id: a.id, name: a.full_name } : null,
      data_status: p.dataStatus === 'received' ? 'received' as const : 'pending' as const,
      data_received_at: p.dataReceivedAt?.toISOString() ?? null, data_received_by: p.dataReceivedBy,
      gstr1: cell(p.filings.find((f) => f.returnType === 'GSTR-1')),
      gstr3b: cell(p.filings.find((f) => f.returnType === 'GSTR-3B')),
    }
  })
  const isFiled = (c: ReturnType<typeof cell>) => !!c && DONE.includes(c.status)
  // Every GSTR-1 / GSTR-3B owed this period — the sidebar's "X of Y filed".
  const cells = rows.flatMap((r) => [r.gstr1, r.gstr3b]).filter((c) => c !== null)

  // Needs setup: live GST Filing service, no GSTIN (null or blank) on the client.
  const svc = await prisma.service.findFirst({ where: { code: GST_FILING_SERVICE_CODE, deletedAt: null } })
  const bare = svc ? await prisma.clientService.findMany({
    where: {
      serviceId: svc.id, deletedAt: null, status: { notIn: ['on_hold', 'completed', 'failed'] },
      client: {
        deletedAt: null, status: { not: 'inactive' }, OR: [{ gstin: null }, { gstin: '' }],
        ...(ids === 'ALL' ? {} : { id: { in: ids } }),
      },
    },
    select: { client: { select: { id: true, companyName: true } } }, distinct: ['clientId'],
  }) : []

  ok(res, {
    period,
    tiles: {
      clients: rows.length,
      data_pending: rows.filter((r) => r.data_status === 'pending').length,
      gstr1_filed: rows.filter((r) => isFiled(r.gstr1)).length,
      gstr3b_filed: rows.filter((r) => isFiled(r.gstr3b)).length,
      overdue: rows.filter((r) => r.gstr1?.overdue || r.gstr3b?.overdue).length,
      returns: {
        total: cells.length,
        filed: cells.filter(isFiled).length,
        overdue: cells.filter((c) => c.overdue).length,
      },
    },
    rows,
    needs_setup: bare
      .map((b) => ({ client_id: b.client.id, client_name: b.client.companyName }))
      .sort((x, y) => x.client_name.localeCompare(y.client_name)),
  })
}))

/**
 * GET /api/gst/overview — the §8 summary cards.
 *
 * Counted in the DATABASE, not by loading rows (§37). Stage counts are
 * groupBy aggregates; the derived ones (overdue / due soon / completed)
 * need the stage combination, so they come from one lean projection rather
 * than the full include.
 */
gstRouter.get('/overview', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const where = { ...alive, ...(await periodScopeWhere(session, scope)) }
  const fy = str(req.query.fy)
  const period = str(req.query.period)
  const scoped = { ...where, ...(fy ? { financialYear: fy } : {}), ...(period ? { period } : {}) }

  const [totalClients, totalPeriods, rows, exceptionsOpen] = await Promise.all([
    prisma.gstProfile.count({ where: { ...alive, active: true } }),
    prisma.gstCompliancePeriod.count({ where: scoped }),
    prisma.gstCompliancePeriod.findMany({
      where: scoped,
      select: {
        period: true, periodType: true,
        gstProfile: { select: { gstin: true, state: true, registrationType: true } },
        filings: { where: alive, select: { returnType: true, status: true, paymentStatus: true } },
        r2b: { select: { status: true } },
        reconciliation: { select: { status: true } },
        _count: { select: { exceptions: { where: { status: { not: 'resolved' } } } } },
      },
    }),
    prisma.gstException.count({ where: { ...alive, status: { not: 'resolved' } } }),
  ])

  const t = today()
  const resolver = await createRuleResolver(prisma)
  const tally = {
    gstr1: { filed: 0, pending: 0, overdue: 0 },
    gstr2b: { available: 0, pending: 0, reconciliation_pending: 0, reconciled: 0 },
    gstr3b: { filed: 0, pending: 0, payment_pending: 0, overdue: 0 },
    due_today: 0, due_soon: 0, overdue: 0, completed: 0, in_progress: 0,
    not_started: 0, exceptions: exceptionsOpen,
  }

  for (const r of rows) {
    const stages = stagesOf(r as unknown as PeriodRow)
    const g1 = stages.gstr1, g3 = stages.gstr3b, r2b = stages.gstr2b
    const dueFor = periodDueFor(resolver, r)
    const due1 = nextDueOf({ ...stages, gstr3b: 'filed' }, dueFor)
    const due3 = nextDueOf({ ...stages, gstr1: 'filed' }, dueFor)

    if (g1 === 'filed' || g1 === 'completed') tally.gstr1.filed++
    else { tally.gstr1.pending++; if (due1 && due1 < t) tally.gstr1.overdue++ }

    if (r2b === 'reconciliation_completed') tally.gstr2b.reconciled++
    else if (r2b === 'available' || r2b === 'downloaded') tally.gstr2b.available++
    else if (r2b === 'reconciliation_pending' || r2b === 'reconciliation_in_progress') tally.gstr2b.reconciliation_pending++
    else tally.gstr2b.pending++

    const pay = r.filings.find((f) => f.returnType === 'GSTR-3B')?.paymentStatus
    if (g3 === 'filed' || g3 === 'completed') {
      tally.gstr3b.filed++
      if (pay === 'pending') tally.gstr3b.payment_pending++
    } else { tally.gstr3b.pending++; if (due3 && due3 < t) tally.gstr3b.overdue++ }

    const nextDue = nextDueOf(stages, dueFor)
    const overall = deriveOverall(stages, nextDue, r._count.exceptions)
    if (overall === 'completed') tally.completed++
    else if (overall === 'overdue') tally.overdue++
    else if (overall === 'in_progress') tally.in_progress++
    else if (overall === 'not_started') tally.not_started++

    const d = daysRemaining(nextDue, t)
    if (d !== null && overall !== 'completed') {
      if (d === 0) tally.due_today++
      else if (d > 0 && d <= 7) tally.due_soon++
    }
  }

  ok(res, { total_clients: totalClients, total_periods: totalPeriods, ...tally, scope })
}))

// ── The §9 central table ───────────────────────────────────────────────────

/**
 * GET /api/gst/client-view/:clientId?period=YYYY-MM — GST-CLIENT-DASHBOARD-TASKS §2.
 *
 * Single-client landing after a row click on the dashboard. Returns the
 * client's identity, GST profile, current-period returns (with case ids
 * for Open case buttons), and the last 6 periods' summary cells for the
 * "Earlier periods" strip.
 *
 * Task-module tasks and credential-record data are fetched by their own
 * endpoints so the frontend can render each panel independently.
 */
gstRouter.get('/client-view/:clientId', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const clientId = req.params.clientId
  const period = str(req.query.period) ?? today().slice(0, 7)
  const scopedClients = await assignedClientIds(session, scope)
  if (scopedClients !== 'ALL' && !scopedClients.includes(clientId)) {
    throw ApiError.notFound('Client not found.')
  }

  // ?gst_profile_id= picks a branch; without it, the client's main registration.
  const wanted = str(req.query.gst_profile_id)
  const profile = await prisma.gstProfile.findFirst({
    where: { clientId, deletedAt: null, ...(wanted ? { id: wanted } : { isMain: true }) },
    include: { client: { select: { id: true, companyName: true } } },
  })
  if (!profile) throw ApiError.notFound('No GST profile for this client.')
  // Return cases are client-level and belong to the main registration; a
  // branch never shows the main one's returns.
  const cases = profile.isMain ? await prisma.partnershipCase.findMany({
    where: { clientId, kind: { in: ['GSTR1', 'GSTR2B', 'GSTR3B'] }, deletedAt: null },
    select: { id: true, kind: true, status: true, stage: true, dueDate: true, period: true, detailsJson: true },
    orderBy: { period: 'desc' },
  }) : []

  const resolver = await createRuleResolver(prisma)
  const freq = profile.filingFrequency as FilingFrequency
  const group = stateGroupOf(profile)
  // QRMP: 1 and 3B only in quarter-end months, 2B every month; composition: none.
  const owed = kindsOwed(profile, period)

  const t = today()
  const soon = addDays(t, DUE_SOON_DAYS)
  const casesForPeriod = new Map<string, (typeof cases)[number]>()
  for (const c of cases) if (c.period === period) casesForPeriod.set(c.kind, c)

  type Cell = { state: string; due_date: string | null; case_id: string | null; arn: string | null; filed_at: string | null } | null
  async function cellFor(kind: 'GSTR1' | 'GSTR2B' | 'GSTR3B'): Promise<Cell> {
    if (!owed.includes(kind)) return null
    const c = casesForPeriod.get(kind)
    const due = c?.dueDate ?? resolver.resolve(period, kind, freq, group)
    let arn: string | null = null
    let filed_at: string | null = null
    if (c?.detailsJson) {
      try {
        const d = JSON.parse(c.detailsJson)
        arn = d.arn ?? null
        filed_at = d.filed_at ?? null
      } catch {}
    }
    let state: 'done' | 'due' | 'overdue' | 'not_started' = 'not_started'
    if (c?.status === 'COMPLETED') state = 'done'
    else if (due && due < t) state = 'overdue'
    else if (due && due <= soon) state = 'due'
    return { state, due_date: due, case_id: c?.id ?? null, arn, filed_at }
  }

  // Earlier periods: at most 6 distinct period values before this one.
  const earlierPeriodValues = Array.from(new Set(cases.map((c) => c.period).filter((p): p is string => !!p && p < period))).slice(0, 6)
  const earlier = earlierPeriodValues.map((p) => {
    const casesForP = new Map<string, (typeof cases)[number]>()
    for (const c of cases) if (c.period === p) casesForP.set(c.kind, c)
    const done = (kind: string) => casesForP.get(kind)?.status === 'COMPLETED'
    return { period: p, gstr1_done: done('GSTR1'), gstr2b_done: done('GSTR2B'), gstr3b_done: done('GSTR3B') }
  })

  const [gstr1Cell, gstr2bCell, gstr3bCell] = await Promise.all([
    cellFor('GSTR1'), cellFor('GSTR2B'), cellFor('GSTR3B'),
  ])
  ok(res, {
    period,
    client: { id: profile.clientId, name: gstClientName(profile.client.companyName, profile) },
    gst_profile: {
      id: profile.id, gstin: profile.gstin, is_main: profile.isMain, branch_name: profile.branchName, legal_name: profile.legalName, state: profile.state,
      registration_type: profile.registrationType, filing_frequency: profile.filingFrequency,
      assigned_employee_id: profile.assignedEmployeeId, reviewer_employee_id: profile.reviewerEmployeeId,
    },
    gstr1: gstr1Cell,
    gstr2b: gstr2bCell,
    gstr3b: gstr3bCell,
    earlier,
  })
}))

/**
 * POST /api/gst/period/seed — GST-CLIENT-DASHBOARD-TASKS §4 + §5.
 *
 * Idempotent per-client per-period generator: for each return kind that
 * applies to the client's filing frequency this period (§1's quarterly
 * rule — quarterly clients only get cells in months 3/6/9/12), ensure a
 * PartnershipCase exists and a Task is linked to it, and both carry the
 * currently-correct statutory due date.
 *
 * One task per return per period — the "granularity" decision (per-return,
 * not per-stage) is fixed. Priority defaults to `medium`. The due date
 * comes from `GstDueDateRule` / `GstDueDateOverride` via the resolver, so
 * QRMP quarterly filers get 13/22 rather than the pre-§5 11/20.
 *
 * Recompute (§5): when a case or task already exists but its stored
 * `dueDate` differs from the resolver's answer (e.g. a CBIC override was
 * added after seeding, or the QRMP fix corrected an old row), the row is
 * updated in place. Completed and cancelled tasks are skipped — the
 * historical record of when-was-this-actually-due should reflect what
 * was true at completion, not the current calendar. Each update writes
 * a `GstAuditLog` row keyed to the GST profile.
 *
 * Two-way link goes through `Task.partnershipCaseId` so the case screen
 * can close the task when its "Filed" item is ticked, and vice versa.
 *
 * Refuses (422) if the GstProfile has no assigned_employee_id — Task
 * requires a non-null assignee and defaulting to "the caller" would
 * orphan tasks when the caller leaves the firm. Fix at source: pick an
 * employee on the GST profile first.
 *
 * Case creation piggybacks on `openCase` from the partnership module so
 * checklists, activities and audit rows match `/cases/for-period`. The
 * two flows converge on the same shape of case; running this seed then
 * clicking Open Case does not double-create.
 */
gstRouter.post('/period/seed', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.manage')
  const b = (req.body ?? {}) as Record<string, unknown>
  const clientId = str(b.client_id)
  const period = str(b.period)
  if (!clientId) throw ApiError.badRequest('client_id is required.')
  if (!period || !/^\d{4}-\d{2}$/.test(period)) {
    throw ApiError.badRequest('period must be YYYY-MM.')
  }
  // Client scope — same guard the read endpoints use, otherwise `manage` at
  // self-scope could seed for any client id the caller can enumerate.
  const scopedClients = await assignedClientIds(session, scope)
  if (scopedClients !== 'ALL' && !scopedClients.includes(clientId)) {
    throw ApiError.notFound('Client not found.')
  }

  const profile = await prisma.gstProfile.findFirst({
    where: { clientId, deletedAt: null },
    include: { client: { select: { id: true, companyName: true } } },
  })
  if (!profile) throw ApiError.notFound('No GST profile for this client.')
  if (!profile.assignedEmployeeId) {
    throw ApiError.unprocessable(
      'no_assignee',
      'Assign an employee to this GST profile before generating tasks.',
    )
  }

  // Same rule as client-dashboard's cellFor: QRMP filers owe GSTR-1/3B only
  // for quarter-end months but GSTR-2B every month; composition dealers owe
  // none of the three (CMP-08 / GSTR-4 tracking comes later).
  const applicableKinds = kindsOwed(profile, period)

  const KIND_TITLE: Record<'GSTR1' | 'GSTR2B' | 'GSTR3B', string> = {
    GSTR1: 'GSTR-1 filing',
    GSTR2B: 'GSTR-2B reconciliation',
    GSTR3B: 'GSTR-3B filing',
  }

  type SeedItem = {
    kind: 'GSTR1' | 'GSTR2B' | 'GSTR3B'
    case_id: string
    case_created: boolean
    task_id: string
    task_created: boolean
    /** Old → new dueDate when the recompute updated a pre-existing row. */
    case_due_updated: { from: string | null; to: string } | null
    task_due_updated: { from: string | null; to: string } | null
  }
  const items: SeedItem[] = []
  const skipped: { kind: string; reason: string }[] = []
  const resolver = await createRuleResolver(prisma)
  const freq = profile.filingFrequency as FilingFrequency
  const group = stateGroupOf(profile)
  // Statuses that mean "keep the historical due date, don't recompute."
  const TERMINAL_TASK_STATUS = new Set(['completed', 'done', 'cancelled'])

  for (const kind of applicableKinds) {
    const resolvedDue = resolver.resolve(period, kind, freq, group)
    if (!resolvedDue) {
      skipped.push({ kind, reason: 'no due date could be derived' })
      continue
    }

    const existingCase = await prisma.partnershipCase.findFirst({
      where: { clientId, kind, period, deletedAt: null },
      select: { id: true, dueDate: true, status: true },
    })
    const c = existingCase
      ?? await openCase(session, kind, {
        clientId,
        assignedEmployeeId: profile.assignedEmployeeId,
        reviewerEmployeeId: profile.reviewerEmployeeId,
        approverEmployeeId: null,
        dueDate: resolvedDue,
        period,
        periodType: profile.filingFrequency === 'quarterly' ? 'quarterly' : 'monthly',
      })

    // Recompute case dueDate — but never touch a completed case's history.
    let caseDueUpdated: SeedItem['case_due_updated'] = null
    if (existingCase && existingCase.status !== 'COMPLETED' && existingCase.dueDate !== resolvedDue) {
      await prisma.partnershipCase.update({
        where: { id: existingCase.id },
        data: { dueDate: resolvedDue },
      })
      caseDueUpdated = { from: existingCase.dueDate, to: resolvedDue }
      await writeGstAudit({
        gstProfileId: profile.id,
        action: 'GST_CASE_DUE_DATE_RECOMPUTED',
        stage: kind.toLowerCase(),
        userId: session.userId,
        employeeId: session.employeeId ?? null,
        oldValue: existingCase.dueDate,
        newValue: resolvedDue,
        meta: { period, kind, case_id: existingCase.id },
      })
    }

    // One task per case — the FK is not unique in the schema, so idempotency
    // lives here: find, then create only when absent. See §4's task-per-return
    // decision; stage-level tasks would drop this guard.
    const existingTask = await prisma.task.findFirst({
      where: { partnershipCaseId: c.id, deletedAt: null },
      select: { id: true, dueDate: true, status: true },
    })
    let taskId: string
    let taskCreated: boolean
    let taskDueUpdated: SeedItem['task_due_updated'] = null
    if (existingTask) {
      taskId = existingTask.id
      taskCreated = false
      if (!TERMINAL_TASK_STATUS.has(existingTask.status) && existingTask.dueDate !== resolvedDue) {
        await prisma.task.update({
          where: { id: existingTask.id },
          data: { dueDate: resolvedDue },
        })
        taskDueUpdated = { from: existingTask.dueDate, to: resolvedDue }
        await writeGstAudit({
          gstProfileId: profile.id,
          action: 'GST_TASK_DUE_DATE_RECOMPUTED',
          stage: kind.toLowerCase(),
          userId: session.userId,
          employeeId: session.employeeId ?? null,
          oldValue: existingTask.dueDate,
          newValue: resolvedDue,
          meta: { period, kind, task_id: existingTask.id, case_id: c.id },
        })
      }
    } else {
      const t = await TaskService.create(session, {
        title: `${KIND_TITLE[kind]} · ${period}`,
        assignedEmployeeId: profile.assignedEmployeeId,
        priority: 'medium',
        dueDate: resolvedDue,
        clientId,
        partnershipCaseId: c.id,
      })
      // TaskService.create returns the detail wrapper, not the row.
      taskId = t.task.id
      taskCreated = true
    }
    items.push({
      kind,
      case_id: c.id,
      case_created: !existingCase,
      task_id: taskId,
      task_created: taskCreated,
      case_due_updated: caseDueUpdated,
      task_due_updated: taskDueUpdated,
    })
  }

  // One summary audit row per seed call — captures the shape of the run
  // for the append-only log even when nothing new was created (idempotent
  // call, but the operator's *intent* is still worth recording).
  await writeGstAudit({
    gstProfileId: profile.id,
    action: 'GST_PERIOD_SEEDED',
    stage: 'period',
    userId: session.userId,
    employeeId: session.employeeId ?? null,
    newValue: period,
    meta: {
      period,
      client_id: clientId,
      applicable_kinds: applicableKinds,
      created_cases: items.filter((i) => i.case_created).length,
      created_tasks: items.filter((i) => i.task_created).length,
      recomputed_cases: items.filter((i) => i.case_due_updated).length,
      recomputed_tasks: items.filter((i) => i.task_due_updated).length,
      skipped,
    },
  })

  ok(res, { period, client_id: clientId, items, skipped })
}))

/**
 * GET /api/gst/client-dashboard?period=YYYY-MM — GST-CLIENT-DASHBOARD-TASKS §1.
 *
 * One row per GSTIN with the three return cells (GSTR-1, 2B, 3B) filled in
 * for the requested period. Every state is derived from a PartnershipCase
 * row (Step 3's engine); quarterly clients get null in months where nothing
 * is due, and the frontend renders '—' for those cells.
 *
 * The client dashboard is the landing page for the GST tab — spec §1.
 */
gstRouter.get('/client-dashboard', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const period = str(req.query.period) ?? today().slice(0, 7)
  const t = today()
  const soon = addDays(t, DUE_SOON_DAYS)
  const scopedClients = await assignedClientIds(session, scope)
  const clientWhere = scopedClients === 'ALL' ? {} : { clientId: { in: scopedClients } }

  const [profiles, cases] = await Promise.all([
    prisma.gstProfile.findMany({
      where: { ...alive, active: true, ...clientWhere },
      include: { client: { select: { id: true, companyName: true } } },
    }),
    prisma.partnershipCase.findMany({
      where: {
        deletedAt: null,
        kind: { in: ['GSTR1', 'GSTR2B', 'GSTR3B'] },
        period,
        ...(scopedClients === 'ALL' ? {} : { clientId: { in: scopedClients } }),
      },
      select: {
        id: true, clientId: true, kind: true, status: true, stage: true,
        dueDate: true, detailsJson: true,
      },
    }),
  ])

  // Case lookup: clientId + kind → the one case that exists (unique index).
  const caseByKey = new Map<string, (typeof cases)[number]>()
  for (const c of cases) caseByKey.set(`${c.clientId}::${c.kind}`, c)

  const resolver = await createRuleResolver(prisma)

  type ReturnCell = { state: 'done' | 'due' | 'overdue' | 'not_started'; due_date: string | null; case_id: string | null; arn: string | null } | null
  type Profile = (typeof profiles)[number]
  async function cellFor(p: Profile, kind: 'GSTR1' | 'GSTR2B' | 'GSTR3B'): Promise<ReturnCell> {
    // QRMP clients owe GSTR-1 / 3B only for quarter-end months (§ 2.2), but
    // GSTR-2B is generated monthly for everyone. Composition dealers owe
    // none of the three. Not owed → null → the frontend renders '—'.
    if (!kindsOwed(p, period).includes(kind)) return null
    const c = caseByKey.get(`${p.clientId}::${kind}`)
    const due = c?.dueDate ?? resolver.resolve(period, kind, p.filingFrequency as FilingFrequency, stateGroupOf(p))
    // ARN for the "✓ 11 Oct · ARN AA...X" mockup lives in detailsJson.
    let arn: string | null = null
    if (c?.detailsJson) {
      try { arn = JSON.parse(c.detailsJson).arn ?? null } catch {}
    }
    let state: 'done' | 'due' | 'overdue' | 'not_started' = 'not_started'
    if (c?.status === 'COMPLETED') state = 'done'
    else if (due && due < t) state = 'overdue'
    else if (due && due <= soon) state = 'due'
    return { state, due_date: due, case_id: c?.id ?? null, arn }
  }

  const clients = await Promise.all(profiles.map(async (p) => ({
    client_id: p.clientId,
    gst_profile_id: p.id,
    name: gstClientName(p.client.companyName, p),
    is_main: p.isMain,
    branch_name: branchLabel(p),
    gstin: p.gstin,
    filing_frequency: p.filingFrequency,
    assigned_employee_id: p.assignedEmployeeId,
    reviewer_employee_id: p.reviewerEmployeeId,
    gstr1: await cellFor(p, 'GSTR1'),
    gstr2b: await cellFor(p, 'GSTR2B'),
    gstr3b: await cellFor(p, 'GSTR3B'),
  })))

  // Counters — same period.
  const counters = {
    total_clients: profiles.length,
    monthly: profiles.filter((p) => p.filingFrequency === 'monthly').length,
    quarterly: profiles.filter((p) => p.filingFrequency === 'quarterly').length,
    overdue: clients.reduce((n, c) => n + [c.gstr1, c.gstr2b, c.gstr3b].filter((x) => x?.state === 'overdue').length, 0),
    due_soon: clients.reduce((n, c) => n + [c.gstr1, c.gstr2b, c.gstr3b].filter((x) => x?.state === 'due').length, 0),
  }

  ok(res, { period, counters, clients })
}))

/**
 * GET /api/gst/periods — filtered in the DATABASE and paginated (§7/§37).
 * Derived filters (overall status, due window) are applied after derivation
 * because they are not columns; everything a column CAN express is a where.
 */
gstRouter.get('/periods', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const q = req.query

  const page = Math.max(1, Number(str(q.page) ?? 1))
  const pageSize = Math.min(100, Math.max(1, Number(str(q.page_size) ?? 25)))
  const clientId = str(q.client_id)
  const gstin = str(q.gstin)
  const search = str(q.q)

  // §27 search and the client/GSTIN filters all live on the profile, so they
  // are composed into ONE relation filter rather than several spreads.
  const profileWhere: Prisma.GstProfileWhereInput = {
    ...(clientId ? { clientId } : {}),
    ...(gstin ? { gstin: { contains: gstin, mode: 'insensitive' } } : {}),
    ...(search
      ? {
          OR: [
            { gstin: { contains: search, mode: 'insensitive' } },
            { pan: { contains: search, mode: 'insensitive' } },
            { client: { companyName: { contains: search, mode: 'insensitive' } } },
          ],
        }
      : {}),
  }

  const where: Prisma.GstCompliancePeriodWhereInput = {
    ...alive,
    ...(await periodScopeWhere(session, scope)),
    ...(str(q.fy) ? { financialYear: str(q.fy)! } : {}),
    ...(str(q.period) ? { period: str(q.period)! } : {}),
    ...(str(q.employee_id) ? { assignedEmployeeId: str(q.employee_id)! } : {}),
    ...(str(q.reviewer_id) ? { reviewerEmployeeId: str(q.reviewer_id)! } : {}),
    ...(Object.keys(profileWhere).length ? { gstProfile: profileWhere } : {}),
  }

  const [total, rows] = await Promise.all([
    prisma.gstCompliancePeriod.count({ where }),
    prisma.gstCompliancePeriod.findMany({
      where,
      include: periodInclude,
      orderBy: [{ period: 'desc' }, { createdAt: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ])

  const employees = await employeeMap(
    rows.flatMap((r) => [r.assignedEmployeeId, r.reviewerEmployeeId]),
  )
  const resolver = await createRuleResolver(prisma)
  let items = rows.map((r) => periodToApi(r as unknown as PeriodRow, employees, r._count.exceptions, resolver))

  const status = str(q.status)
  if (status) items = items.filter((i) => i.overall_status === status)
  const due = str(q.due)
  if (due) {
    items = items.filter((i) => {
      const d = i.days_remaining
      if (d === null) return false
      if (due === 'today') return d === 0
      if (due === 'soon') return d > 0 && d <= 7
      if (due === 'overdue') return d < 0
      return true
    })
  }

  ok(res, { items, count: items.length, total, page, page_size: pageSize, scope })
}))

// GET /api/gst/periods/:id — the §19 client GST detail.
gstRouter.get('/periods/:id', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const row = await prisma.gstCompliancePeriod.findFirst({
    where: { ...alive, id: req.params.id, ...(await periodScopeWhere(session, scope)) },
    include: {
      ...periodInclude,
      exceptions: { where: alive, orderBy: { createdAt: 'desc' } },
      assignments: { orderBy: { assignedAt: 'desc' } },
      auditLogs: { orderBy: { performedAt: 'desc' }, take: 50 },
    },
  })
  if (!row) return ok(res, null, 404)

  const employees = await employeeMap([row.assignedEmployeeId, row.reviewerEmployeeId, row.managerEmployeeId])
  ok(res, {
    ...periodToApi(row as unknown as PeriodRow, employees, row._count.exceptions, await createRuleResolver(prisma)),
    exceptions: row.exceptions.map((e) => ({
      id: e.id, stage: e.stage, issue_type: e.issueType, severity: e.severity,
      title: e.title, status: e.status, due_date: e.dueDate,
    })),
    timeline: row.auditLogs.map((a) => ({
      action: a.action, stage: a.stage, at: a.performedAt.toISOString(),
    })),
  })
}))

// ── GST clients (§11) ──────────────────────────────────────────────────────

gstRouter.get('/clients', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const ids = await assignedClientIds(session, scope)
  const rows = await prisma.gstProfile.findMany({
    where: {
      ...alive,
      ...(ids === 'ALL' ? {} : { clientId: { in: ids } }),
      ...(str(req.query.active) === 'false' ? {} : { active: true }),
    },
    include: { client: { select: { id: true, companyName: true } }, _count: { select: { periods: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const employees = await employeeMap(rows.flatMap((r) => [r.assignedEmployeeId, r.reviewerEmployeeId]))
  ok(res, { items: rows.map((r) => profileToApi(r, employees)), count: rows.length, scope })
}))

// ── Period maintenance ─────────────────────────────────────────────────────

/**
 * POST /api/gst/periods/backfill — create the missing period rows for
 * filings that predate this module. Idempotent; safe to run repeatedly.
 */
gstRouter.post('/periods/backfill', handler(async (req, res) => {
  const session = requireSession(req)
  requireWorkstation(session, 'workstation.gst.manage')
  ok(res, await backfillPeriods())
}))

// ── Per-stage work sections (§11–§19) ──────────────────────────────────────

/**
 * GET /api/gst/stages/:stage — one work queue: counts AND the client list.
 *
 * `stage` is gstr1 | gstr2b | gstr3b. The three share this handler because
 * they differ only in which row carries the status and which figures matter;
 * duplicating it three times would have meant three places to fix a due-date
 * rule. The summary is stage-specific, which is the point of §12/§14/§19.
 */
gstRouter.get('/stages/:stage', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, ...READ)
  const stage = req.params.stage
  if (!['gstr1', 'gstr2b', 'gstr3b'].includes(stage)) return ok(res, null, 404)

  const q = req.query
  const page = Math.max(1, Number(str(q.page) ?? 1))
  const pageSize = Math.min(100, Math.max(1, Number(str(q.page_size) ?? 25)))

  const where: Prisma.GstCompliancePeriodWhereInput = {
    ...alive,
    ...(await periodScopeWhere(session, scope)),
    ...(str(q.fy) ? { financialYear: str(q.fy)! } : {}),
    ...(str(q.period) ? { period: str(q.period)! } : {}),
    ...(str(q.employee_id) ? { assignedEmployeeId: str(q.employee_id)! } : {}),
  }

  // Counts are over the WHOLE filtered set, not the page — a summary that
  // only described the current page would be worse than no summary.
  const all = await prisma.gstCompliancePeriod.findMany({
    where,
    include: periodInclude,
    orderBy: [{ period: 'desc' }],
  })

  const t = today()
  const employees = await employeeMap(all.flatMap((r) => [r.assignedEmployeeId, r.reviewerEmployeeId]))
  const resolver = await createRuleResolver(prisma)
  const mapped = all.map((r) => periodToApi(r as unknown as PeriodRow, employees, r._count.exceptions, resolver))

  const returnType = stage === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'
  const statusOf = (m: (typeof mapped)[number]) =>
    stage === 'gstr1' ? m.stage_status.gstr1 : stage === 'gstr3b' ? m.stage_status.gstr3b : m.stage_status.gstr2b
  const dueOf = (m: (typeof mapped)[number]) =>
    stage === 'gstr2b' ? m.next_due_date : (stage === 'gstr1' ? m.gstr1?.due_date : m.gstr3b?.due_date) ?? m.next_due_date

  const DONE = stage === 'gstr2b'
    ? ['reconciliation_completed']
    : ['filed', 'completed']

  const summary: Record<string, number> = { today_work: 0, overdue: 0, completed: 0, total: mapped.length }
  if (stage === 'gstr1' || stage === 'gstr3b') {
    Object.assign(summary, { upcoming: 0, in_progress: 0, under_review: 0, ready_to_file: 0, payment_pending: 0 })
  } else {
    Object.assign(summary, { expected: 0, available: 0, downloaded: 0, reconciliation_pending: 0, exceptions: 0 })
  }

  for (const m of mapped) {
    const st = statusOf(m)
    const due = dueOf(m)
    const done = DONE.includes(st)
    if (done) summary.completed++
    if (!done && due === t) summary.today_work++
    if (!done && due && due < t) summary.overdue++

    if (stage === 'gstr2b') {
      if (st === 'available') summary.available++
      else if (st === 'downloaded') summary.downloaded++
      else if (st === 'expected' || st === 'pending') summary.expected++
      else if (st === 'reconciliation_pending' || st === 'reconciliation_in_progress') summary.reconciliation_pending++
      if (st === 'exceptions_found' || m.open_exceptions > 0) summary.exceptions++
    } else {
      if (!done && due && due > t) summary.upcoming++
      if (['data_preparation', 'in_preparation', 'data_collection'].includes(st)) summary.in_progress++
      if (st === 'under_review') summary.under_review++
      if (st === 'ready_to_file') summary.ready_to_file++
      const pay = stage === 'gstr3b' ? m.gstr3b?.payment_status : null
      if (pay === 'pending') summary.payment_pending++
    }
  }

  // Row filters, applied after derivation because status and due window are
  // derived values, not columns.
  let items = mapped
  const status = str(q.status)
  if (status) items = items.filter((m) => statusOf(m) === status)
  const due = str(q.due)
  if (due) {
    items = items.filter((m) => {
      const d = dueOf(m)
      const done = DONE.includes(statusOf(m))
      if (due === 'today') return !done && d === t
      if (due === 'overdue') return !done && !!d && d < t
      if (due === 'upcoming') return !done && !!d && d > t
      if (due === 'completed') return done
      return true
    })
  }

  const total = items.length
  const paged = items.slice((page - 1) * pageSize, page * pageSize)

  ok(res, {
    stage,
    return_type: stage === 'gstr2b' ? null : returnType,
    summary,
    items: paged.map((m) => ({ ...m, stage_status_value: statusOf(m), stage_due_date: dueOf(m) })),
    count: paged.length,
    total,
    page,
    page_size: pageSize,
    scope,
  })
}))

// ── Writes (§30 assignment, §13/§15/§20 workflow, §42 filing record) ───────
//
// Everything below requires workstation.gst.manage AND re-checks that the
// caller may see this client — the period id from the URL is never trusted
// on its own (§41). Every change writes a GstAuditLog row.

/** The period, or 403/404 — never "found but not yours". */
async function periodForWrite(req: Parameters<typeof requireSession>[0], id: string) {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.manage')
  const row = await prisma.gstCompliancePeriod.findFirst({
    where: { ...alive, id, ...(await periodScopeWhere(session, scope)) },
    include: {
      filings: { where: alive }, r2b: true,
      gstProfile: { select: { gstin: true, state: true, registrationType: true } },
    },
  })
  if (!row) throw ApiError.notFound()
  return { session, row }
}

/**
 * Notify about one GST period, linking to the client's GST view. The client's
 * account manager is added when `withAccountManager`. Never the actor; best effort.
 */
async function notifyPeriod(
  session: Session, period: { id: string; gstProfileId: string; period: string },
  employeeIds: (string | null | undefined)[], withAccountManager: boolean,
  n: { type: string; title: string; body: string },
) {
  try {
    const profile = await prisma.gstProfile.findUnique({
      where: { id: period.gstProfileId },
      select: { isMain: true, branchName: true, state: true, gstin: true, client: { select: { id: true, companyName: true, accountManagerId: true } } },
    })
    if (!profile) return
    const { client } = profile
    await notifyEmployees([...employeeIds, withAccountManager ? client.accountManagerId : null], {
      type: n.type, module: 'workstation', title: n.title,
      body: `${gstClientName(client.companyName, profile)} · ${period.period}${n.body ? ` · ${n.body}` : ''}`,
      entityType: 'GstCompliancePeriod', entityId: period.id,
      actionUrl: `/workstation/services/registration/gst/clients/${client.id}`,
    }, session)
  } catch { /* best effort */ }
}

/** PATCH /api/gst/periods/:id/assign — preparer, reviewer, approver (§30). */
gstRouter.patch('/periods/:id/assign', handler(async (req, res) => {
  const { session, row } = await periodForWrite(req, req.params.id)
  const b = req.body ?? {}
  const pick = (k: string) => (typeof b[k] === 'string' && b[k] ? (b[k] as string) : null)

  const next = {
    assignedEmployeeId: 'assigned_employee_id' in b ? pick('assigned_employee_id') : row.assignedEmployeeId,
    reviewerEmployeeId: 'reviewer_employee_id' in b ? pick('reviewer_employee_id') : row.reviewerEmployeeId,
    managerEmployeeId: 'manager_employee_id' in b ? pick('manager_employee_id') : row.managerEmployeeId,
  }

  // The employees must exist. A frontend-supplied id is never taken on trust.
  const ids = [next.assignedEmployeeId, next.reviewerEmployeeId, next.managerEmployeeId].filter((v): v is string => !!v)
  if (ids.length) {
    const found = await prisma.employee.count({ where: { id: { in: ids } } })
    if (found !== new Set(ids).size) throw ApiError.badRequest('Unknown employee.')
  }

  await prisma.$transaction(async (tx) => {
    await tx.gstCompliancePeriod.update({ where: { id: row.id }, data: { ...next, updatedBy: session.userId } })
    // §30 "track assignments" — append, never overwrite, so who held the work
    // in September survives a later reassignment.
    for (const [role, employeeId, before] of [
      ['preparer', next.assignedEmployeeId, row.assignedEmployeeId],
      ['reviewer', next.reviewerEmployeeId, row.reviewerEmployeeId],
      ['approver', next.managerEmployeeId, row.managerEmployeeId],
    ] as const) {
      if (employeeId === before) continue
      await tx.gstAssignment.updateMany({
        where: { compliancePeriodId: row.id, role, unassignedAt: null },
        data: { unassignedAt: new Date() },
      })
      if (employeeId) {
        await tx.gstAssignment.create({
          data: { compliancePeriodId: row.id, role, employeeId, assignedByUserId: session.userId },
        })
      }
    }
  })

  await writeGstAudit({
    compliancePeriodId: row.id, action: 'GST_ASSIGNMENT_CHANGED', stage: 'period',
    userId: session.userId,
    oldValue: JSON.stringify({ a: row.assignedEmployeeId, r: row.reviewerEmployeeId, m: row.managerEmployeeId }),
    newValue: JSON.stringify(next),
  })
  for (const [label, employeeId, before] of [
    ['preparer', next.assignedEmployeeId, row.assignedEmployeeId],
    ['reviewer', next.reviewerEmployeeId, row.reviewerEmployeeId],
    ['approver', next.managerEmployeeId, row.managerEmployeeId],
  ] as const) {
    if (!employeeId || employeeId === before) continue
    await notifyPeriod(session, row, [employeeId], false, {
      type: 'gst.period_assigned', title: `GST returns assigned — ${label}`, body: '',
    })
  }
  ok(res, { ok: true })
}))

/**
 * POST /api/gst/periods/:id/stages/:stage — advance a stage, record figures.
 *
 * GSTR-1 and GSTR-3B write GstFiling rows (created on first touch, since a
 * period may not have one yet); GSTR-2B writes GstR2BRecord. Status moves are
 * validated against the workflow, and a filed state additionally demands an
 * ARN and a date — §42: we record a filing, we never perform one.
 */
gstRouter.post('/periods/:id/stages/:stage', handler(async (req, res) => {
  const stage = req.params.stage
  if (!['gstr1', 'gstr2b', 'gstr3b'].includes(stage)) throw ApiError.notFound()
  const { session, row } = await periodForWrite(req, req.params.id)
  const b = req.body ?? {}
  const s = (k: string) => (typeof b[k] === 'string' && b[k] ? (b[k] as string) : null)

  if (stage === 'gstr2b') {
    const before = row.r2b?.status ?? 'pending'
    const status = s('status') ?? before
    assertGstr2bTransition(before, status)

    const data = {
      status,
      availableDate: 'available_date' in b ? s('available_date') : row.r2b?.availableDate ?? null,
      downloadDate: 'download_date' in b ? s('download_date') : row.r2b?.downloadDate ?? null,
      totalItcCgst: toPaise(b.total_itc_cgst, 'CGST') ?? row.r2b?.totalItcCgst ?? 0n,
      totalItcSgst: toPaise(b.total_itc_sgst, 'SGST') ?? row.r2b?.totalItcSgst ?? 0n,
      totalItcIgst: toPaise(b.total_itc_igst, 'IGST') ?? row.r2b?.totalItcIgst ?? 0n,
      remarks: 'remarks' in b ? s('remarks') : row.r2b?.remarks ?? null,
      updatedBy: session.userId,
    }
    await prisma.gstR2BRecord.upsert({
      where: { compliancePeriodId: row.id },
      create: { compliancePeriodId: row.id, ...data, createdBy: session.userId },
      update: data,
    })
    await writeGstAudit({
      compliancePeriodId: row.id,
      action: status === 'downloaded' ? 'GSTR2B_DOWNLOADED' : status === 'available' ? 'GSTR2B_AVAILABLE' : 'GSTR2B_UPDATED',
      stage: 'gstr2b', userId: session.userId, oldValue: before, newValue: status,
    })
    return ok(res, { ok: true })
  }

  const returnType = stage === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'
  const existing = row.filings.find((f) => f.returnType === returnType)
  const before = existing?.status ?? 'pending'
  const status = s('status') ?? normaliseFilingStatus(before, returnType)

  if (stage === 'gstr1') assertGstr1Transition(before, status)
  else assertGstr3bTransition(before, status)

  const arn = 'arn' in b ? s('arn') : existing?.arn ?? null
  const filedDate = s('filed_date')
  if (status === 'filed') assertFilingRecord(arn, filedDate ?? (existing?.filedAt ? istDateOf(existing.filedAt) : null))
  else if (filedDate) assertPastDate(filedDate, 'The filing date')
  if (stage === 'gstr3b') {
    const ps = s('payment_status')
    if (ps !== null) assertOneOf(ps, PAYMENT_STATUSES, 'payment status')
    if ('payment_date' in b) assertPastDate(s('payment_date'), 'The payment date')
    if ('challan_ref' in b) optionalText(b.challan_ref, 'The challan reference')
  }

  const now = new Date()
  const money = stage === 'gstr1'
    ? {
        taxableValue: toPaise(b.taxable_value, 'Taxable value') ?? existing?.taxableValue ?? null,
        taxAmount: toPaise(b.tax_amount, 'Tax amount') ?? existing?.taxAmount ?? null,
      }
    : {
        taxLiability: toPaise(b.tax_liability, 'Tax liability') ?? existing?.taxLiability ?? null,
        eligibleItc: toPaise(b.eligible_itc, 'Eligible ITC') ?? existing?.eligibleItc ?? null,
        netPayable: toPaise(b.net_payable, 'Net payable') ?? existing?.netPayable ?? null,
        paymentStatus: s('payment_status') ?? existing?.paymentStatus ?? 'not_applicable',
        paymentDate: 'payment_date' in b ? s('payment_date') : existing?.paymentDate ?? null,
        challanRef: 'challan_ref' in b ? s('challan_ref') : existing?.challanRef ?? null,
      }

  const data = {
    status,
    arn,
    remarks: 'remarks' in b ? s('remarks') : existing?.remarks ?? null,
    ...money,
    ...(status === 'under_review' ? { reviewedAt: now } : {}),
    ...(['in_preparation', 'preparation'].includes(status) && !existing?.preparedAt ? { preparedAt: now } : {}),
    ...(status === 'filed'
      ? {
          filedAt: filedDate ? new Date(filedDate + 'T00:00:00Z') : now,
          // §42 — recorded by a person, never transmitted by Audit OS.
          filedManually: true,
          filedByUserId: session.userId,
        }
      : {}),
    updatedBy: session.userId,
  }

  if (existing) {
    await prisma.gstFiling.update({ where: { id: existing.id }, data })
  } else {
    await prisma.gstFiling.create({
      data: {
        gstProfileId: row.gstProfileId,
        compliancePeriodId: row.id,
        financialYear: row.financialYear,
        period: row.period,
        returnType,
        dueDate: dueForProfile(await createRuleResolver(prisma), row.gstProfile, row.period, returnType, row.periodType),
        assignedEmployeeId: row.assignedEmployeeId ?? '',
        reviewerEmployeeId: row.reviewerEmployeeId,
        createdBy: session.userId,
        ...data,
      },
    })
  }

  await writeGstAudit({
    compliancePeriodId: row.id,
    action: status === 'filed'
      ? (stage === 'gstr1' ? 'GSTR1_FILED' : 'GSTR3B_FILED')
      : status === 'under_review'
        ? (stage === 'gstr1' ? 'GSTR1_REVIEWED' : 'GSTR3B_REVIEWED')
        : (stage === 'gstr1' ? 'GSTR1_UPDATED' : 'GSTR3B_UPDATED'),
    stage, userId: session.userId, oldValue: before, newValue: status,
    meta: status === 'filed' ? { arn, filed_date: filedDate } : undefined,
  })
  const moved = status !== normaliseFilingStatus(before, returnType)
  if (moved && status === 'under_review') {
    await notifyPeriod(session, row, [row.reviewerEmployeeId], false, {
      type: 'gst.return_review', title: `${returnType} ready for review`, body: '',
    })
  } else if (moved && status === 'filed') {
    await notifyPeriod(session, row, [row.assignedEmployeeId, row.managerEmployeeId], true, {
      type: 'gst.return_filed', title: `${returnType} filed`, body: arn ? `ARN ${arn}` : '',
    })
  }
  ok(res, { ok: true })
}))

/** POST /api/gst/periods/:id/payment — §20 payment recording. */
gstRouter.post('/periods/:id/payment', handler(async (req, res) => {
  const { session, row } = await periodForWrite(req, req.params.id)
  const b = req.body ?? {}
  const filing = row.filings.find((f) => f.returnType === 'GSTR-3B')
  if (!filing) throw ApiError.badRequest('There is no GSTR-3B on this period yet.')
  // Filed with the payment still due: `filed` + pending payment, or the
  // `payment_pending` status — both read "Filed · payment due" on the board.
  // A payment status of 'pending' on an unfiled return is not enough: the
  // return must actually be filed, with its ARN, before it can complete.
  if (!['filed', 'payment_pending'].includes(normaliseFilingStatus(filing.status, 'GSTR-3B')) || !filing.arn?.trim()) {
    throw ApiError.badRequest('Record the GSTR-3B as filed (with its ARN) before recording its payment.')
  }
  const date = typeof b.payment_date === 'string' && b.payment_date ? b.payment_date : null
  if (!date) throw ApiError.badRequest('A payment date is required.')
  assertPastDate(date, 'The payment date')
  const challanRef = optionalText(b.challan_ref, 'The challan reference')

  await prisma.gstFiling.update({
    where: { id: filing.id },
    data: {
      paymentStatus: 'completed',
      paymentDate: date,
      challanRef,
      status: 'completed',
      updatedBy: session.userId,
    },
  })
  await writeGstAudit({
    compliancePeriodId: row.id, action: 'PAYMENT_RECORDED', stage: 'payment',
    userId: session.userId, newValue: date, meta: { challan_ref: challanRef },
  })
  ok(res, { ok: true })
}))

/** POST /api/gst/periods/:id/data — GST Filing: data received from the client (tick) or not. */
gstRouter.post('/periods/:id/data', handler(async (req, res) => {
  const { session, row } = await periodForWrite(req, req.params.id)
  const received = req.body?.received
  if (typeof received !== 'boolean') throw ApiError.badRequest('received must be true or false.')
  await setDataStatus(prisma, row.id, received, session.userId)
  ok(res, { ok: true })
}))

/** POST /api/gst/filing/remind — email each pending client asking for the month's data. */
gstRouter.post('/filing/remind', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.manage')
  const ids = Array.isArray(req.body?.period_ids) ? (req.body.period_ids as unknown[]).filter((x): x is string => typeof x === 'string') : []
  if (ids.length === 0 || ids.length > 50) throw ApiError.badRequest('Choose between 1 and 50 clients to remind.')
  const rows = await prisma.gstCompliancePeriod.findMany({
    where: { ...alive, id: { in: ids }, ...(await periodScopeWhere(session, scope)) },
    include: { gstProfile: { select: { clientId: true, isMain: true, branchName: true, state: true, gstin: true, client: { select: { companyName: true, organisationId: true } } } }, filings: { where: alive } },
  })
  // The firm's name signs off the mail.
  const firms = new Map((await prisma.organisation.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.gstProfile.client.organisationId))] } }, select: { id: true, name: true },
  })).map((o) => [o.id, o.name]))
  let sent = 0
  const failed: { period_id: string; reason: string }[] = []
  for (const r of rows) {
    if (r.dataStatus === 'received') { failed.push({ period_id: r.id, reason: 'Data already received.' }); continue }
    const clientId = r.gstProfile.clientId
    const { primary } = await clientAddresses(prisma, clientId)
    if (!primary) { failed.push({ period_id: r.id, reason: 'No email address on file.' }); continue }
    const gstr1 = r.filings.find((f) => f.returnType === 'GSTR-1') ?? r.filings[0]
    const link = await prisma.clientDocumentShareLink.findFirst({ where: { clientId, revokedAt: null, pausedAt: null }, orderBy: { createdAt: 'desc' } })
    const url = link && env.publicAppUrl ? `${env.publicAppUrl}/portal/documents/${link.token}` : null
    // A branch's reminder names the branch and its GSTIN, so the client sends the right data.
    const msg = dataReminderBody(gstClientName(r.gstProfile.client.companyName, r.gstProfile), r.period, gstr1?.dueDate ?? null, url, firms.get(r.gstProfile.client.organisationId))
    try {
      await sendClientReminder(prisma, {
        caseId: null, clientId, kind: 'GSTR1', period: r.period,
        dueDate: gstr1?.dueDate ?? istDateOf(new Date()), subject: msg.subject, body: msg.body, to: primary,
      }, session.userId)
      sent++
    } catch (e) {
      failed.push({ period_id: r.id, reason: e instanceof Error ? e.message : 'Could not send.' })
    }
  }
  await writeAudit({ actorUserId: session.userId, action: 'gst.filing.data_reminder', entityType: 'GstCompliancePeriod', entityId: rows[0]?.id ?? 'none', after: { period_ids: rows.map((r) => r.id), sent, failed: failed.length }, req })
  ok(res, { sent, failed })
}))

/**
 * POST /api/gst/stages/:stage/entries — add a client's work for one period.
 *
 * This is the "Add" on each of the GSTR-1 / GSTR-2B / GSTR-3B sections. It
 * creates the compliance period if the client has none for that tax period,
 * then opens the stage record on it — so adding a GSTR-1 for September and
 * later a GSTR-3B for September lands both on the SAME period rather than
 * creating two parallel histories for one client-month.
 *
 * Adding the same stage twice for one client and period is refused: §41 says
 * duplicate client + FY + period + stage must be prevented, and the unique
 * index on the period is only half of that.
 */
gstRouter.post('/stages/:stage/entries', handler(async (req, res) => {
  const stage = req.params.stage
  if (!['gstr1', 'gstr2b', 'gstr3b'].includes(stage)) throw ApiError.notFound()

  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.manage')
  const b = req.body ?? {}
  const s = (k: string) => (typeof b[k] === 'string' && b[k] ? (b[k] as string) : null)

  const profileId = s('gst_profile_id')
  const period = s('period')
  if (!profileId) throw ApiError.badRequest('Choose a client.')
  if (!period || !/^\d{4}-\d{2}$/.test(period)) throw ApiError.badRequest('Choose a tax period.')
  const month = Number(period.slice(5))
  if (month < 1 || month > 12) throw ApiError.badRequest('That is not a valid month.')

  // The profile must exist AND be one this user may act on — the id in the
  // body is never taken on trust (§41).
  const ids = await assignedClientIds(session, scope)
  const profile = await prisma.gstProfile.findFirst({
    where: {
      ...alive, id: profileId, ...(ids === 'ALL' ? {} : { clientId: { in: ids } }),
    },
    select: {
      id: true, filingFrequency: true, assignedEmployeeId: true, reviewerEmployeeId: true,
      gstin: true, state: true, registrationType: true,
    },
  })
  if (!profile) throw ApiError.notFound()
  // Composition dealers file CMP-08 / GSTR-4, never these three returns.
  if (isComposition(profile)) {
    throw ApiError.unprocessable(
      'return_not_applicable',
      'Composition dealers do not file GSTR-1 / GSTR-2B / GSTR-3B.',
    )
  }

  const financialYear = financialYearOf(period)
  const periodType = profile.filingFrequency === 'quarterly' ? 'quarterly' : 'monthly'

  const existing = await prisma.gstCompliancePeriod.findUnique({
    where: { gstProfileId_financialYear_period: { gstProfileId: profile.id, financialYear, period } },
    include: { filings: { where: alive }, r2b: true },
  })

  // Refuse a second record for the same client + period + stage.
  if (existing) {
    const clash = stage === 'gstr2b'
      ? !!existing.r2b
      : existing.filings.some((f) => f.returnType === (stage === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'))
    if (clash) {
      throw ApiError.badRequest(
        `This client already has a ${stage === 'gstr2b' ? 'GSTR-2B' : stage === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'} for that period. Open it from the list instead.`,
      )
    }
  }

  const assigned = s('assigned_employee_id') ?? profile.assignedEmployeeId ?? null
  const reviewer = s('reviewer_employee_id') ?? profile.reviewerEmployeeId ?? null
  for (const id of [assigned, reviewer].filter((v): v is string => !!v)) {
    if (!(await prisma.employee.count({ where: { id } }))) throw ApiError.badRequest('Unknown employee.')
  }

  const periodRow = existing ?? await prisma.gstCompliancePeriod.create({
    data: {
      gstProfileId: profile.id, financialYear, period, periodType,
      assignedEmployeeId: assigned, reviewerEmployeeId: reviewer,
      createdBy: session.userId,
    },
    include: { filings: true, r2b: true },
  })
  if (!existing) {
    await writeGstAudit({
      compliancePeriodId: periodRow.id, gstProfileId: profile.id,
      action: 'GST_PERIOD_CREATED', stage: 'period', userId: session.userId, newValue: `${financialYear} ${period}`,
    })
  }

  if (stage === 'gstr2b') {
    await prisma.gstR2BRecord.create({
      data: {
        compliancePeriodId: periodRow.id,
        status: s('status') ?? 'expected',
        availableDate: s('available_date'),
        totalItcCgst: toPaise(b.total_itc_cgst, 'CGST') ?? 0n,
        totalItcSgst: toPaise(b.total_itc_sgst, 'SGST') ?? 0n,
        totalItcIgst: toPaise(b.total_itc_igst, 'IGST') ?? 0n,
        remarks: s('remarks'),
        createdBy: session.userId,
      },
    })
  } else {
    const returnType = stage === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'
    const status = s('status') ?? 'pending'
    if (stage === 'gstr1') assertGstr1Transition('pending', status)
    else assertGstr3bTransition('pending', status)
    await prisma.gstFiling.create({
      data: {
        gstProfileId: profile.id,
        compliancePeriodId: periodRow.id,
        financialYear, period, returnType, status,
        dueDate: s('due_date') ?? dueForProfile(await createRuleResolver(prisma), profile, period, returnType, periodType),
        assignedEmployeeId: assigned ?? '',
        reviewerEmployeeId: reviewer,
        remarks: s('remarks'),
        ...(stage === 'gstr1'
          ? { taxableValue: toPaise(b.taxable_value, 'Taxable value'), taxAmount: toPaise(b.tax_amount, 'Tax amount') }
          : {
              taxLiability: toPaise(b.tax_liability, 'Tax liability'),
              eligibleItc: toPaise(b.eligible_itc, 'Eligible ITC'),
              netPayable: toPaise(b.net_payable, 'Net payable'),
            }),
        createdBy: session.userId,
      },
    })
  }

  await writeGstAudit({
    compliancePeriodId: periodRow.id, gstProfileId: profile.id,
    action: stage === 'gstr1' ? 'GSTR1_ASSIGNED' : stage === 'gstr2b' ? 'GSTR2B_EXPECTED' : 'GSTR3B_PREPARED',
    stage, userId: session.userId, newValue: period,
  })

  ok(res, { id: periodRow.id, period, financial_year: financialYear }, 201)
}))

/**
 * POST /api/gst/clients — create a GST profile for a client that doesn't
 * yet have one. The missing half of /api/gst/clients: for a long time the
 * only paths to a GstProfile row were a direct DB insert or a seed. This
 * closes that gap and matches the PATCH body shape 1:1 so a UI can swap
 * between "new" and "edit" on the same form.
 *
 * Mandatory: client_id, gstin (check-character validated), assigned_
 * employee_id. Defaults mirror the PATCH handler — registration_type
 * 'regular', registration_status 'active', filing_frequency 'monthly'.
 *
 * Rejects when a GstProfile already exists for the client (`GstProfile
 * .clientId` is @unique in the schema) — the caller should use PATCH on
 * the existing row's id instead.
 */
gstRouter.post('/clients', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.manage')
  await assertCanSeeClient(session, scope, String((req.body ?? {}).client_id ?? ''))

  const b = req.body ?? {}
  const s = (k: string) => (typeof b[k] === 'string' && b[k] ? (b[k] as string).trim() : null)

  const clientId = s('client_id')
  if (!clientId) throw ApiError.badRequest('A client_id is required.')
  if (!(await prisma.client.findFirst({ where: { id: clientId, ...alive } }))) {
    throw ApiError.badRequest('That client does not exist.')
  }
  if (await prisma.gstProfile.findFirst({ where: { clientId, ...alive } })) {
    throw ApiError.conflict('gst_profile_exists', 'This client already has a GST profile — use PATCH on its id.')
  }

  const gstin = s('gstin')?.toUpperCase() ?? null
  if (!gstin) throw ApiError.badRequest('A GSTIN is required.')
  assertGstin(gstin, { checkChar: true })
  const pan = s('pan')?.toUpperCase() ?? null
  if (pan) { assertPan(pan); assertGstinMatchesPan(gstin, pan) }

  const registrationType = s('registration_type') ?? 'regular'
  const registrationStatus = s('registration_status') ?? 'active'
  const filingFrequency = s('filing_frequency') ?? 'monthly'
  assertOneOf(registrationType, REGISTRATION_TYPES, 'registration type')
  assertOneOf(registrationStatus, REGISTRATION_STATUSES, 'registration status')
  assertOneOf(filingFrequency, FILING_FREQUENCIES, 'filing frequency')

  const registrationDate = s('registration_date')
  assertDate(registrationDate, 'Registration date')

  const assigned = s('assigned_employee_id')
  if (!assigned) throw ApiError.badRequest('Every GST client needs an assigned employee.')
  const reviewer = s('reviewer_employee_id')
  for (const id of [assigned, reviewer].filter((v): v is string => !!v)) {
    if (!(await prisma.employee.count({ where: { id } }))) throw ApiError.badRequest('Unknown employee.')
  }

  const created = await prisma.gstProfile.create({
    data: {
      clientId,
      gstin, pan,
      legalName: s('legal_name'),
      state: s('state'),
      registrationType, registrationStatus, filingFrequency, registrationDate,
      assignedEmployeeId: assigned,
      reviewerEmployeeId: reviewer,
      contactPerson: s('contact_person'),
      contactEmail: s('contact_email'),
      contactPhone: s('contact_phone'),
      address: s('address'),
      active: b.active !== false,
      createdBy: session.userId,
      updatedBy: session.userId,
    },
  })

  await writeGstAudit({
    gstProfileId: created.id, action: 'GST_CLIENT_CREATED', stage: 'client',
    userId: session.userId, meta: { gstin, registrationType, filingFrequency, registrationDate, assignedEmployeeId: assigned },
  })

  // Rule 10A auto-wire — mirror the PATCH path's behaviour. When the new
  // profile already carries a registrationDate (the common case), fire the
  // clock-create hook so the firm doesn't have to make a second call.
  if (registrationDate) {
    const client = await prisma.client.findUnique({ where: { id: clientId }, select: { organisationId: true } })
    if (client) {
      await onGstRegistrationGranted(prisma, {
        clientId,
        organisationId: client.organisationId,
        registrationDate,
        registrationType,
        assignedEmployeeId: assigned,
        isNewGrant: true,
      })
    }
  }

  res.status(201)
  // profileToApi wants the client relation + period count — re-fetch with
  // the same include the GET /clients listing uses so the response shape
  // matches exactly.
  const full = await prisma.gstProfile.findUniqueOrThrow({
    where: { id: created.id },
    include: { client: { select: { id: true, companyName: true } }, _count: { select: { periods: true } } },
  })
  const m = await employeeMap([full.assignedEmployeeId, full.reviewerEmployeeId].filter((v): v is string => !!v))
  ok(res, profileToApi(full, m))
}))

/**
 * PATCH /api/gst/clients/:id — the client's GST registration details (§28).
 *
 * Only the GST-specific fields live here. Name, phone and address of the
 * CLIENT itself belong to Workstation → Clients and are not editable from
 * this screen; duplicating them would give the firm two versions of the
 * same fact.
 */
gstRouter.patch('/clients/:id', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.manage')
  const ids = await assignedClientIds(session, scope)

  const current = await prisma.gstProfile.findFirst({
    where: { ...alive, id: req.params.id, ...(ids === 'ALL' ? {} : { clientId: { in: ids } }) },
  })
  if (!current) throw ApiError.notFound()

  const b = req.body ?? {}
  const has = (k: string) => k in b
  const s = (k: string) => (typeof b[k] === 'string' && b[k] ? (b[k] as string).trim() : null)

  const gstin = has('gstin') ? (s('gstin')?.toUpperCase() ?? null) : current.gstin
  const pan = has('pan') ? (s('pan')?.toUpperCase() ?? null) : current.pan
  if (!gstin) throw ApiError.badRequest('A GSTIN is required.')
  // Check-character test only on a NEW value: an older profile saved before
  // the check must stay editable (frequency, status) without retyping it.
  assertGstin(gstin, { checkChar: gstin !== current.gstin })
  if (pan) {
    assertPan(pan)
    assertGstinMatchesPan(gstin, pan)
  }

  const registrationType = has('registration_type') ? (s('registration_type') ?? 'regular') : current.registrationType
  const registrationStatus = has('registration_status') ? (s('registration_status') ?? 'active') : current.registrationStatus
  const filingFrequency = has('filing_frequency') ? (s('filing_frequency') ?? 'monthly') : current.filingFrequency
  assertOneOf(registrationType, REGISTRATION_TYPES, 'registration type')
  assertOneOf(registrationStatus, REGISTRATION_STATUSES, 'registration status')
  assertOneOf(filingFrequency, FILING_FREQUENCIES, 'filing frequency')

  const registrationDate = has('registration_date') ? s('registration_date') : current.registrationDate
  assertDate(registrationDate, 'Registration date')

  const assigned = has('assigned_employee_id') ? s('assigned_employee_id') : current.assignedEmployeeId
  const reviewer = has('reviewer_employee_id') ? s('reviewer_employee_id') : current.reviewerEmployeeId
  // WHO does a client's GST work is a manager's call (Partner / Admin tier,
  // i.e. callers who see every client). Others may still edit the GST facts;
  // resending the current assignee or reviewer unchanged is fine.
  if ((assigned !== current.assignedEmployeeId || reviewer !== current.reviewerEmployeeId) && !seesAllClients(session)) {
    throw ApiError.forbidden('Only a Partner or Admin can change who is assigned to this client\'s GST work.')
  }
  for (const id of [assigned, reviewer].filter((v): v is string => !!v)) {
    if (!(await prisma.employee.count({ where: { id } }))) throw ApiError.badRequest('Unknown employee.')
  }
  // Null is allowed here: "Unassigned" on the GST Filing page's Assign select.
  // A profile enrolled from an unassigned GST Filing service starts that way.

  const next = {
    gstin,
    pan,
    legalName: has('legal_name') ? s('legal_name') : current.legalName,
    state: has('state') ? s('state') : current.state,
    registrationType, registrationStatus, filingFrequency, registrationDate,
    assignedEmployeeId: assigned,
    reviewerEmployeeId: reviewer,
    contactPerson: has('contact_person') ? s('contact_person') : current.contactPerson,
    contactEmail: has('contact_email') ? s('contact_email') : current.contactEmail,
    contactPhone: has('contact_phone') ? s('contact_phone') : current.contactPhone,
    address: has('address') ? s('address') : current.address,
    active: has('active') ? b.active !== false : current.active,
    updatedBy: session.userId,
  }

  await prisma.gstProfile.update({
    where: { id: current.id },
    // Switched off or on by a person here: the nightly sync respects it.
    data: { ...next, ...(next.active !== current.active ? { pausedByUser: !next.active } : {}) },
  })
  // A new frequency (QRMP) or registration type: withdraw the open jobs no
  // longer owed and re-date the rest, so the board and calendar agree.
  if (filingFrequency !== current.filingFrequency || registrationType !== current.registrationType) {
    await realignOpenJobs(prisma, current.id, session.userId)
  }
  // Newly assigned: the profile's periods and open returns that nobody holds
  // yet follow it, so the GST Filing board shows the person. A period or
  // return someone assigned by hand is never overwritten.
  if (assigned && assigned !== current.assignedEmployeeId) {
    await prisma.gstCompliancePeriod.updateMany({
      where: {
        gstProfileId: current.id, deletedAt: null, assignedEmployeeId: null,
        filings: { some: { deletedAt: null, status: { notIn: ['filed', 'payment_pending', 'completed'] } } },
      },
      data: { assignedEmployeeId: assigned, updatedBy: session.userId },
    })
    await prisma.gstFiling.updateMany({
      where: { gstProfileId: current.id, deletedAt: null, assignedEmployeeId: '', status: { notIn: ['filed', 'payment_pending', 'completed'] } },
      data: { assignedEmployeeId: assigned, updatedBy: session.userId },
    })
  }

  // Only the fields that actually moved go into the trail (§39).
  const changed: Record<string, [unknown, unknown]> = {}
  for (const [k, v] of Object.entries(next)) {
    if (k === 'updatedBy') continue
    const before = (current as unknown as Record<string, unknown>)[k]
    if (before !== v) changed[k] = [before, v]
  }
  await writeGstAudit({
    gstProfileId: current.id, action: 'GST_CLIENT_UPDATED', stage: 'client',
    userId: session.userId, meta: changed,
  })

  // Rule 10A auto-wire (POST-DELIVERY-CHANGES §A sub-PR b.2). Fires when
  // this PATCH is what first set registrationDate — the moment the firm
  // records a grant. The hook is idempotent (unique key on the clock item)
  // and non-throwing for recoverable mismatches; it never breaks the PATCH.
  if (registrationDate && registrationDate !== current.registrationDate) {
    // Need the client's organisationId for the ComplianceItem row.
    const client = await prisma.client.findUnique({
      where: { id: current.clientId },
      select: { organisationId: true },
    })
    if (client) {
      await onGstRegistrationGranted(prisma, {
        clientId: current.clientId,
        organisationId: client.organisationId,
        registrationDate,
        registrationType,
        assignedEmployeeId: assigned,
        isNewGrant: true,
      })
    }
  }

  ok(res, { ok: true })
}))

/**
 * GET /api/gst/reminders/upcoming
 *
 * Dashboard panel feed — every return in `due` (within 3 days) or `overdue`
 * state for the operator's visible clients. The scheduler emits the same
 * list to bell notifications; this endpoint powers the inline panel so the
 * operator sees both in context.
 *
 * The list is anchored to today, exactly like the scheduler. A `?period=`
 * query (the dashboard still sends its selected month) is ignored: the
 * selected month's returns fall due next month, so narrowing to it would
 * leave the panel empty.
 */
gstRouter.get('/reminders/upcoming', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.read', 'workstation.gst.manage')
  const scopedClients = await assignedClientIds(session, scope)
  const items = await computeUpcoming(prisma, {
    clientIdFilter: scopedClients === 'ALL' ? undefined : scopedClients,
  })
  ok(res, {
    items: items.map((i) => ({
      key: i.key,
      case_id: i.caseId,
      client_id: i.clientId,
      client_name: i.clientName,
      client_email: i.clientEmail,
      gstin: i.gstin,
      assigned_employee_id: i.assignedEmployeeId,
      reviewer_employee_id: i.reviewerEmployeeId,
      kind: i.kind,
      period: i.period,
      due_date: i.dueDate,
      state: i.state,
      days_to_due: i.daysToDue,
    })),
  })
}))

/**
 * POST /api/gst/reminders/send
 *
 * Sends a reminder email to the client. Default subject + body are
 * templated per return + period; the operator may override either before
 * sending. The client must be in the caller's scope, and the recipients are
 * locked (see `resolveReminderRecipients`): `to` must be an address on
 * record for the client, `cc` at most 5 client contacts / firm staff. Every
 * send is written to the audit log with its recipients.
 */
gstRouter.post('/reminders/send', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.manage')
  const b = (req.body ?? {}) as Record<string, unknown>
  const clientId = typeof b.client_id === 'string' ? b.client_id : null
  const kind = typeof b.kind === 'string' && ['GSTR1', 'GSTR2B', 'GSTR3B'].includes(b.kind) ? b.kind as ReturnKind : null
  const period = typeof b.period === 'string' && /^\d{4}-\d{2}$/.test(b.period) ? b.period : null
  const dueDate = typeof b.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.due_date) ? b.due_date : null
  const to = typeof b.to === 'string' ? b.to : ''
  const subject = typeof b.subject === 'string' ? b.subject : ''
  const body = typeof b.body === 'string' ? b.body : ''
  const caseId = typeof b.case_id === 'string' ? b.case_id : null
  const cc = Array.isArray(b.cc) ? b.cc.filter((x): x is string => typeof x === 'string') : undefined
  if (!clientId || !kind || !period || !dueDate) {
    throw ApiError.badRequest('client_id, kind (GSTR1 / GSTR2B / GSTR3B), period (YYYY-MM) and due_date (YYYY-MM-DD) are required.')
  }
  await assertCanSeeClient(session, scope, clientId)
  const result = await sendClientReminder(prisma, {
    caseId, clientId, kind, period, dueDate, subject, body, to, cc,
  }, session.userId)
  await writeAudit({
    actorUserId: session.userId,
    action: 'gst.reminder.sent',
    entityType: 'client',
    entityId: clientId,
    after: {
      to: result.to, cc: result.cc, kind, period, due_date: dueDate,
      subject: subject.trim() || null, case_id: caseId, message_id: result.messageId,
    },
    req,
  })
  ok(res, result, 201)
}))

/**
 * GET /api/gst/reminders/template?client_id=X&kind=Y&period=Z&due_date=D
 *
 * Returns the pre-filled subject + body + recipient the Send modal opens
 * with. Pure derivation — no side effects.
 */
gstRouter.get('/reminders/template', handler(async (req, res) => {
  const session = requireSession(req)
  const scope = requireWorkstation(session, 'workstation.gst.read', 'workstation.gst.manage')
  const clientId = typeof req.query.client_id === 'string' ? req.query.client_id : null
  const kind = typeof req.query.kind === 'string' && ['GSTR1', 'GSTR2B', 'GSTR3B'].includes(req.query.kind) ? req.query.kind as ReturnKind : null
  const period = typeof req.query.period === 'string' && /^\d{4}-\d{2}$/.test(req.query.period) ? req.query.period : null
  const dueDate = typeof req.query.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.due_date) ? req.query.due_date : null
  if (!clientId || !kind || !period || !dueDate) {
    throw ApiError.badRequest('client_id, kind, period, due_date are required.')
  }
  await assertCanSeeClient(session, scope, clientId)
  const client = await prisma.client.findFirst({
    where: { id: clientId, deletedAt: null },
    select: { id: true, companyName: true, email: true },
  })
  if (!client) throw ApiError.notFound('No such client.')
  // The Send dialog offers only these: the send route refuses any other `to`.
  const { primary, all } = await clientAddresses(prisma, clientId)
  ok(res, {
    to: primary ?? '',
    addresses: Array.from(all),
    subject: defaultReminderSubject({ clientName: client.companyName, kind, period, dueDate }),
    body: defaultReminderBody({ clientName: client.companyName, kind, period, dueDate }),
  })
}))
