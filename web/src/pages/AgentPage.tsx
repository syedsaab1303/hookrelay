import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { apiFetch, qs } from '../api/client';
import type { AgentConfig, AgentRunSummary, Page } from '../api/types';
import { useCan } from '../auth';
import { AgentStatusBadge } from '../components/agent';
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
import { useEndpointOptions } from './DeliveriesPage';

/** Screen 7: start an investigation, list past runs. */
export function AgentPage() {
  const can = useCan();
  const navigate = useNavigate();
  const pager = usePager('agent-runs');
  const endpoints = useEndpointOptions();
  const [endpointId, setEndpointId] = useState('');
  const [goal, setGoal] = useState('');

  const config = useQuery({
    queryKey: ['agent-config'],
    queryFn: () => apiFetch<AgentConfig>('/v1/agent/config'),
    staleTime: 60_000,
  });
  const runs = useQuery({
    queryKey: ['agent-runs', pager.cursor],
    queryFn: () =>
      apiFetch<Page<AgentRunSummary>>(`/v1/agent/runs${qs({ limit: 25, cursor: pager.cursor })}`),
    refetchInterval: 5_000,
  });
  const start = useMutation({
    mutationFn: () =>
      apiFetch<{ run_id: string }>('/v1/agent/runs', {
        method: 'POST',
        body: { endpoint_id: endpointId, ...(goal.trim() ? { goal: goal.trim() } : {}) },
      }),
    onSuccess: ({ run_id }) => void navigate(`/agent/runs/${run_id}`),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    start.mutate();
  };
  const configured = config.data?.llm_configured ?? false;

  return (
    <>
      <PageHeader
        title="AI debugging agent"
        subtitle="It investigates with read-only tools and may only PROPOSE changes. A human approves them."
      />

      {config.data && !configured && (
        <p
          role="status"
          className="mb-5 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
        >
          LLM not configured on this server: set <code>LLM_API_KEY</code> and <code>LLM_MODEL</code>{' '}
          for the API to use the agent.
        </p>
      )}

      {can('agent:run') && (
        <Card title="Diagnose an endpoint" className="mb-5">
          <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
            <Field label="Endpoint">
              {(id) => (
                <select
                  id={id}
                  required
                  value={endpointId}
                  onChange={(e) => setEndpointId(e.target.value)}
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
            <Field label="Question (optional)">
              {(id) => (
                <input
                  id={id}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder="Why is this endpoint failing?"
                  className={`${inputClass} w-80`}
                />
              )}
            </Field>
            <Button
              type="submit"
              variant="primary"
              disabled={!configured || !endpointId || start.isPending}
            >
              {start.isPending ? 'Starting…' : 'Diagnose'}
            </Button>
          </form>
          <InlineError error={start.error} />
          {config.data && (
            <p className="mt-2 text-xs text-slate-500">
              Limits per run: {config.data.limits.max_steps} model turns,{' '}
              {config.data.limits.wall_time_ms / 1000} s,{' '}
              {config.data.limits.token_budget.toLocaleString()} tokens;{' '}
              {config.data.limits.runs_per_hour} runs per hour. Model: {config.data.model ?? '—'}.
            </p>
          )}
        </Card>
      )}

      <Card title="Runs">
        {runs.isPending ? (
          <Loading />
        ) : runs.isError ? (
          <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />
        ) : runs.data.data.length === 0 ? (
          <Empty>No investigations yet.</Empty>
        ) : (
          <>
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Run</th>
                  <th className={thClass}>Status</th>
                  <th className={thClass}>Diagnosis</th>
                  <th className={thClass}>Endpoint</th>
                  <th className={thClass}>Tokens</th>
                  <th className={thClass}>Started</th>
                </tr>
              </thead>
              <tbody>
                {runs.data.data.map((run) => (
                  <tr key={run.id}>
                    <td className={tdClass}>
                      <Link to={`/agent/runs/${run.id}`} className="font-mono text-xs underline">
                        {shortId(run.id)}
                      </Link>
                    </td>
                    <td className={tdClass}>
                      <AgentStatusBadge status={run.status} />
                    </td>
                    <td className={`${tdClass} text-xs`}>{run.category ?? run.error ?? '—'}</td>
                    <td className={tdClass}>
                      {run.endpoint_id ? (
                        <Link
                          to={`/endpoints/${run.endpoint_id}`}
                          className="font-mono text-xs underline"
                        >
                          {shortId(run.endpoint_id)}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className={`${tdClass} text-xs tabular-nums`}>
                      {(run.input_tokens + run.output_tokens).toLocaleString()}
                    </td>
                    <td
                      className={`${tdClass} text-xs text-slate-600`}
                      title={formatTime(run.started_at)}
                    >
                      {relative(run.started_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pager
              page={pager.page}
              hasNext={runs.data.next_cursor !== null}
              onPrev={pager.prev}
              onNext={() => runs.data.next_cursor && pager.next(runs.data.next_cursor)}
            />
          </>
        )}
      </Card>
    </>
  );
}
