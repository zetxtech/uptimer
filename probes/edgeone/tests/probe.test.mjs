import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import onProbeRequest from '../edge-functions/api/probe.js';
import onHealthRequest from '../edge-functions/api/health.js';

const originalFetch = globalThis.fetch;
const originalHeaders = globalThis.Headers;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.Headers = originalHeaders;
});

const baseEnv = {
  UPTIMER_API_BASE_URL: 'https://uptimer.example.com',
  UPTIMER_PROBE_ID: 'edgeone-cn',
  UPTIMER_PROBE_TOKEN: 'upt_probe_fake-token',
  UPTIMER_PROBE_TRIGGER_SECRET: 'long-secret',
};

function context(method = 'POST', env = baseEnv, secret = 'long-secret') {
  return {
    env,
    request: new Request('https://probe.example.com/api/probe', {
      method,
      headers: secret ? { 'x-uptimer-trigger': secret } : undefined,
    }),
  };
}

function withPublicDns(handler) {
  return async (url, init) => {
    if (String(url).startsWith('https://dns.alidns.com/resolve?')) {
      const type = Number(new URL(String(url)).searchParams.get('type'));
      return Response.json({
        Status: 0,
        Answer: [{ type, data: type === 1 ? '93.184.216.34' : '2606:4700:4700::1111' }],
      });
    }
    return handler(url, init);
  };
}

test('only authorized POST requests may start a probe', async () => {
  const fetchCalls = [];
  globalThis.fetch = async (...args) => {
    fetchCalls.push(args);
    throw new Error('No network calls should be made');
  };
  assert.equal((await onProbeRequest(context('GET'))).status, 405);
  assert.equal((await onProbeRequest(context('POST', baseEnv, 'incorrect'))).status, 401);
  assert.equal(
    (await onProbeRequest(context('POST', { ...baseEnv, UPTIMER_PROBE_TRIGGER_SECRET: '' })))
      .status,
    500,
  );
  assert.equal(fetchCalls.length, 0);
});

test('health endpoint reports configuration readiness without exposing secrets', async () => {
  const result = await onHealthRequest({
    env: baseEnv,
    request: new Request('https://probe.example.com/api/health'),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    ok: true,
    service: 'uptimer-edgeone-probe',
    configured: true,
  });

  const missing = await onHealthRequest({
    env: { ...baseEnv, UPTIMER_PROBE_TOKEN: '' },
    request: new Request('https://probe.example.com/api/health'),
  });
  assert.equal((await missing.json()).configured, false);
});

test('health endpoint checks public API reachability on demand', async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return new Response(null, { status: 200 });
  };

  const result = await onHealthRequest({
    env: baseEnv,
    request: new Request('https://probe.example.com/api/health?check=api'),
  });

  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    ok: true,
    service: 'uptimer-edgeone-probe',
    configured: true,
    api: { reachable: true, status: 200 },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://uptimer.example.com/api/v1/public/status');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.redirect, 'error');
});

test('health endpoint reports public API failures without exposing upstream details', async () => {
  globalThis.fetch = async () => new Response(null, { status: 503 });

  const result = await onHealthRequest({
    env: baseEnv,
    request: new Request('https://probe.example.com/api/health?check=api'),
  });

  assert.equal(result.status, 502);
  assert.deepEqual(await result.json(), {
    ok: false,
    service: 'uptimer-edgeone-probe',
    configured: true,
    api: { reachable: false, status: 503 },
  });
});

test('empty assignment avoids target probes and ingest calls', async () => {
  let requests = 0;
  globalThis.fetch = async (url) => {
    requests += 1;
    assert.equal(String(url), 'https://uptimer.example.com/api/v1/probe/config');
    return Response.json({ config_revision: 'rev-1', monitors: [] });
  };
  const result = await onProbeRequest(context());
  assert.equal(result.status, 200);
  assert.equal((await result.json()).probed, 0);
  assert.equal(requests, 1);
});

