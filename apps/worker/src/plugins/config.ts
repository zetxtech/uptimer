/**
 * Derives the runtime configuration rules from a plugin's declared fields.
 *
 * The field list is the single source of truth: the admin UI renders controls from it, and this
 * module turns the same list into the validator and the defaults the runner uses. Nothing here is
 * plugin-facing — plugins only declare fields.
 */
import { z } from 'zod';

import type { PluginConfigField, PluginConfigFieldType } from './api';

const FIELD_TYPES: readonly PluginConfigFieldType[] = [
  'text',
  'textarea',
  'number',
  'boolean',
  'select',
  'monitor',
  'monitors',
  'secret',
];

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
    case 'monitor':
      return z.coerce.number().int().positive();
    case 'monitors': {
      const minItems = field.minItems ?? (field.required === false ? 0 : 1);
      return z.array(z.coerce.number().int().positive()).min(minItems);
    }
    case 'select': {
      const values = (field.options ?? []).map((option) => option.value);
      if (values.length === 0) {
        throw new Error(`config field "${field.key}" is a select without options`);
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

/** The validator for a plugin's configuration, derived from its declared fields. */
export function buildConfigSchema(fields: readonly PluginConfigField[] | undefined): z.ZodTypeAny {
  const base =
    fields === undefined || fields.length === 0
      ? z.record(z.string(), z.unknown())
      : z.object(buildConfigShape(fields)).strip();
  // An unconfigured plugin parses as an empty object, so field defaults apply.
  return z.preprocess((value) => (value === undefined || value === null ? {} : value), base);
}

function buildConfigShape(fields: readonly PluginConfigField[]): Record<string, z.ZodTypeAny> {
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

/** Field defaults, used when a plugin has never been configured. */
export function defaultConfigFromFields(
  fields: readonly PluginConfigField[] | undefined,
): Record<string, unknown> | null {
  if (fields === undefined || fields.length === 0) return null;
  const config: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) config[field.key] = field.default;
    else if (field.type === 'boolean') config[field.key] = false;
  }
  return config;
}
