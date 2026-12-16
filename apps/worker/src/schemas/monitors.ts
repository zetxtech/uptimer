import {
  expectedStatusJsonSchema,
  forbiddenStatusJsonSchema,
  httpHeadersJsonSchema,
  maintenanceWindowJsonSchema,
  notificationChannelIdsJsonSchema,
} from '@uptimer/db';
import { z } from 'zod';

import {
  HTTP_RESPONSE_MATCH_MODES,
  validateHttpResponseAssertionConfig,
} from '../monitor/http-assertions';
import { isValidIanaTimezone } from '../monitor/heartbeat';
import { validateHttpTarget, validateTcpTarget } from '../monitor/targets';

const monitorGroupNameSchema = z.string().trim().min(1).max(64);
const monitorGroupSortOrderSchema = z.number().int().min(-100_000).max(100_000);
const monitorSortOrderSchema = z.number().int().min(-100_000).max(100_000);
const httpResponseMatchModeSchema = z.enum(HTTP_RESPONSE_MATCH_MODES);
// Per-monitor overrides for the state machine thresholds; null clears the override.
const stateThresholdSchema = z.number().int().min(1).max(10);
const statePeriodSchema = z.number().int().min(0).max(86_400).nullable().optional();
// Extra silence allowed on top of interval_sec for heartbeat monitors; null = default policy.
const heartbeatGraceSchema = z.number().int().min(0).max(86_400).nullable().optional();
const heartbeatEscalationDelaySchema = z.number().int().min(60).max(86_400).nullable().optional();
const heartbeatCriticalAlertSchema = z.boolean().optional();
const serverTimezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(isValidIanaTimezone, 'server_timezone must be a valid IANA timezone')
  .nullable()
  .optional();
// Explicit channel selection; null = every enabled channel, empty list is rejected so a monitor
// can never be saved into a state where nothing could ever reach the operator.
// Days before expiry an alert fires; NULL means "use the shared ladder".
const expiryAlertDaysSchema = z.number().int().min(1).max(90).nullable().optional();
const notificationChannelIdsSchema = notificationChannelIdsJsonSchema.min(1).nullable().optional();
// Recurring daily maintenance window; null removes the window.
const maintenanceWindowSchema = maintenanceWindowJsonSchema.nullable().optional();
const monitorMetadataEntrySchema = z.object({
  key: z.string().trim().min(1).max(64),
  value: z.string().max(256),
});
const monitorMetadataSchema = z
  .array(monitorMetadataEntrySchema)
  .max(20)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < entries.length; index += 1) {
      const key = entries[index]?.key ?? '';
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'key'],
          message: 'duplicate metadata key',
        });
      }
      seen.add(key);
    }
  });
const displayUrlSchema = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  },
  z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'display_url protocol must be http or https')
    .nullable()
    .optional(),
);

export const monitorProbeIdsJsonSchema = z.array(z.string().min(1));

