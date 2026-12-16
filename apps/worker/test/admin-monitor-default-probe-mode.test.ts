import { readdirSync, readFileSync } from 'node:fs';

vi.mock('cloudflare:sockets', () => ({ connect: vi.fn() }));
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/snapshots', () => ({
  refreshPublicHomepageSnapshotIfNeeded: vi.fn().mockResolvedValue(false),
}));

import type { Env } from '../src/env';
import { adminRoutes } from '../src/routes/admin';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);

function createApp() {
  const database = new DatabaseSync(':memory:');
  for (const file of readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    database.exec(readFileSync(new URL(file, migrationsDir), 'utf8'));
  }

  const env = { DB: sqliteD1(database), ADMIN_TOKEN: 'test-admin' } as unknown as Env;
  const request = (path: string, body: unknown, method = 'POST') =>
    adminRoutes.fetch(
      new Request(`https://status.example.com${path}`, {
        method,
        headers: {
          Authorization: 'Bearer test-admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );

  return { database, request };
}

describe('default probe mode for new monitors', () => {
  it('keeps the regional probes registered and selectable, with the Worker overseas probe enabled', () => {
    const app = createApp();
    const probes = app.database
      .prepare('SELECT id, region, kind, is_enabled FROM probes ORDER BY id')
      .all() as Array<{ id: string; region: string; kind: string; is_enabled: number }>;

    expect(probes).toEqual([
      { id: 'cf-do-apac-ne', region: 'apac-ne', kind: 'durable_object', is_enabled: 1 },
      { id: 'cf-do-apac-se', region: 'apac-se', kind: 'durable_object', is_enabled: 1 },
      { id: 'cf-do-eeur', region: 'eeur', kind: 'durable_object', is_enabled: 1 },
      { id: 'cf-do-enam', region: 'enam', kind: 'durable_object', is_enabled: 1 },
      { id: 'cf-do-oc', region: 'oc', kind: 'durable_object', is_enabled: 1 },
      { id: 'cf-do-weur', region: 'weur', kind: 'durable_object', is_enabled: 1 },
      { id: 'cf-do-wnam', region: 'wnam', kind: 'durable_object', is_enabled: 1 },
      { id: 'worker-overseas', region: 'overseas', kind: 'worker', is_enabled: 1 },
    ]);
  });

  it('creates HTTP monitors with the two-region probe selection by default', async () => {
    const app = createApp();
    const response = await app.request('/monitors', {
      name: 'Public API',
      type: 'http',
      target: 'https://example.com/health',
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      monitor: { id: number; probe_mode: string; probe_ids: string[] | null };
    };
    expect(body.monitor.probe_mode).toBe('multi_region');
    expect(body.monitor.probe_ids).toEqual(['worker-overseas', 'edgeone-cn']);

    const row = app.database
      .prepare('SELECT probe_ids_json FROM monitors WHERE id = ?')
      .get(body.monitor.id) as { probe_ids_json: string };
    expect(JSON.parse(row.probe_ids_json)).toEqual(['worker-overseas', 'edgeone-cn']);
  });

  it('stores an explicit probe selection and rejects unknown probe ids', async () => {
    const app = createApp();
    const response = await app.request('/monitors', {
      name: 'Regional API',
      type: 'http',
      target: 'https://example.com/health',
      probe_ids: ['worker-overseas', 'cf-do-weur'],
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      monitor: { id: number; probe_ids: string[] | null };
    };
    expect(body.monitor.probe_ids).toEqual(['worker-overseas', 'cf-do-weur']);

    const bad = await app.request('/monitors', {
      name: 'Typo',
      type: 'http',
      target: 'https://example.com/health',
      probe_ids: ['nope-does-not-exist'],
    });
    expect(bad.status).toBe(400);
  });

  it('updates the probe selection through PATCH', async () => {
    const app = createApp();
    const created = await app.request('/monitors', {
      name: 'Public API',
      type: 'http',
      target: 'https://example.com/health',
    });
    const { monitor } = (await created.json()) as { monitor: { id: number } };

    const patched = await app.request(
      `/monitors/${monitor.id}`,
      { probe_ids: ['worker-overseas', 'cf-do-weur'] },
      'PATCH',
    );
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as { monitor: { probe_ids: string[] | null } };
    expect(patchedBody.monitor.probe_ids).toEqual(['worker-overseas', 'cf-do-weur']);
  });

  it('keeps TCP and heartbeat monitors on the Worker path by default', async () => {
    const app = createApp();
    const tcpResponse = await app.request('/monitors', {
      name: 'Database',
      type: 'tcp',
      target: 'db.example.com:5432',
    });
    expect(tcpResponse.status).toBe(201);
    const tcpBody = (await tcpResponse.json()) as { monitor: { id: number; probe_mode: string } };
    expect(tcpBody.monitor.probe_mode).toBe('worker');

    const heartbeatResponse = await app.request('/monitors', {
      name: 'Nightly backup',
      type: 'heartbeat',
    });
    expect(heartbeatResponse.status).toBe(201);
    const heartbeatBody = (await heartbeatResponse.json()) as {
      monitor: { id: number; probe_mode: string };
    };
    expect(heartbeatBody.monitor.probe_mode).toBe('worker');
  });
});
