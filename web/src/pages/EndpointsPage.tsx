import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { apiFetch, qs } from '../api/client';
import type { CreatedEndpoint, EndpointHealth, EndpointWithBreaker, Page } from '../api/types';
import { useCan } from '../auth';
import { EndpointForm, type EndpointInput } from '../components/EndpointForm';
import { BreakerBadge, EndpointStatusBadge } from '../components/status';
import {
  Button,
  Card,
  Empty,
  ErrorState,
  Loading,
  PageHeader,
  Pager,
  SecretOnce,
  tableClass,
  tdClass,
  thClass,
  usePager,
} from '../components/ui';
import { percent } from '../format';

/** Screen 3: endpoint list (status, breaker, success rate) and the create form (operator+). */
export function EndpointsPage() {
  const can = useCan();
  const queryClient = useQueryClient();
  const pager = usePager('endpoints');
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedEndpoint | null>(null);

  const list = useQuery({
    queryKey: ['endpoints', pager.cursor],
    queryFn: () =>
      apiFetch<Page<EndpointWithBreaker>>(
        `/v1/endpoints${qs({ limit: 50, cursor: pager.cursor })}`,
      ),
    refetchInterval: 5_000,
  });

  const create = useMutation({
    mutationFn: (input: EndpointInput) =>
      apiFetch<CreatedEndpoint>('/v1/endpoints', { method: 'POST', body: input }),
    onSuccess: (endpoint) => {
      setCreated(endpoint);
      setCreating(false);
      void queryClient.invalidateQueries({ queryKey: ['endpoints'] });
    },
  });

  return (
    <>
      <PageHeader
        title="Endpoints"
        subtitle="Customer URLs that receive signed webhooks."
        actions={
          can('endpoints:manage') && !creating ? (
            <Button variant="primary" onClick={() => setCreating(true)}>
              New endpoint
            </Button>
          ) : null
        }
      />

      {created && (
        <div className="mb-5 space-y-2">
          <SecretOnce
            label={`Signing secret for ${created.url}`}
            value={created.signing_secret}
            onDone={() => setCreated(null)}
          />
          <Link to={`/endpoints/${created.id}`} className="text-sm underline">
            Open the new endpoint
          </Link>
        </div>
      )}

      {creating && (
        <Card title="New endpoint" className="mb-5">
          <EndpointForm
            submitLabel="Create endpoint"
            busy={create.isPending}
            error={create.error}
            onSubmit={(input) => create.mutate(input)}
            onCancel={() => setCreating(false)}
          />
        </Card>
      )}

      <Card>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data.data.length === 0 ? (
          <Empty>No endpoints yet.{can('endpoints:manage') ? ' Create one above.' : ''}</Empty>
        ) : (
          <>
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>URL</th>
                  <th className={thClass}>Status</th>
                  <th className={thClass}>Breaker</th>
                  <th className={thClass}>Success (1 h)</th>
                  <th className={thClass}>Event types</th>
                  <th className={thClass}>Rate limit</th>
                </tr>
              </thead>
              <tbody>
                {list.data.data.map((endpoint) => (
                  <EndpointRow key={endpoint.id} endpoint={endpoint} />
                ))}
              </tbody>
            </table>
            <Pager
              page={pager.page}
              hasNext={list.data.next_cursor !== null}
              onPrev={pager.prev}
              onNext={() => list.data.next_cursor && pager.next(list.data.next_cursor)}
            />
          </>
        )}
      </Card>
    </>
  );
}

function EndpointRow({ endpoint }: { endpoint: EndpointWithBreaker }) {
  // One health call per row: fine for a demo-sized list (a real product would add the rate to the list query).
  const health = useQuery({
    queryKey: ['endpoint-health', endpoint.id],
    queryFn: () => apiFetch<EndpointHealth>(`/v1/endpoints/${endpoint.id}/health`),
    refetchInterval: 15_000,
  });
  const lastHour = health.data?.last_hour;
  return (
    <tr>
      <td className={tdClass}>
        <Link to={`/endpoints/${endpoint.id}`} className="font-medium break-all underline">
          {endpoint.url}
        </Link>
        {endpoint.description && <p className="text-xs text-slate-500">{endpoint.description}</p>}
      </td>
      <td className={tdClass}>
        <EndpointStatusBadge status={endpoint.status} />
      </td>
      <td className={tdClass}>
        <BreakerBadge state={endpoint.breaker_state} />
      </td>
      <td className={`${tdClass} tabular-nums`}>
        {lastHour ? (
          <span title={`${lastHour.succeeded} of ${lastHour.attempts} attempts`}>
            {percent(lastHour.success_rate)}
          </span>
        ) : (
          '…'
        )}
      </td>
      <td className={`${tdClass} text-xs`}>{endpoint.event_types.join(', ')}</td>
      <td className={`${tdClass} text-xs text-slate-600`}>
        {endpoint.rate_limit_per_sec}/s, burst {endpoint.rate_limit_burst}
      </td>
    </tr>
  );
}
