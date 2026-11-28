import { Link } from 'react-router';
import type { Delivery } from '../api/types';
import { formatTime, relative, shortId } from '../format';
import { DeliveryStatusBadge, WhyDelayedChip } from './status';
import { tableClass, tdClass, thClass } from './ui';

/** Deliveries list used by Deliveries, Dead letters and the endpoint page. */
export function DeliveriesTable({
  rows,
  selection,
}: {
  rows: Delivery[];
  /** Dead letters: a checkbox per row (only for roles that may replay). */
  selection?: {
    selected: ReadonlySet<string>;
    toggle: (id: string) => void;
    toggleAll: () => void;
  };
}) {
  const allSelected =
    selection !== undefined && rows.every((row) => selection.selected.has(row.id));
  return (
    <table className={tableClass}>
      <thead>
        <tr>
          {selection && (
            <th className={thClass}>
              <input
                type="checkbox"
                aria-label="Select all on this page"
                checked={rows.length > 0 && allSelected}
                onChange={selection.toggleAll}
              />
            </th>
          )}
          <th className={thClass}>Delivery</th>
          <th className={thClass}>Status</th>
          <th className={thClass}>Endpoint</th>
          <th className={thClass}>Attempts</th>
          <th className={thClass}>Last result</th>
          <th className={thClass}>Created</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((d) => (
          <tr key={d.id}>
            {selection && (
              <td className={tdClass}>
                <input
                  type="checkbox"
                  aria-label={`Select delivery ${shortId(d.id)}`}
                  checked={selection.selected.has(d.id)}
                  onChange={() => selection.toggle(d.id)}
                />
              </td>
            )}
            <td className={tdClass}>
              <Link to={`/deliveries/${d.id}`} className="font-mono text-xs underline">
                {shortId(d.id)}
              </Link>
            </td>
            <td className={tdClass}>
              <div className="flex flex-wrap items-center gap-1.5">
                <DeliveryStatusBadge status={d.status} />
                <WhyDelayedChip delivery={d} />
              </div>
            </td>
            <td className={tdClass}>
              <Link to={`/endpoints/${d.endpoint_id}`} className="font-mono text-xs underline">
                {shortId(d.endpoint_id)}
              </Link>
            </td>
            <td className={`${tdClass} text-xs tabular-nums`}>
              {d.attempt_count}
              {d.round > 1 && (
                <span className="text-slate-500">
                  {' '}
                  (round {d.round}: {d.round_attempts})
                </span>
              )}
            </td>
            <td className={`${tdClass} text-xs text-slate-600`}>
              {d.last_status_code ? `HTTP ${d.last_status_code}` : (d.last_error ?? '—')}
            </td>
            <td className={`${tdClass} text-xs text-slate-600`} title={formatTime(d.created_at)}>
              {relative(d.created_at)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
