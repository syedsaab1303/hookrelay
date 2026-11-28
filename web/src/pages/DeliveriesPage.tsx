import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { apiFetch, qs } from '../api/client';
import type { Delivery, DeliveryStatus, EndpointWithBreaker, Page } from '../api/types';
import { DeliveriesTable } from '../components/DeliveriesTable';
import {
  Button,
  Card,
  Empty,
  ErrorState,
  Field,
  inputClass,
  Loading,
  PageHeader,
  Pager,
  usePager,
} from '../components/ui';
import { shortId } from '../format';

const STATUSES: DeliveryStatus[] = [
  'pending',
  'in_flight',
  'retrying',
  'delivered',
  'dead',
  'parked',
];

/** The endpoints for filter dropdowns (first 100 is plenty for a demo tenant). */
export function useEndpointOptions() {
  return useQuery({
    queryKey: ['endpoints', 'options'],
    queryFn: () => apiFetch<Page<EndpointWithBreaker>>('/v1/endpoints?limit=100'),
    staleTime: 30_000,
  });
}

/** Screen 5 (list): every delivery, filtered by status / endpoint / event. Filters live in the URL. */
export function DeliveriesPage() {
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? '';
  const endpointId = params.get('endpoint_id') ?? '';
  const eventId = params.get('event_id') ?? '';
  const pager = usePager(params.toString());
  const endpoints = useEndpointOptions();

  const list = useQuery({
    queryKey: ['deliveries', { status, endpointId, eventId, cursor: pager.cursor }],
    queryFn: () =>
      apiFetch<Page<Delivery>>(
        `/v1/deliveries${qs({ limit: 50, status, endpoint_id: endpointId, event_id: eventId, cursor: pager.cursor })}`,
      ),
    refetchInterval: 5_000,
  });

  const setFilter = (name: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next, { replace: true });
  };

  return (
    <>
      <PageHeader title="Deliveries" subtitle="One per event and endpoint, with its retry state." />
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Field label="Status">
          {(id) => (
            <select
              id={id}
              value={status}
              onChange={(e) => setFilter('status', e.target.value)}
              className={inputClass}
            >
              <option value="">All</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Endpoint">
          {(id) => (
            <select
              id={id}
              value={endpointId}
              onChange={(e) => setFilter('endpoint_id', e.target.value)}
              className={`${inputClass} max-w-xs`}
            >
              <option value="">All</option>
              {endpoints.data?.data.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.url}
                </option>
              ))}
            </select>
          )}
        </Field>
        {eventId && (
          <span className="rounded-full bg-slate-100 px-2 py-1 text-xs">
            event {shortId(eventId)}
          </span>
        )}
        {(status || endpointId || eventId) && (
          <Button
            variant="ghost"
            onClick={() => setParams(new URLSearchParams(), { replace: true })}
          >
            Clear filters
          </Button>
        )}
      </div>

      <Card>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data.data.length === 0 ? (
          <Empty>No deliveries match.</Empty>
        ) : (
          <>
            <DeliveriesTable rows={list.data.data} />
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
