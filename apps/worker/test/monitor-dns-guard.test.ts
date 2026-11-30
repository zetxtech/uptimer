import { afterEach, describe, expect, it, vi } from 'vitest';

import { assertPublicDnsHostname, DnsSafetyError } from '../src/monitor/dns-guard';
import { isPublicResolvedIp } from '../src/monitor/targets';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllMocks();
});

function stubDns(answers: { A?: string[]; AAAA?: string[]; status?: number }) {
  const fetchMock = vi.fn(async (url: string) => {
    const query = new URL(url);
    const type = Number(query.searchParams.get('type'));
    const values = type === 1 ? (answers.A ?? []) : (answers.AAAA ?? []);
    return Response.json({
      Status: answers.status ?? 0,
      Answer: values.map((data) => ({ type, data })),
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('DNS egress address guard', () => {
  it('distinguishes public IPs from private, mapped, and reserved addresses', () => {
    expect(isPublicResolvedIp('8.8.8.8')).toBe(true);
    expect(isPublicResolvedIp('2606:4700:4700::1111')).toBe(true);
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '192.168.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '2001:db8::1',
      'fc00::1',
      'fe80::1',
      '::ffff:7f00:1',
      'not-an-ip',
    ]) {
      expect(isPublicResolvedIp(address), address).toBe(false);
    }
  });

  it('trusts a public literal without a DNS lookup', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(assertPublicDnsHostname('8.8.8.8')).resolves.toBeUndefined();
    await expect(assertPublicDnsHostname('[2606:4700:4700::1111]')).resolves.toBeUndefined();
    await expect(assertPublicDnsHostname('127.0.0.1')).rejects.toThrow(DnsSafetyError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires public A or AAAA records from both lookups', async () => {
    const fetchMock = stubDns({ A: ['93.184.216.34'], AAAA: ['2606:4700:4700::1111'] });
    await expect(assertPublicDnsHostname('example.com')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toContain('cloudflare-dns.com/dns-query');
  });

  it('uses a redirect mode supported by Workers', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.redirect !== 'manual') throw new TypeError('Invalid redirect value');
      const type = Number(new URL(url).searchParams.get('type'));
      return Response.json({
        Status: 0,
        Answer: type === 1 ? [{ type, data: '93.184.216.34' }] : [],
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(assertPublicDnsHostname('example.com')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects resolver redirects without following them', async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://other.example.com/dns-query' },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(assertPublicDnsHostname('example.com')).rejects.toThrow(/lookup failed/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      fetchMock.mock.calls.every(([url]) => String(url).startsWith('https://cloudflare-dns.com/')),
    ).toBe(true);
  });

  it('blocks any private address even when another record is public', async () => {
    stubDns({ A: ['93.184.216.34', '10.0.0.20'] });
    await expect(assertPublicDnsHostname('mixed.example.com')).rejects.toThrow(
      /private or reserved/,
    );
  });

  it('fails closed on missing DNS records or resolver failures', async () => {
    stubDns({});
    await expect(assertPublicDnsHostname('unknown.example.com')).rejects.toThrow(/no public/);
    stubDns({ A: ['93.184.216.34'], status: 2 });
    await expect(assertPublicDnsHostname('error.example.com')).rejects.toThrow(/lookup failed/);
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 502 }),
    ) as unknown as typeof fetch;
    await expect(assertPublicDnsHostname('offline.example.com')).rejects.toThrow(/lookup failed/);
  });

  it('rejects local-service names before querying public DNS', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(assertPublicDnsHostname('admin.localhost')).rejects.toThrow(/not allowed/);
    await expect(assertPublicDnsHostname('printer.local.')).rejects.toThrow(/not allowed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
