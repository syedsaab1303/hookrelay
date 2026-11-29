import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { apiFetch } from '../api/client';
import type { AgentAction, AgentRunDetail, AgentStep } from '../api/types';
import { useCan } from '../auth';
import { ActionStatusBadge, actionLabel, AgentStatusBadge } from '../components/agent';
import {
  Badge,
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
} from '../components/ui';
import { formatTime, relative, shortId } from '../format';

/** A field of the stored diagnosis as text ('' when missing). */
const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

interface Evidence {
  type: 'endpoint' | 'delivery';
  id: string;
  detail: string;
}

/** Screen 7 (run): live steps, the diagnosis with evidence links, proposals to approve, the trail. */
export function AgentRunPage() {
  const { id = '' } = useParams();
  const run = useQuery({
    queryKey: ['agent-run', id],
    queryFn: () => apiFetch<AgentRunDetail>(`/v1/agent/runs/${id}`),
    // 1 s while the agent works (BUILD_SPEC 8.1), then 5 s.
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 1_000 : 5_000),
  });

  if (run.isPending) return <Loading />;
  if (run.isError) return <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  const r = run.data;

  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">Investigation {shortId(r.id)}</span>
        }
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <AgentStatusBadge status={r.status} />
            <span>{r.goal}</span>
            {r.endpoint_id && (
              <Link className="font-mono text-xs underline" to={`/endpoints/${r.endpoint_id}`}>
                endpoint {shortId(r.endpoint_id)}
              </Link>
            )}
          </span>
        }
      />
      <div className="grid gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          <DiagnosisCard run={r} />
          <ActionsCard runId={r.id} actions={r.actions} />
        </div>
        <Card title="Run" className="lg:col-span-1">
          <dl className="space-y-2 text-sm">
            <div>
              <dt className="text-xs text-slate-500">Model</dt>
              <dd>
                {r.llm_provider ?? '—'} / {r.llm_model ?? '—'}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Tokens</dt>
              <dd className="tabular-nums">
                {r.input_tokens.toLocaleString()} in, {r.output_tokens.toLocaleString()} out
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Started</dt>
              <dd>{formatTime(r.started_at)}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Finished</dt>
              <dd>{r.finished_at ? formatTime(r.finished_at) : 'still running…'}</dd>
            </div>
            {r.error && (
              <div>
                <dt className="text-xs text-slate-500">Ended because</dt>
                <dd>{r.error}</dd>
              </div>
            )}
          </dl>
        </Card>
      </div>
      <Card title={`Audit trail (${r.steps.length} steps)`} className="mt-5">
        {r.steps.length === 0 ? <Empty>No steps yet.</Empty> : <StepList steps={r.steps} />}
      </Card>
    </>
  );
}

