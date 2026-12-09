import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { workstationApi } from '@/modules/workstation/api';
import { FilterBar, PageHeader, QueryState, Select, statusMeta } from '@/modules/workstation/components';
import type { ServiceCatalogItem, TeamGridResponse } from '@/modules/workstation/types';
import { Avatar } from '@/components/viz';

/**
 * TEAM GRID (§7.4 + §7.1).
 *
 * One row per employee, one column per service status, counts in the cells.
 * A total column and an overdue flag live on the right; a totals row on the
 * bottom. Every count cell is a link to the Services page filtered by that
 * employee and status, so the grid is a decision surface, not a report.
 *
 * Scope rules come from the same permissions as the Services list — admins
 * see the whole firm, staff see a one-row grid of themselves.
 */
export function TeamPage() {
  const [params, setParams] = useSearchParams();
  const serviceId = params.get('service_id') ?? '';
  const due = params.get('due') ?? '';

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };

  const grid = useQuery({
    queryKey: ['workstation', 'team-grid', { serviceId, due }],
    queryFn: () => workstationApi.teamGrid({
      service_id: serviceId,
      due: (due || undefined) as 'overdue' | 'soon' | undefined,
    }),
  });
  const catalog = useQuery({ queryKey: ['workstation', 'catalog'], queryFn: workstationApi.serviceCatalog });

  return (
    <div className="m-page max-w-[1400px]">
      <PageHeader
        title="Team"
        subtitle="Who has what on their plate, by status. Click any count to drill into those services."
      />

      <FilterBar>
        <Select
          label="Service type" value={serviceId} onChange={(v) => setParam('service_id', v)}
          options={(catalog.data?.items ?? []).map((s: ServiceCatalogItem) => ({ value: s.id, label: s.name }))}
        />
        <Select
          label="Due date" value={due} onChange={(v) => setParam('due', v)}
          options={[
            { value: 'overdue', label: 'Overdue' },
            { value: 'soon', label: 'Due in 7 days' },
          ]}
          allLabel="Any"
        />
      </FilterBar>

      <QueryState query={grid} empty="Nobody has any open work matching these filters.">
        {(data: TeamGridResponse) => <Grid data={data} serviceId={serviceId} due={due} />}
      </QueryState>

      {grid.data ? (
        <p className="text-12 text-neutral-500 mt-3">
          {grid.data.rows.length} employee{grid.data.rows.length === 1 ? '' : 's'} ·{' '}
          {grid.data.grand_total} service{grid.data.grand_total === 1 ? '' : 's'}
          {grid.data.grand_overdue > 0 ? <> · <span className="text-red-600 font-medium">{grid.data.grand_overdue} overdue</span></> : null}
          {' · '}
          {grid.data.scope === 'self' ? 'you only — ask an Operations Manager to widen your access' : 'every active employee'}
        </p>
      ) : null}
    </div>
  );
}

function Grid({ data, serviceId, due }: { data: TeamGridResponse; serviceId: string; due: string }) {
  // The drill-in link hands the Services page the exact filters the grid is
  // showing, plus whichever cell was clicked. `forceDue` lets the Overdue
  // column override the active `due` filter — "see the overdue bucket" is
  // distinct from "see this cell under the current filter".
  const servicesLink = (opts: { employee_id?: string; status?: string; forceDue?: 'overdue' | 'soon' }) => {
    const sp = new URLSearchParams();
    if (opts.employee_id) sp.set('employee_id', opts.employee_id);
    if (opts.status) sp.set('status', opts.status);
    if (serviceId) sp.set('service_id', serviceId);
    const effectiveDue = opts.forceDue ?? due;
    if (effectiveDue) sp.set('due', effectiveDue);
    const s = sp.toString();
    return `/workstation/services${s ? `?${s}` : ''}`;
  };

  return (
    <section className="bg-white border border-neutral-200 rounded-lg overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-13">
          <thead>
            <tr className="bg-neutral-50 border-b border-neutral-200">
              <th className="text-left font-medium text-neutral-600 px-4 py-2.5 sticky left-0 bg-neutral-50 z-10">Employee</th>
              {data.statuses.map((s) => {
                const meta = statusMeta(s);
                return (
                  <th key={s} className="text-right font-medium text-neutral-600 px-3 py-2.5 whitespace-nowrap">
                    {meta.label}
                  </th>
                );
              })}
              <th className="text-right font-medium text-neutral-600 px-3 py-2.5">Total</th>
              <th className="text-right font-medium text-neutral-600 px-3 py-2.5">Overdue</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.employee_id || 'unassigned'} className="border-b border-neutral-100 hover:bg-neutral-50/60 transition-colors">
                <td className="px-4 py-2.5 sticky left-0 bg-white z-10">
                  <div className="flex items-center gap-2 min-w-[180px]">
                    {r.employee_id ? <Avatar name={r.full_name} size={28} /> : <span className="h-7 w-7 rounded-full bg-neutral-100 inline-flex items-center justify-center text-11 text-neutral-500">?</span>}
                    <div className="min-w-0">
                      <div className="text-13 font-medium text-neutral-900 truncate">{r.full_name}</div>
                      <div className="text-11 text-neutral-500 truncate">
                        {r.employee_code}{r.employee_code && r.designation ? ' · ' : ''}{r.designation}
                      </div>
                    </div>
                  </div>
                </td>
                {data.statuses.map((s) => {
                  const n = r.counts[s] ?? 0;
                  return (
                    <td key={s} className="text-right px-3 py-2.5 tabular-nums">
                      {n > 0 ? (
                        <Link
                          to={servicesLink({ employee_id: r.employee_id, status: s })}
                          className="text-neutral-900 hover:text-primary hover:underline font-medium"
                        >
                          {n}
                        </Link>
                      ) : (
                        <span className="text-neutral-300">0</span>
                      )}
                    </td>
                  );
                })}
                <td className="text-right px-3 py-2.5 tabular-nums font-semibold">
                  {r.total > 0 ? (
                    <Link to={servicesLink({ employee_id: r.employee_id })} className="text-neutral-900 hover:text-primary hover:underline">
                      {r.total}
                    </Link>
                  ) : (
                    <span className="text-neutral-300">0</span>
                  )}
                </td>
                <td className="text-right px-3 py-2.5 tabular-nums">
                  {r.overdue > 0 ? (
                    <Link
                      to={servicesLink({ employee_id: r.employee_id, forceDue: 'overdue' })}
                      className="text-red-600 font-semibold hover:underline"
                    >
                      {r.overdue}
                    </Link>
                  ) : (
                    <span className="text-neutral-300">0</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          {data.rows.length > 1 ? (
            <tfoot>
              <tr className="bg-neutral-50 border-t-2 border-neutral-200">
                <td className="px-4 py-2.5 font-semibold text-neutral-700 sticky left-0 bg-neutral-50 z-10">Total</td>
                {data.statuses.map((s) => (
                  <td key={s} className="text-right px-3 py-2.5 tabular-nums font-semibold text-neutral-700">
                    {data.totals[s] ?? 0}
                  </td>
                ))}
                <td className="text-right px-3 py-2.5 tabular-nums font-semibold text-neutral-900">{data.grand_total}</td>
                <td className="text-right px-3 py-2.5 tabular-nums font-semibold text-red-600">{data.grand_overdue}</td>
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
    </section>
  );
}
