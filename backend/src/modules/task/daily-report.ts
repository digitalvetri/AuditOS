import type { Prisma } from '@prisma/client'
import { prisma, alive } from '../../lib/prisma.js'
import type { Session } from '../../platform/auth.js'
import type { Scope } from '../../platform/rbac/matrix.js'
import { taskScopeWhere } from './service.js'
import { normaliseStatus } from './engine.js'
import { DEFAULT_RULES } from '../../domain/attendanceStatus.js'

/**
 * DAILY WORK REPORT — Tasks → Daily report (/workstation/tasks/daily-report).
 *
 * One card per employee for one IST calendar day: their attendance, the
 * tasks they worked on and the minutes of each, breaks and pauses apart.
 * Admins are sent the page's link; it opens on today, behind their login.
 *
 * Minutes come from TaskTimeSession, clipped to the person's WORKING DAY:
 * check-in to check-out, or the office hours (Settings → Office hours) where
 * either is missing. A timer left on overnight therefore adds nothing to
 * work_minutes; that time is reported apart as outside_minutes, so real
 * evening work stays visible. Only this report clips to the working day: the
 * task's own total, used for billing, is untouched. A session
 * still open counts up to now and is marked running, since this page is
 * read during the day. Break and pause are the gaps after a session closed
 * by Break or Pause, up to the next session (or now / the day's end); they
 * are never work.
 */

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** An open session older than this is flagged as a timer probably left on. */
const LEFT_RUNNING = 10 * 60 * MINUTE

export interface DailyTask {
  task_id: string
  title: string
  client: string | null
  service: string | null
  status: string
  /** Inside the working day. */
  work_minutes: number
  /** Timer time that day outside the working day. Not in work_minutes. */
  outside_minutes: number
  break_minutes: number
  pause_minutes: number
  /** The counted stretches, clipped to the working day. ended_at null = still going. */
  sessions: { started_at: string; ended_at: string | null; minutes: number; closed_by: string | null }[]
  running: boolean
  /** When the open session started, if running. */
  running_since: string | null
  /** Running for more than 10 hours: most likely a timer left on. */
  left_running: boolean
  completed_today: boolean
  estimated_minutes: number | null
  /** All work on the task so far (every day), for estimate comparison. */
  total_minutes: number
}

export interface DailyEmployee {
  employee_id: string
  name: string
  code: string
  role: string | null
  check_in: string | null
  check_out: string | null
  /** Check-in to check-out (or now, today). Null when not checked in. */
  present_minutes: number | null
  /** A full day's hours on their work schedule, in minutes. */
  full_day_minutes: number
  work_minutes: number
  outside_minutes: number
  break_minutes: number
  pause_minutes: number
  tasks_worked: number
  tasks_completed: number
  /** The task being worked right now, if any. */
  working_on: string | null
  /** A task timer left running (over 10 hours): its minutes are likely wrong. */
  timer_warning: boolean
  tasks: DailyTask[]
}

/** IST midnight of a 'YYYY-MM-DD' day. */
const istStart = (date: string) => new Date(`${date}T00:00:00+05:30`)
const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))
const mins = (ms: number) => Math.round(ms / MINUTE)

