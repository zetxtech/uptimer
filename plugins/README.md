# Plugins

Plugins are operator-written automations that live in this repository and run inside the worker.
A plugin reacts to monitor events (down, recovered) and can queue deferred actions, for example
"switch this Cloudflare DNS record if the monitor is still down in five minutes".

Code and configuration are separate on purpose:

- **Code** lives here, one folder per plugin (`plugins/<id>/index.ts`), and is registered in
  `apps/worker/src/plugins/registry.ts`. Plugins are deployed with the worker.
- **State** lives in D1. The admin UI (**插件 / Plugins**) renders it as a **Settings** block plus a
  list of **Rules** (entries) the operator can add, edit and remove — no JSON, no redeploy.

Settings hold what is shared and saved once (tokens and secret names); every rule is one entry with
its own fields. Plugins are first-party code: they run with the worker's bindings and secrets. Keep
secrets in Worker secrets and reference them **by name** from a `secret` field.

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
      fields: { monitors: { label: '监控项' }, channel: { label: '通知渠道' } },
    },
  },
  defaultEnabled: false,

  // Saved once, shared by every rule below.
  settingsFields: [
    { key: 'token_secret', type: 'secret', label: 'Webhook token', default: 'MY_PLUGIN_TOKEN' },
  ],

  // One entry per rule the operator configures.
  entryFields: [
    {
      key: 'monitors',
      type: 'monitors',
      label: 'Monitors',
      description: 'Monitors whose downtime triggers this rule.',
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
      section: 'runScheduled',
      optionsFrom: 'channels', // filled by listOptions at runtime
    },
    {
      key: 'webhook_url',
      type: 'text',
      label: 'Webhook URL',
      section: 'monitorDown', // shown under "When a monitor goes down"
    },
  ],

  // Optional: supplies the choices for fields that declare `optionsFrom`.
  async listOptions(ctx, input) {
    if (input.key !== 'channels') return [];
    const token = (ctx.env as Record<string, unknown>)[ctx.settings.token_secret];
    if (typeof token !== 'string' || token === '') return []; // form falls back to free text
    return [
      { value: 'ops', label: 'Ops' },
      { value: 'oncall', label: 'On-call' },
    ];
  },

  hooks: {
    async monitorDown(ctx, event) {
      for (const entry of ctx.entries) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        // Do not arm anything for an outage that already closed inside the same tick.
        if (event.state.status !== null && event.state.status !== 'down') continue;
        await ctx.schedule({
          key: `notify:${entry.id}`,
          afterSec: entry.after_minutes * 60,
          monitorId: event.monitor.id,
          payload: { entry_id: entry.id },
        });
      }
    },
    async monitorUp(ctx, event) {
      for (const entry of ctx.entries) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        await ctx.cancel(`notify:${entry.id}`);
      }
    },
  },

  async runScheduled(ctx, run) {
    const payload = run.job.payload as { entry_id?: unknown } | null;
    const entry = ctx.entries.find((item) => item.id === payload?.entry_id);
    if (!entry) return; // rule removed while the action was pending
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

| Field                | Meaning                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `id`                 | Stable identifier used in the database and the UI.                                                     |
| `name`               | Display name; `locales` can override it per language (`en`, `zh-CN`, `zh-TW`, `ja`, `es`).             |
| `description`        | One or two sentences for the plugin list.                                                              |
| `defaultEnabled`     | Whether a freshly registered plugin starts enabled. Default `false`.                                   |
| `timeoutMs`          | Budget for a single hook or job run; default 10s. A timeout is recorded as a plugin error.             |
| `settingsFields`     | Global settings form (tokens, names, shared parameters) — saved once as `ctx.settings`.                |
| `entryFields`        | Per-rule form — the card grows a rules list; each rule is `ctx.entries[i]` with a stable `id`.         |
| `listOptions`        | Supplies the choices for fields that declare `optionsFrom`, called with the current settings.          |
| `monitorActions`     | Entries this plugin adds to a monitor's row menu (the "…" button); one with a `form` opens a dialog.   |
| `loadsMonitorAction` | Current values for such a dialog, or the rows for a read-only panel, for the monitor it was opened on. |
| `runsMonitorAction`  | Runs one of those menu entries for a monitor; return `{ message }` to show it as a toast.              |

### Configuration fields

Operators never edit JSON. Each field becomes a labeled control in the admin UI, and the same
declaration drives validation and defaults at runtime. Available types:

| Type       | Control                                                         | Value in `ctx.settings` / `ctx.entries`            |
| ---------- | --------------------------------------------------------------- | -------------------------------------------------- |
| `text`     | single-line input                                               | `string`                                           |
| `textarea` | multi-line input                                                | `string`                                           |
| `number`   | numeric input (`min`, `max`, `step`, `integer`)                 | `number`                                           |
| `boolean`  | checkbox                                                        | `boolean` (absent means `false`)                   |
| `select`   | dropdown built from `options` or `optionsFrom`                  | the chosen value                                   |
| `monitor`  | single monitor picker                                           | monitor id (`number`), or a plugin item (`string`) |
| `monitors` | monitor checklist                                               | `Array<number \| string>` (`minItems`, default 1)  |
| `secret`   | input with the known Worker secret names as suggestions         | `string` — the secret NAME                         |
| `rows`     | list of sub-forms the operator can add and remove (`rowFields`) | `Array<{ id: string } & RowFields>`                |

Common options: `label`, `description`, `default`, `required` (default true, unless a `default` is
given), `placeholder` and `section`. `section` decides where a field appears inside its form:
`general` (the default), or under the hook it belongs to — `monitorDown`, `monitorUp`,
`runScheduled` — so settings sit next to the trigger or action they configure.
`locales[locale].fields` overrides `label` and `description` per field key, and `options: { value: 'label' }` inside a field translates its own dropdown choices.

A required field without a value keeps the plugin from running and reports the reason on the plugin
row; a stored value that no longer matches the fields is reported the same way. Optional fields
without a value are simply absent.

### Dynamic choices (`optionsFrom` + `listOptions`)

A field can have its choices supplied at runtime by the plugin: declare `optionsFrom: 'zones'` (any
key) and implement `listOptions(ctx, { key })`. The admin UI asks the worker for that key and:

- renders a dropdown when the plugin returns items (for example the zones of the Cloudflare account
  behind the configured token, or channels fetched from a webhook);
- falls back to a plain text input with a hint when nothing comes back (an unconfigured token, for
  example) — throw an `Error` only if you want the reason shown next to the field;
- for `monitor` / `monitors` fields the returned items are **appended to the real monitors**, so a
  plugin can offer extra selectable items (use non-numeric values like `"all-monitors"`); the value
  in `ctx.entries` is then a string for those items.

A field can depend on its siblings: `optionsContext: ['account_id']` sends those field values to the
hook as `input.context` (for example: list the zones of the account this rule selected). Context
values come from the form, so treat them as untrusted hints and look up anything that matters (like
the token) through `ctx.settings`.

Hooks:

- `monitorDown(ctx, event)` — an outage opened (the monitor is confirmed down).
- `monitorUp(ctx, event)` — an outage closed: recovery, or the operator paused the monitor
  (`event.state.status === 'paused'`).
- `runScheduled(ctx, run)` — a due action queued with `ctx.schedule`.

- `loadsMonitorAction(ctx, input)` — an action with a `form` was opened: return `{ values }` to
  prefill its dialog for this monitor (return `{}` or nothing when nothing is configured yet, so
  the field defaults apply). For an action that declares `panel` instead of `form`, return
  `{ panel: { rows, columns? } }` — the UI renders the rows as a read-only table (a log or a
  report) with nothing to submit. Optional — without it a form starts empty and a panel starts
  with no rows.
- `runsMonitorAction(ctx, input)` — an operator clicked one of your `monitorActions` in a monitor's
  row menu. `input` carries `key`, the `monitor`, its current `state`, the UI `locale`, and — for
  actions with a `form` — the validated `values` from the dialog. Return `{ message: '…' }` to show
  a toast. Only enabled plugins contribute menu entries.
- An action that manages configuration (for example a per-monitor "configure" dialog) saves it with
  `await ctx.setEntries(nextEntries)`: this replaces the plugin's rules (`settings` stay as they
  are) and the settings page shows the result on its next load.

