import { createBrowserRouter, Outlet } from 'react-router-dom';

import { StatusPage } from '../pages/StatusPage';
import { ADMIN_LOGIN_PATH, ADMIN_PATH } from './adminPaths';
import { ProtectedRoute } from './ProtectedRoute';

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

export const router = createBrowserRouter([
  { path: '/', element: <StatusPage /> },
  {
    path: '/history/incidents',
    lazy: IncidentHistoryPage.routeLazy,
  },
  {
    path: '/history/maintenance',
    lazy: MaintenanceHistoryPage.routeLazy,
  },
  {
    path: ADMIN_PATH,
    element: (
      <ProtectedRoute>
        <Outlet />
      </ProtectedRoute>
    ),
    children: [
      { index: true, lazy: AdminDashboard.routeLazy },
      { path: 'monitors/:id', lazy: AdminMonitorDetail.routeLazy },
      { path: 'incidents/:id', lazy: AdminIncidentDetail.routeLazy },
      { path: 'similar-incidents/:id', lazy: AdminSimilarIncidents.routeLazy },
      { path: 'heartbeats', lazy: AdminHeartbeats.routeLazy },
      { path: 'events', lazy: AdminEvents.routeLazy },
      { path: 'events/:id', lazy: AdminEventDetail.routeLazy },
      { path: 'reporting', lazy: AdminReporting.routeLazy },
      { path: 'analytics', lazy: AdminAnalytics.routeLazy },
      { path: 'probes', lazy: AdminProbes.routeLazy },
    ],
  },
  {
    path: ADMIN_LOGIN_PATH,
    lazy: AdminLogin.routeLazy,
  },
]);