export async function dailyReport(session: Session, scope: Scope, date: string, now = new Date()) {
  const start = istStart(date).getTime()
  const end = Math.min(start + DAY, now.getTime())
  const isFuture = start > now.getTime()

  // Who appears: everyone the caller may see work for, working or not, so an
  // idle day shows too. Owners kept out of HR are left out.
  const employeeWhere: Prisma.EmployeeWhereInput = {
    deletedAt: null,
    excludeFromHr: false,
    status: { notIn: ['inactive', 'exited', 'terminated'] },
    joiningDate: { lte: date },
    // The Super Admin's activity is hidden from everyone but a Super Admin.
    ...(session.roleCode === 'md' ? {} : { NOT: { user: { role: { code: 'md' } } } }),
  }
  if (scope === 'department') {
    const me = session.employeeId
      ? await prisma.employee.findUnique({ where: { id: session.employeeId }, select: { departmentId: true } })
      : null
    employeeWhere.departmentId = me?.departmentId ?? '__none__'
  } else if (scope === 'self') {
    employeeWhere.id = session.employeeId ?? '__none__'
  }
  const employees = await prisma.employee.findMany({
    where: employeeWhere,
    orderBy: { fullName: 'asc' },
    select: { id: true, fullName: true, employeeCode: true, user: { select: { role: { select: { name: true } } } },
      workSchedule: { select: { standardStart: true, standardEnd: true, fullDayHours: true } },
    },
  })
  const ids = employees.map((e) => e.id)
  if (isFuture || !ids.length) return { date, generated_at: now.toISOString(), employees: [] as DailyEmployee[] }

  const taskWhere: Prisma.TaskWhereInput = { ...alive, ...(await taskScopeWhere(session, scope)) }
  const [sessions, completed, attendance] = await Promise.all([
    // Every session touching the day, plus the next one after a break or
    // pause (to know when the gap ended).
    prisma.taskTimeSession.findMany({
      where: {
        employeeId: { in: ids },
        startedAt: { lt: new Date(start + DAY) },
        OR: [{ endedAt: null }, { endedAt: { gt: new Date(start) } }],
        task: taskWhere,
      },
      orderBy: { startedAt: 'asc' },
      include: {
        task: {
          select: {
            id: true, title: true, status: true, estimatedMinutes: true, actualMinutes: true, assignedEmployeeId: true, completedAt: true,
            client: { select: { companyName: true } },
            clientService: { select: { service: { select: { name: true } } } },
          },
        },
      },
    }),
    // Finished that day, even if no time was logged on it that day.
    prisma.task.findMany({
      where: { ...taskWhere, assignedEmployeeId: { in: ids }, completedAt: { gte: new Date(start), lt: new Date(start + DAY) } },
      select: {
        id: true, title: true, status: true, estimatedMinutes: true, actualMinutes: true, assignedEmployeeId: true, completedAt: true,
        client: { select: { companyName: true } },
        clientService: { select: { service: { select: { name: true } } } },
      },
    }),
    prisma.attendance.findMany({ where: { employeeId: { in: ids }, date }, select: { employeeId: true, checkInAt: true, checkOutAt: true } }),
  ])

  // The session after each one, per task and person, to end break/pause gaps.
  const nextStart = new Map<string, number>()
  const laterSessions = await prisma.taskTimeSession.findMany({
    where: { taskId: { in: [...new Set(sessions.map((s) => s.taskId))] }, startedAt: { gte: new Date(start) } },
    select: { taskId: true, employeeId: true, startedAt: true },
    orderBy: { startedAt: 'asc' },
  })
  for (const s of sessions) {
    if (!s.endedAt) continue
    const next = laterSessions.find((l) => l.taskId === s.taskId && l.employeeId === s.employeeId && l.startedAt >= s.endedAt!)
    if (next) nextStart.set(s.id, next.startedAt.getTime())
  }

  type TaskInfo = (typeof completed)[number]
  const blank = (t: TaskInfo): DailyTask => ({
    task_id: t.id, title: t.title, client: t.client?.companyName ?? null, service: t.clientService?.service.name ?? null,
    status: normaliseStatus(t.status), work_minutes: 0, outside_minutes: 0, break_minutes: 0, pause_minutes: 0, sessions: [], running: false,
    running_since: null, left_running: false,
    completed_today: !!t.completedAt && t.completedAt.getTime() >= start && t.completedAt.getTime() < start + DAY,
    estimated_minutes: t.estimatedMinutes, total_minutes: t.actualMinutes,
  })

  const att = new Map(attendance.map((a) => [a.employeeId, a]))
  // Each person's working day, in ms, never past the day or now.
  const clock = (hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`).getTime()
  const workingDay = new Map(employees.map((e) => {
    const a = att.get(e.id)
    const from = a?.checkInAt?.getTime() ?? clock(e.workSchedule?.standardStart ?? DEFAULT_RULES.standardStart)
    const to = a?.checkOutAt?.getTime() ?? clock(e.workSchedule?.standardEnd ?? DEFAULT_RULES.standardEnd)
    return [e.id, { from: Math.max(from, start), to: Math.min(to, end) }] as const
  }))

  const byEmployee = new Map<string, Map<string, DailyTask>>(ids.map((id) => [id, new Map()]))
  for (const s of sessions) {
    const tasks = byEmployee.get(s.employeeId)
    if (!tasks) continue
    const row = tasks.get(s.taskId) ?? blank(s.task)
    tasks.set(s.taskId, row)
    const s0 = s.startedAt.getTime()
    const s1 = s.endedAt ? s.endedAt.getTime() : now.getTime()
    const day = workingDay.get(s.employeeId)!
    const worked = overlap(s0, s1, day.from, day.to)
    row.work_minutes += mins(worked)
    row.outside_minutes += mins(overlap(s0, s1, start, end) - worked)
    if (worked > 0) {
      const stillGoing = !s.endedAt && day.to === now.getTime()
      row.sessions.push({
        started_at: new Date(Math.max(s0, day.from)).toISOString(),
        ended_at: stillGoing ? null : new Date(Math.min(s1, day.to)).toISOString(),
        minutes: mins(worked), closed_by: s.closedBy,
      })
    }
    if (!s.endedAt) {
      row.running = true
      row.running_since = s.startedAt.toISOString()
      row.left_running = now.getTime() - s0 > LEFT_RUNNING
    }
    if (s.endedAt && (s.closedBy === 'break' || s.closedBy === 'pause')) {
      // Still paused: the gap runs to now (or the day's end).
      const gapEnd = nextStart.get(s.id) ?? (row.status === 'paused' ? end : s1)
      const gap = mins(overlap(s1, gapEnd, start, end))
      if (s.closedBy === 'break') row.break_minutes += gap
      else row.pause_minutes += gap
    }
  }
  for (const t of completed) {
    const tasks = t.assignedEmployeeId ? byEmployee.get(t.assignedEmployeeId) : null
    if (tasks && !tasks.has(t.id)) tasks.set(t.id, blank(t))
  }

  const out: DailyEmployee[] = employees.map((e) => {
    const tasks = [...(byEmployee.get(e.id)?.values() ?? [])].sort((a, b) => b.work_minutes - a.work_minutes)
    const a = att.get(e.id)
    const inAt = a?.checkInAt?.getTime() ?? null
    const outAt = a?.checkOutAt?.getTime() ?? (inAt ? end : null)
    const sum = (k: 'work_minutes' | 'outside_minutes' | 'break_minutes' | 'pause_minutes') => tasks.reduce((n, t) => n + t[k], 0)
    return {
      employee_id: e.id,
      name: e.fullName,
      code: e.employeeCode,
      role: e.user?.role.name ?? null,
      check_in: a?.checkInAt?.toISOString() ?? null,
      check_out: a?.checkOutAt?.toISOString() ?? null,
      present_minutes: inAt && outAt ? mins(Math.max(0, outAt - inAt)) : null,
      full_day_minutes: Math.round((e.workSchedule?.fullDayHours ?? 8) * 60),
      work_minutes: sum('work_minutes'),
      outside_minutes: sum('outside_minutes'),
      break_minutes: sum('break_minutes'),
      pause_minutes: sum('pause_minutes'),
      tasks_worked: tasks.filter((t) => t.work_minutes > 0).length,
      tasks_completed: tasks.filter((t) => t.completed_today).length,
      working_on: tasks.find((t) => t.running)?.title ?? null,
      timer_warning: tasks.some((t) => t.left_running),
      tasks,
    }
  })
  return { date, generated_at: now.toISOString(), employees: out }
}