test('fetches targets without custom headers and ingests the results', async () => {
  const calls = [];
  let submitted = null;
  globalThis.Headers = class extends originalHeaders {
    constructor(init) {
      assert.notEqual(init, undefined);
      super(init);
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    calls.push(path);
    if (path.endsWith('/api/v1/probe/config')) {
      assert.equal(init.headers.authorization, 'Bearer upt_probe_fake-token');
      return Response.json({
        config_revision: '1:1:42',
        monitors: [
          {
            id: 42,
            target: 'https://target.example.com/health',
            interval_sec: 60,
            timeout_ms: 2000,
            http_method: 'GET',
            http_headers: null,
            follow_redirects: false,
            expected_status: [{ from: 200, to: 299 }],
          },
        ],
      });
    }
    if (path === 'https://target.example.com/health') {
      return new Response('healthy', { status: 200 });
    }
    if (path.endsWith('/api/v1/probe/ingest')) {
      assert.equal(init.method, 'POST');
      submitted = JSON.parse(init.body);
      return Response.json({ inserted: 1 });
    }
    throw new Error('Unexpected endpoint');
  };

  globalThis.fetch = withPublicDns(globalThis.fetch);
  const result = await onProbeRequest(context());
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [
    'https://uptimer.example.com/api/v1/probe/config',
    'https://target.example.com/health',
    'https://uptimer.example.com/api/v1/probe/ingest',
  ]);
  assert.equal(submitted.probe_id, 'edgeone-cn');
  assert.equal(submitted.results.length, 1);
  assert.equal(submitted.results[0].status, 'up');
  assert.equal(submitted.results[0].monitor_id, 42);
});

test('follows redirects without forwarding custom credentials to another origin', async () => {
  const targetCalls = [];
  let submitted;
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    if (path.endsWith('/api/v1/probe/config')) {
      assert.equal(init.redirect, 'error');
      return Response.json({
        monitors: [
          {
            id: 11,
            target: 'https://first.example.com/redirect',
            timeout_ms: 2000,
            http_method: 'POST',
            http_body: 'ping',
            http_headers: { Authorization: 'Bearer secret', 'X-API-Key': 'confidential' },
            follow_redirects: true,
          },
        ],
      });
    }
    if (path.endsWith('/api/v1/probe/ingest')) {
      assert.equal(init.redirect, 'error');
      submitted = JSON.parse(init.body);
      return Response.json({ inserted: 1 });
    }
    targetCalls.push({ path, init });
    if (path === 'https://first.example.com/redirect') {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://next.example.com/health' },
      });
    }
    if (path === 'https://next.example.com/health') {
      return new Response('ok', { status: 200 });
    }
    throw new Error('Unexpected request');
  };

  globalThis.fetch = withPublicDns(globalThis.fetch);
  const result = await onProbeRequest(context());
  assert.equal(result.status, 200);
  assert.equal(submitted.results[0].status, 'up');
  assert.equal(targetCalls.length, 2);
  assert.equal(targetCalls[0].init.method, 'POST');
  assert.equal(targetCalls[0].init.redirect, 'manual');
  assert.equal(targetCalls[0].init.headers.get('Authorization'), 'Bearer secret');
  assert.equal(targetCalls[1].init.method, 'GET');
  assert.equal(targetCalls[1].init.headers.has('Authorization'), false);
  assert.equal(targetCalls[1].init.headers.has('X-API-Key'), false);
  assert.equal(targetCalls[1].init.body, undefined);
});

