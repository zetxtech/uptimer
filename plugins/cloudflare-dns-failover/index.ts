/**
 * Cloudflare DNS failover.
 *
 * Settings hold named Cloudflare accounts (one API token each — several accounts are fine).
 * Each rule pairs monitors with a record on one account: while a covered monitor stays down for
 * `after_minutes`, the record is switched to the standby value; on recovery it is switched back
 * (the previous value is kept in the plugin's key store, and a paused monitor is left alone).
 *
 * The monitor row menu gets a "check" action that reports what every rule covering that monitor
 * currently sees, without changing anything.
 */
import { definePlugin, type PluginLocale } from '../../apps/worker/src/plugins/api';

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

type Account = { id: string; name: string; token_secret: string };

type FailoverEntry = {
  id: string;
  monitors: number[];
  account_id: string;
  after_minutes: number;
  zone_id: string;
  record_name: string;
  record_type: 'A' | 'AAAA' | 'CNAME';
  failover_value: string;
  restore_on_recovery: boolean;
};

type PluginCtx = {
  env: unknown;
  settings: { accounts: Account[] };
  entries: FailoverEntry[];
  setEntries: (entries: FailoverEntry[]) => Promise<void>;
};

/** The rule fields, shared by the plugin settings page and the per-monitor configure dialog. */
const RULE_FIELDS = [
  {
    key: 'account_id',
    type: 'select' as const,
    label: 'Cloudflare account',
    optionsFrom: 'accounts',
  },
  {
    key: 'after_minutes',
    type: 'number' as const,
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
    type: 'select' as const,
    label: 'Zone',
    description: 'Zones of the account picked above.',
    optionsFrom: 'zones',
    optionsContext: ['account_id'],
    section: 'monitorDown' as const,
  },
  {
    key: 'record_name',
    type: 'text' as const,
    label: 'Record name',
    description: 'Full record name, for example app.example.com.',
    section: 'monitorDown' as const,
    placeholder: 'app.example.com',
  },
  {
    key: 'record_type',
    type: 'select' as const,
    label: 'Record type',
    section: 'monitorDown' as const,
    options: [
      { value: 'A', label: 'A' },
      { value: 'AAAA', label: 'AAAA' },
      { value: 'CNAME', label: 'CNAME' },
    ],
    default: 'A',
  },
  {
    key: 'failover_value',
    type: 'text' as const,
    label: 'Failover value',
    description: 'What the record should point at after the switch, for example the standby IP.',
    section: 'monitorDown' as const,
  },
  {
    key: 'restore_on_recovery',
    type: 'boolean' as const,
    label: 'Switch back on recovery',
    description:
      'Restore the previous value when the monitor recovers; a paused monitor is left alone.',
    section: 'monitorUp' as const,
    default: true,
  },
] as const;

function isChinese(locale: PluginLocale | undefined): boolean {
  return locale === 'zh-CN' || locale === 'zh-TW';
}

