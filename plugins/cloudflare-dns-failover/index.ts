/**
 * Cloudflare DNS failover with active candidate probing.
 *
 * Settings hold named Cloudflare accounts (one API token each — several accounts are fine). Each
 * rule points at one record of one account: `record_name` is the domain that gets switched, and a
 * list of candidate addresses (IP or hostname, plus port and path) says where it may point instead.
 *
 * When the covered monitor has been down for `after_minutes`, every candidate is probed for real —
 * one HTTP request each, checked against the expected status and an optional body regex — and the
 * fastest healthy candidate becomes the record's target: a bare IP candidate becomes an A/AAAA
 * record, a hostname candidate becomes CNAME. The zone is resolved from the record name and the
 * record type from the record itself, so operators never pick either by hand.
 *
 * On recovery the previous value (and type) is restored, unless the monitor was paused or someone
 * changed the record manually while the failover was active.
 *
 * The monitor row menu gets "configure" (create or edit this monitor's rule in a dialog) and
 * "check" (report the current record plus a live probe of every candidate).
 */
import { definePlugin, type PluginLocale } from '../../apps/worker/src/plugins/api';

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

/** How long a single candidate probe may take before it counts as failed. */
const PROBE_TIMEOUT_MS = 5000;
/** Only this much of a probe response is searched for the regex. */
const PROBE_BODY_LIMIT = 64 * 1024;
/** Zone lookups are cached in the plugin's key store for this long. */
const ZONE_CACHE_SECONDS = 3600;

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

type Candidate = {
  id: string;
  /** An IP address (then the record becomes A/AAAA) or a hostname (then it becomes CNAME). */
  host: string;
  port: number;
  path: string;
};

type FailoverEntry = {
  id: string;
  monitors: number[];
  account_id: string;
  after_minutes: number;
  record_name: string;
  scheme: 'https' | 'http';
  candidates: Candidate[];
  expect_status: string;
  expect_regex: string;
  regex_mode: 'contains' | 'excludes';
  restore_on_recovery: boolean;
};

