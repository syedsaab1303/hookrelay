import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { apiFetch, qs } from '../api/client';
import type { EventSummary, Page } from '../api/types';
import { useCan } from '../auth';
import {
  Button,
  Card,
  Empty,
  ErrorState,
  Field,
  InlineError,
  inputClass,
  Loading,
  PageHeader,
  Pager,
  tableClass,
  tdClass,
  thClass,
  usePager,
} from '../components/ui';
import { formatTime, relative, shortId } from '../format';

/** `datetime-local` value (local time, no zone) to an ISO timestamp the API accepts. */
const toIso = (local: string) => (local ? new Date(local).toISOString() : undefined);

/** Screen 4: events with type / time filters, and a "send event" form for demos. */
export function EventsPage() {
  const can = useCan();
  const [params, setParams] = useSearchParams();
  const type = params.get('type') ?? '';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const pager = usePager(params.toString());
  const [sending, setSending] = useState(false);

  const list = useQuery({
    queryKey: ['events', { type, from, to, cursor: pager.cursor }],
    queryFn: () =>
      apiFetch<Page<EventSummary>>(
        `/v1/events${qs({ limit: 50, type, from: toIso(from), to: toIso(to), cursor: pager.cursor })}`,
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
      <PageHeader
        title="Events"
        subtitle="What producers sent. Each event fans out to every matching endpoint."
        actions={
          can('events:send') && !sending ? (
            <Button variant="primary" onClick={() => setSending(true)}>
              Send event
            </Button>
          ) : null
        }
      />

      {sending && <SendEventForm onClose={() => setSending(false)} />}

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Field label="Type">
          {(id) => (
            <input
              id={id}
              value={type}
              placeholder="order.created"
              onChange={(e) => setFilter('type', e.target.value.trim())}
              className={inputClass}
            />
          )}
        </Field>
        <Field label="From">
          {(id) => (
            <input
              id={id}
              type="datetime-local"
              value={from}
              onChange={(e) => setFilter('from', e.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <Field label="To">
          {(id) => (
            <input
              id={id}
              type="datetime-local"
              value={to}
              onChange={(e) => setFilter('to', e.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        {(type || from || to) && (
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
          <Empty>No events match.</Empty>
        ) : (
          <>
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Event</th>
                  <th className={thClass}>Type</th>
                  <th className={thClass}>Idempotency key</th>
                  <th className={thClass}>Received</th>
                </tr>
              </thead>
              <tbody>
                {list.data.data.map((event) => (
                  <tr key={event.id}>
                    <td className={tdClass}>
                      <Link to={`/events/${event.id}`} className="font-mono text-xs underline">
                        {shortId(event.id)}
                      </Link>
                    </td>
                    <td className={tdClass}>{event.type}</td>
                    <td className={`${tdClass} font-mono text-xs text-slate-600`}>
                      {event.idempotency_key ?? '—'}
                    </td>
                    <td
                      className={`${tdClass} text-xs text-slate-600`}
                      title={formatTime(event.created_at)}
                    >
                      {relative(event.created_at)}
                    </td>
                  </tr>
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

function SendEventForm({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [type, setType] = useState('order.created');
  const [payload, setPayload] = useState('{\n  "order_id": "ord_1001",\n  "amount": 4999\n}');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);

  const send = useMutation({
    mutationFn: (body: { type: string; payload: unknown }) =>
      apiFetch<{ event_id: string; deliveries: number }>('/v1/events', {
        method: 'POST',
        body,
        headers: idempotencyKey.trim() ? { 'idempotency-key': idempotencyKey.trim() } : {},
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['events'] });
      void queryClient.invalidateQueries({ queryKey: ['stats'] });
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      setParseError('Payload must be valid JSON.');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setParseError('Payload must be a JSON object.');
      return;
    }
    setParseError(null);
    send.mutate({ type: type.trim(), payload: parsed });
  };

  return (
    <Card
      title="Send an event"
      className="mb-5"
      actions={
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      <form onSubmit={submit} className="space-y-3">
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Type">
            {(id) => (
              <input
                id={id}
                required
                value={type}
                onChange={(e) => setType(e.target.value)}
                className={inputClass}
              />
            )}
          </Field>
          <Field label="Idempotency-Key (optional)" hint="Send twice with the same key: one event.">
            {(id) => (
              <input
                id={id}
                value={idempotencyKey}
                onChange={(e) => setIdempotencyKey(e.target.value)}
                className={inputClass}
              />
            )}
          </Field>
        </div>
        <Field label="Payload (JSON object)">
          {(id) => (
            <textarea
              id={id}
              rows={5}
              value={payload}
              onChange={(e) => setPayload(e.target.value)}
              className={`${inputClass} font-mono text-xs`}
            />
          )}
        </Field>
        {parseError && (
          <p role="alert" className="text-sm text-red-700">
            {parseError}
          </p>
        )}
        <InlineError error={send.error} />
        {send.data && (
          <p role="status" className="text-sm text-slate-700">
            Accepted:{' '}
            <Link className="underline" to={`/events/${send.data.event_id}`}>
              event {shortId(send.data.event_id)}
            </Link>{' '}
            fans out to {send.data.deliveries} endpoint{send.data.deliveries === 1 ? '' : 's'}.
          </p>
        )}
        <Button type="submit" variant="primary" disabled={send.isPending}>
          {send.isPending ? 'Sending…' : 'Send'}
        </Button>
      </form>
    </Card>
  );
}