function DiagnosisCard({ run }: { run: AgentRunDetail }) {
  const d = run.diagnosis;
  if (run.status === 'running') {
    return (
      <Card title="Diagnosis">
        <p role="status" className="text-sm text-slate-600">
          The agent is investigating…
        </p>
      </Card>
    );
  }
  if (!d) return null;
  if (d['partial'] === true) {
    return (
      <Card title="No final diagnosis">
        <p className="text-sm">
          The run stopped ({text(d['reason'])}) before the agent submitted a diagnosis.
        </p>
        {typeof d['last_model_text'] === 'string' && (
          <p className="mt-2 text-sm text-slate-600">Last words: {d['last_model_text']}</p>
        )}
      </Card>
    );
  }
  const evidence = Array.isArray(d['evidence']) ? (d['evidence'] as Evidence[]) : [];
  const steps = Array.isArray(d['recommended_next_steps'])
    ? (d['recommended_next_steps'] as string[])
    : [];
  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          Diagnosis <Badge tone="blue">{text(d['category'])}</Badge>
          <span className="text-xs font-normal text-slate-500">
            confidence {text(d['confidence'])}
          </span>
        </span>
      }
    >
      <p className="text-sm">{text(d['summary'])}</p>
      {evidence.length > 0 && (
        <>
          <h3 className="mt-4 text-xs font-semibold tracking-wide text-slate-500 uppercase">
            Evidence
          </h3>
          <ul className="mt-1 space-y-1 text-sm">
            {evidence.map((e) => (
              <li key={`${e.type}-${e.id}`}>
                <Link
                  className="font-mono text-xs underline"
                  to={e.type === 'delivery' ? `/deliveries/${e.id}` : `/endpoints/${e.id}`}
                >
                  {e.type} {shortId(e.id)}
                </Link>{' '}
                <span className="text-slate-600">{e.detail}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {steps.length > 0 && (
        <>
          <h3 className="mt-4 text-xs font-semibold tracking-wide text-slate-500 uppercase">
            Next steps
          </h3>
          <ul className="mt-1 list-disc pl-5 text-sm">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </>
      )}
      <p className="mt-4 text-xs text-slate-500">
        Diagnosed by {text(d['diagnosed_by']) || 'llm'} ({text(d['model']) || run.llm_model || ''}).
        Every evidence id was checked to appear in a tool result of this run.
      </p>
    </Card>
  );
}

function ActionsCard({ runId, actions }: { runId: string; actions: AgentAction[] }) {
  const can = useCan();
  const queryClient = useQueryClient();
  const [deciding, setDeciding] = useState<{
    action: AgentAction;
    verb: 'approve' | 'reject';
  } | null>(null);
  const [note, setNote] = useState('');

  const decide = useMutation({
    mutationFn: ({ action, verb }: { action: AgentAction; verb: 'approve' | 'reject' }) =>
      apiFetch<AgentAction>(`/v1/agent/actions/${action.id}/${verb}`, {
        method: 'POST',
        body: note.trim() ? { note: note.trim() } : {},
      }),
    onSuccess: () => {
      setDeciding(null);
      setNote('');
      for (const key of [
        ['agent-run', runId],
        ['agent-runs'],
        ['endpoints'],
        ['deliveries'],
        ['stats'],
      ]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });
  const mayApprove = can('agent:approve');

  return (
    <Card title="Proposed actions">
      {actions.length === 0 ? (
        <Empty>The agent proposed no changes.</Empty>
      ) : (
        <ul className="space-y-3">
          {actions.map((action) => (
            <li key={action.id} className="rounded-md border border-slate-200 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{actionLabel(action.tool)}</span>
                  <ActionStatusBadge status={action.status} />
                  <code className="text-xs text-slate-500">{JSON.stringify(action.args)}</code>
                </div>
                {action.status === 'pending_approval' && (
                  <div className="flex gap-2">
                    <Button
                      variant="primary"
                      disabled={!mayApprove}
                      title={mayApprove ? undefined : 'Needs an operator or admin key'}
                      onClick={() => setDeciding({ action, verb: 'approve' })}
                    >
                      Approve
                    </Button>
                    <Button
                      disabled={!mayApprove}
                      title={mayApprove ? undefined : 'Needs an operator or admin key'}
                      onClick={() => setDeciding({ action, verb: 'reject' })}
                    >
                      Reject
                    </Button>
                  </div>
                )}
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Proposed {relative(action.proposed_at)}
                {action.status === 'pending_approval' &&
                  ` · expires ${relative(action.expires_at)}`}
                {action.decided_at && ` · decided ${relative(action.decided_at)}`}
                {action.decision_note && ` · "${action.decision_note}"`}
              </p>
              {action.result !== null && action.result !== undefined && (
                <pre className="mt-1 overflow-x-auto rounded bg-slate-50 p-2 text-xs">
                  {JSON.stringify(action.result)}
                </pre>
              )}
            </li>
          ))}
        </ul>
      )}
      {!mayApprove && actions.some((a) => a.status === 'pending_approval') && (
        <p className="mt-3 text-xs text-slate-500">
          Your key can read but not approve. An operator or admin decides; the server checks it too.
        </p>
      )}

      <ConfirmDialog
        open={deciding !== null}
        title={
          deciding
            ? `${deciding.verb === 'approve' ? 'Approve' : 'Reject'}: ${actionLabel(deciding.action.tool)}?`
            : ''
        }
        confirmLabel={deciding?.verb === 'approve' ? 'Approve and run' : 'Reject'}
        danger={deciding?.verb === 'approve'}
        busy={decide.isPending}
        onConfirm={() => deciding && decide.mutate(deciding)}
        onCancel={() => setDeciding(null)}
      >
        {deciding?.verb === 'approve' && (
          <p>
            It runs now, with YOUR key and role, exactly as if you did it by hand. It is written to
            the audit log.
          </p>
        )}
        <Field label="Note (optional)">
          {(fieldId) => (
            <input
              id={fieldId}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <InlineError error={decide.error} />
      </ConfirmDialog>
    </Card>
  );
}

const STEP_TONES: Record<AgentStep['kind'], 'gray' | 'blue' | 'purple' | 'red'> = {
  llm: 'purple',
  tool_call: 'blue',
  tool_result: 'gray',
  guardrail: 'red',
};

function StepList({ steps }: { steps: AgentStep[] }) {
  return (
    <ol className="space-y-1.5">
      {steps.map((step) => (
        <li key={step.idx} className="text-sm">
          <details>
            <summary className="flex cursor-pointer flex-wrap items-center gap-2">
              <span className="w-6 text-right text-xs text-slate-400 tabular-nums">{step.idx}</span>
              <Badge tone={STEP_TONES[step.kind]}>{step.kind.replace('_', ' ')}</Badge>
              <span className="font-mono text-xs">{step.name ?? ''}</span>
              {step.error && <span className="text-xs text-red-700">{step.error}</span>}
              {step.latency_ms !== null && (
                <span className="text-xs text-slate-400">{step.latency_ms} ms</span>
              )}
            </summary>
            <pre className="mt-1 ml-8 max-h-64 overflow-auto rounded bg-slate-50 p-2 text-xs whitespace-pre-wrap">
              {JSON.stringify({ input: step.input, output: step.output }, null, 2)}
            </pre>
          </details>
        </li>
      ))}
    </ol>
  );
}
