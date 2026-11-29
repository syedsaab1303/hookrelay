import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { apiFetch, qs } from '../api/client';
import type { Delivery, EndpointHealth, EndpointWithBreaker, Page } from '../api/types';
import { useCan } from '../auth';
import { DeliveriesTable } from '../components/DeliveriesTable';
import { EndpointForm, type EndpointInput } from '../components/EndpointForm';
import { BreakerBadge, DeliveryStatusBadge, EndpointStatusBadge } from '../components/status';
import {
  Button,
  Card,
  ConfirmDialog,
  Empty,
  ErrorState,
  Field,
  InlineError,
  inputClass,
  Loading,
  PageHeader,
  SecretOnce,
} from '../components/ui';
import { formatTime, percent, relative } from '../format';

type Dialog = 'pause' | 'resume' | 'replay' | 'rotate' | null;

/** One endpoint: config, health, actions (role-aware), recent deliveries. */
export function EndpointDetailPage() {
  const { id = '' } = useParams();
  const can = useCan();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [reason, setReason] = useState('');
  const [max, setMax] = useState('100');
  const [overlapHours, setOverlapHours] = useState('24');
  const [notice, setNotice] = useState<ReactNode>(null);
  const [newSecret, setNewSecret] = useState<string | null>(null);

  const endpoint = useQuery({
    queryKey: ['endpoint', id],
    queryFn: () => apiFetch<EndpointWithBreaker>(`/v1/endpoints/${id}`),
    refetchInterval: 5_000,
  });
  const health = useQuery({
    queryKey: ['endpoint-health', id],
    queryFn: () => apiFetch<EndpointHealth>(`/v1/endpoints/${id}/health`),
    refetchInterval: 5_000,
  });
  const recent = useQuery({
    queryKey: ['deliveries', { endpoint_id: id, limit: 10 }],
    queryFn: () => apiFetch<Page<Delivery>>(`/v1/deliveries${qs({ endpoint_id: id, limit: 10 })}`),
    refetchInterval: 5_000,
  });

  const refresh = () => {
    for (const key of [
      ['endpoint', id],
      ['endpoint-health', id],
      ['endpoints'],
      ['deliveries'],
      ['stats'],
    ]) {
      void queryClient.invalidateQueries({ queryKey: key });
    }
  };

  const action = useMutation({
    mutationFn: async (
      kind: Exclude<Dialog, null> | 'test' | { patch: Partial<EndpointInput> },
    ) => {
      const base = `/v1/endpoints/${id}`;
      if (typeof kind === 'object') {
        await apiFetch(base, { method: 'PATCH', body: kind.patch });
        setEditing(false);
        return setNotice('Endpoint updated.');
      }
      switch (kind) {
        case 'pause':
          await apiFetch(`${base}/pause`, {
            method: 'POST',
            body: reason.trim() ? { reason: reason.trim() } : {},
          });
          return setNotice('Paused. New deliveries are parked until you resume.');
        case 'resume': {
          const res = await apiFetch<{ released: number }>(`${base}/resume`, { method: 'POST' });
          return setNotice(`Resumed. ${res.released} parked deliveries released.`);
        }
        case 'test': {
          const res = await apiFetch<{ event_id: string }>(`${base}/test`, { method: 'POST' });
          return setNotice(
            <>
              Test event sent:{' '}
              <Link className="underline" to={`/events/${res.event_id}`}>
                hookrelay.test
              </Link>
            </>,
          );
        }
        case 'replay': {
          const res = await apiFetch<{ replayed: number }>(`${base}/replay`, {
            method: 'POST',
            body: { max: Number(max) },
          });
          return setNotice(`${res.replayed} dead deliveries replayed (new round).`);
        }
        case 'rotate': {
          const res = await apiFetch<{
            signing_secret: string;
            previous_secret_expires_at: string | null;
          }>(`${base}/rotate-secret`, {
            method: 'POST',
            body: { overlap_seconds: Math.round(Number(overlapHours) * 3600) },
          });
          setNewSecret(res.signing_secret);
          return setNotice(
            res.previous_secret_expires_at
              ? `The old secret keeps signing until ${formatTime(res.previous_secret_expires_at)}.`
              : 'The old secret was retired immediately.',
          );
        }
      }
    },
    onMutate: () => setNotice(null),
    onSuccess: () => {
      setDialog(null);
      refresh();
    },
  });

  const diagnose = useMutation({
    mutationFn: () =>
      apiFetch<{ run_id: string }>('/v1/agent/runs', { method: 'POST', body: { endpoint_id: id } }),
    onSuccess: ({ run_id }) => void navigate(`/agent/runs/${run_id}`),
  });

  if (endpoint.isPending) return <Loading />;
  if (endpoint.isError)
    return <ErrorState error={endpoint.error} onRetry={() => void endpoint.refetch()} />;
  const e = endpoint.data;

  const changes = (input: EndpointInput): Partial<EndpointInput> => {
    const patch: Partial<EndpointInput> = {};
    if (input.url !== e.url) patch.url = input.url;
    if (input.description !== e.description) patch.description = input.description;
    if (input.event_types.join(',') !== e.event_types.join(','))
      patch.event_types = input.event_types;
    if (input.rate_limit_per_sec !== e.rate_limit_per_sec)
      patch.rate_limit_per_sec = input.rate_limit_per_sec;
    if (input.rate_limit_burst !== e.rate_limit_burst)
      patch.rate_limit_burst = input.rate_limit_burst;
    if (input.timeout_ms !== e.timeout_ms) patch.timeout_ms = input.timeout_ms;
    return patch;
  };

  return (
    <>
      <PageHeader
        title={<span className="break-all">{e.url}</span>}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <EndpointStatusBadge status={e.status} />
            <BreakerBadge state={e.breaker_state} />
            {e.description}
            {e.pause_reason && <span>Paused: {e.pause_reason}</span>}
          </span>
        }
        actions={
          <>
            {can('endpoints:manage') && (
              <>
                <Button onClick={() => setEditing((v) => !v)}>
                  {editing ? 'Close editor' : 'Edit'}
                </Button>
                {e.status === 'active' ? (
                  <Button onClick={() => setDialog('pause')}>Pause</Button>
                ) : (
                  <Button onClick={() => setDialog('resume')}>Resume</Button>
                )}
                <Button onClick={() => action.mutate('test')} disabled={action.isPending}>
                  Send test event
                </Button>
              </>
            )}
            {can('deliveries:replay') && (
              <Button onClick={() => setDialog('replay')}>Replay dead…</Button>
            )}
            {can('agent:run') && (
              <Button onClick={() => diagnose.mutate()} disabled={diagnose.isPending}>
                {diagnose.isPending ? 'Starting…' : 'Diagnose with AI'}
              </Button>
            )}
            {can('secrets:rotate') && (
              <Button onClick={() => setDialog('rotate')}>Rotate secret…</Button>
            )}
          </>
        }
      />

      {notice && !dialog && (
        <p role="status" className="mb-4 rounded-md bg-slate-100 p-3 text-sm text-slate-800">
          {notice}
        </p>
      )}
      {!dialog && <InlineError error={action.error} />}
      <InlineError error={diagnose.error} />
      {newSecret && (
        <div className="mb-5">
          <SecretOnce
            label="New signing secret"
            value={newSecret}
            onDone={() => setNewSecret(null)}
          />
        </div>
      )}

      {editing && (
        <Card title="Edit endpoint" className="mb-5">
          <EndpointForm
            initial={e}
            submitLabel="Save changes"
            busy={action.isPending}
            error={action.error}
            onSubmit={(input) => {
              const patch = changes(input);
              if (Object.keys(patch).length === 0) setEditing(false);
              else action.mutate({ patch });
            }}
            onCancel={() => setEditing(false)}
          />
        </Card>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Health">
          {health.isPending ? (
            <Loading />
          ) : health.isError ? (
            <ErrorState error={health.error} />
          ) : (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <dt className="text-slate-500">Circuit breaker</dt>
              <dd>
                <BreakerBadge state={health.data.breaker.state} />
                {health.data.breaker.open_until && (
                  <span className="ml-2 text-xs text-slate-500">
                    reopens {relative(health.data.breaker.open_until)}
                  </span>
                )}
              </dd>
              <dt className="text-slate-500">Consecutive failures</dt>
              <dd className="tabular-nums">{health.data.breaker.consecutive_failures}</dd>
              <dt className="text-slate-500">Success rate (1 h)</dt>
              <dd className="tabular-nums">
                {percent(health.data.last_hour.success_rate)}{' '}
                <span className="text-xs text-slate-500">
                  ({health.data.last_hour.succeeded} ok, {health.data.last_hour.failed} failed)
                </span>
              </dd>
              <dt className="text-slate-500">Rate limit</dt>
              <dd>
                {health.data.rate_limit.per_sec}/s, burst {health.data.rate_limit.burst}
              </dd>
              <dt className="text-slate-500">Deliveries</dt>
              <dd className="flex flex-wrap gap-1.5">
                {Object.entries(health.data.deliveries)
                  .filter(([, n]) => n > 0)
                  .map(([status, n]) => (
                    <Link key={status} to={`/deliveries?endpoint_id=${id}&status=${status}`}>
                      <DeliveryStatusBadge status={status as Delivery['status']} />
                      <span className="ml-0.5 text-xs tabular-nums">{n}</span>
                    </Link>
                  ))}
              </dd>
            </dl>
          )}
        </Card>

        <Card title="Configuration">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <dt className="text-slate-500">Event types</dt>
            <dd>{e.event_types.join(', ')}</dd>
            <dt className="text-slate-500">Timeout</dt>
            <dd>{e.timeout_ms} ms</dd>
            <dt className="text-slate-500">Created</dt>
            <dd>{formatTime(e.created_at)}</dd>
            <dt className="text-slate-500">Updated</dt>
            <dd>{formatTime(e.updated_at)}</dd>
            <dt className="text-slate-500">Endpoint id</dt>
            <dd className="font-mono text-xs break-all">{e.id}</dd>
          </dl>
        </Card>
      </div>

      <Card
        title="Recent deliveries"
        className="mt-5"
        actions={
          <Link className="text-sm underline" to={`/deliveries?endpoint_id=${id}`}>
            All deliveries
          </Link>
        }
      >
        {recent.isPending ? (
          <Loading />
        ) : recent.isError ? (
          <ErrorState error={recent.error} />
        ) : recent.data.data.length === 0 ? (
          <Empty>No deliveries yet. Send a test event.</Empty>
        ) : (
          <DeliveriesTable rows={recent.data.data} />
        )}
      </Card>

      <ConfirmDialog
        open={dialog === 'pause'}
        title="Pause this endpoint?"
        confirmLabel="Pause"
        danger
        busy={action.isPending}
        onConfirm={() => action.mutate('pause')}
        onCancel={() => setDialog(null)}
      >
        <p>
          New deliveries will be parked (not sent) until the endpoint is resumed. Nothing is lost.
        </p>
        <Field label="Reason (optional, audited)">
          {(fieldId) => (
            <input
              id={fieldId}
              value={reason}
              onChange={(ev) => setReason(ev.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <InlineError error={action.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === 'resume'}
        title="Resume this endpoint?"
        confirmLabel="Resume"
        busy={action.isPending}
        onConfirm={() => action.mutate('resume')}
        onCancel={() => setDialog(null)}
      >
        <p>Parked deliveries are released through the outbox and delivered again.</p>
        <InlineError error={action.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === 'replay'}
        title="Replay dead deliveries?"
        confirmLabel="Replay"
        busy={action.isPending}
        onConfirm={() => action.mutate('replay')}
        onCancel={() => setDialog(null)}
      >
        <p>
          Up to <strong>{max}</strong> dead deliveries of this endpoint (oldest first) start a new
          round with a fresh retry budget. Receivers may see the same <code>webhook-id</code> again.
        </p>
        <Field label="Maximum (1-1000)">
          {(fieldId) => (
            <input
              id={fieldId}
              type="number"
              min={1}
              max={1000}
              value={max}
              onChange={(ev) => setMax(ev.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <InlineError error={action.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === 'rotate'}
        title="Rotate the signing secret?"
        confirmLabel="Rotate"
        danger
        busy={action.isPending}
        onConfirm={() => action.mutate('rotate')}
        onCancel={() => setDialog(null)}
      >
        <p>
          A new secret is created and shown once. During the overlap every webhook carries two
          signatures, so the receiver can switch at its own pace.
        </p>
        <Field label="Overlap (hours, 0 = retire the old secret now)">
          {(fieldId) => (
            <input
              id={fieldId}
              type="number"
              min={0}
              max={168}
              value={overlapHours}
              onChange={(ev) => setOverlapHours(ev.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <InlineError error={action.error} />
      </ConfirmDialog>
    </>
  );
}
