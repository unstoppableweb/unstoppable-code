import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { readBoundedBytes } from '@canopy/core-runtime/node/bounded-file-reader';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_AUTH_BYTES = 64 * 1024;

/**
 * The pinned CLI's own threshold (`isTokenExpiringSoon`): ACP `authenticate`
 * refuses a stored token within five minutes of its expiry and tries to open
 * a browser instead, which a managed launch never allows.
 */
const EXPIRY_MARGIN_SECONDS = 300;

/** The access token in an `auth.json` body, or null for anything else. */
function accessTokenFrom(body: string): string | null {
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) && typeof value.accessToken === 'string'
      ? value.accessToken.trim() || null
      : null;
  } catch {
    return null;
  }
}

/** Mirrors the pinned CLI's credential store. Never copies or persists tokens. */
export async function readCursorAccessToken(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  signal.throwIfAborted();
  if (platform === 'darwin') {
    return new Promise((resolve) => {
      execFile(
        '/usr/bin/security',
        [
          'find-generic-password',
          '-a',
          'cursor-user',
          '-s',
          'cursor-access-token',
          '-w',
        ],
        {
          env,
          signal,
          timeout: 10_000,
          maxBuffer: MAX_AUTH_BYTES,
          encoding: 'utf8',
        },
        (error, stdout) => resolve(error ? null : stdout.trim() || null),
      );
    });
  }
  // The pinned CLI's file credential store outside macOS: Linux uses
  // `$XDG_CONFIG_HOME/cursor/auth.json` and Windows `APPDATA/Cursor/auth.json`.
  // Managed launches point both variables into the private profile, so this
  // reads the managed sign-in. Only the variable is used, never the CLI's
  // home-directory fallback, so a different installation is never read.
  if (platform === 'linux') {
    if (!env.XDG_CONFIG_HOME) return null;
    // Non-blocking, regular files only, no links: a FIFO or device in the
    // profile can neither hold this read past cancellation nor feed it.
    const bytes = await readBoundedBytes(
      env.XDG_CONFIG_HOME,
      'cursor/auth.json',
      MAX_AUTH_BYTES,
      signal,
    ).catch(() => null);
    return bytes ? accessTokenFrom(bytes.toString('utf8')) : null;
  }
  if (platform !== 'win32' || !env.APPDATA) return null;
  const file = await open(join(env.APPDATA, 'Cursor', 'auth.json'), 'r').catch(
    () => null,
  );
  if (!file) return null;
  try {
    const buffer = Buffer.alloc(MAX_AUTH_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    signal.throwIfAborted();
    if (bytesRead > MAX_AUTH_BYTES) return null;
    return accessTokenFrom(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

/**
 * Whether a stored browser-login token is past the point the pinned CLI
 * accepts it. Only a JWT with a numeric `exp` claim answers `true`; anything
 * else (an API key, an opaque token) is left to the CLI.
 */
export function isCursorAccessTokenExpired(
  token: string,
  nowMs: number = Date.now(),
): boolean {
  const payload = token.split('.')[1];
  if (!payload) return false;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (!isRecord(claims) || typeof claims.exp !== 'number') return false;
  return claims.exp - nowMs / 1000 < EXPIRY_MARGIN_SECONDS;
}

/**
 * The pinned CLI never refreshes a browser login, and its `status` still
 * reports `isAuthenticated: true` (without `userInfo`) when the stored token
 * has expired. Every ACP session then fails at `authenticate`. Only that
 * degraded answer is checked against the stored token: a status that fetched
 * the account already proved the token works.
 */
export async function cursorStatusHidesExpiredLogin(
  status: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (status.isAuthenticated !== true || isRecord(status.userInfo))
    return false;
  const token = await readCursorAccessToken(env, signal, platform);
  // The reader answers null when cancelled; a cancelled probe must reject,
  // never fall back to the CLI's stale authenticated answer.
  signal.throwIfAborted();
  return token !== null && isCursorAccessTokenExpired(token);
}
