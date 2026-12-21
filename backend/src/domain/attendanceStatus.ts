/**
 * Pure attendance status computation (§3). No I/O — reused by the check-in /
 * check-out handlers and the correction approver.
 *
 * The times come from the employee's work schedule, which an admin sets in
 * Settings → Office hours:
 *
 *   late:        check-in after  start + grace minutes  → Late
 *   early_leave: check-out before end                   → Left early
 *   half_day:    under the schedule's half-day hours worked
 *   absent:      under 1 worked hour
 *   break:       the schedule's break minutes, auto-deducted when the
 *                session exceeds 6h
 *
 * Precedence: absent > half_day > late > early_leave > present. One winning
 * status per row.
 */
import { compareHHMM, istTimeOf } from '../lib/dates.js'

export type AttendanceStatus =
  | 'present' | 'late' | 'early_leave' | 'absent' | 'half_day' | 'wfh'
  | 'on_leave' | 'missing_check_in' | 'missing_check_out'

/** The parts of a work schedule that decide a day's status. */
export interface AttendanceRules {
  /** Office check-in time, 'HH:mm' IST. */
  standardStart: string
  /** Office check-out time, 'HH:mm' IST. */
  standardEnd: string
  /** Minutes after standardStart before a check-in counts as late. */
  lateGraceMinutes: number
  halfDayHours: number
  breakMinutes: number
}

/** The rules before office hours were editable: 09:30 + 15 min grace = late after 09:45. */
export const DEFAULT_RULES: AttendanceRules = {
  standardStart: '09:30',
  standardEnd: '18:30',
  lateGraceMinutes: 15,
  halfDayHours: 4,
  breakMinutes: 60,
}

const ABSENT_HOURS = 1
const BREAK_APPLIES_AFTER_MIN = 6 * 60

export interface StatusResult {
  status: AttendanceStatus
  workedMinutes: number
  breakMinutes: number
}

/** 'HH:mm' plus minutes, clamped to the same day. */
function addMinutesHHMM(hhmm: string, minutes: number): string {
  const [h, m] = hhmm.split(':').map(Number)
  const total = Math.min(23 * 60 + 59, Math.max(0, h * 60 + m + minutes))
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

function isLate(checkInAt: string | Date, rules: AttendanceRules): boolean {
  return compareHHMM(istTimeOf(checkInAt), addMinutesHHMM(rules.standardStart, rules.lateGraceMinutes)) > 0
}

export function computeCheckOutStatus(
  checkInAt: string | Date,
  checkOutAt: string | Date,
  rules: AttendanceRules = DEFAULT_RULES,
): StatusResult {
  const rawMin = Math.max(
    0,
    Math.round((new Date(checkOutAt).getTime() - new Date(checkInAt).getTime()) / 60_000),
  )
  const breakMinutes = rawMin > BREAK_APPLIES_AFTER_MIN ? rules.breakMinutes : 0
  const workedMinutes = Math.max(0, rawMin - breakMinutes)
  const workedHours = workedMinutes / 60
  const leftEarly = compareHHMM(istTimeOf(checkOutAt), rules.standardEnd) < 0

  let status: AttendanceStatus
  if (workedHours < ABSENT_HOURS) status = 'absent'
  else if (workedHours < rules.halfDayHours) status = 'half_day'
  else if (isLate(checkInAt, rules)) status = 'late'
  else if (leftEarly) status = 'early_leave'
  else status = 'present'

  return { status, workedMinutes, breakMinutes }
}

export function computeCheckInStatus(
  checkInAt: string | Date,
  rules: AttendanceRules = DEFAULT_RULES,
): AttendanceStatus {
  return isLate(checkInAt, rules) ? 'late' : 'present'
}
