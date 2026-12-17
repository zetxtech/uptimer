/**
 * Plugin registry: the one place that knows which plugins exist.
 *
 * To add your own plugin:
 *   1. create `plugins/<your-plugin>/index.ts` exporting `definePlugin({ ... })` (see plugins/README.md);
 *   2. import it here and append it to the array;
 *   3. deploy, then enable it in the admin UI (插件).
 */
import type { PluginDefinition } from './api';
import cloudflareDnsFailover from '../../../../plugins/cloudflare-dns-failover';

const pluginDefinitions: PluginDefinition[] = [cloudflareDnsFailover];

export function listPluginDefinitions(): PluginDefinition[] {
  return pluginDefinitions;
}

export function findPluginDefinition(id: string): PluginDefinition | undefined {
  return pluginDefinitions.find((plugin) => plugin.id === id);
}
