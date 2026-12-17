/**
 * Cloudflare DNS failover.
 *
 * Settings hold the reusable credential (a Worker secret name). Each rule (entry) pairs one or more
 * monitors with a DNS record: while a covered monitor stays down for `after_minutes`, the record is
 * switched to the standby value; on recovery it is switched back (the previous value is kept in the
 * plugin's key store, and a paused monitor is left alone).
 */
import { definePlugin } from '../../apps/worker/src/plugins/api';

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

type CloudflareRecord = {
  id: string;
  content: string;
  name: string;
  type: string;
};

type CloudflareZone = {
  id: string;
  name: string;
};

type CloudflareEnvelope<T> = {
  success: boolean;
  result: T;
  errors?: Array<{ code: number; message: string }>;
};

function readSecret(ctx: { env: unknown }, ref: string): string | null {
  const value = (ctx.env as Record<string, unknown>)[ref];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function cloudflareRequest<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${CLOUDFLARE_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    // API responses must never be served from cache; reads decide whether to fail over.
    ...(init?.method === undefined || init.method === 'GET'
      ? { cf: { cacheTtl: 0 } as RequestInitCfProperties }
      : {}),
  });
  let body: CloudflareEnvelope<T> | null = null;
  try {
    body = (await response.json()) as CloudflareEnvelope<T>;
  } catch {
    body = null;
  }
  if (!response.ok || body === null || body.success !== true) {
    const detail =
      body?.errors?.map((error) => `${error.code} ${error.message}`).join('; ') ||
      `HTTP ${response.status}`;
    throw new Error(`Cloudflare API ${init?.method ?? 'GET'} ${path} failed: ${detail}`);
  }
  return body.result;
}

type FailoverEntry = {
  id: string;
  monitors: number[];
  after_minutes: number;
  zone_id: string;
  record_name: string;
  record_type: 'A' | 'AAAA' | 'CNAME';
  failover_value: string;
  restore_on_recovery: boolean;
};

async function loadRecord(token: string, entry: FailoverEntry): Promise<CloudflareRecord | null> {
  const query = new URLSearchParams({ type: entry.record_type, name: entry.record_name });
  const records = await cloudflareRequest<CloudflareRecord[]>(
    token,
    `/zones/${encodeURIComponent(entry.zone_id)}/dns_records?${query.toString()}`,
  );
  return records[0] ?? null;
}

async function updateRecordContent(
  token: string,
  entry: FailoverEntry,
  recordId: string,
  content: string,
): Promise<void> {
  await cloudflareRequest<CloudflareRecord>(
    token,
    `/zones/${encodeURIComponent(entry.zone_id)}/dns_records/${encodeURIComponent(recordId)}`,
    { method: 'PATCH', body: JSON.stringify({ content }) },
  );
}

function jobKey(entry: FailoverEntry): string {
  return `dns:${entry.id}`;
}

function switchStateKey(entry: FailoverEntry): string {
  return `switch:${entry.id}`;
}

type SwitchState = {
  previous_value: string;
  record_id: string;
  switched_at: number;
  monitor_id: number;
};

