import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma, uid } from '../../../__tests__/helpers.js'
import { setupRoles } from '../../../../prisma/setup-roles.js'
import type { Session } from '../../../platform/auth.js'
import { dailyReport } from '../daily-report.js'

/**
 * Tasks → Daily report: per employee, one IST day. Minutes come from work
 * sessions clipped to the working day (attendance, else office hours); breaks and pauses are the gaps after a
 * session closed by Break / Pause, never work; a timer left on is flagged.
 */

const DAY = '2041-03-10'
const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+05:30`)
let orgId = ''
let wsId = ''

async function person(roleCode: string) {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: roleCode } })
  const emp = await prisma.employee.create({
    data: {
      organisationId: orgId, employeeCode: uid('DR'), firstName: 'D', lastName: roleCode, fullName: uid(`Daily ${roleCode}`),
      email: `${uid('dr')}@x.local`, joiningDate: '2040-01-01', status: 'active', workScheduleId: wsId,
    },
  })
  await prisma.user.create({ data: { organisationId: orgId, email: emp.email, passwordHash: 'x', roleId: role.id, employeeId: emp.id } })
  return emp
}

const admin = { userId: 'u', roleCode: 'hr_admin', employeeId: null, grants: [] } as unknown as Session

beforeAll(async () => {
  await setupRoles(prisma, { force: true })
  orgId = (await prisma.organisation.create({ data: { id: uid('org'), name: 'Firm' } })).id
  wsId = (await prisma.workSchedule.create({ data: { id: uid('ws'), organisationId: orgId, name: 'Std', standardStart: '09:30', standardEnd: '18:30' } })).id
})
afterAll(async () => { await prisma.$disconnect() })

describe('daily work report', () => {
  it('clips sessions to the working day, keeps breaks and pauses apart, and flags a timer left on', async () => {
    const intern = await person('intern')
    const gst = await prisma.task.create({ data: { assignedEmployeeId: intern.id, title: 'GSTR-1', status: 'completed', estimatedMinutes: 180, completedAt: at('16:00') } })
    const reco = await prisma.task.create({ data: { assignedEmployeeId: intern.id, title: 'Bank reco', status: 'in_progress' } })
    const s = (taskId: string, from: Date, to: Date | null, closedBy: string | null) =>
      prisma.taskTimeSession.create({ data: { taskId, employeeId: intern.id, startedAt: from, endedAt: to, durationMinutes: to ? Math.round((+to - +from) / 60000) : null, closedBy } })
    // Started the evening before: 00:00–01:00 is today, but before check-in.
    await s(gst.id, at('23:00', '2041-03-09'), at('01:00'), 'pause')
    await s(gst.id, at('10:00'), at('12:00'), 'break')   // break 12:00–12:45
    await s(gst.id, at('12:45'), at('16:00'), 'complete')
    // Started 09:00 and never paused.
    await s(reco.id, at('09:00'), null, null)
    await prisma.attendance.create({ data: { employeeId: intern.id, date: DAY, status: 'present', checkInAt: at('09:30'), checkOutAt: at('18:30') } })

    const now = at('23:30')
    const rep = await dailyReport(admin, 'organisation', DAY, now)
    const me = rep.employees.find((e) => e.employee_id === intern.id)!
    const g = me.tasks.find((t) => t.task_id === gst.id)!
    // 10:00–12:00 + 12:45–16:00 = 120 + 195; 00:00–01:00 is outside.
    expect(g.work_minutes).toBe(315)
    expect(g.outside_minutes).toBe(60)
    expect(g.sessions.map((x) => x.minutes)).toEqual([120, 195])
    expect(g.break_minutes).toBe(45)
    // Paused 01:00 until the next session at 10:00.
    expect(g.pause_minutes).toBe(540)
    expect(g.completed_today).toBe(true)
    const r = me.tasks.find((t) => t.task_id === reco.id)!
    expect(r.running).toBe(true)
    // On since 09:00: only check-in to check-out (09:30–18:30) counts.
    expect(r.work_minutes).toBe(9 * 60)
    expect(r.outside_minutes).toBe(30 + 5 * 60)
    expect(r.sessions[0]).toMatchObject({ started_at: at('09:30').toISOString(), ended_at: at('18:30').toISOString() })
    expect(r.left_running).toBe(true)
    expect(me.timer_warning).toBe(true)
    expect(me.working_on).toBe('Bank reco')
    expect(me.present_minutes).toBe(9 * 60)
    expect(me.tasks_completed).toBe(1)
  })

  it('uses office hours without attendance, and gives each day only its own share', async () => {
    const emp = await person('employee')
    const task = await prisma.task.create({ data: { assignedEmployeeId: emp.id, title: 'Bank entry', status: 'completed', completedAt: at('11:00') } })
    // Left on from 16:30 the day before until 11:00.
    await prisma.taskTimeSession.create({ data: { taskId: task.id, employeeId: emp.id, startedAt: at('16:30', '2041-03-09'), endedAt: at('11:00'), closedBy: 'complete' } })
    const day = async (d: string, now: Date) => (await dailyReport(admin, 'organisation', d, now)).employees.find((e) => e.employee_id === emp.id)!
    expect(await day('2041-03-09', at('20:00'))).toMatchObject({ work_minutes: 120, outside_minutes: 330, full_day_minutes: 480 })
    expect(await day(DAY, at('20:00'))).toMatchObject({ work_minutes: 90, outside_minutes: 570 })

    // Still running in office hours: counts up to now, with no end time.
    const live = await prisma.task.create({ data: { assignedEmployeeId: emp.id, title: 'IE code', status: 'in_progress' } })
    await prisma.taskTimeSession.create({ data: { taskId: live.id, employeeId: emp.id, startedAt: at('14:00') } })
    const t = (await day(DAY, at('14:30'))).tasks.find((x) => x.task_id === live.id)!
    expect(t).toMatchObject({ work_minutes: 30, outside_minutes: 0 })
    expect(t.sessions[0].ended_at).toBeNull()
  })

  it('lists people with no work, hides the Super Admin from others, and only shows the caller for self scope', async () => {
    const idle = await person('employee')
    const owner = await person('md')
    const rep = await dailyReport(admin, 'organisation', DAY, at('20:00'))
    const idleRow = rep.employees.find((e) => e.employee_id === idle.id)!
    expect(idleRow).toMatchObject({ work_minutes: 0, tasks: [], check_in: null })
    expect(rep.employees.some((e) => e.employee_id === owner.id)).toBe(false)

    const asOwner = await dailyReport({ ...admin, roleCode: 'md' } as Session, 'organisation', DAY, at('20:00'))
    expect(asOwner.employees.some((e) => e.employee_id === owner.id)).toBe(true)

    const self = await dailyReport({ ...admin, roleCode: 'employee', employeeId: idle.id } as Session, 'self', DAY, at('20:00'))
    expect(self.employees.map((e) => e.employee_id)).toEqual([idle.id])
  })

  it('returns nobody for a day in the future', async () => {
    const rep = await dailyReport(admin, 'organisation', '2041-03-12', at('20:00'))
    expect(rep.employees).toEqual([])
  })
})
