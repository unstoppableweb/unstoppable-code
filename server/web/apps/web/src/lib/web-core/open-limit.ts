import 'server-only';
import { createHmac, randomBytes } from 'node:crypto';
import { getBearerToken } from '@/lib/api-keys';
import { activeBetterAuthCookieNames } from '@/lib/better-auth-cookie-names';
import { readParsedSetting } from '@/lib/config/env';
import { integerBetween } from '@/lib/config/setting-kit';
import { loggerFor } from '@/lib/logger';

const logger = loggerFor('web-core-open-limit');

const MAX_TRACKED_KEYS = 10_000;
const fingerprintKey = randomBytes(32);

interface OpenWindow {
  count: number;
  startedAt: number;
  warned: boolean;
}

const windows = new Map<string, OpenWindow>();

function decoded(value: string): string {
  try {
    return value.includes('%') ? decodeURIComponent(value) : value;
  } catch {
    return value;
  }
}

function sessionCookie(header: string | null): string | undefined {
  const active = activeBetterAuthCookieNames().sessionToken;
  for (const pair of header?.split(';') ?? []) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq).trim() !== active) continue;
    const raw = pair.slice(eq + 1).trim();
    return decoded(raw.startsWith('"') ? raw.slice(1, -1) : raw);
  }
  return undefined;
}

function sessionToken(value: string): string {
  const dot = value.lastIndexOf('.');
  return dot >= 1 ? value.slice(0, dot) : value;
}

function credentialsOf(request: Request): string[] {
  const bearer = getBearerToken(request);
  const cookie = sessionCookie(request.headers.get('cookie'));
  const values = cookie === undefined ? [] : [cookie];
  if (bearer !== null) values.push(decoded(bearer));
  return [...new Set(values.map(sessionToken))];
}

export function webCoreOpenThrottled(request: Request): Response | null {
  const max = Number(
    readParsedSetting(
      'CANOPY_WEB_CORE_OPEN_MAX_PER_CLIENT',
      integerBetween(0, 100_000),
    ) ?? 60,
  );
  if (max === 0) return null;

  const windowMs =
    Number(
      readParsedSetting(
        'CANOPY_WEB_CORE_OPEN_WINDOW_SECONDS',
        integerBetween(1, 3_600),
      ) ?? 60,
    ) * 1000;
  const now = Date.now();
  const counted = credentialsOf(request).map((credential) => {
    const key = createHmac('sha256', fingerprintKey)
      .update(credential)
      .digest('base64url');
    const current = windows.get(key);
    const window: OpenWindow =
      current && now - current.startedAt < windowMs
        ? current
        : { count: 0, startedAt: now, warned: false };
    return { key, window };
  });

  const full = counted.filter(({ window }) => window.count >= max);
  if (full.length > 0) {
    const retryAfterSeconds = Math.max(
      1,
      ...full.map(({ window }) =>
        Math.ceil((window.startedAt + windowMs - now) / 1000),
      ),
    );
    if (full.some(({ window }) => !window.warned)) {
      for (const { window } of full) window.warned = true;
      logger.warn('web_core_open_limit.throttled', {
        maxPerClient: max,
        windowSeconds: windowMs / 1000,
      });
    }
    return Response.json(
      { error: 'Too many connections opened. Try again later.' },
      {
        status: 429,
        headers: {
          'Cache-Control': 'no-store',
          'Retry-After': String(retryAfterSeconds),
        },
      },
    );
  }

  for (const { key, window } of counted) {
    window.count += 1;
    windows.delete(key);
    while (windows.size >= MAX_TRACKED_KEYS) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
    windows.set(key, window);
  }
  return null;
}
