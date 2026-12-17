import { readdirSync, readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/monitor/tcp', () => ({ runTcpCheck: vi.fn() }));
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
  const request = (path: string, authenticated = true, init: RequestInit = {}) =>
    adminRoutes.fetch(
      new Request(`https://status.example.com${path}`, {
        ...init,
        headers: {
          ...(authenticated ? { Authorization: 'Bearer test-admin' } : {}),
          ...(init.headers ?? {}),
        },
      }),
      env,
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
    );
  const json = (path: string, method: string, payload?: unknown, authenticated = true) =>
    request(path, authenticated, {
      method,
      ...(payload === undefined
        ? {}
        : { body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } }),
    });

  return { database, request, json, env };
}

type OutageBlock = {
  id: number;
  monitor_id: number;
  monitor_name: string;
  monitor_type: string;
  monitor_target: string;
  started_at: number;
  ended_at: number | null;
  initial_error: string | null;
  last_error: string | null;
  ai_summary: string | null;
  screenshot: { content_type: string; captured_at: number; has_image: boolean } | null;
  metadata: Array<{ id: number; key: string; value: string }>;
  checks: Array<{
    checked_at: number;
    status: string;
    http_status: number | null;
    error: string | null;
  }>;
};

type IncidentDetailPayload = {
  incident: {
    id: number;
    title: string;
    outage_id: number | null;
    acknowledged_at?: number | null;
  };
  monitors: Array<{ id: number; name: string }>;
  outage: OutageBlock | null;
};

function seedLinkedIncident(
  app: ReturnType<typeof createApp>,
  options: { ended?: number | null; acknowledged_at?: number | null } = {},
): void {
  app.database
    .prepare(
      `INSERT INTO monitors (id, name, type, target, created_at, updated_at)
       VALUES (1, 'Marketing site', 'http', 'https://example.com/healthz', 1700000000, 1700000100)`,
    )
    .run();
  const ended = options.ended === undefined ? 1700001300 : options.ended;
  app.database
    .prepare(
      `INSERT INTO outages (id, monitor_id, started_at, ended_at, initial_error, last_error)
       VALUES (10, 1, 1700001000, ?, 'HTTP 500', 'HTTP 504')`,
    )
    .run(ended);
  app.database
    .prepare(
      `INSERT INTO incidents (id, title, status, impact, started_at, resolved_at, acknowledged_at, outage_id)
       VALUES (100, 'Marketing site', ?, 'major', 1700001000, ?, ?, 10)`,
    )
    .run(ended === null ? 'investigating' : 'resolved', ended, options.acknowledged_at ?? null);
  app.database
    .prepare(
      'INSERT INTO incident_monitors (incident_id, monitor_id, created_at) VALUES (100, 1, 1700001000)',
    )
    .run();

  const check = app.database.prepare(
    `INSERT INTO check_results (monitor_id, checked_at, status, latency_ms, http_status, error, location, attempt)
     VALUES (1, ?, ?, ?, ?, ?, 'worker', 1)`,
  );
  check.run(1700000900, 'up', 120, 200, null);
  check.run(1700001050, 'down', null, 500, 'HTTP 500');
  check.run(1700001180, 'down', null, 504, 'HTTP 504');
  check.run(1700001400, 'up', 132, 200, null);
}