export const createMonitorInputSchema = z
  .object({
    name: z.string().min(1),
    type: z.enum(['http', 'tcp', 'heartbeat']),
    // Heartbeat monitors are pinged by the job they watch, so they carry no target.
    target: z.string().min(1).optional(),
    display_url: displayUrlSchema,

    interval_sec: z.number().int().min(60).optional(),
    timeout_ms: z.number().int().min(1000).optional(),

    http_method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional(),
    http_headers_json: httpHeadersJsonSchema.optional(),
    http_body: z.string().optional(),
    follow_redirects: z.boolean().optional(),
    expected_status_json: expectedStatusJsonSchema.optional(),
    forbidden_status_json: forbiddenStatusJsonSchema.optional(),
    response_keyword: z.string().min(1).optional(),
    response_keyword_mode: httpResponseMatchModeSchema.optional(),
    response_forbidden_keyword: z.string().min(1).optional(),
    response_forbidden_keyword_mode: httpResponseMatchModeSchema.optional(),

    group_name: monitorGroupNameSchema.optional(),
    group_sort_order: monitorGroupSortOrderSchema.optional(),
    sort_order: monitorSortOrderSchema.optional(),
    show_on_status_page: z.boolean().optional(),
    is_active: z.boolean().optional(),
    probe_mode: z.enum(['worker', 'multi_region']).optional(),
    probe_ids: z.array(z.string().trim().min(1).max(64)).min(1).max(32).optional(),

    failures_to_down_from_up: stateThresholdSchema.nullable().optional(),
    successes_to_up_from_down: stateThresholdSchema.nullable().optional(),
    confirmation_period_sec: statePeriodSchema,
    recovery_period_sec: statePeriodSchema,
    heartbeat_grace_sec: heartbeatGraceSchema,
    server_timezone: serverTimezoneSchema,
    heartbeat_escalation_delay_sec: heartbeatEscalationDelaySchema,
    heartbeat_critical_alert: heartbeatCriticalAlertSchema,

    notification_channel_ids: notificationChannelIdsSchema,
    maintenance_window: maintenanceWindowSchema,
    metadata: monitorMetadataSchema.optional(),

    ssl_expiry_enabled: z.boolean().optional(),
    ssl_expiry_alert_days: expiryAlertDaysSchema,
    domain_expiry_alert_days: expiryAlertDaysSchema,
    domain_expiry_enabled: z.boolean().optional(),
    keep_cookies: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type !== 'heartbeat' && val.server_timezone != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'server_timezone is only supported for heartbeat monitors',
        path: ['server_timezone'],
      });
    }
    if (
      val.type !== 'heartbeat' &&
      (val.heartbeat_escalation_delay_sec != null || val.heartbeat_critical_alert === true)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'heartbeat escalation settings are only supported for heartbeat monitors',
        path: ['heartbeat_escalation_delay_sec'],
      });
    }

    if (val.type === 'heartbeat') {
      for (const field of [
        'failures_to_down_from_up',
        'successes_to_up_from_down',
        'confirmation_period_sec',
        'recovery_period_sec',
      ] as const) {
        if (val[field] != null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'heartbeat monitors do not support failure or recovery thresholds',
            path: [field],
          });
        }
      }

      if (val.target !== undefined && val.target.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'heartbeat monitors do not take a target',
          path: ['target'],
        });
      }
    } else {
      const err =
        val.type === 'http'
          ? validateHttpTarget(val.target ?? '')
          : validateTcpTarget(val.target ?? '');
      if (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: err, path: ['target'] });
      }
    }

    if (
      val.type === 'heartbeat' &&
      (val.http_method !== undefined ||
        val.http_headers_json !== undefined ||
        val.http_body !== undefined ||
        val.follow_redirects !== undefined ||
        val.expected_status_json !== undefined ||
        val.forbidden_status_json !== undefined ||
        val.response_keyword !== undefined ||
        val.response_keyword_mode !== undefined ||
        val.response_forbidden_keyword !== undefined ||
        val.response_forbidden_keyword_mode !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'http_* fields are not allowed for heartbeat monitors',
      });
    }

    if (
      val.type === 'tcp' &&
      (val.http_method !== undefined ||
        val.http_headers_json !== undefined ||
        val.http_body !== undefined ||
        val.follow_redirects !== undefined ||
        val.expected_status_json !== undefined ||
        val.forbidden_status_json !== undefined ||
        val.response_keyword !== undefined ||
        val.response_keyword_mode !== undefined ||
        val.response_forbidden_keyword !== undefined ||
        val.response_forbidden_keyword_mode !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'http_* fields are not allowed for tcp monitors',
      });
    }

    if (
      val.type === 'heartbeat' &&
      (val.ssl_expiry_enabled !== undefined ||
        val.domain_expiry_enabled !== undefined ||
        val.keep_cookies !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'heartbeat monitors have no host for expiry checks or cookies',
      });
    }

    if (val.type === 'tcp' && val.keep_cookies !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'keep_cookies is only supported for http monitors',
      });
    }

    for (const issue of validateHttpResponseAssertionConfig({
      responseKeyword: val.response_keyword,
      responseKeywordMode: val.response_keyword_mode,
      responseForbiddenKeyword: val.response_forbidden_keyword,
      responseForbiddenKeywordMode: val.response_forbidden_keyword_mode,
    })) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issue.path,
        message: issue.message,
      });
    }
  });

export type CreateMonitorInput = z.infer<typeof createMonitorInputSchema>;