`ctx` (the plugin context):

| Field          | Meaning                                                                                 |
| -------------- | --------------------------------------------------------------------------------------- |
| `env`          | Worker bindings and secrets. Read secrets by name; never write them into configuration. |
| `now`          | Current epoch seconds.                                                                  |
| `settings`     | The global settings, validated (defaults fill anything unset).                          |
| `entries`      | The configured rules, each with a stable `id`.                                          |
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
- Rules carry a stable `id` (generated by the UI): use `entry.id` in job keys so edits and reordering
  never mix up pending actions, and always re-read the rule from `ctx.entries` when the action runs —
  the operator may have removed or changed it in the meantime.
- Hooks may run twice for the same event if a tick is retried — keep them idempotent (`ctx.schedule`
  and the example plugin's restore path already are).
- Actions are executed once. A failing action is retried with a 1–3 minute backoff and then marked
  failed; attempts and the error stay visible under "最近动作 / Recent actions", where a pending
  action can also be cancelled by hand.
- Disabling a plugin cancels its pending actions, so nothing fires after the toggle.
- Job history is trimmed after 30 days.

## Bundled plugin: Cloudflare DNS failover

`cloudflare-dns-failover` keeps a DNS record in step with a monitor, by probing where the traffic
could go instead of trusting a fixed standby value:

- **Settings** — named Cloudflare accounts, one row each: a name plus the Worker secret holding that
  account's API token. Several accounts are fine; a rule picks one of them.
- **Rules** — each rule covers monitors and names the record to switch (`record_name`, for example
  `app.example.com`), plus a list of **candidate addresses**: each candidate is an IP or hostname
  with a port and a path. After `after_minutes` down, every candidate is probed for real (one
  request, checked against the expected status list and an optional body regex), and the **fastest
  healthy** candidate wins: a bare IP becomes an A/AAAA record, a hostname becomes CNAME. No zone
  or record type has to be picked — the zone is resolved from the record name and the type follows
  the winning candidate. On recovery the previous value and type are restored (unless the monitor
  was paused or the record was edited by hand while the failover was active).
- **Monitor menu** — every monitor row gets **Configure DNS failover** (a dialog that creates the
  rule for that monitor, or edits the existing one), **Check DNS records** (the current record
  plus a live probe of every candidate) and **View switch history** (the latest switches,
  restores and failures with their times and details, newest first — kept in the plugin's key
  store, last 40 entries).

Setup:

1. Create Cloudflare API tokens with **DNS edit** permission per account and store each as a Worker
   secret (for example `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_API_TOKEN_BACKUP`):

   ```sh
   pnpm --filter @uptimer/worker exec wrangler secret put CLOUDFLARE_API_TOKEN
   ```

2. Enable the plugin and add one settings row per account (name + secret name).
3. Add one rule per record, listing the candidate addresses and what a healthy probe looks like.

## Testing a plugin

Worker tests run with an in-memory D1. See `apps/worker/test/cloudflare-dns-failover.test.ts` for a
plugin driven through `runPluginPass` with a mocked `fetch` (including its `listOptions` hook), and
`apps/worker/test/plugin-runner.test.ts` for the runner contract itself (settings, rules, dynamic
monitor items, defaults).
