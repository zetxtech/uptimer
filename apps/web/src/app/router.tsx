import { Suspense } from 'react';
import { createBrowserRouter } from 'react-router-dom';

import { StatusPage } from '../pages/StatusPage';
import {
  ADMIN_ANALYTICS_PATH,
  ADMIN_EVENTS_PATH,
  ADMIN_EVENT_DETAIL_ROUTE,
  ADMIN_LOGIN_PATH,
  ADMIN_INCIDENT_DETAIL_ROUTE,
  ADMIN_SIMILAR_INCIDENTS_ROUTE,
  ADMIN_MONITOR_DETAIL_ROUTE,
  ADMIN_PATH,
  ADMIN_HEARTBEATS_PATH,
  ADMIN_PROBES_PATH,
  ADMIN_REPORTING_PATH,
} from './adminPaths';
import { ProtectedRoute } from './ProtectedRoute';
import { PageLoading } from './PageLoading';

import {
  AdminDashboard,
  AdminAnalytics,
  AdminProbes,
  IncidentHistoryPage,
  MaintenanceHistoryPage,
  AdminMonitorDetail,
  AdminHeartbeats,
  AdminEvents,
  AdminEventDetail,
  AdminReporting,
  AdminIncidentDetail,
  AdminSimilarIncidents,
  AdminLogin,
} from './routeModules';

function PageFallback() {
  return <PageLoading />;
}

export const router = createBrowserRouter([
  { path: '/', element: <StatusPage /> },
  {
    path: '/history/incidents',
    element: (
      <Suspense fallback={<PageFallback />}>
        <IncidentHistoryPage />
      </Suspense>
    ),
  },
  {
    path: '/history/maintenance',
    element: (
      <Suspense fallback={<PageFallback />}>
        <MaintenanceHistoryPage />
      </Suspense>
    ),
  },
  {
    path: ADMIN_PATH,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminDashboard />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_MONITOR_DETAIL_ROUTE,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminMonitorDetail />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_INCIDENT_DETAIL_ROUTE,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminIncidentDetail />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_SIMILAR_INCIDENTS_ROUTE,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminSimilarIncidents />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_HEARTBEATS_PATH,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminHeartbeats />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_EVENTS_PATH,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminEvents />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_EVENT_DETAIL_ROUTE,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminEventDetail />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_REPORTING_PATH,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminReporting />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_ANALYTICS_PATH,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminAnalytics />
        </Suspense>
      </ProtectedRoute>
    ),
  },
  {
    path: ADMIN_LOGIN_PATH,
    element: (
      <Suspense fallback={<PageFallback />}>
        <AdminLogin />
      </Suspense>
    ),
  },
  {
    path: ADMIN_PROBES_PATH,
    element: (
      <ProtectedRoute>
        <Suspense fallback={<PageFallback />}>
          <AdminProbes />
        </Suspense>
      </ProtectedRoute>
    ),
  },
]);