export default definePlugin({
  id: 'cloudflare-dns-failover',
  name: 'Cloudflare DNS failover',
  description:
    'Switches Cloudflare DNS records to a standby value when their monitors stay down, and back on recovery.',
  locales: {
    'zh-CN': {
      name: 'Cloudflare DNS 故障切换',
      description:
        '监控项持续故障超过设定时间后，把 Cloudflare DNS 记录切到备用值；恢复后可选切回。',
      fields: {
        api_token_secret_ref: {
          label: 'Cloudflare API 令牌',
          description: '存放令牌的 Worker 密钥名（已保存的密钥会出现在下方的候选里）。',
        },
        monitors: { label: '监控项', description: '这条规则覆盖的监控项。' },
        after_minutes: {
          label: '持续故障多久后切换（分钟）',
          description: '从故障开始计算；设 0 表示确认故障后立即切换。',
        },
        zone_id: { label: '区域', description: '填写区域 ID；配置了令牌后可直接从列表中选择。' },
        record_name: { label: '记录名', description: '要切换的完整记录名，例如 app.example.com。' },
        record_type: { label: '记录类型' },
        failover_value: { label: '备用值', description: '切换后记录的指向，例如备用 IP。' },
        restore_on_recovery: {
          label: '恢复后切回原值',
          description: '监控项恢复时把记录切回切换前的值；暂停监控项不会触发切回。',
        },
      },
    },
    'zh-TW': {
      name: 'Cloudflare DNS 故障切換',
      description:
        '監測器持續故障超過設定時間後，把 Cloudflare DNS 記錄切到備用值；恢復後可選切回。',
      fields: {
        api_token_secret_ref: {
          label: 'Cloudflare API 權杖',
          description: '存放權杖的 Worker 密鑰名稱。',
        },
        monitors: { label: '監控項', description: '這條規則涵蓋的監控項。' },
        after_minutes: { label: '持續故障多久後切換（分鐘）' },
        zone_id: { label: '區域', description: '填寫區域 ID；設定權杖後可直接從清單選擇。' },
        record_name: {
          label: '記錄名稱',
          description: '要切換的完整記錄名稱，例如 app.example.com。',
        },
        record_type: { label: '記錄類型' },
        failover_value: { label: '備用值', description: '切換後記錄的指向，例如備用 IP。' },
        restore_on_recovery: { label: '恢復後切回原值' },
      },
    },
  },
  version: '2.0.0',
  defaultEnabled: false,

  settingsFields: [
    {
      key: 'api_token_secret_ref',
      type: 'secret',
      label: 'Cloudflare API token',
      description:
        'Worker secret holding a token with DNS edit permission (saved once for all rules).',
      default: 'CLOUDFLARE_API_TOKEN',
    },
  ],

  entryFields: [
    {
      key: 'monitors',
      type: 'monitors',
      label: 'Monitors',
      description: 'Monitors this rule covers.',
    },
    {
      key: 'after_minutes',
      type: 'number',
      label: 'Switch after (minutes down)',
      description:
        'Counted from the start of the outage; 0 switches as soon as the outage is confirmed.',
      min: 0,
      max: 1440,
      integer: true,
      default: 5,
    },
    {
      key: 'zone_id',
      type: 'select',
      label: 'Zone',
      description: 'Zone ID. With a working token the zone list appears here.',
      optionsFrom: 'zones',
      section: 'monitorDown',
    },
    {
      key: 'record_name',
      type: 'text',
      label: 'Record name',
      description: 'Full record name, for example app.example.com.',
      section: 'monitorDown',
      placeholder: 'app.example.com',
    },
    {
      key: 'record_type',
      type: 'select',
      label: 'Record type',
      section: 'monitorDown',
      options: [
        { value: 'A', label: 'A' },
        { value: 'AAAA', label: 'AAAA' },
        { value: 'CNAME', label: 'CNAME' },
      ],
      default: 'A',
    },
    {
      key: 'failover_value',
      type: 'text',
      label: 'Failover value',
      description: 'What the record should point at after the switch, for example the standby IP.',
      section: 'monitorDown',
    },
    {
      key: 'restore_on_recovery',
      type: 'boolean',
      label: 'Switch back on recovery',
      description:
        'Restore the previous value when the monitor recovers; a paused monitor is left alone.',
      section: 'monitorUp',
      default: true,
    },
  ],

  async listOptions(ctx, input) {
    if (input.key !== 'zones') return [];
    const token = readSecret(ctx, ctx.settings.api_token_secret_ref);
    // No token yet: the form falls back to free text instead of showing an error.
    if (!token) return [];
    const zones = await cloudflareRequest<CloudflareZone[]>(token, '/zones?per_page=50');
    return zones.map((zone) => ({ value: zone.id, label: `${zone.name} (${zone.id})` }));
  },

  hooks: {
    async monitorDown(ctx, event) {
      for (const entry of ctx.entries) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        // A flap inside one scheduler window reports down and up together; a monitor that is
        // already back up must not queue a switch.
        if (event.state.status !== null && event.state.status !== 'down') continue;
        await ctx.schedule({
          key: jobKey(entry),
          afterSec: entry.after_minutes * 60,
          monitorId: event.monitor.id,
          payload: { entry_id: entry.id },
        });
        ctx.log(
          `queued DNS failover for ${entry.record_name} in ${entry.after_minutes}m (monitor ${event.monitor.id})`,
        );
      }
    },

    async monitorUp(ctx, event) {
      for (const entry of ctx.entries) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        await ctx.cancel(jobKey(entry));
        if (!entry.restore_on_recovery) continue;
        // A paused monitor means the operator took over; leave the record as it is.
        if (event.state.status === 'paused') {
          ctx.log('monitor paused during recovery; leaving DNS record unchanged');
          continue;
        }

        const state = (await ctx.kv.get(switchStateKey(entry))) as SwitchState | null;
        if (!state || state.monitor_id !== event.monitor.id) continue;

        const token = readSecret(ctx, ctx.settings.api_token_secret_ref);
        if (!token) throw new Error(`missing secret ${ctx.settings.api_token_secret_ref}`);

        const record = await loadRecord(token, entry);
        if (!record) throw new Error(`DNS record ${entry.record_name} not found`);
        if (record.content !== entry.failover_value) {
          // Someone changed the record manually while the failover was active; do not overwrite.
          ctx.log(
            `record ${entry.record_name} is ${record.content}, not the failover value; skipping restore`,
          );
          await ctx.kv.del(switchStateKey(entry));
          continue;
        }
        await updateRecordContent(token, entry, record.id, state.previous_value);
        await ctx.kv.del(switchStateKey(entry));
        ctx.log(`restored ${entry.record_name} to ${state.previous_value}`);
      }
    },
  },

  async runScheduled(ctx, run) {
    const payload = run.job.payload as { entry_id?: unknown } | null;
    const entryId = typeof payload?.entry_id === 'string' ? payload.entry_id : null;
    const entry = entryId === null ? undefined : ctx.entries.find((item) => item.id === entryId);
    if (!entry) {
      ctx.log(`rule ${entryId ?? '(unknown)'} is no longer configured; skipping`);
      return;
    }
    if (!run.monitor || !entry.monitors.includes(run.monitor.id)) return;
    if (run.state?.status !== 'down') {
      ctx.log(`monitor ${run.monitor.id} is ${run.state?.status ?? 'unknown'}; skipping failover`);
      return;
    }

    const token = readSecret(ctx, ctx.settings.api_token_secret_ref);
    if (!token) throw new Error(`missing secret ${ctx.settings.api_token_secret_ref}`);

    const record = await loadRecord(token, entry);
    if (!record) throw new Error(`DNS record ${entry.record_name} not found`);

    if (record.content === entry.failover_value) {
      ctx.log(`${entry.record_name} already points at ${entry.failover_value}`);
      return;
    }

    await ctx.kv.set(switchStateKey(entry), {
      previous_value: record.content,
      record_id: record.id,
      switched_at: run.now,
      monitor_id: run.monitor.id,
    } satisfies SwitchState);
    await updateRecordContent(token, entry, record.id, entry.failover_value);
    ctx.log(
      `switched ${entry.record_name} from ${record.content} to ${entry.failover_value} (monitor ${run.monitor.id} down)`,
    );
  },
});
