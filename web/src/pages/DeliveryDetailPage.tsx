import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { apiFetch } from '../api/client';
import type { DeliveryAttempt, DeliveryDetail } from '../api/types';
import { useCan } from '../auth';
import { DeliveryStatusBadge, OutcomeBadge, whyDelayed } from '../components/status';
import {
  Button,
  Card,
  ConfirmDialog,
  Empty,
  ErrorState,
  InlineError,
  Loading,
  PageHeader,
} from '../components/ui';
import { formatDuration, formatTime, relative } from '../format';

/** Screen 5 (detail): the attempt timeline, round by round, and replay for dead deliveries. */
export function DeliveryDetailPage() {
  const { id = '' } = useParams();
  const can = useCan();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const delivery = useQuery({
    queryKey: ['delivery', id],
    queryFn: () => apiFetch<DeliveryDetail>(`/v1/deliveries/${id}`),
    refetchInterval: 3_000,
  });

  const replay = useMutation({
    mutationFn: () => apiFetch(`/v1/deliveries/${id}/replay`, { method: 'POST' }),
    onSuccess: () => {
      setConfirming(false);
      for (const key of [['delivery', id], ['deliveries'], ['stats']]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });

  if (delivery.isPending) return <Loading />;
  if (delivery.isError)
    return <ErrorState error={delivery.error} onRetry={() => void delivery.refetch()} />;
  const d = delivery.data;
  const why = whyDelayed(d);
  const rounds = groupByRound(d.attempts);

  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            Delivery <code className="text-base">{d.id}</code>
          </span>
        }
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <DeliveryStatusBadge status={d.status} />
            <span>
              {d.attempt_count} attempt{d.attempt_count === 1 ? '' : 's'}
              {d.round > 1 && ` · round ${d.round} (${d.round_attempts} in this round)`}
            </span>
          </span>
        }
        actions={
          can('deliveries:replay') && d.status === 'dead' ? (
            <Button variant="primary" onClick={() => setConfirming(true)}>
              Replay
            </Button>
          ) : null
        }
      />

      {why && (
        <div className="mb-5 rounded-md border border-slate-200 bg-white p-3 text-sm">
          <p className="font-medium">Why delayed? {why.label}</p>
          <p className="mt-0.5 text-slate-600">{why.detail}</p>
        </div>
      )}
      {replay.isSuccess && (
        <p role="status" className="mb-4 rounded-md bg-slate-100 p-3 text-sm">
          Replayed: a new round started with a fresh retry budget.
        </p>
      )}

      <div className="grid gap-5 lg:grid-cols-3">
        <Card title="Delivery" className="lg:col-span-1">
          <dl className="space-y-2 text-sm">
            <Row label="Event">
              <Link className="font-mono text-xs underline" to={`/events/${d.event_id}`}>
                {d.event_id}
              </Link>
            </Row>
            <Row label="Endpoint">
              <Link className="font-mono text-xs underline" to={`/endpoints/${d.endpoint_id}`}>
                {d.endpoint_id}
              </Link>
            </Row>
            <Row label="Created">{formatTime(d.created_at)}</Row>
            {d.next_attempt_at && d.status === 'retrying' && (
              <Row label="Next attempt">
                {formatTime(d.next_attempt_at)} ({relative(d.next_attempt_at)})
              </Row>
            )}
            {d.delivered_at && <Row label="Delivered">{formatTime(d.delivered_at)}</Row>}
            {d.dead_at && <Row label="Dead since">{formatTime(d.dead_at)}</Row>}
            {d.last_error && <Row label="Last error">{d.last_error}</Row>}
          </dl>
        </Card>

        <Card title="Attempt timeline" className="lg:col-span-2">
          {d.attempts.length === 0 ? (
            <Empty>No attempts yet.</Empty>
          ) : (
            <div className="space-y-5">
              {rounds.map(([round, attempts]) => (
                <section key={round}>
                  <h3 className="mb-2 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                    Round {round}
                    {round > 1 && ' (replay: fresh retry budget)'}
                  </h3>
                  <ol className="space-y-3 border-l border-slate-200 pl-4">
                    {attempts.map((attempt, i) => (
                      <AttemptItem
                        key={attempt.attempt_no}
                        attempt={attempt}
                        waitedMs={waited(
                          attempt,
                          i === 0 ? null : attempts[i - 1],
                          round === 1 && i === 0 ? d.created_at : null,
                        )}
                        delivery={d}
                      />
                    ))}
                  </ol>
                </section>
              ))}
            </div>
          )}
        </Card>
      </div>

      <ConfirmDialog
        open={confirming}
        title="Replay this dead delivery?"
        confirmLabel="Replay"
        busy={replay.isPending}
        onConfirm={() => replay.mutate()}
        onCancel={() => setConfirming(false)}
      >
        <p>
          It starts round {d.round + 1} with a fresh retry budget. The attempt history and the{' '}
          <code>webhook-id</code> stay the same, so the receiver can dedupe.
        </p>
        <InlineError error={replay.error} />
      </ConfirmDialog>
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className="break-all">{children}</dd>
    </div>
  );
}