export const patchMonitorInputSchema = z
  .object({
    name: z.string().min(1).optional(),
    target: z.string().min(1).optional(),
    display_url: displayUrlSchema,

    interval_sec: z.number().int().min(60).optional(),
    timeout_ms: z.number().int().min(1000).optional(),

    http_method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional(),
    http_headers_json: httpHeadersJsonSchema.nullable().optional(),
    http_body: z.string().nullable().optional(),
    follow_redirects: z.boolean().optional(),
    expected_status_json: expectedStatusJsonSchema.nullable().optional(),
    forbidden_status_json: forbiddenStatusJsonSchema.nullable().optional(),
    response_keyword: z.string().min(1).nullable().optional(),
    response_keyword_mode: httpResponseMatchModeSchema.nullable().optional(),
    response_forbidden_keyword: z.string().min(1).nullable().optional(),
    response_forbidden_keyword_mode: httpResponseMatchModeSchema.nullable().optional(),

    group_name: monitorGroupNameSchema.nullable().optional(),
    group_sort_order: monitorGroupSortOrderSchema.optional(),
    sort_order: monitorSortOrderSchema.optional(),
    show_on_status_page: z.boolean().optional(),
    is_active: z.boolean().optional(),
    probe_mode: z.enum(['worker', 'multi_region']).optional(),
    probe_ids: z.array(z.string().trim().min(1).max(64)).min(1).max(32).optional(),

    failures_to_down_from_up: stateThresholdSchema.nullable().optional(),
    successes_to_up_from_down: stateThresholdSchema.nullable().optional(),
    confirmation_period_sec: statePeriodSchema,
    recovery_period_sec: statePeriodSchema,
    heartbeat_grace_sec: heartbeatGraceSchema,
    server_timezone: serverTimezoneSchema,
    heartbeat_escalation_delay_sec: heartbeatEscalationDelaySchema,
    heartbeat_critical_alert: heartbeatCriticalAlertSchema,

    notification_channel_ids: notificationChannelIdsSchema,
    maintenance_window: maintenanceWindowSchema,
    metadata: monitorMetadataSchema.optional(),

    ssl_expiry_enabled: z.boolean().optional(),
    ssl_expiry_alert_days: expiryAlertDaysSchema,
    domain_expiry_alert_days: expiryAlertDaysSchema,
    domain_expiry_enabled: z.boolean().optional(),
    keep_cookies: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    for (const issue of validateHttpResponseAssertionConfig({
      responseKeyword: val.response_keyword,
      responseKeywordMode: val.response_keyword_mode,
      responseForbiddenKeyword: val.response_forbidden_keyword,
      responseForbiddenKeywordMode: val.response_forbidden_keyword_mode,
    })) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issue.path,
        message: issue.message,
      });
    }
  })
  .refine((val) => Object.keys(val).length > 0, {
    message: 'At least one field must be provided',
  });

export type PatchMonitorInput = z.infer<typeof patchMonitorInputSchema>;

export const reorderMonitorGroupsInputSchema = z
  .object({
    groups: z
      .array(
        z.object({
          group_name: monitorGroupNameSchema.nullable(),
          group_sort_order: monitorGroupSortOrderSchema,
        }),
      )
      .min(1)
      .max(200),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();

    for (let i = 0; i < val.groups.length; i += 1) {
      const groupName = val.groups[i]?.group_name?.trim() ?? '';
      const key = groupName.length > 0 ? `name:${groupName.toLowerCase()}` : 'ungrouped';

      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['groups', i, 'group_name'],
          message: 'Duplicate group_name is not allowed',
        });
      }

      seen.add(key);
    }
  });

export type ReorderMonitorGroupsInput = z.infer<typeof reorderMonitorGroupsInputSchema>;

export const renameMonitorGroupInputSchema = z.object({
  from: monitorGroupNameSchema,
  to: monitorGroupNameSchema,
});

export type RenameMonitorGroupInput = z.infer<typeof renameMonitorGroupInputSchema>;

export const removeMonitorGroupInputSchema = z.object({
  name: monitorGroupNameSchema,
});

export type RemoveMonitorGroupInput = z.infer<typeof removeMonitorGroupInputSchema>;

export const assignMonitorsToGroupInputSchema = z
  .object({
    monitor_ids: z.array(z.number().int().positive()).min(1).max(500),
    group_name: monitorGroupNameSchema.nullable(),
    group_sort_order: monitorGroupSortOrderSchema.optional(),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<number>();
    for (let i = 0; i < val.monitor_ids.length; i += 1) {
      const id = val.monitor_ids[i];
      if (id === undefined) continue;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['monitor_ids', i],
          message: 'Duplicate monitor id is not allowed',
        });
      }
      seen.add(id);
    }
  });

export type AssignMonitorsToGroupInput = z.infer<typeof assignMonitorsToGroupInputSchema>;
