import { prisma } from '../../lib/prisma.js'
import { istDateOf } from '../../lib/dates.js'
import { DEFAULT_RULES } from '../../domain/attendanceStatus.js'
import { autoStopSession } from './engine.js'
import { notify } from './service.js'

/**
 * Task timers stop when the working day ends.
 *
 * The end is the check-out time on the employee's work schedule (Settings →
 * Office hours), read on every run, so a change by an admin applies at once.
 * The task is paused, not completed; Resume carries on as usual.
 *
 * A timer started (or resumed) AFTER the day ended is deliberate evening
 * work: it runs on, but never past midnight.
 */

const TICK_MS = 60_000
const DAY_MS = 86_400_000

/** When a session must stop, given the end time ('HH:mm' IST) and when that was last changed. */
export function stopTime(startedAt: Date, standardEnd: string, scheduleChangedAt?: Date | null): Date {
  const day = istDateOf(startedAt)
  const end = new Date(`${day}T${standardEnd}:00+05:30`)
  if (startedAt >= end) return new Date(new Date(`${day}T00:00:00+05:30`).getTime() + DAY_MS)
  // The end was moved earlier during that same day, after the new time had
  // passed: stop at the change, so work already done is not cut off.
  if (scheduleChangedAt && scheduleChangedAt > end && istDateOf(scheduleChangedAt) === day) {
    return scheduleChangedAt
  }
  return end
}

export async function stopTimersAfterHours(now = new Date()): Promise<number> {
  const open = await prisma.taskTimeSession.findMany({
    where: { endedAt: null },
    select: {
      id: true, startedAt: true, taskId: true, employeeId: true,
      task: { select: { title: true } },
      employee: { select: { workSchedule: { select: { standardEnd: true, updatedAt: true, deletedAt: true } } } },
    },
  })
  let stopped = 0
  for (const s of open) {
    const ws = s.employee.workSchedule
    const live = ws && !ws.deletedAt ? ws : null
    const at = stopTime(s.startedAt, live?.standardEnd ?? DEFAULT_RULES.standardEnd, live?.updatedAt)
    if (at > now) continue
    try {
      // False when the person paused or completed it in the meantime.
      if (!(await autoStopSession(s.id, at))) continue
      stopped += 1
      await notify(s.employeeId, {
        title: 'Task timer stopped',
        body: `${s.task.title}: working hours ended, so the timer was paused. Press Resume to continue.`,
        entityId: s.taskId,
      })
    } catch (e) {
      console.error('[task] auto-stop', s.id, e instanceof Error ? e.message : e)
    }
  }
  return stopped
}

/** At boot and every minute. A missed run still stops at the right time, not at "now". Off in tests. */
export function startTaskTimerStopScheduler(): void {
  if (process.env.NODE_ENV === 'test') return
  const tick = () => stopTimersAfterHours()
    .then((n) => { if (n) console.log(`[task] ${n} timer(s) stopped after working hours`) })
    .catch((e) => console.error('[task] auto-stop', e instanceof Error ? e.message : e))
  setTimeout(tick, 10_000).unref?.()
  setInterval(tick, TICK_MS).unref?.()
}
