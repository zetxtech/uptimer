import { isPublicResolvedIp } from './targets';

const DNS_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
const DNS_TYPES = [1, 28] as const;
const DNS_TIMEOUT_MS = 2_000;

export class DnsSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DnsSafetyError';
  }
}

type DnsAnswer = { type?: unknown; data?: unknown };
type DnsResponse = { Status?: unknown; Answer?: unknown };

/** Checks the current public DNS answers, rather than trusting the hostname alone. */
export async function assertPublicDnsHostname(
  hostname: string,
  timeoutMs = DNS_TIMEOUT_MS,
): Promise<void> {
  const host = hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new DnsSafetyError('DNS target hostname is not allowed');
  }
  if (host.includes(':') || /^\d+(?:\.\d+){3}$/.test(host)) {
    if (!isPublicResolvedIp(host)) throw new DnsSafetyError('DNS target IP is not public');
    return;
  }
  const deadlineMs = Math.max(1, Math.min(DNS_TIMEOUT_MS, timeoutMs));
  let responses: DnsResponse[];
  try {
    responses = await Promise.all(
      DNS_TYPES.map(async (type) => {
        const url = `${DNS_ENDPOINT}?name=${encodeURIComponent(host)}&type=${type}`;
        const response = await fetch(url, {
          headers: { Accept: 'application/dns-json' },
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(deadlineMs),
        });
        if (!response.ok) throw new Error(`DNS resolver returned HTTP ${response.status}`);
        return (await response.json()) as DnsResponse;
      }),
    );
  } catch {
    throw new DnsSafetyError('DNS safety lookup failed');
  }

  let hasPublicAddress = false;
  for (const response of responses) {
    if (response.Status !== 0) {
      throw new DnsSafetyError('DNS safety lookup failed');
    }
    if (response.Answer !== undefined && !Array.isArray(response.Answer)) {
      throw new DnsSafetyError('DNS safety response is invalid');
    }
    for (const answer of (response.Answer ?? []) as DnsAnswer[]) {
      if (answer.type !== 1 && answer.type !== 28) continue;
      if (typeof answer.data !== 'string' || !isPublicResolvedIp(answer.data)) {
        throw new DnsSafetyError('DNS target resolves to a private or reserved address');
      }
      hasPublicAddress = true;
    }
  }
  if (!hasPublicAddress) throw new DnsSafetyError('DNS target has no public addresses');
}
