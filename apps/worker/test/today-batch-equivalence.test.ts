import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const DAY = 1_776_211_200;
const WINDOW_END = DAY + 86400;

// Frozen pre-optimization SQL, kept as the equivalence oracle for the rewritten
// today-uptime batch query in src/public/data.ts.
const ORACLE_SQL_TEMPLATE = readFileSync(
  new URL('./fixtures/today-batch-legacy-oracle.sql', import.meta.url),
  'utf8',
);

function loadCurrentSqlTemplate(): string {
  const src = readFileSync(new URL('../src/public/data.ts', import.meta.url), 'utf8');
  const marker = 'const stmt = db.prepare(';
  const markerIndex = src.indexOf(marker);
  if (markerIndex < 0) throw new Error('marker not found');
  const start = src.indexOf('WITH input(monitor_id', markerIndex);
  if (start < 0) throw new Error('SQL start not found');
  const openTick = src.lastIndexOf('`', start);
  const closeTick = src.indexOf('`', start);
  return src.slice(openTick + 1, closeTick);
}

const CURRENT_SQL_TEMPLATE = loadCurrentSqlTemplate();

// ---------------------------------------------------------------------------
// Deterministic scenario generator.
// ---------------------------------------------------------------------------
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type MonitorSeed = {
  id: number;
  interval_sec: number;
  created_at: number;
  last_checked_at: number | null;
};
type CheckSeed = { monitor_id: number; checked_at: number; status: string };
type OutageSeed = { monitor_id: number; started_at: number; ended_at: number | null };

function buildScenario(seed: number): {
  monitors: MonitorSeed[];
  checks: CheckSeed[];
  outages: OutageSeed[];
} {
  const r = mulberry32(seed);
  const monitors: MonitorSeed[] = [];
  const checks: CheckSeed[] = [];
  const outages: OutageSeed[] = [];
  const monitorCount = 1 + Math.floor(r() * 6);
  for (let m = 0; m < monitorCount; m += 1) {
    const id = m + 1;
    const interval = [60, 300, 900, 1800][Math.floor(r() * 4)]!;
    const createdInWindow = r() < 0.25;
    const created_at = createdInWindow
      ? DAY + Math.floor(r() * 40000)
      : DAY - 86400 * (1 + Math.floor(r() * 5));
    let t = createdInWindow
      ? created_at + Math.floor(r() * interval)
      : DAY - interval * 2 - Math.floor(r() * interval);
    let status: 'up' | 'down' | 'unknown' | 'maintenance' = 'up';
    let statusRemaining = 0;
    let downStart: number | null = null;
    while (t < WINDOW_END) {
      if (statusRemaining <= 0) {
        const roll = r();
        status =
          roll < 0.15 ? 'unknown' : roll < 0.35 ? 'down' : roll < 0.38 ? 'maintenance' : 'up';
        statusRemaining = 1 + Math.floor(r() * 5);
      }
      statusRemaining -= 1;
      checks.push({ monitor_id: id, checked_at: t, status });
      if (r() < 0.06) checks.push({ monitor_id: id, checked_at: t, status });
      if (status === 'down' && downStart === null) downStart = t;
      if (status !== 'down' && downStart !== null) {
        outages.push({ monitor_id: id, started_at: downStart, ended_at: t });
        downStart = null;
      }
      t += Math.max(1, Math.floor(interval * (0.6 + r() * 1.4)));
      if (r() < 0.04) t += interval * (2 + Math.floor(r() * 4));
    }
    if (downStart !== null) outages.push({ monitor_id: id, started_at: downStart, ended_at: null });
    if (r() < 0.4) {
      const start = DAY - Math.floor(r() * 4000);
      const end = r() < 0.5 ? null : Math.min(WINDOW_END + 500, start + Math.floor(r() * 6000));
      outages.push({ monitor_id: id, started_at: start, ended_at: end });
    }
    const own = checks.filter((c) => c.monitor_id === id);
    const latest = own.reduce((acc, c) => Math.max(acc, c.checked_at), -Infinity);
    monitors.push({
      id,
      interval_sec: interval,
      created_at,
      last_checked_at: Number.isFinite(latest) && r() >= 0.1 ? latest : null,
    });
  }
  return { monitors, checks, outages };
}

