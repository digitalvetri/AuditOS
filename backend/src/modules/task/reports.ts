import type { Prisma } from '@prisma/client'
import { prisma, alive } from '../../lib/prisma.js'
import { istToday } from '../../lib/dates.js'
import type { Session } from '../../platform/auth.js'
import type { Scope } from '../../platform/rbac/matrix.js'
import { taskScopeWhere } from './service.js'
import { normaliseStatus } from './engine.js'

/**
 * Task reporting — dashboard tiles, employee work-time summaries and the
 * period/dimension reports.
 *
 * Every figure is a database aggregate over Task and TaskTimeSession inside
 * the caller's scope. Nothing is counted in the browser. With a period, a
 * task counts when it was worked, created or completed in it, and only the
 * minutes worked inside the period are added (a running session up to now).
 * With no period ("All time"), each task's banked total is used.
 */

export interface ReportFilters {
  from?: string
  to?: string
  employeeId?: string
  status?: string
  priority?: string
  clientId?: string
  clientServiceId?: string
}

/** Statuses as stored, including the legacy vocabulary on older rows. */
const STORED = {
  pending: ['pending', 'open'],
  in_progress: ['in_progress'],
  paused: ['paused', 'blocked'],
  completed: ['completed', 'done'],
  cancelled: ['cancelled'],
}
const CLOSED = [...STORED.completed, ...STORED.cancelled]

async function baseWhere(session: Session, scope: Scope, f: ReportFilters) {
  const scopeWhere = await taskScopeWhere(session, scope)
  return {
    ...alive,
    ...scopeWhere,
    ...(f.employeeId ? { assignedEmployeeId: f.employeeId } : {}),
    ...(f.priority && f.priority !== 'all' ? { priority: f.priority } : {}),
    ...(f.clientId ? { clientId: f.clientId } : {}),
    ...(f.clientServiceId ? { clientServiceId: f.clientServiceId } : {}),
    ...(f.status && f.status !== 'all' ? { status: { in: STORED[f.status as keyof typeof STORED] ?? [f.status] } } : {}),
    ...activeIn(f),
  }
}

/** IST bounds of the period; open ends where none was given. */
function periodBounds(f: ReportFilters) {
  return {
    start: f.from ? new Date(`${f.from}T00:00:00+05:30`) : null,
    end: f.to ? new Date(new Date(`${f.to}T00:00:00+05:30`).getTime() + 86_400_000) : null,
  }
}

/**
 * A task belongs to a period when it was WORKED in it (a session overlaps
 * it), created in it, or completed in it — not only when it was created
 * then, so work this month on an older task is counted this month.
 */
function activeIn(f: ReportFilters): Prisma.TaskWhereInput {
  const { start, end } = periodBounds(f)
  if (!start && !end) return {}
  const range = { ...(start ? { gte: start } : {}), ...(end ? { lt: end } : {}) }
  return {
    OR: [
      { createdAt: range },
      { completedAt: range },
      {
        sessions: {
          some: {
            ...(end ? { startedAt: { lt: end } } : {}),
            ...(start ? { OR: [{ endedAt: null }, { endedAt: { gt: start } }] } : {}),
          },
        },
      },
    ],
  }
}

/**
 * Minutes worked on each task INSIDE the period, from the sessions, clipped
 * to its edges. A session still open counts up to now. With no period, the
 * task's banked total is used instead (the caller passes it).
 */
async function minutesInPeriod(taskIds: string[], f: ReportFilters, now = new Date()): Promise<Map<string, number> | null> {
  const { start, end } = periodBounds(f)
  if (!start && !end) return null
  const out = new Map<string, number>()
  if (!taskIds.length) return out
  const sessions = await prisma.taskTimeSession.findMany({
    where: {
      taskId: { in: taskIds },
      ...(end ? { startedAt: { lt: end } } : {}),
      ...(start ? { OR: [{ endedAt: null }, { endedAt: { gt: start } }] } : {}),
    },
    select: { taskId: true, startedAt: true, endedAt: true },
  })
  const lo = start?.getTime() ?? -Infinity
  const hi = Math.min(end?.getTime() ?? Infinity, now.getTime())
  for (const x of sessions) {
    const ms = Math.min(hi, (x.endedAt ?? now).getTime()) - Math.max(lo, x.startedAt.getTime())
    if (ms > 0) out.set(x.taskId, (out.get(x.taskId) ?? 0) + ms / 60_000)
  }
  for (const [k, v] of out) out.set(k, Math.round(v))
  return out
}