test('rejects redirects to private IP addresses before requesting them', async () => {
  let targetAttempts = 0;
  let submitted;
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    if (path.endsWith('/api/v1/probe/config')) {
      return Response.json({
        monitors: [
          {
            id: 12,
            target: 'https://public.example.com/redirect',
            timeout_ms: 2000,
            http_method: 'GET',
            follow_redirects: true,
          },
        ],
      });
    }
    if (path.endsWith('/api/v1/probe/ingest')) {
      submitted = JSON.parse(init.body);
      return Response.json({ inserted: 1 });
    }
    targetAttempts += 1;
    assert.equal(path, 'https://public.example.com/redirect');
    return new Response(null, {
      status: 302,
      headers: { Location: 'http://169.254.169.254/latest/meta-data' },
    });
  };

  globalThis.fetch = withPublicDns(globalThis.fetch);
  const result = await onProbeRequest(context());
  assert.equal(result.status, 200);
  assert.equal(targetAttempts, 3);
  assert.equal(submitted.results[0].status, 'down');
  assert.match(submitted.results[0].error, /not allowed/);
});

test('rejects private DNS answers without sending any request to the target', async () => {
  let reachedTarget = false;
  let submitted;
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    if (path.endsWith('/api/v1/probe/config')) {
      return Response.json({
        monitors: [
          {
            id: 13,
            target: 'https://rebind.example.com/health',
            timeout_ms: 2000,
            http_method: 'GET',
          },
        ],
      });
    }
    if (path.startsWith('https://dns.alidns.com/resolve?')) {
      const type = Number(new URL(path).searchParams.get('type'));
      return Response.json({
        Status: 0,
        Answer:
          type === 1
            ? [
                { type: 1, data: '93.184.216.34' },
                { type: 1, data: '10.1.1.2' },
              ]
            : [],
      });
    }
    if (path.endsWith('/api/v1/probe/ingest')) {
      submitted = JSON.parse(init.body);
      return Response.json({ inserted: 1 });
    }
    reachedTarget = true;
    throw new Error('Unsafe target reached');
  };

  const result = await onProbeRequest(context());
  assert.equal(result.status, 200);
  assert.equal(reachedTarget, false);
  assert.equal(submitted.results[0].status, 'unknown');
  assert.match(submitted.results[0].error, /private or reserved/);
});

test('rotates limited batches on consecutive minute triggers', async () => {
  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  const ingested = [];
  try {
    Date.now = () => now;
    globalThis.fetch = withPublicDns(async (url, init = {}) => {
      const path = String(url);
      if (path.endsWith('/api/v1/probe/config')) {
        return Response.json({
          monitors: [
            { id: 1, target: 'https://first.example.com', interval_sec: 60, http_method: 'GET' },
            { id: 2, target: 'https://second.example.com', interval_sec: 60, http_method: 'GET' },
          ],
        });
      }
      if (path.endsWith('/api/v1/probe/ingest')) {
        ingested.push(JSON.parse(init.body).results[0].monitor_id);
        return Response.json({ inserted: 1 });
      }
      return new Response('ok', { status: 200 });
    });

    const configured = { ...baseEnv, UPTIMER_PROBE_MAX_MONITORS_PER_RUN: '1' };
    const first = await onProbeRequest(context('POST', configured));
    now += 60_000;
    const second = await onProbeRequest(context('POST', configured));
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(ingested.slice().sort(), [1, 2]);
  } finally {
    Date.now = originalNow;
  }
});

test('honors configured five-minute intervals across minute triggers', async () => {
  const originalNow = Date.now;
  let now = 1_704_000_000_000;
  let targetChecks = 0;
  try {
    Date.now = () => now;
    globalThis.fetch = withPublicDns(async (url) => {
      const path = String(url);
      if (path.endsWith('/api/v1/probe/config')) {
        return Response.json({
          monitors: [
            {
              id: 5,
              target: 'https://interval.example.com',
              interval_sec: 300,
              http_method: 'GET',
            },
          ],
        });
      }
      if (path.endsWith('/api/v1/probe/ingest')) return Response.json({ inserted: 1 });
      targetChecks += 1;
      return new Response('ok', { status: 200 });
    });

    for (let minute = 0; minute < 6; minute++) {
      const response = await onProbeRequest(context());
      assert.equal(response.status, 200);
      now += 60_000;
    }
    assert.equal(targetChecks, 2);
  } finally {
    Date.now = originalNow;
  }
});
