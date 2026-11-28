import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { apiFetch } from '../api/client';
import type { Stats } from '../api/types';
import { useAuth } from '../auth';
import { DeliveriesChart } from '../components/DeliveriesChart';
import { DeliveryStatusBadge, OutcomeBadge } from '../components/status';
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
import { count, formatTime, percent, relative, shortId } from '../format';

/** Screen 2: tiles, deliveries per minute, latest failures. Polls every 5 s. */
export function OverviewPage() {
  const { me } = useAuth();
  const stats = useQuery({
    queryKey: ['stats'],
    queryFn: () => apiFetch<Stats>('/v1/stats'),
    refetchInterval: 5_000,
  });

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle={
          me ? `Tenant ${me.tenant.name}, signed in as ${me.role}. Last 24 hours.` : undefined
        }
      />
      {stats.isPending ? (
        <Loading />
      ) : stats.isError ? (
        <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />
      ) : (
        <OverviewBody stats={stats.data} />
      )}
    </>
  );
}

function OverviewBody({ stats }: { stats: Stats }) {
  const openBreakers = stats.breakers.open + stats.breakers.half_open;
  const a = stats.attempts_24h;
  const l = stats.latency_ms_24h;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile label="Events (24 h)" value={count(stats.events_24h)} />
        <Tile
          label="Success rate (24 h)"
          value={percent(a.success_rate)}
          sub={`${count(a.succeeded)} of ${count(a.finished)} attempts`}
        />
        <Tile
          label="Dead letters"
          value={count(stats.deliveries.dead)}
          sub={
            <Link to="/dead-letters" className="underline">
              Open the list
            </Link>
          }
        />
        <Tile
          label="Open breakers"
          value={count(openBreakers)}
          sub={
            stats.breakers.unknown > 0
              ? `${stats.breakers.unknown} unknown (Redis unreachable)`
              : `${stats.breakers.half_open} probing`
          }
        />
        <Tile
          label="Attempt latency p50 (24 h)"
          value={l.p50 === null ? '—' : `${count(l.p50)} ms`}
          sub={
            l.p95 === null
              ? 'no responses yet'
              : `p95 ${count(l.p95)} ms · p99 ${count(l.p99 ?? 0)} ms`
          }
        />
      </div>

      <Card title="Delivery attempts per minute (last 60 minutes)">
        <DeliveriesChart data={stats.per_minute} />
      </Card>

      <div className="grid gap-5 lg:grid-cols-3">
        <Card title="Deliveries by status" className="lg:col-span-1">
          <ul className="space-y-1.5 text-sm">
            {(Object.entries(stats.deliveries) as [keyof Stats['deliveries'], number][]).map(
              ([status, n]) => (
                <li key={status} className="flex items-center justify-between">
                  <Link to={`/deliveries?status=${status}`} className="hover:underline">
                    <DeliveryStatusBadge status={status} />
                  </Link>
                  <span className="tabular-nums">{count(n)}</span>
                </li>
              ),
            )}
          </ul>
        </Card>

        <Card title="Latest failures" className="lg:col-span-2">
          {stats.latest_failures.length === 0 ? (
            <Empty>No failed attempts in the last 24 hours.</Empty>
          ) : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>When</th>
                  <th className={thClass}>Delivery</th>
                  <th className={thClass}>Endpoint</th>
                  <th className={thClass}>Outcome</th>
                  <th className={thClass}>Detail</th>
                </tr>
              </thead>
              <tbody>
                {stats.latest_failures.map((f) => (
                  <tr key={`${f.delivery_id}-${f.attempt_no}`}>
                    <td className={tdClass} title={formatTime(f.started_at)}>
                      {relative(f.started_at)}
                    </td>
                    <td className={tdClass}>
                      <Link
                        className="font-mono text-xs underline"
                        to={`/deliveries/${f.delivery_id}`}
                      >
                        {shortId(f.delivery_id)}
                      </Link>{' '}
                      <span className="text-xs text-slate-500">#{f.attempt_no}</span>
                    </td>
                    <td className={tdClass}>
                      <Link
                        className="font-mono text-xs underline"
                        to={`/endpoints/${f.endpoint_id}`}
                      >
                        {shortId(f.endpoint_id)}
                      </Link>
                    </td>
                    <td className={tdClass}>
                      <OutcomeBadge outcome={f.outcome} />
                    </td>
                    <td className={`${tdClass} text-xs text-slate-600`}>
                      {f.status_code ? `HTTP ${f.status_code}` : (f.error_class ?? '—')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: ReactNode }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <p className="text-xs text-slate-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
      {sub && <p className="mt-1 text-xs text-slate-500">{sub}</p>}
    </div>
  );
}
