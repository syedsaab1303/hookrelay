import { useState, type FormEvent } from 'react';
import { Navigate, useLocation } from 'react-router';
import { ApiError } from '../api/client';
import { useAuth } from '../auth';
import { Button, errorMessage, Field, inputClass } from '../components/ui';

/** Screen 1: paste an API key. GET /v1/me tells us the tenant and the role. */
export function LoginPage() {
  const { state, login } = useAuth();
  const location = useLocation();
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (state.status === 'signed_in') {
    const from = (location.state as { from?: string } | null)?.from;
    return <Navigate to={from && from !== '/login' ? from : '/'} replace />;
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(key.trim());
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'That API key is not valid (unknown, mistyped or revoked).'
          : errorMessage(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <form
        onSubmit={(e) => void submit(e)}
        className="w-full max-w-md space-y-4 rounded-lg border border-slate-200 bg-white p-6 shadow-sm"
      >
        <div>
          <h1 className="text-lg font-semibold">Sign in to HookRelay</h1>
          <p className="mt-1 text-sm text-slate-500">
            Paste an API key (admin, operator or viewer). <code>pnpm seed</code> prints demo keys.
          </p>
        </div>
        {state.status === 'signed_out' && state.notice && (
          <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">{state.notice}</p>
        )}
        <Field
          label="API key"
          hint="Kept in this browser tab only (sessionStorage) and sent as a Bearer header."
        >
          {(id) => (
            <input
              id={id}
              type="password"
              autoComplete="off"
              spellCheck={false}
              required
              placeholder="hr_live_..."
              value={key}
              onChange={(e) => setKey(e.target.value)}
              className={inputClass}
            />
          )}
        </Field>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        <Button type="submit" variant="primary" className="w-full" disabled={busy || !key.trim()}>
          {busy ? 'Checking…' : 'Sign in'}
        </Button>
      </form>
    </div>
  );
}
