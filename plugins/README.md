# Plugins

Plugins are operator-written automations that live in this repository and run inside the worker.
A plugin reacts to monitor events (down, recovered) and can queue deferred actions, for example
"switch this Cloudflare DNS record if the monitor is still down in five minutes".

Code and configuration are separate on purpose:

- **Code** lives here, one folder per plugin (`plugins/<id>/index.ts`), and is registered in
  `apps/worker/src/plugins/registry.ts`. Plugins are deployed with the worker.
- **State** (enabled flag, configuration, pending actions) lives in D1, so toggling and configuring a
  plugin never needs a redeploy. The admin UI exposes it under **插件 / Plugins**.

Plugins are first-party code: they run with the worker's bindings and secrets. Keep secrets in
Worker secrets and reference them **by name** from a `secret` field — never store a secret value in
the database.

## Writing a plugin

1. Create `plugins/<your-plugin>/index.ts`:

```ts
import { definePlugin } from '../../apps/worker/src/plugins/api';

export default definePlugin({
  id: 'my-plugin', // stable; changing it resets the stored state
  name: 'My plugin',
  description: 'What it does, in one sentence.',
  locales: {
    'zh-CN': {
      name: '我的插件',
      description: '一句话说明。',
      fields: { monitors: { label: '监控项', description: '哪些监控项触发它。' } },
    },
  },
  defaultEnabled: false,
  configFields: [
    {
      key: 'monitors',
      type: 'monitors',
      label: 'Monitors',
      description: 'Monitors whose downtime triggers this plugin.',
    },
    {
      key: 'after_minutes',
      type: 'number',
      label: 'Wait (minutes)',
      min: 0,
      max: 1440,
      integer: true,
      default: 5,
    },
    {
      key: 'channel',
      type: 'select',
      label: 'Channel',
      options: [
        { value: 'ops', label: 'Ops' },
        { value: 'oncall', label: 'On-call' },
      ],
      default: 'ops',
    },
    {
      key: 'webhook_url',
      type: 'text',
      label: 'Webhook URL',
      section: 'monitorDown', // shown under "When a monitor goes down"
    },
    {
      key: 'token_secret',
      type: 'secret',
      label: 'Webhook token',
      default: 'MY_PLUGIN_TOKEN',
    },
  ],

  hooks: {
    async monitorDown(ctx, event) {
      const config = ctx.pluginConfig;
      if (!config.monitors.includes(event.monitor.id)) return;
      // Do not arm anything for an outage that already closed inside the same tick.
      if (event.state.status !== null && event.state.status !== 'down') return;
      await ctx.schedule({
        key: `notify:${event.monitor.id}`,
        afterSec: config.after_minutes * 60,
        monitorId: event.monitor.id,
      });
    },
    async monitorUp(ctx, event) {
      await ctx.cancel(`notify:${event.monitor.id}`);
    },
  },

  async runScheduled(ctx, run) {
    if (run.state?.status !== 'down') return; // recovered before the delay elapsed
    ctx.log(`still down: ${run.monitor?.name}`);
  },
});
```

2. Register it in `apps/worker/src/plugins/registry.ts`:

```ts
import myPlugin from '../../../../plugins/my-plugin';
const pluginDefinitions: PluginDefinition[] = [cloudflareDnsFailover, myPlugin];
```

3. Deploy, then enable and configure it on the **插件** page.

## Contract

`definePlugin` fields:

| Field            | Meaning                                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `id`             | Stable identifier used in the database and the UI.                                                             |
| `name`           | Display name; `locales` can override it per language (`en`, `zh-CN`, `zh-TW`, `ja`, `es`).                     |
| `description`    | One or two sentences for the plugin list.                                                                      |
| `defaultEnabled` | Whether a freshly registered plugin starts enabled. Default `false`.                                           |
| `timeoutMs`      | Budget for a single hook or job run; default 10s. A timeout is recorded as a plugin error.                     |
| `configFields`   | The configuration form (see below). The admin UI renders the controls and `ctx.pluginConfig` is typed from it. |

### Configuration fields

Operators never edit JSON. Each field becomes a labeled control in the admin UI, and the same
declaration drives validation and defaults at runtime. Available types:

