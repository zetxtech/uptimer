import { useEffect } from 'react';
import { faviconPath, type FaviconStatus } from '../utils/statusFavicon';

function setFavicon(status: FaviconStatus) {
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  const href = faviconPath(status);
  if (icon && icon.getAttribute('href') !== href) icon.setAttribute('href', href);
}

export function useStatusFavicon(status: FaviconStatus) {
  useEffect(() => {
    setFavicon(status);
    return () => setFavicon('neutral');
  }, [status]);
}