function groupByRound(attempts: DeliveryAttempt[]): [number, DeliveryAttempt[]][] {
  const rounds = new Map<number, DeliveryAttempt[]>();
  for (const attempt of attempts) {
    rounds.set(attempt.round, [...(rounds.get(attempt.round) ?? []), attempt]);
  }
  return [...rounds.entries()].sort((a, b) => a[0] - b[0]);
}

/**
 * How long this attempt waited: after the previous attempt of the round FINISHED (that gap is the
 * backoff, or a deferral), or after the event was accepted for the very first attempt.
 */
function waited(
  attempt: DeliveryAttempt,
  previous: DeliveryAttempt | null | undefined,
  createdAt: string | null,
): { ms: number; after: string } | null {
  const start = Date.parse(attempt.started_at);
  if (previous) {
    const prevEnd = Date.parse(previous.finished_at ?? previous.started_at);
    return { ms: start - prevEnd, after: `after attempt ${previous.attempt_no}` };
  }
  if (createdAt)
    return { ms: start - Date.parse(createdAt), after: 'after the event was accepted' };
  return null;
}

function AttemptItem({
  attempt,
  waitedMs,
  delivery,
}: {
  attempt: DeliveryAttempt;
  waitedMs: { ms: number; after: string } | null;
  delivery: DeliveryDetail;
}) {
  const [showHeaders, setShowHeaders] = useState(false);
  const timestamp = Math.floor(Date.parse(attempt.started_at) / 1000);
  // Reconstructed from stored data: headers are not stored per attempt, and the signature never is.
  const headers: [string, string][] = [
    ['content-type', 'application/json'],
    ['user-agent', 'HookRelay/1.0'],
    ['webhook-id', `msg_${delivery.event_id}`],
    ['webhook-timestamp', `${timestamp} (about; set when the attempt started)`],
    ['webhook-signature', 'v1,… (not stored: computed from the secret for each attempt)'],
    ['x-hookrelay-delivery-id', delivery.id],
    ['x-hookrelay-attempt', String(attempt.attempt_no)],
  ];

  return (
    <li className="relative">
      <span className="absolute top-1.5 -left-[21px] size-2.5 rounded-full bg-slate-400 ring-2 ring-white" />
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">Attempt {attempt.attempt_no}</span>
        <OutcomeBadge outcome={attempt.outcome} />
        {attempt.status_code !== null && <span>HTTP {attempt.status_code}</span>}
        {attempt.latency_ms !== null && (
          <span className="text-slate-500">{formatDuration(attempt.latency_ms)}</span>
        )}
        {attempt.error_class && (
          <code className="text-xs text-slate-600">{attempt.error_class}</code>
        )}
      </div>
      <p className="mt-0.5 text-xs text-slate-500">
        {formatTime(attempt.started_at)}
        {waitedMs && waitedMs.ms >= 0 && (
          <>
            {' '}
            · waited <strong className="text-slate-700">{formatDuration(waitedMs.ms)}</strong>{' '}
            {waitedMs.after}
          </>
        )}
      </p>
      {attempt.response_snippet && (
        <div className="mt-1.5">
          <p className="text-xs text-slate-500">
            Response (first 2 KB, from the receiver: untrusted text, shown as plain text)
          </p>
          <pre className="mt-0.5 max-h-32 overflow-auto rounded bg-slate-50 p-2 text-xs whitespace-pre-wrap">
            {attempt.response_snippet}
          </pre>
        </div>
      )}
      <button
        type="button"
        className="mt-1 text-xs text-slate-600 underline"
        onClick={() => setShowHeaders((v) => !v)}
        aria-expanded={showHeaders}
      >
        {showHeaders ? 'Hide headers sent' : 'Headers sent'}
      </button>
      {showHeaders && (
        <pre className="mt-1 overflow-x-auto rounded bg-slate-50 p-2 text-xs">
          {headers.map(([name, value]) => `${name}: ${value}`).join('\n')}
        </pre>
      )}
    </li>
  );
}
