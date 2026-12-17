/**
 * Derives the runtime configuration rules from a plugin's declared fields.
 *
 * The field lists are the single source of truth: the admin UI renders controls from them, and this
 * module turns the same declarations into the validator and the defaults the runner uses. The
 * stored configuration has two parts — global `settings` (saved tokens and names) and a list of
 * `entries` (one per rule the operator configured). Nothing here is plugin-facing.
 */
import { z } from 'zod';

import type { PluginConfigField, PluginConfigFieldType, PluginDefinition } from './api';

const FIELD_TYPES: readonly PluginConfigFieldType[] = [
  'text',
  'textarea',
  'number',
  'boolean',
  'select',
  'monitor',
  'monitors',
  'secret',
  'rows',
];

export type PluginConfigState = {
  settings: Record<string, unknown>;
  entries: Array<Record<string, unknown> & { id: string }>;
};

/** Fields whose choices come from the plugin (`optionsFrom`) accept ids as well as free values. */
function hasDynamicOptions(field: PluginConfigField): boolean {
  return field.optionsFrom !== undefined && field.optionsFrom !== '';
}

function fieldSchema(field: PluginConfigField): z.ZodTypeAny {
  if (!FIELD_TYPES.includes(field.type)) {
    throw new Error(`config field "${field.key}" has an unknown type "${field.type}"`);
  }
  switch (field.type) {
    case 'number': {
      let schema = z.coerce.number();
      if (field.integer === true) schema = schema.int();
      if (field.min !== undefined) schema = schema.min(field.min);
      if (field.max !== undefined) schema = schema.max(field.max);
      return schema;
    }
    case 'boolean':
      return z.boolean();
    case 'monitor': {
      const id = z.coerce.number().int().positive();
      return hasDynamicOptions(field) ? z.union([id, z.string().min(1)]) : id;
    }
    case 'monitors': {
      const minItems = field.minItems ?? (field.required === false ? 0 : 1);
      const id = z.coerce.number().int().positive();
      const items = hasDynamicOptions(field) ? z.union([id, z.string().min(1)]) : id;
      return z.array(items).min(minItems);
    }
    case 'rows': {
      const rowFields = field.rowFields ?? [];
      const shape = rowFields.length === 0 ? {} : buildFieldsShape(rowFields);
      const minItems = field.minItems ?? (field.required === false ? 0 : 1);
      return z.array(z.object({ id: z.string().min(1), ...shape }).strip()).min(minItems);
    }
    case 'select': {
      // A select whose choices come from the plugin is declared as dynamic; when it is required,
      // an empty value is a missing choice, not a valid option (the options list is unknown here).
      if (hasDynamicOptions(field)) {
        return field.required === false ? z.string() : z.string().min(1);
      }
      const values = (field.options ?? []).map((option) => option.value);
      if (values.length === 0) {
        throw new Error(`config field "${field.key}" is a select without options or optionsFrom`);
      }
      return z.enum(values as [string, ...string[]]);
    }
    case 'secret':
    case 'textarea':
    case 'text':
    default:
      return field.required === false ? z.string() : z.string().min(1);
  }
}

export function buildFieldsShape(
  fields: readonly PluginConfigField[],
): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const field of fields) {
    let schema = fieldSchema(field);
    if (field.default !== undefined) {
      schema = schema.default(field.default as never);
    } else if (field.type === 'boolean') {
      // A boolean control always renders with a value; absent means off.
      schema = schema.default(false);
    } else if (field.required === false) {
      schema = schema.optional();
    }
    shape[field.key] = schema;
  }
  return shape;
}

/** Validator for the global settings block. An unset block parses as empty, so defaults apply. */
export function buildSettingsSchema(
  fields: readonly PluginConfigField[] | undefined,
): z.ZodTypeAny {
  const base =
    fields === undefined || fields.length === 0
      ? z.record(z.string(), z.unknown())
      : z.object(buildFieldsShape(fields)).strip();
  return z.preprocess((value) => (value === undefined || value === null ? {} : value), base);
}

/**
 * Validator for the values of a monitor action's dialog. Unlike settings, a dialog is submitted
 * as a whole, so an unset block is a validation error rather than an empty object.
 */
export function buildActionFormSchema(fields: readonly PluginConfigField[]): z.ZodTypeAny {
  return z.object(buildFieldsShape(fields)).strip();
}

/** Validator for one entry of the rules list (`id` included). */
export function buildEntrySchema(fields: readonly PluginConfigField[] | undefined): z.ZodTypeAny {
  const shape = fields === undefined || fields.length === 0 ? {} : buildFieldsShape(fields);
  return z.object({ id: z.string().min(1), ...shape }).strip();
}

/** Validator for the whole stored configuration. */
export function buildPluginConfigSchema(
  settingsFields: readonly PluginConfigField[] | undefined,
  entryFields: readonly PluginConfigField[] | undefined,
): z.ZodTypeAny {
  const schema = z
    .object({
      settings: buildSettingsSchema(settingsFields),
      entries: z.array(buildEntrySchema(entryFields)).max(200),
    })
    .strip();
  return z.preprocess((value) => (value === undefined || value === null ? {} : value), schema);
}

/** Field defaults for the settings block, used when a plugin has never been configured. */
export function defaultSettingsFromFields(
  fields: readonly PluginConfigField[] | undefined,
): Record<string, unknown> | null {
  if (fields === undefined || fields.length === 0) return null;
  const settings: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) settings[field.key] = field.default;
    else if (field.type === 'boolean') settings[field.key] = false;
  }
  return settings;
}

/** The configuration a plugin has before anything was saved: field defaults, no rules. */
export function emptyPluginConfig(
  settingsFields: readonly PluginConfigField[] | undefined,
): PluginConfigState {
  return { settings: defaultSettingsFromFields(settingsFields) ?? {}, entries: [] };
}

/** Parses and validates a stored configuration; field defaults fill what is unset. */
export function parsePluginConfig(
  plugin: PluginDefinition,
  configJson: string | null | undefined,
): { ok: true; config: PluginConfigState } | { ok: false; error: string } {
  let raw: unknown;
  if (configJson === undefined || configJson === null || configJson === '') {
    raw = emptyPluginConfig(plugin.settingsFields);
  } else {
    try {
      raw = JSON.parse(configJson);
    } catch {
      return { ok: false, error: 'config_json is not valid JSON' };
    }
  }
  const parsed = buildPluginConfigSchema(plugin.settingsFields, plugin.entryFields).safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid config: ${parsed.error.issues
        .map((issue) => {
          const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
          return `${path}: ${issue.message}`;
        })
        .join('; ')}`,
    };
  }
  return { ok: true, config: parsed.data as PluginConfigState };
}
