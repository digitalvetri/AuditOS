/**
 * /workstation/tasks/daily-report — one card per employee for one day: their
 * tasks by client, when they worked on each and for how long. Only time in the
 * working day counts; timer time outside it is noted apart. The page's own link (no ?date) always opens on today, so it can be
 * sent to Admins once and opened every day; it is behind their login.
 * Figures come from the server (backend task/daily-report.ts).
 */
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, ChevronLeft, ChevronRight, Link2 } from 'lucide-react';
import { PageHeader, QueryState } from '@/modules/workstation/components';
import { tasksApi, formatMinutes, type DailyEmployee } from '@/modules/workstation/tasks/api';
import { useToast } from '@/components/Toast';
import { istToday } from '@/lib/dates';

const dayTime = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
const longDate = (d: string) =>
  new Date(`${d}T00:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const shift = (d: string, days: number) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
};
const STATUS: Record<string, string> = {
  pending: 'Pending', in_progress: 'In progress', paused: 'Paused', completed: 'Completed', cancelled: 'Cancelled',
};

const th = 'px-3 py-2 text-left text-12 font-medium text-neutral-500 whitespace-nowrap';
const td = 'px-3 py-2 text-13 text-neutral-800 align-top';
const num = `${td} text-right tabular-nums whitespace-nowrap`;

export function DailyReportPage({ standalone = false }: { standalone?: boolean }) {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const today = istToday();
  const date = params.get('date') ?? today;
  const isToday = date === today;
  const [search, setSearch] = useState('');
  const [onlyWorked, setOnlyWorked] = useState(false);

  const q = useQuery({
    queryKey: ['tasks', 'daily-report', date],
    queryFn: () => tasksApi.daily(date),
    // Today's page keeps itself current while it is open.
    refetchInterval: isToday ? 60_000 : false,
  });

  const go = (d: string) => setParams(d === today ? {} : { date: d });
  const copy = async (withDate: boolean) => {
    const url = `${window.location.origin}/daily-report${withDate ? `?date=${date}` : ''}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.push('success', withDate ? `Link to ${longDate(date)} copied.` : 'Link copied. It always opens on the current day.');
    } catch {
      toast.push('error', `Copy this link: ${url}`);
    }
  };

  return (
    <div data-testid="daily-report" className={standalone ? 'max-w-[1400px] mx-auto' : 'max-w-[1400px]'}>
      {standalone ? null : (
        <Link to="/workstation/tasks/reports" className="inline-flex items-center gap-1 text-13 text-neutral-500 hover:text-neutral-900 mb-3">
          <ArrowLeft size={14} strokeWidth={1.75} /> Task reports
        </Link>
      )}
      <PageHeader
        title="Daily work report"
        subtitle={<>{longDate(date)}{isToday ? ' · today, refreshes every minute' : ''}</>}
        action={
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => copy(false)} data-testid="daily-report-copy"
              className="h-8 px-3 inline-flex items-center gap-1.5 text-13 rounded border border-neutral-300 bg-white hover:bg-neutral-50">
              <Link2 size={14} /> Copy link (always today)
            </button>
            {!isToday ? (
              <button type="button" onClick={() => copy(true)}
                className="h-8 px-3 inline-flex items-center gap-1.5 text-13 rounded border border-neutral-300 bg-white hover:bg-neutral-50">
                <Link2 size={14} /> Copy link to this day
              </button>
            ) : null}
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <button type="button" aria-label="Previous day" onClick={() => go(shift(date, -1))}
          className="h-8 w-8 inline-flex items-center justify-center rounded border border-neutral-300 bg-white hover:bg-neutral-50"><ChevronLeft size={15} /></button>
        <input type="date" aria-label="Date" value={date} max={today} onChange={(e) => e.target.value && go(e.target.value)}
          className="h-8 px-2 text-13 bg-white border border-neutral-300 rounded" data-testid="daily-report-date" />
        <button type="button" aria-label="Next day" onClick={() => go(shift(date, 1))} disabled={isToday}
          className="h-8 w-8 inline-flex items-center justify-center rounded border border-neutral-300 bg-white hover:bg-neutral-50 disabled:opacity-40"><ChevronRight size={15} /></button>
        {!isToday ? <button type="button" onClick={() => go(today)} className="h-8 px-3 text-13 rounded border border-neutral-300 bg-white hover:bg-neutral-50">Today</button> : null}
        <input type="search" placeholder="Search employee" value={search} onChange={(e) => setSearch(e.target.value)}
          className="h-8 px-2 text-13 bg-white border border-neutral-300 rounded ml-auto w-[220px]" />
        <label className="flex items-center gap-1.5 text-13 text-neutral-700">
          <input type="checkbox" checked={onlyWorked} onChange={(e) => setOnlyWorked(e.target.checked)} /> Only people who worked
        </label>
      </div>

      <QueryState query={q}>
        {(data) => <ReportBody employees={data.employees} search={search} onlyWorked={onlyWorked} isToday={isToday} />}
      </QueryState>
    </div>
  );
}

