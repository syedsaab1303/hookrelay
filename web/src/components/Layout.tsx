import { Navigate, NavLink, Outlet, useLocation } from 'react-router';
import type { Capability } from '../api/types';
import { useAuth } from '../auth';
import { Badge, Button, Loading } from './ui';

const NAV: { to: string; label: string; needs?: Capability }[] = [
  { to: '/', label: 'Overview' },
  { to: '/endpoints', label: 'Endpoints' },
  { to: '/events', label: 'Events' },
  { to: '/deliveries', label: 'Deliveries' },
  { to: '/dead-letters', label: 'Dead letters' },
  { to: '/agent', label: 'AI agent', needs: 'agent:run' },
  { to: '/settings', label: 'Settings', needs: 'admin:manage' },
];

/** Signed-in frame. Anyone not signed in is sent to /login (and back here afterwards). */
export function Layout() {
  const { state, me, logout, can } = useAuth();
  const location = useLocation();

  if (state.status === 'restoring') return <Loading label="Restoring your session…" />;
  if (state.status === 'signed_out' || !me) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }

  return (
    <div className="flex min-h-screen">
      <aside className="w-52 shrink-0 border-r border-slate-200 bg-white">
        <div className="px-4 py-4">
          <p className="text-base font-semibold">HookRelay</p>
          <p className="text-xs text-slate-500">webhook delivery</p>
        </div>
        <nav aria-label="Main">
          <ul className="space-y-0.5 px-2">
            {NAV.filter((item) => !item.needs || can(item.needs)).map((item) => (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  end={item.to === '/'}
                  className={({ isActive }) =>
                    `block rounded-md px-3 py-1.5 text-sm ${isActive ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'}`
                  }
                >
                  {item.label}
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
      </aside>

      <div className="min-w-0 flex-1">
        <header className="flex flex-wrap items-center justify-end gap-3 border-b border-slate-200 bg-white px-6 py-2.5 text-sm">
          <span className="text-slate-600">
            Tenant <span className="font-medium text-slate-900">{me.tenant.name}</span>
          </span>
          <Badge tone="blue">{me.role}</Badge>
          <code className="text-xs text-slate-500" title={me.key.name}>
            {me.key.prefix}…
          </code>
          <Button variant="ghost" onClick={() => logout()}>
            Sign out
          </Button>
        </header>
        <main className="mx-auto max-w-6xl px-6 py-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
