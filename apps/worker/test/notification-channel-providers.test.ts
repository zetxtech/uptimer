import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/monitor/dns-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/monitor/dns-guard')>()),
  assertPublicDnsHostname: vi.fn(async () => undefined),
}));

const smtp = vi.hoisted(() => ({ send: vi.fn(), close: vi.fn(), connect: vi.fn() }));
vi.mock('worker-mailer', () => ({
  LogLevel: { NONE: 4 },
  WorkerMailer: { connect: smtp.connect },
}));

import { createNotificationChannelInputSchema } from '../src/schemas/notification-channels';
import { dispatchProvider } from '../src/notify/providers';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.clearAllMocks();
});

describe('notification provider configuration', () => {
  it('accepts secure Bark and Resend configuration using secret references', () => {
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'Bark',
        config_json: {
          preset: 'bark',
          server_url: 'https://api.day.app',
          device_key_secret_ref: 'BARK_KEY',
        },
      }).success,
    ).toBe(true);
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'Email',
        config_json: {
          preset: 'resend',
          api_key_secret_ref: 'RESEND_KEY',
          from: 'alerts@example.com',
          to: ['admin@example.com'],
          enabled_events: ['probe.offline'],
        },
      }).success,
    ).toBe(true);
  });

  it('rejects insecure Bark URLs, private SMTP targets and SMTP port 25', () => {
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'Bark',
        config_json: {
          preset: 'bark',
          server_url: 'http://api.day.app',
          device_key_secret_ref: 'BARK_KEY',
        },
      }).success,
    ).toBe(false);
    const smtp = {
      preset: 'smtp',
      host: '127.0.0.1',
      port: 465,
      username: 'admin',
      password_secret_ref: 'SMTP_PASSWORD',
      from: 'alerts@example.com',
      to: ['admin@example.com'],
    };
    expect(
      createNotificationChannelInputSchema.safeParse({ name: 'SMTP', config_json: smtp }).success,
    ).toBe(false);
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'SMTP',
        config_json: { ...smtp, host: 'smtp.example.com', port: 25 },
      }).success,
    ).toBe(false);
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'SMTP',
        config_json: { ...smtp, host: 'smtp.example.com' },
      }).success,
    ).toBe(true);
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'Bark',
        config_json: { preset: 'bark', server_url: 'not a URL', device_key_secret_ref: 'BARK_KEY' },
      }).success,
    ).toBe(false);
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'Bark',
        config_json: {
          preset: 'bark',
          server_url: 'https://127.0.0.1',
          device_key_secret_ref: 'BARK_KEY',
        },
      }).success,
    ).toBe(false);
  });

  it('blocks loopback and private destinations in custom webhook configurations', () => {
    for (const url of [
      'http://localhost/hook',
      'https://127.0.0.1/hook',
      'http://10.4.0.1/alert',
      'http://[::1]/alert',
    ]) {
      const config = { preset: 'custom', url, method: 'POST', payload_type: 'json' };
      expect(
        createNotificationChannelInputSchema.safeParse({
          name: 'Blocked hook',
          config_json: config,
        }).success,
      ).toBe(false);
    }
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'Public hook',
        config_json: { preset: 'custom', url: 'https://hooks.example.com/alert' },
      }).success,
    ).toBe(true);
  });

  it('sends the Bark device key in the body rather than the URL', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const result = await dispatchProvider({
      env: { BARK_KEY: 'device-key' },
      config: {
        preset: 'bark',
        server_url: 'https://api.day.app',
        device_key_secret_ref: 'BARK_KEY',
      },
      channelId: 1,
      eventType: 'monitor.down',
      eventKey: 'event-1',
      message: 'Unavailable',
    });
    expect(result.status).toBe('success');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.day.app/push');
    expect(JSON.parse(String(init.body))).toEqual({
      device_key: 'device-key',
      title: 'Uptimer',
      body: 'Unavailable',
    });
    expect(init.redirect).toBe('manual');
  });

  it('sends Resend with a stable, channel-specific idempotency key', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const config = {
      preset: 'resend' as const,
      api_key_secret_ref: 'RESEND_KEY',
      from: 'alerts@example.com',
      to: ['admin@example.com'],
    };
    const args = {
      env: { RESEND_KEY: 'secret' },
      config,
      channelId: 3,
      eventType: 'monitor.down',
      eventKey: 'event-2',
      message: 'Unavailable',
    };
    await dispatchProvider(args);
    await dispatchProvider(args);
    const first = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const second = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect((first.headers as Record<string, string>).Authorization).toBe('Bearer secret');
    expect((first.headers as Record<string, string>)['Idempotency-Key']).toBe(
      (second.headers as Record<string, string>)['Idempotency-Key'],
    );
    expect(JSON.parse(String(first.body))).toMatchObject({
      from: 'alerts@example.com',
      to: ['admin@example.com'],
      text: 'Unavailable',
    });
  });

  it('uses implicit TLS for SMTP and closes the connection after a failure', async () => {
    smtp.connect.mockResolvedValue({ send: smtp.send, close: smtp.close });
    smtp.send.mockRejectedValue(new Error('delivery failed'));
    const result = await dispatchProvider({
      env: { SMTP_PASSWORD: 'secret' },
      config: {
        preset: 'smtp',
        host: 'smtp.example.com',
        port: 465,
        username: 'sender',
        password_secret_ref: 'SMTP_PASSWORD',
        from: 'alerts@example.com',
        to: ['admin@example.com'],
      },
      channelId: 4,
      eventType: 'monitor.down',
      eventKey: 'event-3',
      message: 'Unavailable',
    });
    expect(result.status).toBe('failed');
    expect(smtp.connect).toHaveBeenCalledWith(
      expect.objectContaining({ secure: true, startTls: false }),
    );
    expect(smtp.close).toHaveBeenCalledOnce();
  });

  it('fails closed when a referenced secret is missing', async () => {
    const result = await dispatchProvider({
      env: {},
      config: {
        preset: 'resend',
        api_key_secret_ref: 'RESEND_KEY',
        from: 'alerts@example.com',
        to: ['admin@example.com'],
      },
      channelId: 5,
      eventType: 'monitor.down',
      eventKey: 'event-4',
      message: 'Unavailable',
    });
    expect(result).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('RESEND_KEY'),
    });
  });

  it('sends critical SMS alerts through Twilio with E.164 destinations', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('{"sid":"SM123"}', { status: 201 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const accountSid = `AC${'a'.repeat(32)}`;
    const config = {
      preset: 'twilio_sms' as const,
      account_sid: accountSid,
      auth_token_secret_ref: 'TWILIO_AUTH_TOKEN',
      from_number: '+12025550123',
      to_number: '+12025550124',
    };
    expect(
      createNotificationChannelInputSchema.safeParse({ name: 'SMS', config_json: config }).success,
    ).toBe(true);
    expect(
      createNotificationChannelInputSchema.safeParse({
        name: 'SMS',
        config_json: { ...config, to_number: '2025550124' },
      }).success,
    ).toBe(false);

    const result = await dispatchProvider({
      env: { TWILIO_AUTH_TOKEN: 'twilio-auth-token' },
      config,
      channelId: 6,
      eventType: 'monitor.down',
      eventKey: 'event-sms',
      message: 'API unavailable',
      critical: true,
    });

    expect(result).toMatchObject({ status: 'success', httpStatus: 201, error: null });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    );
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      `Basic ${btoa(`${accountSid}:twilio-auth-token`)}`,
    );
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('To')).toBe('+12025550124');
    expect(body.get('From')).toBe('+12025550123');
    expect(body.get('Body')).toBe('CRITICAL: API unavailable');
    expect(init?.redirect).toBe('manual');
  });

  it('sends voice alerts with escaped TwiML in the configured language', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('{"sid":"CA123"}', { status: 201 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const accountSid = `AC${'b'.repeat(32)}`;
    const result = await dispatchProvider({
      env: { TWILIO_AUTH_TOKEN: 'twilio-auth-token' },
      config: {
        preset: 'twilio_call',
        account_sid: accountSid,
        auth_token_secret_ref: 'TWILIO_AUTH_TOKEN',
        from_number: '+12025550123',
        to_number: '+12025550124',
        voice_language: 'zh-CN',
      },
      channelId: 7,
      eventType: 'monitor.down',
      eventKey: 'event-call',
      message: '<worker> stopped & needs attention',
    });

    expect(result).toMatchObject({ status: 'success', httpStatus: 201, error: null });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`);
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('Twiml')).toBe(
      '<Response><Say language="zh-CN">&lt;worker&gt; stopped &amp; needs attention</Say></Response>',
    );
  });
});
