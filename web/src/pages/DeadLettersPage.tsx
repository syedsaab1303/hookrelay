import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch, qs } from '../api/client';
import type { Delivery, Page } from '../api/types';
import { useCan } from '../auth';
import { DeliveriesTable } from '../components/DeliveriesTable';
import {
  Button,
  Card,
  ConfirmDialog,
  Empty,
  ErrorState,
  errorMessage,
  Field,
  InlineError,
  inputClass,
  Loading,
  PageHeader,
  Pager,
  usePager,
} from '../components/ui';
import { useEndpointOptions } from './DeliveriesPage';

/**
 * Screen 6: the dead-letter list (deliveries that used up their attempts). Operators can replay the
 * selected ones, or bulk-replay one endpoint's dead deliveries with a maximum.
 */
export function DeadLettersPage() {
  const can = useCan();
  const mayReplay = can('deliveries:replay');
  const queryClient = useQueryClient();
  const pager = usePager('dead');
  const endpoints = useEndpointOptions();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<'selected' | 'endpoint' | null>(null);
  const [bulkEndpoint, setBulkEndpoint] = useState('');
  const [max, setMax] = useState('100');
  const [result, setResult] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ['deliveries', { status: 'dead', cursor: pager.cursor }],
    queryFn: () =>
      apiFetch<Page<Delivery>>(
        `/v1/deliveries${qs({ status: 'dead', limit: 50, cursor: pager.cursor })}`,
      ),
    refetchInterval: 5_000,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['deliveries'] });
    void queryClient.invalidateQueries({ queryKey: ['stats'] });
  };

  const replaySelected = useMutation({
    mutationFn: async (ids: string[]) => {
      // One request per delivery, one at a time: the API replays and audits each on its own.
      const failures: string[] = [];
      for (const id of ids) {
        try {
          await apiFetch(`/v1/deliveries/${id}/replay`, { method: 'POST' });
        } catch (err) {
          failures.push(`${id.slice(0, 8)}: ${errorMessage(err)}`);
        }
      }
      return { replayed: ids.length - failures.length, failures };
    },
    onSuccess: ({ replayed, failures }) => {
      setResult(
        `${replayed} replayed.` +
          (failures.length ? ` ${failures.length} failed: ${failures.join('; ')}` : ''),
      );
      setSelected(new Set());
      setConfirm(null);
      refresh();
    },
  });

  const replayEndpoint = useMutation({
    mutationFn: () =>
      apiFetch<{ replayed: number }>(`/v1/endpoints/${bulkEndpoint}/replay`, {
        method: 'POST',
        body: { max: Number(max) },
      }),
    onSuccess: (res) => {
      setResult(`${res.replayed} dead deliveries of the endpoint replayed.`);
      setConfirm(null);
      refresh();
    },
  });

  const rows = list.data?.data ?? [];
  const selection = mayReplay
    ? {
        selected,
        toggle: (id: string) =>
          setSelected((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
          }),
        toggleAll: () =>
          setSelected((current) =>
            rows.every((row) => current.has(row.id))
              ? new Set()
              : new Set(rows.map((row) => row.id)),
          ),
      }
    : undefined;

  return (
    <>
      <PageHeader
        title="Dead letters"
        subtitle="Deliveries that used up every attempt of their round. Replay starts a new round."
        actions={
          mayReplay ? (
            <Button
              variant="primary"
              disabled={selected.size === 0}
              onClick={() => setConfirm('selected')}
            >
              Replay selected ({selected.size})
            </Button>
          ) : null
        }
      />

      {result && (
        <p role="status" className="mb-4 rounded-md bg-slate-100 p-3 text-sm">
          {result}
        </p>
      )}

      {mayReplay && (
        <Card title="Bulk replay one endpoint" className="mb-5">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Endpoint">
              {(id) => (
                <select
                  id={id}
                  value={bulkEndpoint}
                  onChange={(e) => setBulkEndpoint(e.target.value)}
                  className={`${inputClass} max-w-xs`}
                >
                  <option value="">Choose…</option>
                  {endpoints.data?.data.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.url}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label="Max (1-1000)">
              {(id) => (
                <input
                  id={id}
                  type="number"
                  min={1}
                  max={1000}
                  value={max}
                  onChange={(e) => setMax(e.target.value)}
                  className={`${inputClass} w-28`}
                />
              )}
            </Field>
            <Button disabled={!bulkEndpoint} onClick={() => setConfirm('endpoint')}>
              Replay dead…
            </Button>
          </div>
        </Card>
      )}

      <Card>
        {list.isPending ? (
          <Loading />
        ) : list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : rows.length === 0 ? (
          <Empty>No dead letters. Every delivery either arrived or is still being retried.</Empty>
        ) : (
          <>
            <DeliveriesTable rows={rows} {...(selection ? { selection } : {})} />
            <Pager
              page={pager.page}
              hasNext={list.data.next_cursor !== null}
              onPrev={pager.prev}
              onNext={() => list.data.next_cursor && pager.next(list.data.next_cursor)}
            />
          </>
        )}
      </Card>

      <ConfirmDialog
        open={confirm === 'selected'}
        title={`Replay ${selected.size} dead deliver${selected.size === 1 ? 'y' : 'ies'}?`}
        confirmLabel="Replay"
        busy={replaySelected.isPending}
        onConfirm={() => replaySelected.mutate([...selected])}
        onCancel={() => setConfirm(null)}
      >
        <p>
          Each one starts a new round with a fresh retry budget. Receivers dedupe by webhook-id.
        </p>
        <InlineError error={replaySelected.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={confirm === 'endpoint'}
        title="Bulk replay this endpoint?"
        confirmLabel="Replay"
        busy={replayEndpoint.isPending}
        onConfirm={() => replayEndpoint.mutate()}
        onCancel={() => setConfirm(null)}
      >
        <p>
          Up to <strong>{max}</strong> of its dead deliveries (oldest first) are replayed. The
          action is written to the audit log.
        </p>
        <InlineError error={replayEndpoint.error} />
      </ConfirmDialog>
    </>
  );
}
