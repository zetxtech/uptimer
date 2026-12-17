/**
 * Cloudflare DNS failover.
 *
 * While a covered monitor stays down for `after_minutes`, switch a Cloudflare DNS record to the
 * standby value; on recovery, optionally switch it back. The previous record value is kept in the
 * plugin's key store so a restore always returns to what was live before the failover.
 *
 * Credentials: create a Cloudflare API token with DNS edit permission for the zone and store it as
 * a Worker secret (default name CLOUDFLARE_API_TOKEN). Only the secret NAME lives in the config.
 */
import { definePlugin } from '../../apps/worker/src/plugins/api';

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

type CloudflareRecord = {
  id: string;
  content: string;
  name: string;
  type: string;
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

type FailoverConfig = {
  monitor_ids: number[];
  after_minutes: number;
  api_token_secret_ref: string;
  zone_id: string;
  record_name: string;
  record_type: 'A' | 'AAAA' | 'CNAME';
  failover_value: string;
  restore_on_recovery: boolean;
};

async function loadRecord(token: string, config: FailoverConfig): Promise<CloudflareRecord | null> {
  const query = new URLSearchParams({ type: config.record_type, name: config.record_name });
  const records = await cloudflareRequest<CloudflareRecord[]>(
    token,
    `/zones/${encodeURIComponent(config.zone_id)}/dns_records?${query.toString()}`,
  );
  return records[0] ?? null;
}

async function updateRecordContent(
  token: string,
  config: FailoverConfig,
  recordId: string,
  content: string,
): Promise<void> {
  await cloudflareRequest<CloudflareRecord>(
    token,
    `/zones/${encodeURIComponent(config.zone_id)}/dns_records/${encodeURIComponent(recordId)}`,
    { method: 'PATCH', body: JSON.stringify({ content }) },
  );
}

function jobKey(config: FailoverConfig): string {
  return `dns:${config.zone_id}:${config.record_name}:${config.record_type}`;
}

function switchStateKey(config: FailoverConfig): string {
  return `switch:${config.zone_id}:${config.record_name}:${config.record_type}`;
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
    'Switches a Cloudflare DNS record to a standby value when a monitor stays down, and back on recovery.',
  locales: {
    'zh-CN': {
      name: 'Cloudflare DNS 故障切换',
      description:
        '监控项持续故障超过设定时间后，把 Cloudflare DNS 记录切到备用值；恢复后可选切回。',
      fields: {
        monitor_ids: {
          label: '监控项',
          description: '这些监控项持续故障会触发切换。',
        },
        after_minutes: {
          label: '持续故障多久后切换（分钟）',
          description: '从故障开始计算；设 0 表示确认故障后立即切换。',
        },
        api_token_secret_ref: {
          label: 'Cloudflare API 令牌',
          description: '存放令牌的 Worker 密钥名；令牌需要该区域的 DNS 编辑权限。',
        },
        zone_id: { label: '区域 ID', description: 'Cloudflare 区域（zone）ID。' },
        record_name: { label: '记录名', description: '要切换的完整记录名，例如 app.example.com。' },
        record_type: { label: '记录类型' },
        failover_value: {
          label: '备用值',
          description: '切换后记录的指向，例如备用 IP。',
        },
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
        monitor_ids: { label: '監控項', description: '這些監控項持續故障會觸發切換。' },
        after_minutes: {
          label: '持續故障多久後切換（分鐘）',
          description: '從故障開始計算；設 0 表示確認故障後立即切換。',
        },
        api_token_secret_ref: {
          label: 'Cloudflare API 權杖',
          description: '存放權杖的 Worker 密鑰名稱；權杖需要該區域的 DNS 編輯權限。',
        },
        zone_id: { label: '區域 ID' },
        record_name: {
          label: '記錄名稱',
          description: '要切換的完整記錄名稱，例如 app.example.com。',
        },
        record_type: { label: '記錄類型' },
        failover_value: { label: '備用值', description: '切換後記錄的指向，例如備用 IP。' },
        restore_on_recovery: {
          label: '恢復後切回原值',
          description: '監控項恢復時把記錄切回切換前的值；暫停監控項不會觸發切回。',
        },
      },
    },
  },
  version: '1.0.0',
  defaultEnabled: false,
  configFields: [
    {
      key: 'monitor_ids',
      type: 'monitors',
      label: 'Monitors',
      description: 'Downtime of these monitors triggers the failover.',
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
      key: 'api_token_secret_ref',
      type: 'secret',
      label: 'Cloudflare API token',
      description: 'Worker secret holding a token with DNS edit permission for the zone.',
      default: 'CLOUDFLARE_API_TOKEN',
    },
    {
      key: 'zone_id',
      type: 'text',
      label: 'Zone ID',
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

  hooks: {
    async monitorDown(ctx, event) {
      const config = ctx.pluginConfig;
      if (!config.monitor_ids.includes(event.monitor.id)) return;
      // A flap inside one scheduler window reports down and up together; a monitor that is
      // already back up must not queue a switch.
      if (event.state.status !== null && event.state.status !== 'down') return;
      await ctx.schedule({
        key: jobKey(config),
        afterSec: config.after_minutes * 60,
        monitorId: event.monitor.id,
        payload: { record_name: config.record_name },
      });
      ctx.log(
        `queued DNS failover for ${config.record_name} in ${config.after_minutes}m (monitor ${event.monitor.id})`,
      );
    },

    async monitorUp(ctx, event) {
      const config = ctx.pluginConfig;
      if (!config.monitor_ids.includes(event.monitor.id)) return;
      await ctx.cancel(jobKey(config));
      if (!config.restore_on_recovery) return;
      // A paused monitor means the operator took over; leave the record as it is.
      if (event.state.status === 'paused') {
        ctx.log('monitor paused during recovery; leaving DNS record unchanged');
        return;
      }

      const state = (await ctx.kv.get(switchStateKey(config))) as SwitchState | null;
      if (!state || state.monitor_id !== event.monitor.id) return;

      const token = readSecret(ctx, config.api_token_secret_ref);
      if (!token) throw new Error(`missing secret ${config.api_token_secret_ref}`);

      const record = await loadRecord(token, config);
      if (!record) throw new Error(`DNS record ${config.record_name} not found`);
      if (record.content !== config.failover_value) {
        // Someone changed the record manually while the failover was active; do not overwrite.
        ctx.log(
          `record ${config.record_name} is ${record.content}, not the failover value; skipping restore`,
        );
        await ctx.kv.del(switchStateKey(config));
        return;
      }
      await updateRecordContent(token, config, record.id, state.previous_value);
      await ctx.kv.del(switchStateKey(config));
      ctx.log(`restored ${config.record_name} to ${state.previous_value}`);
    },
  },

  async runScheduled(ctx, run) {
    const config = ctx.pluginConfig;
    if (!run.monitor || !config.monitor_ids.includes(run.monitor.id)) return;
    if (run.state?.status !== 'down') {
      ctx.log(`monitor ${run.monitor.id} is ${run.state?.status ?? 'unknown'}; skipping failover`);
      return;
    }

    const token = readSecret(ctx, config.api_token_secret_ref);
    if (!token) throw new Error(`missing secret ${config.api_token_secret_ref}`);

    const record = await loadRecord(token, config);
    if (!record) throw new Error(`DNS record ${config.record_name} not found`);

    if (record.content === config.failover_value) {
      ctx.log(`${config.record_name} already points at ${config.failover_value}`);
      return;
    }

    await ctx.kv.set(switchStateKey(config), {
      previous_value: record.content,
      record_id: record.id,
      switched_at: run.now,
      monitor_id: run.monitor.id,
    } satisfies SwitchState);
    await updateRecordContent(token, config, record.id, config.failover_value);
    ctx.log(
      `switched ${config.record_name} from ${record.content} to ${config.failover_value} (monitor ${run.monitor.id} down)`,
    );
  },
});