function edgeScenarios(): Array<ReturnType<typeof buildScenario>> {
  const scenarios: Array<ReturnType<typeof buildScenario>> = [];
  // monitor without any checks; created-in-window without checks (lca null and set)
  scenarios.push({
    monitors: [
      { id: 1, interval_sec: 300, created_at: DAY - 100000, last_checked_at: null },
      { id: 2, interval_sec: 300, created_at: DAY + 100, last_checked_at: null },
      { id: 3, interval_sec: 300, created_at: DAY + 200, last_checked_at: DAY + 200 },
      { id: 4, interval_sec: 300, created_at: DAY - 100000, last_checked_at: DAY + 3600 },
    ],
    checks: [{ monitor_id: 4, checked_at: DAY + 3600, status: 'up' }],
    outages: [],
  });
  // boundary checks and outages
  scenarios.push({
    monitors: [{ id: 1, interval_sec: 60, created_at: DAY - 100000, last_checked_at: DAY + 7200 }],
    checks: [
      { monitor_id: 1, checked_at: DAY - 120, status: 'down' },
      { monitor_id: 1, checked_at: DAY - 1, status: 'down' },
      { monitor_id: 1, checked_at: DAY, status: 'down' },
      { monitor_id: 1, checked_at: DAY, status: 'down' }, // same-second duplicate
      { monitor_id: 1, checked_at: DAY + 59, status: 'up' },
      { monitor_id: 1, checked_at: DAY + 119, status: 'unknown' },
      { monitor_id: 1, checked_at: DAY + 600, status: 'up' },
      { monitor_id: 1, checked_at: DAY + 7200, status: 'up' },
    ],
    outages: [
      { monitor_id: 1, started_at: DAY - 5000, ended_at: DAY }, // ends exactly at window start
      { monitor_id: 1, started_at: DAY, ended_at: DAY + 200 },
      { monitor_id: 1, started_at: DAY + 400, ended_at: null },
      { monitor_id: 1, started_at: DAY + 150, ended_at: DAY + 160 },
    ],
  });
  // long silence and an outage that never closes
  scenarios.push({
    monitors: [
      { id: 1, interval_sec: 120, created_at: DAY - 100000, last_checked_at: DAY - 50 },
      { id: 2, interval_sec: 120, created_at: DAY - 100000, last_checked_at: null },
    ],
    checks: [
      { monitor_id: 1, checked_at: DAY - 50, status: 'down' },
      { monitor_id: 1, checked_at: DAY + 100000, status: 'up' },
      { monitor_id: 2, checked_at: DAY - 20000, status: 'up' },
    ],
    outages: [{ monitor_id: 1, started_at: DAY - 100, ended_at: null }],
  });
  return scenarios;
}

function schemaSql(): string {
  return `
    CREATE TABLE check_results (
      id INTEGER PRIMARY KEY,
      monitor_id INTEGER NOT NULL,
      checked_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      latency_ms INTEGER
    );
    CREATE INDEX idx_check_results_monitor_time ON check_results(monitor_id, checked_at);
    CREATE TABLE outages (
      id INTEGER PRIMARY KEY,
      monitor_id INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX idx_outages_monitor_start ON outages(monitor_id, started_at);
    CREATE INDEX idx_outages_monitor_end ON outages(monitor_id, ended_at);
    CREATE INDEX idx_outages_open_monitor ON outages(monitor_id) WHERE ended_at IS NULL;
  `;
}

function placeholdersFor(monitorCount: number): string {
  const groups: string[] = [];
  for (let i = 0; i < monitorCount; i += 1) {
    const base = 3 + i * 4;
    groups.push(`(?${base}, ?${base + 1}, ?${base + 2}, ?${base + 3})`);
  }
  return groups.join(', ');
}