export const TaskReports = {
  /**
   * The dashboard. One count per status plus the time aggregates, all
   * computed by the database — the browser receives numbers, not rows.
   */
  async dashboard(session: Session, scope: Scope, f: ReportFilters = {}) {
    const where = await baseWhere(session, scope, f)
    const today = istToday()

    const [byStatus, overdue, totals, completedAgg, employees, byPriority, estimateAgg] = await Promise.all([
      prisma.task.groupBy({ by: ['status'], where, _count: { _all: true } }),
      prisma.task.count({ where: { ...where, dueDate: { lt: today, not: null }, status: { notIn: CLOSED } } }),
      prisma.task.aggregate({ where, _sum: { actualMinutes: true, totalPauseMinutes: true }, _count: { _all: true } }),
      prisma.task.aggregate({
        where: { ...where, status: { in: STORED.completed } },
        _avg: { actualMinutes: true }, _sum: { actualMinutes: true }, _count: { _all: true },
      }),
      prisma.task.findMany({ where: { ...where, status: { notIn: CLOSED } }, select: { assignedEmployeeId: true }, distinct: ['assignedEmployeeId'] }),
      prisma.task.groupBy({ by: ['priority'], where, _count: { _all: true } }),
      prisma.task.aggregate({ where: { ...where, estimatedMinutes: { not: null } }, _sum: { estimatedMinutes: true, actualMinutes: true } }),
    ])

    const counts: Record<string, number> = { pending: 0, in_progress: 0, paused: 0, completed: 0, cancelled: 0 }
    for (const row of byStatus) counts[normaliseStatus(row.status)] += row._count._all

    return {
      period: { from: f.from ?? null, to: f.to ?? null },
      totals: {
        total: totals._count._all,
        pending: counts.pending,
        in_progress: counts.in_progress,
        paused: counts.paused,
        completed: counts.completed,
        cancelled: counts.cancelled,
        overdue,
        active_employees: employees.length,
        total_work_minutes: totals._sum.actualMinutes ?? 0,
        total_pause_minutes: totals._sum.totalPauseMinutes ?? 0,
        average_completion_minutes: Math.round(completedAgg._avg.actualMinutes ?? 0),
        completed_work_minutes: completedAgg._sum.actualMinutes ?? 0,
      },
      by_priority: ['urgent', 'high', 'medium', 'low'].map((p) => ({
        priority: p,
        count: byPriority.find((r) => r.priority === p)?._count._all ?? 0,
      })),
      by_status: Object.entries(counts).map(([status, count]) => ({ status, count })),
      estimated_vs_actual: {
        estimated_minutes: estimateAgg._sum.estimatedMinutes ?? 0,
        actual_minutes: estimateAgg._sum.actualMinutes ?? 0,
        variance_minutes: (estimateAgg._sum.actualMinutes ?? 0) - (estimateAgg._sum.estimatedMinutes ?? 0),
      },
    }
  },

  /**
   * Employee-wise work time. One grouped query for the counts and one for
   * the time — never a query per employee.
   */
  async byEmployee(session: Session, scope: Scope, f: ReportFilters = {}) {
    const where = await baseWhere(session, scope, f)
    const today = istToday()

    const [tasks, overdueRows, employees] = await Promise.all([
      prisma.task.findMany({
        where,
        select: { id: true, assignedEmployeeId: true, status: true, actualMinutes: true, estimatedMinutes: true },
      }),
      prisma.task.groupBy({
        by: ['assignedEmployeeId'],
        where: { ...where, dueDate: { lt: today, not: null }, status: { notIn: CLOSED } },
        _count: { _all: true },
      }),
      prisma.employee.findMany({
        where: { deletedAt: null },
        select: { id: true, fullName: true, employeeCode: true, department: { select: { name: true } } },
      }),
    ])

    const nameOf = new Map(employees.map((e) => [e.id, e]))
    const overdueOf = new Map(overdueRows.map((r) => [r.assignedEmployeeId, r._count._all]))
    const acc = new Map<string, {
      employee_id: string; employee_name: string; employee_code: string; department: string | null
      total: number; pending: number; in_progress: number; paused: number; completed: number; cancelled: number
      overdue: number; work_minutes: number; estimated_minutes: number
    }>()

    const inPeriod = await minutesInPeriod(tasks.map((t) => t.id), f)
    for (const row of tasks) {
      const id = row.assignedEmployeeId
      // Unassigned tasks belong to nobody's row (the Task module lists them).
      if (!id) continue
      if (!acc.has(id)) {
        const e = nameOf.get(id)
        acc.set(id, {
          employee_id: id,
          employee_name: e?.fullName ?? 'Unknown',
          employee_code: e?.employeeCode ?? '',
          department: e?.department?.name ?? null,
          total: 0, pending: 0, in_progress: 0, paused: 0, completed: 0, cancelled: 0,
          overdue: overdueOf.get(id) ?? 0, work_minutes: 0, estimated_minutes: 0,
        })
      }
      const r = acc.get(id)!
      const bucket = normaliseStatus(row.status)
      r.total += 1
      r[bucket] += 1
      r.work_minutes += inPeriod ? inPeriod.get(row.id) ?? 0 : row.actualMinutes
      r.estimated_minutes += row.estimatedMinutes ?? 0
    }

    return Array.from(acc.values())
      .map((r) => ({
        ...r,
        average_task_minutes: r.completed > 0 ? Math.round(r.work_minutes / r.completed) : 0,
        variance_minutes: r.estimated_minutes > 0 ? r.work_minutes - r.estimated_minutes : null,
      }))
      .sort((a, b) => b.work_minutes - a.work_minutes)
  },

  /** Client-wise or project-wise roll-up — the same shape, one grouping key. */
  async byDimension(session: Session, scope: Scope, dimension: 'client' | 'project', f: ReportFilters = {}) {
    const where = await baseWhere(session, scope, f)
    const key = dimension === 'client' ? 'clientId' : 'clientServiceId'
    const grouped = await prisma.task.findMany({
      where,
      select: { id: true, clientId: true, clientServiceId: true, status: true, actualMinutes: true, estimatedMinutes: true },
    })
    const inPeriod = await minutesInPeriod(grouped.map((t) => t.id), f)
    const ids = Array.from(new Set(grouped.map((g) => g[key]).filter((x): x is string => Boolean(x))))
    const labels = new Map<string, string>()
    if (dimension === 'client' && ids.length) {
      const rows = await prisma.client.findMany({ where: { id: { in: ids } }, select: { id: true, companyName: true } })
      for (const r of rows) labels.set(r.id, r.companyName)
    } else if (ids.length) {
      const rows = await prisma.clientService.findMany({
        where: { id: { in: ids } },
        select: { id: true, service: { select: { name: true } }, client: { select: { companyName: true } } },
      })
      for (const r of rows) labels.set(r.id, `${r.service.name} — ${r.client.companyName}`)
    }

    const acc = new Map<string, { id: string | null; label: string; total: number; completed: number; work_minutes: number; estimated_minutes: number }>()
    for (const g of grouped) {
      const id = g[key] ?? null
      const k = id ?? '__none__'
      if (!acc.has(k)) acc.set(k, { id, label: id ? labels.get(id) ?? 'Unknown' : 'Unassigned', total: 0, completed: 0, work_minutes: 0, estimated_minutes: 0 })
      const r = acc.get(k)!
      r.total += 1
      if (normaliseStatus(g.status) === 'completed') r.completed += 1
      r.work_minutes += inPeriod ? inPeriod.get(g.id) ?? 0 : g.actualMinutes
      r.estimated_minutes += g.estimatedMinutes ?? 0
    }
    return Array.from(acc.values()).sort((a, b) => b.work_minutes - a.work_minutes)
  },

  /**
   * Estimated vs actual, per completed task. Reported as a time comparison —
   * it is deliberately not framed as a performance score.
   */
  async estimatedVsActual(session: Session, scope: Scope, f: ReportFilters = {}) {
    // Tasks COMPLETED in the period, with their whole tracked time.
    const where = await baseWhere(session, scope, { ...f, from: undefined, to: undefined })
    const { start, end } = periodBounds(f)
    const rows = await prisma.task.findMany({
      where: {
        ...where, status: { in: STORED.completed }, estimatedMinutes: { not: null },
        ...(start || end ? { completedAt: { ...(start ? { gte: start } : {}), ...(end ? { lt: end } : {}) } } : {}),
      },
      select: {
        id: true, title: true, estimatedMinutes: true, actualMinutes: true, completedAt: true, priority: true,
        assignedEmployee: { select: { id: true, fullName: true } },
      },
      orderBy: { completedAt: 'desc' },
      take: 500,
    })
    const items = rows.map((r) => ({
      task_id: r.id,
      title: r.title,
      employee_id: r.assignedEmployee?.id ?? null,
      employee_name: r.assignedEmployee?.fullName ?? 'Unassigned',
      priority: r.priority,
      estimated_minutes: r.estimatedMinutes!,
      actual_minutes: r.actualMinutes,
      variance_minutes: r.actualMinutes - r.estimatedMinutes!,
      completed_at: r.completedAt?.toISOString() ?? null,
    }))
    return {
      items,
      totals: {
        count: items.length,
        estimated_minutes: items.reduce((s, r) => s + r.estimated_minutes, 0),
        actual_minutes: items.reduce((s, r) => s + r.actual_minutes, 0),
        under: items.filter((r) => r.variance_minutes < 0).length,
        over: items.filter((r) => r.variance_minutes > 0).length,
        on_estimate: items.filter((r) => r.variance_minutes === 0).length,
      },
      note: 'A time comparison between the estimate set at assignment and the tracked work time. It is not a performance rating.',
    }
  },

  /**
   * Work logged per calendar day, from the SESSIONS rather than the tasks —
   * so a task spanning three days shows up on all three.
   */
  async timesheet(session: Session, scope: Scope, f: ReportFilters = {}) {
    const scopeWhere = await taskScopeWhere(session, scope)
    const { start, end } = periodBounds(f)
    const sessions = await prisma.taskTimeSession.findMany({
      where: {
        endedAt: { not: null },
        ...(f.employeeId ? { employeeId: f.employeeId } : {}),
        ...(end ? { startedAt: { lt: end } } : {}),
        ...(start ? { endedAt: { gt: start } } : {}),
        task: { ...alive, ...scopeWhere },
      },
      select: {
        startedAt: true, endedAt: true, durationMinutes: true, employeeId: true,
        task: { select: { id: true, title: true } },
        employee: { select: { fullName: true } },
      },
      orderBy: { startedAt: 'asc' },
      take: 5000,
    })
    const byDay = new Map<string, { date: string; minutes: number; sessions: number; employees: Set<string> }>()
    // Split each session across the IST days it ran on, inside the period.
    const IST = 330 * 60_000
    const lo = start?.getTime() ?? -Infinity
    const hi = end?.getTime() ?? Infinity
    for (const s of sessions) {
      let a = Math.max(s.startedAt.getTime(), lo)
      const b = Math.min(s.endedAt!.getTime(), hi)
      while (a < b) {
        const dayStart = Math.floor((a + IST) / 86_400_000) * 86_400_000 - IST
        const stop = Math.min(b, dayStart + 86_400_000)
        const day = new Date(dayStart + IST).toISOString().slice(0, 10)
        if (!byDay.has(day)) byDay.set(day, { date: day, minutes: 0, sessions: 0, employees: new Set() })
        const d = byDay.get(day)!
        d.minutes += (stop - a) / 60_000
        d.sessions += 1
        d.employees.add(s.employeeId)
        a = stop
      }
    }
    for (const d of byDay.values()) d.minutes = Math.round(d.minutes)
    return {
      days: Array.from(byDay.values()).sort((x, y) => x.date.localeCompare(y.date)).map((d) => ({ date: d.date, minutes: d.minutes, sessions: d.sessions, employees: d.employees.size })),
      total_minutes: Array.from(byDay.values()).reduce((s, d) => s + d.minutes, 0),
    }
  },
}
