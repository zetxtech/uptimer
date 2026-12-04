import type {
  BarkChannelConfig,
  ResendChannelConfig,
  SmtpChannelConfig,
  TwilioCallChannelConfig,
  TwilioSmsChannelConfig,
} from '@uptimer/db';

import { validateHttpTarget, validateTcpTarget } from '../monitor/targets';
import { assertPublicDnsHostname } from '../monitor/dns-guard';
import type { WebhookDispatchResult } from './webhook';

type ProviderConfig =
  | BarkChannelConfig
  | ResendChannelConfig
  | SmtpChannelConfig
  | TwilioSmsChannelConfig
  | TwilioCallChannelConfig;

function readSecret(env: Record<string, unknown>, ref: string): string | null {
  const value = env[ref];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function failure(error: string): WebhookDispatchResult {
  return { status: 'failed', httpStatus: null, error };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function idempotencyKey(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function dispatchProvider(args: {
  env: Record<string, unknown>;
  config: ProviderConfig;
  channelId: number;
  eventType: string;
  eventKey: string;
  message: string;
  critical?: boolean;
}): Promise<WebhookDispatchResult> {
  const { config, env, message } = args;
  const deliveryMessage =
    args.critical && !/^critical\b/i.test(message) ? `CRITICAL: ${message}` : message;
  const secretRef =
    config.preset === 'bark'
      ? config.device_key_secret_ref
      : config.preset === 'resend'
        ? config.api_key_secret_ref
        : config.preset === 'smtp'
          ? config.password_secret_ref
          : config.auth_token_secret_ref;
  const secret = readSecret(env, secretRef);
  if (!secret) return failure(`Notification secret not configured: ${secretRef}`);

  if (config.preset === 'smtp') {
    const targetError = validateTcpTarget(`${config.host}:${config.port}`);
    if (targetError) return failure(targetError);
    try {
      await assertPublicDnsHostname(config.host);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
    try {
      const { WorkerMailer, LogLevel } = await import('worker-mailer');
      const mailer = await WorkerMailer.connect({
        host: config.host,
        port: config.port,
        secure: true,
        startTls: false,
        credentials: { username: config.username, password: secret },
        authType: ['plain', 'login'],
        logLevel: LogLevel.NONE,
        socketTimeoutMs: config.timeout_ms ?? 10000,
        responseTimeoutMs: config.timeout_ms ?? 10000,
      });
      try {
        await mailer.send({
          from: config.from,
          to: config.to,
          subject: `${args.critical ? '[CRITICAL] ' : ''}${config.subject_prefix ?? 'Uptimer'}: ${args.eventType}`,
          text: deliveryMessage,
        });
      } finally {
        await mailer.close();
      }
      return { status: 'success', httpStatus: null, error: null };
    } catch (error) {
      return failure(
        (error instanceof Error ? error.message : String(error)).split(secret).join('[redacted]'),
      );
    }
  }

  if (config.preset === 'twilio_sms' || config.preset === 'twilio_call') {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeout_ms ?? 10000);
    try {
      const resource = config.preset === 'twilio_sms' ? 'Messages' : 'Calls';
      const url = `https://api.twilio.com/2010-04-01/Accounts/${config.account_sid}/${resource}.json`;
      const body = new URLSearchParams({ To: config.to_number, From: config.from_number });
      if (config.preset === 'twilio_sms') {
        body.set('Body', deliveryMessage);
      } else {
        const language = config.voice_language ?? 'zh-CN';
        body.set(
          'Twiml',
          `<Response><Say language="${language}">${escapeXml(deliveryMessage)}</Say></Response>`,
        );
      }
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${btoa(`${config.account_sid}:${secret}`)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: controller.signal,
        redirect: 'manual',
        cache: 'no-store',
      });
      const responseText = await response.text().catch(() => '');
      if (response.ok) {
        return { status: 'success', httpStatus: response.status, error: null };
      }
      let detail = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(responseText) as { message?: unknown };
        if (typeof parsed.message === 'string' && parsed.message.length > 0) {
          detail = parsed.message;
        }
      } catch {
        // Keep the HTTP status when Twilio does not return JSON.
      }
      return failure(detail.split(secret).join('[redacted]'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return failure(detail.split(secret).join('[redacted]'));
    } finally {
      clearTimeout(timeout);
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeout_ms ?? 10000);
  try {
    let url: string;
    let headers: Record<string, string>;
    let body: unknown;
    if (config.preset === 'bark') {
      const targetError = validateHttpTarget(config.server_url);
      if (targetError) return failure(targetError);
      const target = new URL(config.server_url);
      await assertPublicDnsHostname(new URL(config.server_url).hostname);
      target.pathname = `${target.pathname.replace(/\/+$/, '')}/push`;
      if (args.critical) target.searchParams.set('level', 'critical');
      url = target.toString();
      headers = { 'Content-Type': 'application/json' };
      body = {
        device_key: secret,
        title: args.critical ? 'CRITICAL · Uptimer' : 'Uptimer',
        body: deliveryMessage,
      };
    } else {
      url = 'https://api.resend.com/emails';
      headers = {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': await idempotencyKey(`${args.channelId}:${args.eventKey}`),
      };
      body = {
        from: config.from,
        to: config.to,
        subject: `${args.critical ? '[CRITICAL] ' : ''}${config.subject_prefix ?? 'Uptimer'}: ${args.eventType}`,
        text: deliveryMessage,
      };
    }
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'manual',
      cache: 'no-store',
    });
    response.body?.cancel();
    return {
      status: response.ok ? 'success' : 'failed',
      httpStatus: response.status,
      error: response.ok ? null : `HTTP ${response.status}`,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failure(detail.split(secret).join('[redacted]'));
  } finally {
    clearTimeout(timeout);
  }
}
