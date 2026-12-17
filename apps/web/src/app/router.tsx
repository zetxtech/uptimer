import { createBrowserRouter, Navigate, Outlet } from 'react-router-dom';

import { StatusPage } from '../pages/StatusPage';
import { ADMIN_LOGIN_PATH, ADMIN_PATH } from './adminPaths';
import { ProtectedRoute } from './ProtectedRoute';

import {
  AdminDashboard,
  AdminAnalytics,
  AdminCloudflare,
  AdminPluginDetail,
  AdminPlugins,
  AdminProbes,
  IncidentHistoryPage,
  MaintenanceHistoryPage,
  AdminMonitorDetail,
  AdminHeartbeats,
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
      { path: 'events', element: <Navigate to={`${ADMIN_PATH}?tab=incidents`} replace /> },
      { path: 'events/:id', element: <Navigate to={`${ADMIN_PATH}?tab=incidents`} replace /> },
      { path: 'reporting', lazy: AdminReporting.routeLazy },
      { path: 'analytics', lazy: AdminAnalytics.routeLazy },
      { path: 'probes', lazy: AdminProbes.routeLazy },
      { path: 'plugins', lazy: AdminPlugins.routeLazy },
      { path: 'plugins/:pluginId', lazy: AdminPluginDetail.routeLazy },
      { path: 'cloudflare', lazy: AdminCloudflare.routeLazy },
    ],
  },
  {
    path: ADMIN_LOGIN_PATH,
    lazy: AdminLogin.routeLazy,
  },
]);
