import type { RouteObject } from 'react-router';
import { Layout } from './components/Layout';
import { Empty, PageHeader } from './components/ui';
import { AgentPage } from './pages/AgentPage';
import { AgentRunPage } from './pages/AgentRunPage';
import { DeadLettersPage } from './pages/DeadLettersPage';
import { DeliveriesPage } from './pages/DeliveriesPage';
import { DeliveryDetailPage } from './pages/DeliveryDetailPage';
import { EndpointDetailPage } from './pages/EndpointDetailPage';
import { EndpointsPage } from './pages/EndpointsPage';
import { EventDetailPage } from './pages/EventDetailPage';
import { EventsPage } from './pages/EventsPage';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { SettingsPage } from './pages/SettingsPage';

/** BUILD_SPEC 8.2 screens 1-8 (7 = the AI agent). */
export const routes: RouteObject[] = [
  { path: '/login', element: <LoginPage /> },
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <OverviewPage /> },
      { path: 'endpoints', element: <EndpointsPage /> },
      { path: 'endpoints/:id', element: <EndpointDetailPage /> },
      { path: 'events', element: <EventsPage /> },
      { path: 'events/:id', element: <EventDetailPage /> },
      { path: 'deliveries', element: <DeliveriesPage /> },
      { path: 'deliveries/:id', element: <DeliveryDetailPage /> },
      { path: 'dead-letters', element: <DeadLettersPage /> },
      { path: 'agent', element: <AgentPage /> },
      { path: 'agent/runs/:id', element: <AgentRunPage /> },
      { path: 'settings', element: <SettingsPage /> },
      {
        path: '*',
        element: (
          <>
            <PageHeader title="Not found" />
            <Empty>There is no page here.</Empty>
          </>
        ),
      },
    ],
  },
];