function readSecret(ctx: { env: unknown }, ref: string): string | null {
  const value = (ctx.env as Record<string, unknown>)[ref];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The token of the account a rule points at, or null when the account or secret is missing. */
function accountToken(ctx: PluginCtx, accountId: string): string | null {
  const account = ctx.settings.accounts.find((item) => item.id === accountId);
  if (!account) return null;
  return readSecret(ctx, account.token_secret);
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
        accounts: {
          label: 'Cloudflare 账号',
          description: '每个账号一条：名称 + 存放 API 令牌的 Worker 密钥名，可以配置多个。',
        },
        name: { label: '名称', description: '给这个账号起个名字，规则里用它来选择。' },
        token_secret: { label: 'API 令牌密钥名' },
        monitors: { label: '监控项', description: '这条规则覆盖的监控项。' },
        account_id: { label: 'Cloudflare 账号' },
        after_minutes: {
          label: '持续故障多久后切换（分钟）',
          description: '从故障开始计算；设 0 表示确认故障后立即切换。',
        },
        zone_id: { label: '区域', description: '先在设置里配置账号，之后这里列出该账号的区域。' },
        record_name: { label: '记录名', description: '要切换的完整记录名，例如 app.example.com。' },
        record_type: { label: '记录类型' },
        failover_value: { label: '备用值', description: '切换后记录的指向，例如备用 IP。' },
        restore_on_recovery: {
          label: '恢复后切回原值',
          description: '监控项恢复时把记录切回切换前的值；暂停监控项不会触发切回。',
        },
      },
      actions: {
        configure: { label: '配置 DNS 切换', submitLabel: '保存规则' },
        check: { label: '检查 DNS 记录' },
      },
    },
    'zh-TW': {
      name: 'Cloudflare DNS 故障切換',
      description:
        '監測器持續故障超過設定時間後，把 Cloudflare DNS 記錄切到備用值；恢復後可選切回。',
      fields: {
        accounts: {
          label: 'Cloudflare 帳號',
          description: '每個帳號一條：名稱 + 存放 API 權杖的 Worker 密鑰名稱。',
        },
        name: { label: '名稱' },
        token_secret: { label: 'API 權杖密鑰名稱' },
        monitors: { label: '監控項' },
        account_id: { label: 'Cloudflare 帳號' },
        after_minutes: { label: '持續故障多久後切換（分鐘）' },
        zone_id: { label: '區域' },
        record_name: { label: '記錄名稱' },
        record_type: { label: '記錄類型' },
        failover_value: { label: '備用值' },
        restore_on_recovery: { label: '恢復後切回原值' },
      },
      actions: {
        configure: { label: '設定 DNS 切換', submitLabel: '儲存規則' },
        check: { label: '檢查 DNS 記錄' },
      },
    },
  },
  version: '3.0.0',
  defaultEnabled: false,

  settingsFields: [
    {
      key: 'accounts',
      type: 'rows',
      label: 'Cloudflare accounts',
      description:
        'One row per account: a name to pick in the rules, plus the Worker secret holding its API token.',
      rowFields: [
        { key: 'name', type: 'text', label: 'Name', placeholder: 'Production' },
        { key: 'token_secret', type: 'secret', label: 'API token secret' },
      ],
    },
  ],

  entryFields: [
    {
      key: 'monitors',
      type: 'monitors',
      label: 'Monitors',
      description: 'Monitors this rule covers.',
    },
    ...RULE_FIELDS,
  ],

  monitorActions: [
    {
      key: 'configure',
      label: 'Configure DNS failover',
      form: {
        fields: RULE_FIELDS,
        submitLabel: 'Save rule',
      },
    },
    { key: 'check', label: 'Check DNS records' },
  ],

  async listOptions(ctx, input) {
    if (input.key === 'accounts') {
      return ctx.settings.accounts.map((account) => ({
        value: account.id,
        label: account.name === '' ? account.token_secret : account.name,
      }));
    }
    if (input.key === 'zones') {
      const accountId =
        typeof input.context?.account_id === 'string' ? input.context.account_id : '';
      const token = accountToken(ctx as unknown as PluginCtx, accountId);
      // No account or no token yet: the form falls back to free text instead of showing an error.
      if (!token) return [];
      const zones = await cloudflareRequest<CloudflareZone[]>(token, '/zones?per_page=50');
      return zones.map((zone) => ({ value: zone.id, label: `${zone.name} (${zone.id})` }));
    }
    return [];
  },

  async loadsMonitorAction(ctx, input) {
    if (input.key !== 'configure') return;
    const entry = ctx.entries.find((item) => item.monitors.includes(input.monitor.id));
    // Nothing configured for this monitor yet: the empty object lets the form start from the
    // field defaults.
    if (!entry) return { values: {} };
    return {
      values: {
        account_id: entry.account_id,
        after_minutes: entry.after_minutes,
        zone_id: entry.zone_id,
        record_name: entry.record_name,
        record_type: entry.record_type,
        failover_value: entry.failover_value,
        restore_on_recovery: entry.restore_on_recovery,
      },
    };
  },

  async runsMonitorAction(ctx, input) {
    if (input.key === 'configure') {
      const values = input.values as Partial<FailoverEntry> | undefined;
      if (!values) throw new Error('configure requires submitted values');
      const rule = {
        account_id: String(values.account_id ?? ''),
        after_minutes: Number(values.after_minutes ?? 5),
        zone_id: String(values.zone_id ?? ''),
        record_name: String(values.record_name ?? ''),
        record_type: (values.record_type ?? 'A') as FailoverEntry['record_type'],
        failover_value: String(values.failover_value ?? ''),
        restore_on_recovery: values.restore_on_recovery !== false,
      };
      const existing = ctx.entries.find((item) => item.monitors.includes(input.monitor.id));
      const next = existing
        ? ctx.entries.map((item) => (item.id === existing.id ? { ...item, ...rule } : item))
        : [...ctx.entries, { id: crypto.randomUUID(), monitors: [input.monitor.id], ...rule }];
      // The runtime type of ctx.entries/ctx.setEntries is derived from the field declarations;
      // this plugin narrows it to its own rule shape.
      await ctx.setEntries(next as typeof ctx.entries);
      const chinese = isChinese(input.locale);
      return {
        message: chinese
          ? `已保存：持续故障 ${rule.after_minutes} 分钟后切到 ${rule.failover_value}`
          : `Saved: switches to ${rule.failover_value} after ${rule.after_minutes} minutes down`,
      };
    }
    if (input.key !== 'check') return;
    const chinese = isChinese(input.locale);
    const entries = ctx.entries.filter((entry) => entry.monitors.includes(input.monitor.id));
    if (entries.length === 0) {
      return { message: chinese ? '没有覆盖该监控项的规则' : 'No rule covers this monitor' };
    }
    const lines: string[] = [];
    for (const entry of entries) {
      const token = accountToken(ctx as unknown as PluginCtx, entry.account_id);
      if (!token) {
        lines.push(
          chinese
            ? `${entry.record_name}：找不到账号或其令牌`
            : `${entry.record_name}: account or token missing`,
        );
        continue;
      }
      const record = await loadRecord(token, entry);
      if (!record) {
        lines.push(
          chinese ? `${entry.record_name}：记录不存在` : `${entry.record_name}: record not found`,
        );
        continue;
      }
      const atFailover = record.content === entry.failover_value;
      lines.push(
        chinese
          ? `${entry.record_name} → ${record.content}${atFailover ? '（备用值）' : ''}`
          : `${entry.record_name} → ${record.content}${atFailover ? ' (failover value)' : ''}`,
      );
    }
    return { message: lines.join(chinese ? '；' : '; ') };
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

        const token = accountToken(ctx as unknown as PluginCtx, entry.account_id);
        if (!token) throw new Error(`missing token secret for account ${entry.account_id}`);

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

    const token = accountToken(ctx as unknown as PluginCtx, entry.account_id);
    if (!token) throw new Error(`missing token secret for account ${entry.account_id}`);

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
