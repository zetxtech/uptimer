import type { MonitorStatus, PublicHomepageResponse } from '../api/types';

export type FaviconStatus = 'up' | 'down' | 'maintenance' | 'neutral';

export function bannerFaviconStatus(
  status: PublicHomepageResponse['banner']['status'] | undefined,
): FaviconStatus {
  switch (status) {
    case 'operational':
      return 'up';
    case 'partial_outage':
    case 'major_outage':
      return 'down';
    case 'maintenance':
      return 'maintenance';
    default:
      return 'neutral';
  }
}

export function monitorFaviconStatus(status: MonitorStatus | undefined): FaviconStatus {
  return status === 'up' || status === 'down' || status === 'maintenance' ? status : 'neutral';
}

export function faviconPath(status: FaviconStatus): string {
  return status === 'neutral' ? '/favicon.svg' : `/favicon-${status}.svg`;
}