function materializeSql(template: string, monitorCount: number): string {
  return template.replace('${valuesPlaceholders}', placeholdersFor(monitorCount));
}

type RawRow = {
  monitor_id: number;
  start_at: number;
  total_sec: number;
  downtime_sec: number;
  unknown_sec: number;
};

function runQuery(
  db: InstanceType<typeof DatabaseSync>,
  template: string,
  monitors: MonitorSeed[],
  start: number,
  end: number,
): RawRow[] {
  const sql = materializeSql(template, monitors.length);
  const args: unknown[] = [start, end];
  for (const monitor of monitors) {
    args.push(monitor.id, monitor.interval_sec, monitor.created_at, monitor.last_checked_at);
  }
  const bound: Record<string, unknown> = {};
  args.forEach((value, index) => {
    bound[`?${index + 1}`] = value;
  });
  const rows = db.prepare(sql).all(bound) as RawRow[];
  return rows
    .map((row) => ({
      monitor_id: row.monitor_id,
      start_at: row.start_at,
      total_sec: row.total_sec,
      downtime_sec: row.downtime_sec,
      unknown_sec: row.unknown_sec,
    }))
    .sort((a, b) => a.monitor_id - b.monitor_id);
}

function windows(): Array<[number, number]> {
  return [
    [DAY, DAY + 3600],
    [DAY, DAY + 43200],
    [DAY, WINDOW_END - 1],
    [DAY + 7200, DAY + 7260],
    [DAY + 20000, DAY + 20600],
    [DAY + 50000, DAY + 86000],
    [DAY - 600, DAY + 600],
    [DAY + 100, DAY + 100],
  ];
}

function compareAcross(
  seeds: number[],
  scenarioBuilder: (seed: number) => ReturnType<typeof buildScenario>,
): string[] {
  const mismatches: string[] = [];
  for (const seed of seeds) {
    const scenario = scenarioBuilder(seed);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql());
      const insertCheck = db.prepare(
        'INSERT INTO check_results (monitor_id, checked_at, status, latency_ms) VALUES (?, ?, ?, NULL)',
      );
      for (const check of scenario.checks) {
        insertCheck.run(check.monitor_id, check.checked_at, check.status);
      }
      const insertOutage = db.prepare(
        'INSERT INTO outages (monitor_id, started_at, ended_at) VALUES (?, ?, ?)',
      );
      for (const outage of scenario.outages) {
        insertOutage.run(outage.monitor_id, outage.started_at, outage.ended_at);
      }
      for (const [start, end] of windows()) {
        if (end <= start) continue;
        const oracleRows = runQuery(db, ORACLE_SQL_TEMPLATE, scenario.monitors, start, end);
        const currentRows = runQuery(db, CURRENT_SQL_TEMPLATE, scenario.monitors, start, end);
        if (JSON.stringify(oracleRows) !== JSON.stringify(currentRows)) {
          mismatches.push(
            JSON.stringify({
              seed,
              start: start - DAY,
              end: end - DAY,
              monitors: scenario.monitors.map((m) => ({ ...m })),
              oracleRows,
              currentRows,
            }).slice(0, 2600),
          );
          if (mismatches.length >= 5) return mismatches;
        }
      }
    } finally {
      db.close();
    }
  }
  return mismatches;
}

describe('today batch uptime SQL equivalence', () => {
  it('matches the frozen oracle across randomized scenarios', () => {
    const seedCount = Number.parseInt(process.env['EQUIV_SEEDS'] ?? '80', 10) || 80;
    const seeds = Array.from({ length: seedCount }, (_, index) => index + 1);
    const mismatches = compareAcross(seeds, (seed) => buildScenario(seed));
    expect(mismatches, mismatches.join('\n---\n')).toEqual([]);
  });

  it('matches the frozen oracle on hand-crafted edge scenarios', () => {
    const scenarios = edgeScenarios();
    const mismatches = compareAcross(
      scenarios.map((_, index) => index),
      (index) => scenarios[index]!,
    );
    expect(mismatches, mismatches.join('\n---\n')).toEqual([]);
  });
});