function ReportBody({ employees, search, onlyWorked }: { employees: DailyEmployee[]; search: string; onlyWorked: boolean; isToday: boolean }) {
  // Only tasks with time worked that day, or finished that day.
  const rows = useMemo(() => employees
    .filter((e) => !search.trim() || e.name.toLowerCase().includes(search.trim().toLowerCase()))
    .map((e) => ({ ...e, tasks: e.tasks.filter((t) => t.work_minutes > 0 || t.outside_minutes > 0 || t.completed_today) }))
    .filter((e) => !onlyWorked || e.tasks.length > 0)
    .sort((a, b) => b.work_minutes - a.work_minutes || a.name.localeCompare(b.name)), [employees, search, onlyWorked]);
  const total = employees.reduce((n, e) => n + e.work_minutes, 0);
  const worked = employees.filter((e) => e.work_minutes > 0).length;

  return (
    <div className="space-y-3">
      <p className="text-13 text-neutral-600">
        <b className="text-neutral-900">{worked}</b> of {employees.length} employees worked on tasks ·
        total <b className="text-neutral-900">{formatMinutes(total)}</b>
        <span className="block text-12 text-neutral-500">Counts task time between check-in and check-out, or office hours when either is missing.</span>
      </p>
      {rows.length === 0 ? <p className="text-13 text-neutral-500">No one matches.</p> : (
        <div className="bg-white border border-neutral-200 rounded-lg overflow-x-auto">
          <table className="w-full">
            <thead className="border-b border-neutral-200 bg-neutral-50">
              <tr>
                <th className={th}>Employee</th>
                <th className={th}>Client</th>
                <th className={th}>Task</th>
                <th className={th}>Worked at</th>
                <th className={`${th} text-right`}>Time spent</th>
                <th className={th}>Status</th>
              </tr>
            </thead>
            {rows.map((e) => <EmployeeRows key={e.employee_id} e={e} />)}
          </table>
        </div>
      )}
    </div>
  );
}

function EmployeeRows({ e }: { e: DailyEmployee }) {
  const n = Math.max(1, e.tasks.length);
  const name = (
    <td className={`${td} font-medium text-neutral-900 whitespace-nowrap`} rowSpan={n + (e.tasks.length > 0 ? 1 : 0)}>
      {e.name}
      <div className="text-12 font-normal text-neutral-500">{e.role ?? e.code}</div>
    </td>
  );
  return (
    <tbody className="border-b-2 border-neutral-100 last:border-b-0" data-testid={`daily-employee-${e.code}`}>
      {e.tasks.length === 0 ? (
        <tr>
          {name}
          <td className={`${td} text-neutral-400`} colSpan={5}>No task time recorded</td>
        </tr>
      ) : e.tasks.map((t, i) => (
        <tr key={t.task_id} className="border-b border-neutral-50">
          {i === 0 ? name : null}
          <td className={td}>{t.client ?? '—'}</td>
          <td className={`${td} max-w-[320px]`}>
            <Link to={`/workstation/tasks/${t.task_id}`} className="text-primary hover:underline">{t.title}</Link>
          </td>
          <td className={`${td} whitespace-nowrap text-neutral-600`}>
            {t.sessions.length === 0 ? '—' : t.sessions.map((s) => (
              <div key={s.started_at}>{clock(s.started_at)} – {s.ended_at ? clock(s.ended_at) : 'now'}</div>
            ))}
          </td>
          <td className={`${num} font-medium`}>
            {formatMinutes(t.work_minutes)}
            {t.left_running ? (
              <span className="ml-1 inline-flex align-middle text-amber-600" title={t.running_since ? `Timer left running since ${dayTime(t.running_since)}.` : 'Timer left running'}>
                <AlertTriangle size={13} />
              </span>
            ) : null}
            {t.outside_minutes > 0 ? (
              <div className="text-12 font-normal text-amber-700" title="The timer ran outside check-in to check-out (or office hours). Not counted here; still in the task's total.">
                +{formatMinutes(t.outside_minutes)} outside hours
              </div>
            ) : null}
          </td>
          <td className={`${td} whitespace-nowrap`}>
            {t.running ? <span className="text-emerald-700">Working now</span> : t.completed_today ? 'Completed' : STATUS[t.status] ?? t.status}
          </td>
        </tr>
      ))}
      {e.tasks.length > 0 ? (
        <tr className="bg-neutral-50/60">
          <td className={`${td} text-right text-12 text-neutral-500`} colSpan={3}>Total</td>
          <td className={`${num} font-semibold`}>
            {formatMinutes(e.work_minutes)} <span className="font-normal text-neutral-500">of {formatMinutes(e.full_day_minutes)}</span>
          </td>
          <td className={td} />
        </tr>
      ) : null}
    </tbody>
  );
}