| Type       | Control                                                 | Value in `ctx.pluginConfig`        |
| ---------- | ------------------------------------------------------- | ---------------------------------- |
| `text`     | single-line input                                       | `string`                           |
| `textarea` | multi-line input                                        | `string`                           |
| `number`   | numeric input (`min`, `max`, `step`, `integer`)         | `number`                           |
| `boolean`  | checkbox                                                | `boolean` (absent means `false`)   |
| `select`   | dropdown built from `options`                           | the chosen option value            |
| `monitor`  | single monitor picker                                   | monitor id (`number`)              |
| `monitors` | monitor checklist                                       | `number[]` (`minItems`, default 1) |
| `secret`   | input with the known Worker secret names as suggestions | `string` — the secret NAME         |

Common options: `label`, `description`, `default`, `required` (default true, unless a `default` is
given), `placeholder` and `section`. `section` decides where the field appears in the plugin card:
`general` (the default), or under the hook it belongs to — `monitorDown`, `monitorUp`,
`runScheduled` — so settings sit next to the trigger or action they configure.
`locales[locale].fields` overrides `label` and `description` per field key.

A required field without a stored value keeps the plugin from running and reports the reason on the
plugin row; a stored value that no longer matches the fields (for example after an edit) is reported
the same way. Optional fields without a value are simply absent from `ctx.pluginConfig`.

Hooks:

- `monitorDown(ctx, event)` — an outage opened (the monitor is confirmed down).
- `monitorUp(ctx, event)` — an outage closed: recovery, or the operator paused the monitor
  (`event.state.status === 'paused'`).
- `runScheduled(ctx, run)` — a due action queued with `ctx.schedule`.

`ctx` (the plugin context):

| Field          | Meaning                                                                                 |
| -------------- | --------------------------------------------------------------------------------------- |
| `env`          | Worker bindings and secrets. Read secrets by name; never write them into configuration. |
| `now`          | Current epoch seconds.                                                                  |
| `pluginConfig` | The validated configuration (field defaults fill anything unset).                       |
| `log(message)` | Console logging, prefixed with the plugin id.                                           |
| `kv`           | `get/set/del` per-plugin JSON scratch space (previous DNS value, fingerprints, …).      |
| `schedule()`   | Queue a deferred action. Same key replaces the pending action instead of stacking one.  |
| `cancel()`     | Cancel a pending action by key.                                                         |

`event` carries `monitor`, `state` (the monitor's current status), `outage` (raw episode),
`incident` (the linked event, if any) and `durationSec`.

## Semantics to know

- The runner looks at outages that opened or closed since the previous tick (once a minute) and calls
  the hooks in that order: downs first, then recoveries. A first-ever run only sets the cursor, so
  enabling a plugin never replays history.
- Hooks may run twice for the same event if a tick is retried — keep them idempotent (`ctx.schedule`
  and the example plugin's restore path already are).
- Actions are executed once. A failing action is retried with a 1–3 minute backoff and then marked
  failed; attempts and the error stay visible under "最近动作 / Recent actions", where a pending
  action can also be cancelled by hand.
- Disabling a plugin cancels its pending actions, so nothing fires after the toggle.
- Job history is trimmed after 30 days.

## Bundled plugin: Cloudflare DNS failover

`cloudflare-dns-failover` switches a Cloudflare DNS record to a standby value when a covered monitor
stays down for the configured time, and switches it back on recovery (the previous value is kept in
the plugin's key store; a paused monitor is left alone).

Setup:

1. Create a Cloudflare API token with **DNS edit** permission for the zone and store it as a Worker
   secret (default name `CLOUDFLARE_API_TOKEN`, changeable via the token field):

   ```sh
   pnpm --filter @uptimer/worker exec wrangler secret put CLOUDFLARE_API_TOKEN
   ```

2. Enable the plugin and fill in the form (monitors, delay, zone id, full record name, failover
   value, whether to switch back).

## Testing a plugin

Worker tests run with an in-memory D1. See `apps/worker/test/cloudflare-dns-failover.test.ts` for a
plugin driven through `runPluginPass` with a mocked `fetch`, and `apps/worker/test/plugin-runner.test.ts`
for the runner contract itself (including how declared fields turn into `ctx.pluginConfig`).
