import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { apiFetch } from '../api/client';
import type { EventDetail } from '../api/types';
import { DeliveryStatusBadge } from '../components/status';
import {
  Card,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  tableClass,
  tdClass,
  thClass,
} from '../components/ui';
import { formatTime, relative, shortId } from '../format';

/** One event: its payload and the delivery to each endpoint. */
export function EventDetailPage() {
  const { id = '' } = useParams();
  const event = useQuery({
    queryKey: ['event', id],
    queryFn: () => apiFetch<EventDetail>(`/v1/events/${id}`),
    refetchInterval: 5_000,
  });

  if (event.isPending) return <Loading />;
  if (event.isError) return <ErrorState error={event.error} onRetry={() => void event.refetch()} />;
  const e = event.data;

  return (
    <>
      <PageHeader
        title={e.type}
        subtitle={
          <>
            Event <code>{e.id}</code> · received {formatTime(e.created_at)}
            {e.idempotency_key && (
              <>
                {' '}
                · idempotency key <code>{e.idempotency_key}</code>
              </>
            )}
          </>
        }
      />
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Deliveries">
          {e.deliveries.length === 0 ? (
            <Empty>No endpoint subscribes to this event type.</Empty>
          ) : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Endpoint</th>
                  <th className={thClass}>Status</th>
                  <th className={thClass}>Attempts</th>
                  <th className={thClass}>Updated</th>
                </tr>
              </thead>
              <tbody>
                {e.deliveries.map((d) => (
                  <tr key={d.id}>
                    <td className={tdClass}>
                      <Link
                        to={`/endpoints/${d.endpoint_id}`}
                        className="font-mono text-xs underline"
                      >
                        {shortId(d.endpoint_id)}
                      </Link>
                    </td>
                    <td className={tdClass}>
                      <Link to={`/deliveries/${d.id}`}>
                        <DeliveryStatusBadge status={d.status} />
                      </Link>
                      {d.last_status_code && (
                        <span className="ml-1.5 text-xs text-slate-500">
                          HTTP {d.last_status_code}
                        </span>
                      )}
                    </td>
                    <td className={`${tdClass} tabular-nums`}>{d.attempt_count}</td>
                    <td className={`${tdClass} text-xs text-slate-600`}>
                      {relative(d.updated_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="Payload">
          <pre className="overflow-x-auto rounded bg-slate-50 p-3 text-xs">
            {JSON.stringify(e.payload, null, 2)}
          </pre>
          <p className="mt-2 text-xs text-slate-500">
            Receivers get <code>{'{type, timestamp, data}'}</code> with this as <code>data</code>.
          </p>
        </Card>
      </div>
    </>
  );
}
