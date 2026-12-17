import type { ComponentType } from 'react';

type RouteComponent = ComponentType;
type RouteModule = { default: RouteComponent };

function preloadablePage(load: () => Promise<RouteModule>) {
  let pending: Promise<RouteComponent> | undefined;

  function preload() {
    if (!pending) {
      pending = load().then(
        (module) => module.default,
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      );
    }
    return pending;
  }

  async function routeLazy() {
    return { Component: await preload() };
  }

  return { preload, routeLazy };
}

export const AdminDashboard = preloadablePage(async () => {
  const mod = await import('../pages/AdminDashboard');
  return { default: mod.AdminDashboard };
});

export const AdminAnalytics = preloadablePage(async () => {
  const mod = await import('../pages/AdminAnalytics');
  return { default: mod.AdminAnalytics };
});

export const AdminPluginDetail = preloadablePage(async () => {
  const mod = await import('../pages/AdminPluginDetail');
  return { default: mod.AdminPluginDetail };
});

export const AdminCloudflare = preloadablePage(async () => {
  const mod = await import('../pages/AdminCloudflare');
  return { default: mod.AdminCloudflare };
});

export const AdminProbes = preloadablePage(async () => {
  const mod = await import('../pages/AdminProbes');
  return { default: mod.AdminProbes };
});

export const AdminPlugins = preloadablePage(async () => {
  const mod = await import('../pages/AdminPlugins');
  return { default: mod.AdminPlugins };
});

export const IncidentHistoryPage = preloadablePage(async () => {
  const mod = await import('../pages/IncidentHistoryPage');
  return { default: mod.IncidentHistoryPage };
});

export const MaintenanceHistoryPage = preloadablePage(async () => {
  const mod = await import('../pages/MaintenanceHistoryPage');
  return { default: mod.MaintenanceHistoryPage };
});

export const AdminMonitorDetail = preloadablePage(async () => {
  const mod = await import('../pages/AdminMonitorDetail');
  return { default: mod.AdminMonitorDetail };
});

export const AdminHeartbeats = preloadablePage(async () => {
  const mod = await import('../pages/AdminHeartbeats');
  return { default: mod.AdminHeartbeats };
});

export const AdminReporting = preloadablePage(async () => {
  const mod = await import('../pages/AdminReporting');
  return { default: mod.AdminReporting };
});

export const AdminIncidentDetail = preloadablePage(async () => {
  const mod = await import('../pages/AdminIncidentDetail');
  return { default: mod.AdminIncidentDetail };
});

export const AdminSimilarIncidents = preloadablePage(async () => {
  const mod = await import('../pages/AdminSimilarIncidents');
  return { default: mod.AdminSimilarIncidents };
});

export const AdminLogin = preloadablePage(async () => {
  const mod = await import('../pages/AdminLogin');
  return { default: mod.AdminLogin };
});

export const publicRouteModules = [IncidentHistoryPage, MaintenanceHistoryPage];
export const adminRouteModules = [
  AdminDashboard,
  AdminAnalytics,
  AdminHeartbeats,
  AdminProbes,
  AdminPlugins,
  AdminReporting,
  AdminMonitorDetail,
  AdminIncidentDetail,
  AdminSimilarIncidents,
];
