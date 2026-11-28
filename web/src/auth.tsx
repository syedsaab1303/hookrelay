import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { ApiError, apiFetch, getApiKey, onUnauthorized, setApiKey } from './api/client';
import type { Capability, MeResponse } from './api/types';

/**
 * Login = paste an API key. GET /v1/me says whose key it is (tenant, role, capabilities).
 * The capabilities only decide which buttons are SHOWN; the API checks every request anyway, so
 * hiding a button is convenience, not security.
 */

type AuthState =
  | { status: 'restoring' }
  | { status: 'signed_out'; notice?: string }
  | { status: 'signed_in'; me: MeResponse };

interface AuthValue {
  state: AuthState;
  /** Checks the key with GET /v1/me and keeps it only if it may use the dashboard. */
  login: (key: string) => Promise<void>;
  logout: (notice?: string) => void;
  /** The signed-in caller's identity. Only inside signed-in screens. */
  me: MeResponse | null;
  can: (capability: Capability) => boolean;
}

const AuthContext = createContext<AuthValue | null>(null);

/** A key that cannot read data (the `ingest` role) cannot use the dashboard. */
export const DASHBOARD_CAPABILITY: Capability = 'data:read';

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<AuthState>(() =>
    getApiKey() ? { status: 'restoring' } : { status: 'signed_out' },
  );

  const logout = useCallback(
    (notice?: string) => {
      setApiKey(null);
      queryClient.clear(); // nothing of the previous tenant stays in the cache
      setState(notice ? { status: 'signed_out', notice } : { status: 'signed_out' });
    },
    [queryClient],
  );

  useEffect(() => {
    onUnauthorized(() => logout('Your API key is no longer valid (revoked?). Sign in again.'));
  }, [logout]);

  // After a page reload the key is still in sessionStorage: ask the API who it belongs to.
  useEffect(() => {
    if (state.status !== 'restoring') return;
    let cancelled = false;
    apiFetch<MeResponse>('/v1/me')
      .then((me) => {
        if (cancelled) return;
        if (me.capabilities.includes(DASHBOARD_CAPABILITY)) setState({ status: 'signed_in', me });
        else logout();
      })
      .catch((err: unknown) => {
        if (!cancelled)
          logout(err instanceof ApiError ? err.message : 'Could not restore the session.');
      });
    return () => {
      cancelled = true;
    };
  }, [state.status, logout]);

  const login = useCallback(
    async (key: string) => {
      const me = await apiFetch<MeResponse>('/v1/me', { key });
      if (!me.capabilities.includes(DASHBOARD_CAPABILITY)) {
        throw new Error(
          `This is an "${me.role}" key: it can send events but not read them, so it cannot use the dashboard.`,
        );
      }
      setApiKey(key);
      queryClient.clear();
      setState({ status: 'signed_in', me });
    },
    [queryClient],
  );

  const value = useMemo<AuthValue>(() => {
    const me = state.status === 'signed_in' ? state.me : null;
    return {
      state,
      login,
      logout,
      me,
      can: (capability) => me?.capabilities.includes(capability) ?? false,
    };
  }, [state, login, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth() outside <AuthProvider>');
  return value;
}

/** Shorthand for role-aware rendering: `const can = useCan(); can('deliveries:replay')`. */
export function useCan(): (capability: Capability) => boolean {
  return useAuth().can;
}