describe('incident detail with a linked automatic outage', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    app = createApp();
    seedLinkedIncident(app);
  });

  it('requires the admin token', async () => {
    const response = await app.request('/incidents/100', false);
    expect(response.status).toBe(401);
  });

  it('returns the outage block with the checks inside the outage window', async () => {
    const response = await app.request('/incidents/100');
    expect(response.status).toBe(200);
    const payload = (await response.json()) as IncidentDetailPayload;

    expect(payload.incident).toMatchObject({ id: 100, outage_id: 10 });
    expect(payload.monitors).toEqual([{ id: 1, name: 'Marketing site' }]);
    expect(payload.outage).toMatchObject({
      id: 10,
      monitor_id: 1,
      monitor_name: 'Marketing site',
      monitor_type: 'http',
      monitor_target: 'https://example.com/healthz',
      started_at: 1700001000,
      ended_at: 1700001300,
      initial_error: 'HTTP 500',
      last_error: 'HTTP 504',
    });
    // Only the checks inside [started_at, ended_at] are part of the episode.
    expect(payload.outage?.checks.map((entry) => entry.checked_at)).toEqual([
      1700001050, 1700001180,
    ]);
    expect(payload.outage?.checks[1]).toMatchObject({ status: 'down', http_status: 504 });
  });

  it('has a null outage block for operator-registered incidents and 404s for unknown ones', async () => {
    app.database
      .prepare(
        `INSERT INTO incidents (id, title, status, impact, message, started_at)
         VALUES (200, 'Manual report', 'investigating', 'minor', 'Body', 1700002000)`,
      )
      .run();

    const payload = (await (await app.request('/incidents/200')).json()) as IncidentDetailPayload;
    expect(payload.outage).toBeNull();
    expect((await app.request('/incidents/999')).status).toBe(404);
  });

  it('renames an incident and rejects empty titles', async () => {
    const renamed = await app.json('/incidents/100', 'PATCH', { title: 'CDN degradation' });
    expect(renamed.status).toBe(200);
    expect(
      (
        app.database.prepare('SELECT title FROM incidents WHERE id = 100').get() as {
          title: string;
        }
      ).title,
    ).toBe('CDN degradation');
    expect((await app.json('/incidents/100', 'PATCH', { title: '   ' })).status).toBe(400);
    expect((await app.json('/incidents/999', 'PATCH', { title: 'Nope' })).status).toBe(404);
  });

  it('adds and removes outage metadata through the incident', async () => {
    const added = await app.json('/incidents/100/metadata', 'POST', {
      key: 'runbook',
      value: 'https://runbooks.example.com/cdn',
    });
    expect(added.status).toBe(200);
    const metadata = (await added.json()) as { metadata: { id: number; key: string } };
    expect(metadata.metadata.key).toBe('runbook');

    const detail = (await (await app.request('/incidents/100')).json()) as IncidentDetailPayload;
    expect(
      detail.outage?.metadata.map((entry) => ({
        id: entry.id,
        key: entry.key,
        value: entry.value,
      })),
    ).toEqual([
      { id: metadata.metadata.id, key: 'runbook', value: 'https://runbooks.example.com/cdn' },
    ]);

    expect(
      (await app.request(`/incidents/100/metadata/${metadata.metadata.id}`, false)).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/incidents/100/metadata/${metadata.metadata.id}`, true, {
          method: 'DELETE',
        })
      ).status,
    ).toBe(200);
    const after = (await (await app.request('/incidents/100')).json()) as IncidentDetailPayload;
    expect(after.outage?.metadata).toEqual([]);
  });

  it('serves the stored screenshot and rejects screenshot features on operator incidents', async () => {
    app.database
      .prepare(
        `INSERT INTO outage_screenshots (outage_id, content_type, width, height, bytes, captured_at)
         VALUES (10, 'image/jpeg', 800, 600, ?, 1700001200)`,
      )
      .run(new Uint8Array([1, 2, 3, 4]));

    const detail = (await (await app.request('/incidents/100')).json()) as IncidentDetailPayload;
    expect(detail.outage?.screenshot).toMatchObject({
      content_type: 'image/jpeg',
      captured_at: 1700001200,
      has_image: true,
    });

    const image = await app.request('/incidents/100/screenshot');
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/jpeg');

    app.database
      .prepare(
        `INSERT INTO incidents (id, title, status, impact, message, started_at)
         VALUES (200, 'Manual report', 'investigating', 'minor', 'Body', 1700002000)`,
      )
      .run();
    expect((await app.request('/incidents/200/screenshot')).status).toBe(400);
    expect(
      (await app.json('/incidents/200/metadata', 'POST', { key: 'k', value: 'v' })).status,
    ).toBe(400);
    expect((await app.request('/incidents/999/screenshot')).status).toBe(404);
  });

  it('stores attachments with an incident update and serves them only through the authenticated incident', async () => {
    // Updates only go to ongoing incidents; reopen the seeded episode for this test.
    app.database
      .prepare("UPDATE incidents SET status = 'investigating', resolved_at = NULL WHERE id = 100")
      .run();

    const data = btoa('attachment contents');
    const response = await app.json('/incidents/100/updates', 'POST', {
      message: 'Investigation',
      attachments: [{ name: 'notes.txt', data }],
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      update: { id: number; attachments: Array<{ name: string }> };
    };
    expect(result.update.attachments).toEqual([{ name: 'notes.txt' }]);

    const detail = (await (await app.request('/incidents/100')).json()) as {
      incident: { updates: Array<{ attachments: unknown }> };
    };
    expect(detail.incident.updates[0].attachments).toEqual([{ name: 'notes.txt' }]);

    const path = `/incidents/100/updates/${result.update.id}/attachments/0`;
    expect((await app.request(path, false)).status).toBe(401);
    expect(
      (await app.request(`/incidents/999/updates/${result.update.id}/attachments/0`)).status,
    ).toBe(404);
    const file = await app.request(path);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('application/octet-stream');
    expect(await file.text()).toBe('attachment contents');

    expect(
      (
        await app.json('/incidents/100/updates', 'POST', {
          message: 'Invalid',
          attachments: [{ name: 'bad.txt', data: '!!' }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.json('/incidents/100/updates', 'POST', {
          message: 'Too many',
          attachments: Array(4).fill({ name: 'a', data: '' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.json('/incidents/100/updates', 'POST', {
          message: 'Too large',
          attachments: [{ name: 'a', data: btoa('a'.repeat(200 * 1024 + 1)) }],
        })
      ).status,
    ).toBe(400);
  });

  it('deletes the incident together with its automatic episode, updates and metadata', async () => {
    app.database
      .prepare(
        "INSERT INTO incident_updates (incident_id, message, created_at) VALUES (100, 'Update', 1700001100)",
      )
      .run();
    app.database
      .prepare(
        "INSERT INTO outage_updates (outage_id, body, created_at) VALUES (10, 'Legacy update', 1700001100)",
      )
      .run();
    app.database
      .prepare(
        "INSERT INTO outage_metadata (outage_id, key, value, created_at) VALUES (10, 'k', 'v', 1700001100)",
      )
      .run();
    app.database
      .prepare(
        "INSERT INTO outage_screenshots (outage_id, content_type, bytes, captured_at) VALUES (10, 'image/jpeg', ?, 1700001200)",
      )
      .run(new Uint8Array([1]));

    expect((await app.request('/incidents/100', true, { method: 'DELETE' })).status).toBe(200);

    const counts = app.database
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM incidents WHERE id = 100) AS incidents,
           (SELECT COUNT(*) FROM incident_updates WHERE incident_id = 100) AS incident_updates,
           (SELECT COUNT(*) FROM incident_monitors WHERE incident_id = 100) AS incident_monitors,
           (SELECT COUNT(*) FROM outages WHERE id = 10) AS outages,
           (SELECT COUNT(*) FROM outage_updates WHERE outage_id = 10) AS outage_updates,
           (SELECT COUNT(*) FROM outage_metadata WHERE outage_id = 10) AS outage_metadata,
           (SELECT COUNT(*) FROM outage_screenshots WHERE outage_id = 10) AS outage_screenshots`,
      )
      .get() as Record<string, number>;
    expect(counts).toEqual({
      incidents: 0,
      incident_updates: 0,
      incident_monitors: 0,
      outages: 0,
      outage_updates: 0,
      outage_metadata: 0,
      outage_screenshots: 0,
    });
    expect((await app.request('/incidents/999', true, { method: 'DELETE' })).status).toBe(404);
  });

  it('acknowledges the incident, not the raw outage, and keeps the first timestamp', async () => {
    app.database
      .prepare(
        `INSERT INTO outages (id, monitor_id, started_at, ended_at, initial_error, last_error)
         VALUES (11, 1, 1700003000, NULL, 'HTTP 503', 'HTTP 503')`,
      )
      .run();
    app.database
      .prepare(
        `INSERT INTO incidents (id, title, status, impact, started_at, outage_id)
         VALUES (101, 'Marketing site', 'investigating', 'major', 1700003000, 11)`,
      )
      .run();

    const first = await app.json('/incidents/acknowledge', 'POST', { incident_ids: [101] });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { acknowledged_at: number };
    expect(firstBody.acknowledged_at).toBeGreaterThan(0);

    const stored = app.database
      .prepare('SELECT acknowledged_at FROM incidents WHERE id = 101')
      .get() as { acknowledged_at: number };
    expect(stored.acknowledged_at).toBe(firstBody.acknowledged_at);

    // Idempotent: acknowledging again keeps the original timestamp.
    const second = await app.json('/incidents/acknowledge', 'POST', { incident_ids: [101] });
    const secondBody = (await second.json()) as { acknowledged_at: number };
    expect(secondBody.acknowledged_at).toBe(firstBody.acknowledged_at);

    // Resolved incidents are skipped by the acknowledge route, never modified.
    const resolvedAck = await app.json('/incidents/acknowledge', 'POST', { incident_ids: [100] });
    expect(resolvedAck.status).toBe(200);
    expect(
      app.database.prepare('SELECT acknowledged_at FROM incidents WHERE id = 100').get(),
    ).toMatchObject({ acknowledged_at: null });
    expect((await app.json('/incidents/acknowledge', 'POST', { incident_ids: [999] })).status).toBe(
      404,
    );
  });
});
