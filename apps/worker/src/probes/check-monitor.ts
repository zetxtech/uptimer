import { runHttpCheck } from '../monitor/http';
import type { CheckOutcome } from '../monitor/types';
import type { ProbeResultInput } from '../schemas/probes';
import type { AssignedMonitor } from './assignment';

/**
 * Runs one scheduled check for an assigned monitor, shared by the in-Worker cron probe and the
 * regional Durable Object shards. Every failure path resolves to an `unknown` result: a probe
 * must report an observation for each due monitor, never throw the whole batch away.
 */
export async function checkProbeMonitor(monitor: AssignedMonitor): Promise<ProbeResultInput> {
  const checkedAt = Math.floor(Date.now() / 1000);

  let outcome: CheckOutcome;
  try {
    if (monitor.type === 'http' && monitor.http) {
      outcome = await runHttpCheck({
        url: monitor.target,
        timeoutMs: monitor.timeoutMs,
        method: monitor.http.method,
        headers: monitor.http.headers,
        body: monitor.http.body,
        followRedirects: monitor.http.followRedirects,
        keepCookies: monitor.http.keepCookies,
        expectedStatus: monitor.http.expectedStatus,
        forbiddenStatus: monitor.http.forbiddenStatus,
        responseKeyword: monitor.http.responseKeyword,
        responseKeywordMode: monitor.http.responseKeywordMode,
        responseForbiddenKeyword: monitor.http.responseForbiddenKeyword,
        responseForbiddenKeywordMode: monitor.http.responseForbiddenKeywordMode,
      });
    } else if (monitor.type === 'tcp') {
      // Loaded lazily so the cron entry point does not pull `cloudflare:sockets` into
      // environments that never run a TCP check (for example unit tests).
      const { runTcpCheck } = await import('../monitor/tcp');
      outcome = await runTcpCheck({ target: monitor.target, timeoutMs: monitor.timeoutMs });
    } else {
      outcome = {
        status: 'unknown',
        latencyMs: null,
        httpStatus: null,
        error: `Unsupported monitor type: ${String(monitor.type)}`,
        attempts: 1,
      };
    }
  } catch (err) {
    outcome = {
      status: 'unknown',
      latencyMs: null,
      httpStatus: null,
      error: err instanceof Error ? err.message : String(err),
      attempts: 1,
    };
  }

  return {
    monitor_id: monitor.id,
    checked_at: checkedAt,
    status: outcome.status,
    latency_ms: outcome.latencyMs,
    http_status: outcome.httpStatus,
    error: outcome.error,
    attempts: outcome.attempts,
  };
}
