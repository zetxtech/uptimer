import { lazy, useState, type ComponentType } from 'react';

function preloadablePage(load: () => Promise<{ default: ComponentType }>) {
  let component: ComponentType | undefined;
  let pending: ReturnType<typeof load> | undefined;

  function preload() {
    if (!pending) {
      pending = load().then(
        (module) => {
          component = module.default;
          return module;
        },
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      );
    }
    return pending;
  }

  const LazyPage = lazy(preload);
  function Page() {
    const [Component] = useState<ComponentType>(() => component ?? LazyPage);
    return <Component />;
  }
  return Object.assign(Page, { preload });
}

export const AdminDashboard = preloadablePage(async () => {
  const mod = await import('../pages/AdminDashboard');
  return { default: mod.AdminDashboard };
});

export const AdminAnalytics = preloadablePage(async () => {
  const mod = await import('../pages/AdminAnalytics');
  return { default: mod.AdminAnalytics };
});

export const AdminProbes = preloadablePage(async () => {
  const mod = await import('../pages/AdminProbes');
  return { default: mod.AdminProbes };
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

export const AdminEvents = preloadablePage(async () => {
  const mod = await import('../pages/AdminEvents');
  return { default: mod.AdminEvents };
});

export const AdminEventDetail = preloadablePage(async () => {
  const mod = await import('../pages/AdminEventDetail');
  return { default: mod.AdminEventDetail };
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
  AdminEvents,
  AdminHeartbeats,
  AdminProbes,
  AdminReporting,
  AdminMonitorDetail,
  AdminIncidentDetail,
  AdminEventDetail,
  AdminSimilarIncidents,
];