type PluginCtx = {
  env: unknown;
  now: number;
  settings: { accounts: Account[] };
  entries: FailoverEntry[];
  setEntries: (entries: FailoverEntry[]) => Promise<void>;
  kv: {
    get: (key: string) => Promise<unknown>;
    set: (key: string, value: unknown) => Promise<void>;
    del: (key: string) => Promise<void>;
  };
  log: (message: string, data?: unknown) => void;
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
    key: 'record_name',
    type: 'text' as const,
    label: 'Record name',
    description:
      'The domain whose record is switched, for example app.example.com. The zone is found automatically.',
    placeholder: 'app.example.com',
  },
  {
    key: 'candidates',
    type: 'rows' as const,
    label: 'Candidate addresses',
    description:
      'Where the domain may point instead. IP entries become A/AAAA records, hostnames become CNAME.',
    section: 'monitorDown' as const,
    rowFields: [
      {
        key: 'host',
        type: 'text' as const,
        label: 'Host',
        placeholder: '203.0.113.5 or backup.example.net',
      },
      {
        key: 'port',
        type: 'number' as const,
        label: 'Port',
        min: 1,
        max: 65535,
        integer: true,
        default: 443,
      },
      {
        key: 'path',
        type: 'text' as const,
        label: 'Path',
        description: 'Requested on the probe, for example /health.',
        default: '/',
      },
    ],
  },
  {
    key: 'scheme',
    type: 'select' as const,
    label: 'Probe scheme',
    section: 'monitorDown' as const,
    options: [
      { value: 'https', label: 'https' },
      { value: 'http', label: 'http' },
    ],
    default: 'https',
  },
  {
    key: 'expect_status',
    type: 'text' as const,
    label: 'Expected status',
    description: 'A status code, or several separated by commas, for example 200,301.',
    section: 'monitorDown' as const,
    default: '200',
  },
  {
    key: 'expect_regex',
    type: 'text' as const,
    label: 'Body match',
    description:
      'Regular expression the response body must (or must not) match; empty skips the check.',
    section: 'monitorDown' as const,
    required: false,
  },
  {
    key: 'regex_mode',
    type: 'select' as const,
    label: 'Body match mode',
    section: 'monitorDown' as const,
    options: [
      { value: 'contains', label: 'Contains' },
      { value: 'excludes', label: 'Does not contain' },
    ],
    default: 'contains',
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

/** A rule created from a dialog may not have been through the settings form: fill the defaults. */
function normalizeEntry(entry: FailoverEntry): FailoverEntry {
  return {
    ...entry,
    scheme: entry.scheme === 'http' ? 'http' : 'https',
    candidates: Array.isArray(entry.candidates) ? entry.candidates : [],
    expect_status: entry.expect_status ?? '200',
    expect_regex: entry.expect_regex ?? '',
    regex_mode: entry.regex_mode === 'excludes' ? 'excludes' : 'contains',
    restore_on_recovery: entry.restore_on_recovery !== false,
  };
}

function isChinese(locale: PluginLocale | undefined): boolean {
  return locale === 'zh-CN' || locale === 'zh-TW';
}

/** Failure text for the plugin page: Chinese for a Chinese operator, English otherwise. */
function failureText(chinese: boolean, zh: string, en: string): string {
  return chinese ? zh : en;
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

/** Every DNS record with this exact name, whatever its type — the type is never asked for. */
async function loadRecordByName(
  token: string,
  zoneId: string,
  name: string,
): Promise<CloudflareRecord | null> {
  const query = new URLSearchParams({ name });
  const records = await cloudflareRequest<CloudflareRecord[]>(
    token,
    `/zones/${encodeURIComponent(zoneId)}/dns_records?${query.toString()}`,
  );
  return records[0] ?? null;
}

async function updateRecord(
  token: string,
  zoneId: string,
  recordId: string,
  patch: { type: string; content: string },
): Promise<void> {
  await cloudflareRequest<CloudflareRecord>(
    token,
    `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  );
}

type ZoneCache = { fetched_at: number; zones: Array<{ id: string; name: string }> };

/** Resolves the zone of a record name by matching it against the account's zones. */
async function resolveZoneId(
  ctx: PluginCtx,
  token: string,
  accountId: string,
  recordName: string,
): Promise<string> {
  const cacheKey = `zones:${accountId}`;
  let zones: Array<{ id: string; name: string }> = [];
  const cached = (await ctx.kv.get(cacheKey)) as ZoneCache | null;
  const fresh = cached !== null && ctx.now - cached.fetched_at < ZONE_CACHE_SECONDS;
  if (fresh) {
    zones = cached.zones;
  } else {
    const listed = await cloudflareRequest<CloudflareZone[]>(token, '/zones?per_page=50');
    zones = listed.map((zone) => ({ id: zone.id, name: zone.name.toLowerCase() }));
    await ctx.kv.set(cacheKey, { fetched_at: ctx.now, zones } satisfies ZoneCache);
  }

  const name = recordName.toLowerCase();
  const match = zones
    .filter((zone) => name === zone.name || name.endsWith(`.${zone.name}`))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (!match) {
    throw new Error(`no zone in this account covers ${recordName} (checked ${zones.length} zones)`);
  }
  return match.id;
}

type ProbeResult = {
  candidate: Candidate;
  ok: boolean;
  duration_ms: number;
  status: number | null;
  error: string | null;
};

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function parseExpectedStatuses(raw: string): number[] {
  const codes = raw
    .split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((code) => Number.isFinite(code));
  return codes.length > 0 ? codes : [200];
}

/** Probes one candidate for real: one request, measured, checked against the rule's expectations. */
async function probeCandidate(
  scheme: 'https' | 'http',
  candidate: Candidate,
  entry: FailoverEntry,
): Promise<ProbeResult> {
  const path = candidate.path.trim() === '' ? '/' : candidate.path.trim();
  const url = `${scheme}://${formatHostForUrl(candidate.host)}:${candidate.port}${path.startsWith('/') ? path : `/${path}`}`;
  const started = Date.now();
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      // Probes must never be answered from a cache — they decide which target goes live.
      cf: { cacheTtl: 0 } as RequestInitCfProperties,
    });
    const durationMs = Date.now() - started;
    const body = (await response.text().catch(() => '')).slice(0, PROBE_BODY_LIMIT);
    const statusOk = parseExpectedStatuses(entry.expect_status).includes(response.status);
    let regexOk = true;
    const pattern = entry.expect_regex ?? '';
    if (pattern !== '') {
      try {
        const regex = new RegExp(pattern);
        const matches = regex.test(body);
        regexOk = entry.regex_mode === 'excludes' ? !matches : matches;
      } catch {
        regexOk = false;
      }
    }
    return {
      candidate,
      ok: statusOk && regexOk,
      duration_ms: durationMs,
      status: response.status,
      error: statusOk ? (regexOk ? null : 'body did not match') : `status ${response.status}`,
    };
  } catch (err) {
    return {
      candidate,
      ok: false,
      duration_ms: Date.now() - started,
      status: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isIpAddress(host: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  return host.includes(':') && /^[0-9a-fA-F:.]+$/.test(host);
}

/** Where the record should point when this candidate wins. */
function targetForCandidate(candidate: Candidate): { type: string; content: string } {
  if (!isIpAddress(candidate.host)) return { type: 'CNAME', content: candidate.host };
  return { type: candidate.host.includes(':') ? 'AAAA' : 'A', content: candidate.host };
}

function describeProbes(results: ProbeResult[]): string {
  return results
    .map((result) =>
      result.ok
        ? `${result.candidate.host}:${result.candidate.port} ok ${result.duration_ms}ms`
        : `${result.candidate.host}:${result.candidate.port} failed (${result.error})`,
    )
    .join('; ');
}

const LOCALE_KEY = 'ui_locale';

function jobKey(entry: FailoverEntry): string {
  return `dns:${entry.id}`;
}

function switchStateKey(entry: FailoverEntry): string {
  return `switch:${entry.id}`;
}

const LOG_KEY = 'switch_log';
const LOG_LIMIT = 40;

/** One line in the switch log: what happened, to which record, when, and how it went. */
type SwitchLogEntry = {
  at: number;
  /** switch = pointed at a healthy candidate; restore = switched back on recovery; error = failed. */
  kind: 'switch' | 'restore' | 'error';
  record: string;
  detail: string;
};

async function appendLog(ctx: PluginCtx, entry: Omit<SwitchLogEntry, 'at'>): Promise<void> {
  const existing = ((await ctx.kv.get(LOG_KEY)) as SwitchLogEntry[] | null) ?? [];
  const next: SwitchLogEntry[] = [{ ...entry, at: ctx.now }, ...existing].slice(0, LOG_LIMIT);
  await ctx.kv.set(LOG_KEY, next);
}

type SwitchState = {
  previous_value: string;
  previous_type: string;
  record_id: string;
  zone_id: string;
  switched_at: number;
  monitor_id: number;
  candidate: string;
};

export default definePlugin({
  id: 'cloudflare-dns-failover',
  name: 'Cloudflare DNS failover',
  description:
    'Probes a list of candidate targets while a monitor is down and points the record at the fastest healthy one.',
  locales: {
    'zh-CN': {
      name: 'Cloudflare DNS 故障切换',
      description:
        '监控项持续故障后，自动探测一组候选地址，把域名指向其中最快且健康的一个；恢复后可选切回。',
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
        record_name: {
          label: '记录名',
          description: '要被切换的域名，例如 app.example.com；区域会自动识别。',
        },
        candidates: {
          label: '候选地址',
          description: '域名可能指向的目标。填 IP 会变成 A/AAAA 记录，填主机名会变成 CNAME。',
        },
        host: { label: '主机', description: 'IP 或主机名。' },
        port: { label: '端口' },
        path: { label: '路径', description: '探测时请求的路径，例如 /health。' },
        expect_status: {
          label: '期望状态码',
          description: '可以填一个，或用英文逗号分隔多个，例如 200,301。',
        },
        expect_regex: {
          label: '响应内容匹配',
          description: '响应正文需要匹配（或不匹配）的正则；留空表示不校验。',
        },
        regex_mode: {
          label: '内容匹配方式',
          options: { contains: '包含', excludes: '不包含' },
        },
        scheme: { label: '探测协议', description: '探测候选地址时使用的协议。' },
        restore_on_recovery: {
          label: '恢复后切回原值',
          description: '监控项恢复时把记录切回切换前的值；暂停的监控项不会触发切回。',
        },
      },
      actions: {
        configure: { label: '配置 DNS 切换', submitLabel: '保存规则' },
        check: { label: '检查 DNS 记录' },
        log: {
          label: '查看切换记录',
          description: '最近的 DNS 切换、恢复和失败记录（最新在上）。',
          columns: {
            at: '时间',
            kind: '类型',
            record: '记录',
            detail: '详情',
          },
        },
      },
    },
    'zh-TW': {
      name: 'Cloudflare DNS 故障切換',
      description:
        '監控項持續故障後，自動探測一組候選位址，把網域指向其中最快且健康的一個；恢復後可選切回。',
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
        record_name: { label: '記錄名稱', description: '要被切換的網域；區域會自動識別。' },
        candidates: {
          label: '候選位址',
          description: '填 IP 會變成 A/AAAA，填主機名會變成 CNAME。',
        },
        host: { label: '主機' },
        port: { label: '連接埠' },
        path: { label: '路徑' },
        scheme: { label: '探測協定', description: '探測候選位址時使用的協定。' },
        expect_status: { label: '期望狀態碼' },
        expect_regex: { label: '回應內容比對' },
        regex_mode: {
          label: '內容比對方式',
          options: { contains: '包含', excludes: '不包含' },
        },
        restore_on_recovery: { label: '恢復後切回原值' },
      },
      actions: {
        configure: { label: '設定 DNS 切換', submitLabel: '儲存規則' },
        check: { label: '檢查 DNS 記錄' },
        log: {
          label: '查看切換記錄',
          description: '最近的 DNS 切換、恢復與失敗記錄（最新在上）。',
          columns: {
            at: '時間',
            kind: '類型',
            record: '記錄',
            detail: '詳情',
          },
        },
      },
    },
  },
  version: '4.0.0',
  defaultEnabled: false,
  timeoutMs: 15_000,
  // Rules are per monitor: they are created and edited from the monitor row menu, so the plugin
  // page stays an overview (accounts + the rules that exist).
  entryEditing: 'monitorMenu',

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
    {
      key: 'log',
      label: 'View switch history',
      panel: {
        description: 'Recent DNS switches, restores and failures — newest first.',
        columns: { at: 'Time', kind: 'Type', record: 'Record', detail: 'Details' },
      },
    },
  ],

  async listOptions(ctx, input) {
    if (input.key === 'accounts') {
      return ctx.settings.accounts.map((account) => ({
        value: account.id,
        label: account.name === '' ? account.token_secret : account.name,
      }));
    }
    return [];
  },

  async loadsMonitorAction(ctx, input) {
    if (input.key === 'log') {
      const typed = ctx as unknown as PluginCtx;
      const chinese = isChinese(input.locale);
      const log = ((await typed.kv.get(LOG_KEY)) as SwitchLogEntry[] | null) ?? [];
      // The log is per rule set: only entries about the record this monitor's rule controls are
      // relevant, but an operator may also look before configuring a rule — show everything.
      const kindLabel: Record<SwitchLogEntry['kind'], string> = chinese
        ? { switch: '切换', restore: '恢复', error: '失败' }
        : { switch: 'switch', restore: 'restore', error: 'error' };
      return {
        panel: {
          columns: ['at', 'kind', 'record', 'detail'],
          rows: log.map((entry) => ({
            at: new Date(entry.at * 1000).toISOString().replace('T', ' ').slice(0, 19),
            kind: kindLabel[entry.kind] ?? entry.kind,
            record: entry.record,
            detail: entry.detail,
          })),
        },
      };
    }
    if (input.key !== 'configure') return;
    const found = (ctx.entries as FailoverEntry[]).find((item) =>
      item.monitors.includes(input.monitor.id),
    );
    // Nothing configured for this monitor yet: {} lets the form start from the field defaults.
    if (!found) return { values: {} };
    const entry = normalizeEntry(found);
    return {
      values: {
        account_id: entry.account_id,
        after_minutes: entry.after_minutes,
        record_name: entry.record_name,
        candidates: entry.candidates,
        scheme: entry.scheme,
        expect_status: entry.expect_status,
        expect_regex: entry.expect_regex,
        regex_mode: entry.regex_mode,
        restore_on_recovery: entry.restore_on_recovery,
      },
    };
  },

  async runsMonitorAction(rawCtx, input) {
    const ctx = rawCtx as unknown as PluginCtx;
    const entries = ctx.entries.map((entry) => normalizeEntry(entry));

    if (input.key === 'configure') {
      const values = input.values as Partial<FailoverEntry> | undefined;
      if (!values) throw new Error('configure requires submitted values');
      const rule: Omit<FailoverEntry, 'id' | 'monitors'> = {
        account_id: String(values.account_id ?? ''),
        after_minutes: Number(values.after_minutes ?? 5),
        record_name: String(values.record_name ?? ''),
        scheme: values.scheme === 'http' ? 'http' : 'https',
        candidates: Array.isArray(values.candidates) ? values.candidates : [],
        expect_status: String(values.expect_status ?? '200'),
        expect_regex: String(values.expect_regex ?? ''),
        regex_mode: values.regex_mode === 'excludes' ? 'excludes' : 'contains',
        restore_on_recovery: values.restore_on_recovery !== false,
      };
      const existing = entries.find((item) => item.monitors.includes(input.monitor.id));
      const next = existing
        ? entries.map((item) => (item.id === existing.id ? { ...item, ...rule } : item))
        : [...entries, { id: crypto.randomUUID(), monitors: [input.monitor.id], ...rule }];
      await ctx.setEntries(next as typeof ctx.entries);
      const chinese = isChinese(input.locale);
      if (input.locale !== undefined) await ctx.kv.set(LOCALE_KEY, input.locale);
      return {
        message: chinese
          ? `已保存：持续故障 ${rule.after_minutes} 分钟后探测 ${rule.candidates.length} 个候选地址`
          : `Saved: probes ${rule.candidates.length} candidates after ${rule.after_minutes} minutes down`,
      };
    }

    if (input.key !== 'check') return;
    const chinese = isChinese(input.locale);
    const covered = entries.filter((item) => item.monitors.includes(input.monitor.id));
    if (covered.length === 0) {
      return { message: chinese ? '没有覆盖该监控项的规则' : 'No rule covers this monitor' };
    }

    const lines: string[] = [];
    for (const entry of covered) {
      const token = accountToken(ctx, entry.account_id);
      if (!token) {
        lines.push(
          chinese
            ? `${entry.record_name}：找不到账号或其令牌`
            : `${entry.record_name}: account or token missing`,
        );
        continue;
      }
      let record: CloudflareRecord | null = null;
      try {
        const zoneId = await resolveZoneId(ctx, token, entry.account_id, entry.record_name);
        record = await loadRecordByName(token, zoneId, entry.record_name);
      } catch (err) {
        lines.push(
          chinese
            ? `${entry.record_name}：${err instanceof Error ? err.message : String(err)}`
            : `${entry.record_name}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      const probes = await Promise.all(
        entry.candidates.map((candidate) => probeCandidate(entry.scheme, candidate, entry)),
      );
      const healthy = probes
        .filter((probe) => probe.ok)
        .sort((a, b) => a.duration_ms - b.duration_ms);
      const fastest = healthy[0] ?? null;
      lines.push(
        chinese
          ? `${entry.record_name} → ${record?.content ?? '记录不存在'}；${describeProbes(probes)}${fastest ? `；最快可用 ${fastest.candidate.host}` : '；没有可用候选'}`
          : `${entry.record_name} → ${record?.content ?? 'record missing'}; ${describeProbes(probes)}${fastest ? `; fastest healthy ${fastest.candidate.host}` : '; no healthy candidate'}`,
      );
    }
    return { message: lines.join(chinese ? '\n' : '\n') };
  },

  hooks: {
    async monitorDown(ctx, event) {
      for (const entry of ctx.entries as FailoverEntry[]) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        // A flap inside one scheduler window reports down and up together; a monitor that is
        // already back up must not queue a switch.
        if (event.state.status !== null && event.state.status !== 'down') continue;
        const lastLocale = (await ctx.kv.get(LOCALE_KEY)) as PluginLocale | null;
        await ctx.schedule({
          key: jobKey(entry),
          afterSec: (entry.after_minutes ?? 0) * 60,
          monitorId: event.monitor.id,
          payload: {
            entry_id: entry.id,
            ...(lastLocale === null ? {} : { locale: lastLocale }),
          },
        });
        ctx.log(
          `queued DNS failover for ${entry.record_name} in ${entry.after_minutes ?? 0}m (monitor ${event.monitor.id})`,
        );
      }
    },

    async monitorUp(ctx, event) {
      const typed = ctx as unknown as PluginCtx;
      for (const entry of ctx.entries as FailoverEntry[]) {
        if (!entry.monitors.includes(event.monitor.id)) continue;
        await ctx.cancel(jobKey(entry));
        if (entry.restore_on_recovery === false) continue;
        // A paused monitor means the operator took over; leave the record as it is.
        if (event.state.status === 'paused') {
          ctx.log('monitor paused during recovery; leaving DNS record unchanged');
          continue;
        }

        const state = (await ctx.kv.get(switchStateKey(entry))) as SwitchState | null;
        if (!state || state.monitor_id !== event.monitor.id) continue;

        const token = accountToken(typed, entry.account_id);
        if (!token) throw new Error(`missing token secret for account ${entry.account_id}`);

        const record = await loadRecordByName(token, state.zone_id, entry.record_name);
        if (!record) throw new Error(`DNS record ${entry.record_name} not found`);
        const stillFailedOver = entry.candidates.some(
          (candidate) => candidate.host === state.candidate && record.content === candidate.host,
        );
        if (!stillFailedOver) {
          // Someone changed the record manually while the failover was active; do not overwrite.
          ctx.log(`record ${entry.record_name} is ${record.content}; skipping restore`);
          await ctx.kv.del(switchStateKey(entry));
          continue;
        }
        await updateRecord(token, state.zone_id, record.id, {
          type: state.previous_type,
          content: state.previous_value,
        });
        await ctx.kv.del(switchStateKey(entry));
        const restoreLocale = (await typed.kv.get(LOCALE_KEY)) as PluginLocale | null;
        await appendLog(typed, {
          kind: 'restore',
          record: entry.record_name,
          detail: failureText(
            isChinese(restoreLocale ?? undefined),
            `${state.candidate} → ${state.previous_value}（监控项恢复）`,
            `${state.candidate} → ${state.previous_value} (monitor recovered)`,
          ),
        });
        ctx.log(`restored ${entry.record_name} to ${state.previous_value}`);
      }
    },
  },

  async runScheduled(rawCtx, run) {
    const ctx = rawCtx as unknown as PluginCtx;
    const payload = run.job.payload as { entry_id?: unknown; locale?: PluginLocale } | null;
    const entryId = typeof payload?.entry_id === 'string' ? payload.entry_id : null;
    const chinese = isChinese(payload?.locale);
    const found = entryId === null ? undefined : ctx.entries.find((item) => item.id === entryId);
    if (!found) {
      ctx.log(`rule ${entryId ?? '(unknown)'} is no longer configured; skipping`);
      return;
    }
    const entry = normalizeEntry(found as FailoverEntry);
    if (!run.monitor || !entry.monitors.includes(run.monitor.id)) return;
    if (run.state?.status !== 'down') {
      ctx.log(`monitor ${run.monitor.id} is ${run.state?.status ?? 'unknown'}; skipping failover`);
      return;
    }
    if (entry.candidates.length === 0) {
      throw new Error(
        failureText(chinese, '规则没有候选地址', `rule ${entry.id} has no candidate addresses`),
      );
    }

    // Probe first: the API is only touched once a healthy, fastest target is known.
    const probes = await Promise.all(
      entry.candidates.map((candidate) => probeCandidate(entry.scheme, candidate, entry)),
    );
    const healthy = probes
      .filter((probe) => probe.ok)
      .sort((a, b) => a.duration_ms - b.duration_ms);
    const winner = healthy[0];
    if (!winner) {
      const message = failureText(
        chinese,
        `没有健康的候选地址：${describeProbes(probes)}`,
        `no healthy candidate: ${describeProbes(probes)}`,
      );
      await appendLog(ctx, { kind: 'error', record: entry.record_name, detail: message });
      throw new Error(message);
    }
    ctx.log(`probes: ${describeProbes(probes)}`);

    const fail = async (message: string): Promise<never> => {
      await appendLog(ctx, { kind: 'error', record: entry.record_name, detail: message });
      throw new Error(message);
    };

    const token = accountToken(ctx, entry.account_id);
    if (!token) {
      return fail(
        failureText(
          chinese,
          `账号 ${entry.account_id} 缺少 API 令牌密钥`,
          `missing token secret for account ${entry.account_id}`,
        ),
      );
    }

    let zoneId: string;
    let record: CloudflareRecord | null;
    try {
      zoneId = await resolveZoneId(ctx, token, entry.account_id, entry.record_name);
      record = await loadRecordByName(token, zoneId, entry.record_name);
    } catch (err) {
      return fail(
        failureText(
          chinese,
          `查询 DNS 记录失败：${err instanceof Error ? err.message : String(err)}`,
          `could not read the DNS record: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      throw err;
    }
    if (!record) {
      return fail(
        failureText(
          chinese,
          `找不到 DNS 记录 ${entry.record_name}`,
          `DNS record ${entry.record_name} not found`,
        ),
      );
    }

    const target = targetForCandidate(winner.candidate);
    if (record.content === target.content && record.type === target.type) {
      ctx.log(`${entry.record_name} already points at ${target.content}`);
      return;
    }

    await ctx.kv.set(switchStateKey(entry), {
      previous_value: record.content,
      previous_type: record.type,
      record_id: record.id,
      zone_id: zoneId,
      switched_at: run.now,
      monitor_id: run.monitor.id,
      candidate: winner.candidate.host,
    } satisfies SwitchState);
    try {
      await updateRecord(token, zoneId, record.id, target);
    } catch (err) {
      await appendLog(ctx, {
        kind: 'error',
        record: entry.record_name,
        detail: failureText(
          chinese,
          `切换到 ${target.content} 失败：${err instanceof Error ? err.message : String(err)}`,
          `switch to ${target.content} failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      });
      throw err;
    }
    await appendLog(ctx, {
      kind: 'switch',
      record: entry.record_name,
      detail: failureText(
        chinese,
        `${record.content} → ${target.content}（${winner.candidate.host}:${winner.candidate.port}，${winner.duration_ms}ms）`,
        `${record.content} → ${target.content} (${winner.candidate.host}:${winner.candidate.port}, ${winner.duration_ms}ms)`,
      ),
    });
    ctx.log(
      `switched ${entry.record_name} from ${record.type} ${record.content} to ${target.type} ${target.content} ` +
        `(fastest healthy candidate, ${winner.duration_ms}ms)`,
    );
  },
});
