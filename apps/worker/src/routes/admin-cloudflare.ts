// Admin endpoints for the Cloudflare usage panel.
//
//   GET /admin/cloudflare/usage  – this deployment's Cloudflare account usage vs free limits
//   PUT /admin/cloudflare/config – account id + the Worker secret holding the API token
//
// The panel is read-only: it never changes anything in the Cloudflare account, it only reads the
// analytics datasets the dashboard uses.

import { Hono } from 'hono';
import { z } from 'zod';

import type { Env } from '../env';
import {
  collectCloudflareUsage,
  DEFAULT_TOKEN_SECRET,
  normalizeAccountId,
  normalizeTokenSecret,
  readCloudflareUsageConfig,
  writeCloudflareUsageConfig,
} from '../cloudflare/usage';
import { AppError, handleError, handleNotFound } from '../middleware/errors';

export const adminCloudflareRoutes = new Hono<{ Bindings: Env }>();

adminCloudflareRoutes.onError(handleError);
adminCloudflareRoutes.notFound(handleNotFound);

adminCloudflareRoutes.get('/usage', async (c) => {
  const usage = await collectCloudflareUsage(c.env, c.env.DB);
  return c.json(usage);
});

const configSchema = z.object({
  account_id: z.string().trim().max(64).default(''),
  token_secret: z.string().trim().max(64).optional(),
});

adminCloudflareRoutes.put('/config', async (c) => {
  const body = configSchema.parse(await c.req.json().catch(() => ({})));

  const accountId = normalizeAccountId(body.account_id);
  if (body.account_id !== '' && accountId === '') {
    throw new AppError(400, 'INVALID_ARGUMENT', 'account_id must be a 32-character hex account ID');
  }
  const rawSecret = (body.token_secret ?? '').trim();
  if (rawSecret !== '' && normalizeTokenSecret(rawSecret) !== rawSecret) {
    throw new AppError(
      400,
      'INVALID_ARGUMENT',
      'token_secret must be a Worker secret name (letters, digits, underscore)',
    );
  }

  await writeCloudflareUsageConfig(c.env.DB, {
    account_id: accountId,
    token_secret: rawSecret === '' ? DEFAULT_TOKEN_SECRET : rawSecret,
  });
  const saved = await readCloudflareUsageConfig(c.env.DB);
  return c.json({ ok: true, config: saved });
});
