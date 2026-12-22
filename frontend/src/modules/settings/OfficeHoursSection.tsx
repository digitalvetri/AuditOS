/**
 * Settings → Office hours. The admin sets when the day starts and ends:
 * a check-in after start + grace is marked Late, a check-out before the end
 * is marked Left early. Applies from the next check-in / check-out (and to
 * corrections approved from now on); past days keep their status.
 */
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SectionShell } from './SectionShell';
import { settingsApi } from './api';
import { Button } from '@/components/Button';
import { Input } from '@/components/Input';
import { useToast } from '@/components/Toast';
import type { WorkSchedule } from '@/data/models';

const KEY = ['settings', 'work-schedules'] as const;

/** '09:30' + 15 → '9:45 AM'. */
function fmtTime(hhmm: string, plus = 0): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return hhmm;
  const t = Math.min(23 * 60 + 59, h * 60 + m + plus);
  const hh = Math.floor(t / 60);
  const mm = t % 60;
  return `${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
}

export function OfficeHoursSection() {
  const q = useQuery({ queryKey: KEY, queryFn: () => settingsApi.workSchedules.list() });
  const items = q.data?.items ?? [];
  return (
    <SectionShell title="Office hours" description="Check-in and check-out times for attendance. Late and Left early are marked against these.">
      {q.isLoading ? <p className="text-13 text-neutral-500">Loading…</p> : null}
      {q.error ? <p className="text-13 text-[#b91c1c]">{(q.error as Error).message}</p> : null}
      {items.map((s) => <ScheduleForm key={`${s.id}:${s.updated_at ?? ''}`} schedule={s} showName={items.length > 1} />)}
    </SectionShell>
  );
}

function ScheduleForm({ schedule, showName }: { schedule: WorkSchedule; showName: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [start, setStart] = useState(schedule.standard_start);
  const [end, setEnd] = useState(schedule.standard_end);
  const [grace, setGrace] = useState(String(schedule.late_grace_minutes ?? 15));
  const [halfDay, setHalfDay] = useState(String(schedule.half_day_hours));
  const [breakMin, setBreakMin] = useState(String(schedule.break_minutes));

  const save = useMutation({
    mutationFn: () => settingsApi.workSchedules.patch(schedule.id, {
      standard_start: start,
      standard_end: end,
      late_grace_minutes: Number(grace),
      half_day_hours: Number(halfDay),
      break_minutes: Number(breakMin),
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: KEY }); toast.push('success', 'Office hours saved.'); },
    onError: (e: Error) => toast.push('error', e.message),
  });

  const graceNum = Number(grace);
  const halfNum = Number(halfDay);
  const breakNum = Number(breakMin);
  const errors = {
    end: start && end && end <= start ? 'Must be after check-in time.' : null,
    grace: !Number.isInteger(graceNum) || graceNum < 0 || graceNum > 240 ? '0 to 240 minutes.' : null,
    halfDay: !(halfNum >= 1 && halfNum <= 12) ? '1 to 12 hours.' : null,
    breakMin: !Number.isInteger(breakNum) || breakNum < 0 || breakNum > 240 ? '0 to 240 minutes.' : null,
  };
  const valid = !!start && !!end && !Object.values(errors).some(Boolean);
  const dirty = start !== schedule.standard_start || end !== schedule.standard_end
    || graceNum !== (schedule.late_grace_minutes ?? 15) || halfNum !== schedule.half_day_hours || breakNum !== schedule.break_minutes;

  const onSubmit = (e: FormEvent) => { e.preventDefault(); if (valid && dirty) save.mutate(); };

  return (
    <form onSubmit={onSubmit} className="dash-card p-4 space-y-4" data-testid={`office-hours-${schedule.id}`}>
      {showName ? <h3 className="text-14 font-semibold text-neutral-900">{schedule.name}</h3> : null}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input label="Check-in time" type="time" required value={start} onChange={(e) => setStart(e.target.value)} data-testid="oh-start" />
        <Input label="Check-out time" type="time" required value={end} onChange={(e) => setEnd(e.target.value)} error={errors.end} data-testid="oh-end" />
        <Input label="Grace period (minutes)" type="number" min={0} max={240} step={1} value={grace} onChange={(e) => setGrace(e.target.value)} error={errors.grace} data-testid="oh-grace" />
        <Input label="Half day below (hours worked)" type="number" min={1} max={12} step={0.5} value={halfDay} onChange={(e) => setHalfDay(e.target.value)} error={errors.halfDay} data-testid="oh-halfday" />
        <Input label="Lunch break (minutes, deducted after 6h)" type="number" min={0} max={240} step={5} value={breakMin} onChange={(e) => setBreakMin(e.target.value)} error={errors.breakMin} data-testid="oh-break" />
      </div>

      {valid ? (
        <ul className="text-13 text-neutral-700 space-y-1 list-disc pl-5">
          <li>Checking in after <b>{fmtTime(start, graceNum)}</b> is marked <b>Late</b>.</li>
          <li>Checking out before <b>{fmtTime(end)}</b> is marked <b>Left early</b> (still a paid present day).</li>
          <li>Under <b>{halfNum} h</b> worked is a <b>Half day</b>; under 1 h is <b>Absent</b>.</li>
        </ul>
      ) : null}

      <div className="flex items-center gap-3">
        <Button variant="primary" type="submit" disabled={!valid || !dirty || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
        <p className="text-12 text-neutral-500">Applies from the next check-in. Past days keep their status.</p>
      </div>
    </form>
  );
}
