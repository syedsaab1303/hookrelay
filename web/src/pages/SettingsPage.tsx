import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { apiFetch, qs } from '../api/client';
import type { ApiKey, AuditLogEntry, CreatedApiKey, Page, Role } from '../api/types';
import { useAuth } from '../auth';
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
  Pager,
  SecretOnce,
  tableClass,
  tdClass,
  thClass,
  usePager,
} from '../components/ui';
import { formatTime, relative, shortId } from '../format';

const ROLES: Role[] = ['admin', 'operator', 'viewer', 'ingest'];

/** Screen 8 (admin): API keys and the audit log. */
export function SettingsPage() {
  const { can } = useAuth();
  if (!can('admin:manage')) {
    return (
      <>
        <PageHeader title="Settings" />
        <Empty>Only admin keys can manage API keys and read the audit log.</Empty>
      </>
    );
  }
  return (
    <>
      <PageHeader title="Settings" subtitle="API keys and the audit log of this tenant." />
      <div className="space-y-5">
        <ApiKeys />
        <AuditLog />
      </div>
    </>
  );
}

function ApiKeys() {
  const { me } = useAuth();
  const queryClient = useQueryClient();
  const pager = usePager('keys');
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('ingest');
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);

  const keys = useQuery({
    queryKey: ['api-keys', pager.cursor],
    queryFn: () => apiFetch<Page<ApiKey>>(`/v1/api-keys${qs({ limit: 50, cursor: pager.cursor })}`),
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    void queryClient.invalidateQueries({ queryKey: ['audit-log'] });
  };

  const create = useMutation({
    mutationFn: () =>
      apiFetch<CreatedApiKey>('/v1/api-keys', {
        method: 'POST',
        body: { name: name.trim(), role },
      }),
    onSuccess: (key) => {
      setCreated(key);
      setName('');
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/api-keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setRevoking(null);
      refresh();
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };

  return (
    <Card title="API keys">
      {created && (
        <div className="mb-4">
          <SecretOnce
            label={`New ${created.role} key "${created.name}"`}
            value={created.key}
            onDone={() => setCreated(null)}
          />
        </div>
      )}
      <form onSubmit={submit} className="mb-4 flex flex-wrap items-end gap-3">
        <Field label="Name">
          {(id) => (
            <input
              id={id}
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        <Field label="Role">
          {(id) => (
            <select
              id={id}
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              className={inputClass}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button type="submit" variant="primary" disabled={create.isPending || !name.trim()}>
          Create key
        </Button>
      </form>
      <InlineError error={create.error} />

      {keys.isPending ? (
        <Loading />
      ) : keys.isError ? (
        <ErrorState error={keys.error} onRetry={() => void keys.refetch()} />
      ) : keys.data.data.length === 0 ? (
        <Empty>No keys.</Empty>
      ) : (
        <>
          <table className={tableClass}>
            <thead>
              <tr>
                <th className={thClass}>Name</th>
                <th className={thClass}>Role</th>
                <th className={thClass}>Prefix</th>
                <th className={thClass}>Last used</th>
                <th className={thClass}>Status</th>
                <th className={thClass} />
              </tr>
            </thead>
            <tbody>
              {keys.data.data.map((key) => (
                <tr key={key.id}>
                  <td className={tdClass}>
                    {key.name}
                    {key.id === me?.key.id && (
                      <span className="ml-1.5 text-xs text-slate-500">(this session)</span>
                    )}
                  </td>
                  <td className={tdClass}>
                    <Badge tone="blue">{key.role}</Badge>
                  </td>
                  <td className={`${tdClass} font-mono text-xs`}>{key.prefix}…</td>
                  <td className={`${tdClass} text-xs text-slate-600`}>
                    {key.last_used_at ? relative(key.last_used_at) : 'never'}
                  </td>
                  <td className={tdClass}>
                    {key.revoked_at ? (
                      <Badge tone="red">revoked</Badge>
                    ) : (
                      <Badge tone="green">active</Badge>
                    )}
                  </td>
                  <td className={`${tdClass} text-right`}>
                    {!key.revoked_at && (
                      <Button variant="ghost" onClick={() => setRevoking(key)}>
                        Revoke
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager
            page={pager.page}
            hasNext={keys.data.next_cursor !== null}
            onPrev={pager.prev}
            onNext={() => keys.data.next_cursor && pager.next(keys.data.next_cursor)}
          />
        </>
      )}

      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke "${revoking?.name ?? ''}"?`}
        confirmLabel="Revoke"
        danger
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onCancel={() => setRevoking(null)}
      >
        <p>The key stops working on its very next request. This cannot be undone.</p>
        {revoking?.id === me?.key.id && (
          <p className="font-medium text-red-700">
            This is the key you are signed in with: you will be signed out.
          </p>
        )}
        <InlineError error={revoke.error} />
      </ConfirmDialog>
    </Card>
  );
}

function AuditLog() {
  const pager = usePager('audit');
  const log = useQuery({
    queryKey: ['audit-log', pager.cursor],
    queryFn: () =>
      apiFetch<Page<AuditLogEntry>>(`/v1/audit-log${qs({ limit: 25, cursor: pager.cursor })}`),
    refetchInterval: 10_000,
  });

  return (
    <Card title="Audit log">
      {log.isPending ? (
        <Loading />
      ) : log.isError ? (
        <ErrorState error={log.error} onRetry={() => void log.refetch()} />
      ) : log.data.data.length === 0 ? (
        <Empty>Nothing recorded yet.</Empty>
      ) : (
        <>
          <table className={tableClass}>
            <thead>
              <tr>
                <th className={thClass}>When</th>
                <th className={thClass}>Who</th>
                <th className={thClass}>Action</th>
                <th className={thClass}>Target</th>
                <th className={thClass}>Details</th>
              </tr>
            </thead>
            <tbody>
              {log.data.data.map((entry) => (
                <tr key={entry.id}>
                  <td className={`${tdClass} text-xs`} title={formatTime(entry.created_at)}>
                    {relative(entry.created_at)}
                  </td>
                  <td className={`${tdClass} text-xs`}>
                    {entry.actor_role ? (
                      <>
                        {entry.actor_role}{' '}
                        <span className="font-mono text-slate-500">
                          {shortId(entry.actor_key_id ?? '')}
                        </span>
                      </>
                    ) : (
                      <span className="text-slate-500">system</span>
                    )}
                  </td>
                  <td className={`${tdClass} font-mono text-xs`}>{entry.action}</td>
                  <td className={`${tdClass} text-xs`}>
                    {entry.target_type}{' '}
                    <span className="font-mono text-slate-500">
                      {shortId(entry.target_id ?? '')}
                    </span>
                  </td>
                  <td className={`${tdClass} font-mono text-xs text-slate-600`}>
                    {entry.details ? JSON.stringify(entry.details) : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager
            page={pager.page}
            hasNext={log.data.next_cursor !== null}
            onPrev={pager.prev}
            onNext={() => log.data.next_cursor && pager.next(log.data.next_cursor)}
          />
        </>
      )}
    </Card>
  );
}
