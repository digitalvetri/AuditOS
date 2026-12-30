import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prisma, uid } from '../../../__tests__/helpers.js'
import { stopTime, stopTimersAfterHours } from '../office-hours-stop.js'

/** Task timers stop at the schedule's check-out time, whatever the admin sets it to. */

const DAY = '2042-03-10'
const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+05:30`)
let orgId = ''

beforeAll(async () => { orgId = (await prisma.organisation.create({ data: { id: uid('org'), name: 'Firm' } })).id })
afterAll(async () => { await prisma.$disconnect() })

async function running(end: string, startedAt: Date) {
  const ws = await prisma.workSchedule.create({ data: { id: uid('ws'), organisationId: orgId, name: 'S', standardStart: '09:30', standardEnd: end } })
  const emp = await prisma.employee.create({
    data: {
      organisationId: orgId, employeeCode: uid('OH'), firstName: 'O', lastName: 'H', fullName: uid('Office'),
      email: `${uid('oh')}@x.local`, joiningDate: '2040-01-01', status: 'active', workScheduleId: ws.id,
    },
  })
  const task = await prisma.task.create({ data: { assignedEmployeeId: emp.id, title: 'Entry', status: 'in_progress', startedAt } })
  await prisma.taskTimeSession.create({ data: { taskId: task.id, employeeId: emp.id, startedAt } })
  const read = () => prisma.task.findUniqueOrThrow({ where: { id: task.id }, include: { sessions: true, auditLogs: true } })
  return { ws, read }
}

describe('timers stop after working hours', () => {
  it('pauses at the end time, even when the run is late, and only once', async () => {
    const a = await running('18:30', at('16:30'))
    await stopTimersAfterHours(at('18:29'))
    expect((await a.read()).status).toBe('in_progress')

    await stopTimersAfterHours(at('11:00', '2042-03-11'))
    const t = await a.read()
    expect(t).toMatchObject({ status: 'paused', actualMinutes: 120 })
    expect(t.sessions[0]).toMatchObject({ endedAt: at('18:30'), durationMinutes: 120, closedBy: 'office_hours' })
    await stopTimersAfterHours(at('11:01', '2042-03-11'))
    expect((await a.read()).auditLogs).toHaveLength(1)
  })

  it('follows the hours when the admin changes them', async () => {
    const a = await running('18:30', at('16:30'))
    await prisma.workSchedule.update({ where: { id: a.ws.id }, data: { standardEnd: '20:00' } })
    await stopTimersAfterHours(at('19:00'))
    expect((await a.read()).status).toBe('in_progress')
    await stopTimersAfterHours(at('20:00'))
    expect((await a.read()).actualMinutes).toBe(210)
  })

  it('lets evening work run to midnight, and keeps work done before a same-day change', () => {
    expect(stopTime(at('19:00'), '18:30')).toEqual(at('00:00', '2042-03-11'))
    expect(stopTime(at('16:00'), '17:00', at('18:00'))).toEqual(at('18:00'))
    expect(stopTime(at('16:00'), '17:00', at('10:00'))).toEqual(at('17:00'))
    expect(stopTime(at('16:00'), '17:00', at('10:00', '2042-03-12'))).toEqual(at('17:00'))
  })
})
