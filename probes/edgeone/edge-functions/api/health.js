function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export default async function onRequest(context) {
  const request = context?.request || context;
  if (!request || request.method !== 'GET') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const env = context.env || {};
  const configured = [
    'UPTIMER_API_BASE_URL',
    'UPTIMER_PROBE_ID',
    'UPTIMER_PROBE_TOKEN',
    'UPTIMER_PROBE_TRIGGER_SECRET',
  ].every((key) => typeof env[key] === 'string' && env[key].length > 0);

  const check = new URL(request.url).searchParams.get('check');
  if (check !== 'api') {
    return jsonResponse({ ok: true, service: 'uptimer-edgeone-probe', configured });
  }

  if (!configured) {
    return jsonResponse(
      {
        ok: false,
        service: 'uptimer-edgeone-probe',
        configured: false,
        api: { reachable: false, error: 'not_configured' },
      },
      503,
    );
  }

  const apiBaseUrl = env.UPTIMER_API_BASE_URL.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(`${apiBaseUrl}/api/v1/public/status`, {
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
    });
    const reachable = response.ok;
    return jsonResponse(
      {
        ok: reachable,
        service: 'uptimer-edgeone-probe',
        configured: true,
        api: { reachable, status: response.status },
      },
      reachable ? 200 : 502,
    );
  } catch {
    return jsonResponse(
      {
        ok: false,
        service: 'uptimer-edgeone-probe',
        configured: true,
        api: { reachable: false, error: 'request_failed' },
      },
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}
