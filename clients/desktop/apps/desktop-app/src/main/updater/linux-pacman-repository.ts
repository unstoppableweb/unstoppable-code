import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { readBoundedBody } from './bounded-response';
import { readPacmanDbTar } from './pacman-db-tar';
import { parsePacmanDescStrict } from './pacman-desc';
import { channelOfPkgver, type PacmanChannel } from './pacman-version';
import { verifyPacmanSignature } from './pacman-signature';

export interface PacmanRepositoryQuery {
  baseUrl: string;
  brandId: string;
  repoName: string;
  packageName: string;
  channel: PacmanChannel;
  keyringFiles: { key: string; trusted: string; revoked: string };
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export type PacmanRepositoryFailure =
  | 'not-configured'
  | 'dns'
  | 'tls'
  | 'connection'
  | 'timeout'
  | 'aborted'
  | 'redirect'
  | 'rate-limited'
  | 'signature-missing'
  | 'http-status'
  | 'body'
  | 'too-large'
  | 'keyring-missing'
  | 'keyring-malformed'
  | 'signature-malformed'
  | 'key-unknown'
  | 'key-revoked'
  | 'key-untrusted'
  | 'certificate-invalid'
  | 'key-expired'
  | 'key-unsupported'
  | 'signature-invalid'
  | 'database-malformed'
  | 'duplicate-entry'
  | 'channel-mismatch'
  | 'unexpected';

export type PacmanRepositoryResult =
  | { kind: 'entry'; version: string; pkgver: string; pkgrel: string }
  | { kind: 'no-entry' }
  | { kind: 'unusable'; reason: PacmanRepositoryFailure; detail?: string };

type Unusable = Extract<PacmanRepositoryResult, { kind: 'unusable' }>;
const unusable = (
  reason: PacmanRepositoryFailure,
  detail?: string,
): Unusable =>
  detail === undefined
    ? { kind: 'unusable', reason }
    : { kind: 'unusable', reason, detail };
const decompress = promisify(gunzip);

function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && typeof error.code === 'string') return error.code;
  if ('cause' in error) return codeOf(error.cause);
  return undefined;
}

function failure(
  error: unknown,
  query: PacmanRepositoryQuery,
  timeout: AbortSignal,
): Unusable {
  if (query.signal.aborted) return unusable('aborted');
  if (timeout.aborted) return unusable('timeout');
  const code = codeOf(error);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return unusable('dns');
  if (
    code &&
    /^(CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/.test(code)
  )
    return unusable('tls', code);
  if (
    code &&
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'EPIPE',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'UND_ERR_SOCKET',
      'UND_ERR_CONNECT_TIMEOUT',
    ].includes(code)
  )
    return unusable('connection', code);
  return unusable(
    'unexpected',
    error instanceof Error ? error.name : undefined,
  );
}

function responseFailure(
  response: Response,
  signature: boolean,
): Unusable | null {
  if (response.status >= 300 && response.status <= 399)
    return unusable('redirect');
  if (response.status === 429) return unusable('rate-limited');
  if (signature && response.status === 404)
    return unusable('signature-missing');
  if (response.status !== 200 || !response.body)
    return unusable('http-status', String(response.status));
  return null;
}

function bodyFailure(
  error: unknown,
  query: PacmanRepositoryQuery,
  timeout: AbortSignal,
): Unusable {
  if (query.signal.aborted) return unusable('aborted');
  if (timeout.aborted) return unusable('timeout');
  if (error instanceof Error && error.message === 'body-too-large')
    return unusable('too-large');
  return unusable('body');
}

async function fetchPair(
  url: string,
  query: PacmanRepositoryQuery,
): Promise<{ db: Uint8Array; sig: Uint8Array } | Unusable> {
  const timeout = AbortSignal.timeout(15_000);
  const attempt = new AbortController();
  const signal = AbortSignal.any([query.signal, timeout, attempt.signal]);
  try {
    let responses: [Response, Response];
    try {
      responses = await Promise.all([
        (query.fetchImpl ?? fetch)(`${url}.db`, {
          redirect: 'manual',
          cache: 'no-store',
          signal,
        }),
        (query.fetchImpl ?? fetch)(`${url}.db.sig`, {
          redirect: 'manual',
          cache: 'no-store',
          signal,
        }),
      ]);
    } catch (error) {
      return failure(error, query, timeout);
    }
    const dbFailure = responseFailure(responses[0], false);
    const sigFailure = responseFailure(responses[1], true);
    if (dbFailure || sigFailure) {
      attempt.abort();
      for (const response of responses) {
        if (response.body) await response.body.cancel().catch(() => undefined);
      }
      return dbFailure ?? sigFailure ?? unusable('http-status');
    }
    try {
      const [db, sig] = await Promise.all([
        readBoundedBody(responses[0], 1024 * 1024, signal),
        readBoundedBody(responses[1], 16 * 1024, signal),
      ]);
      return { db, sig };
    } catch (error) {
      return bodyFailure(error, query, timeout);
    }
  } finally {
    attempt.abort();
  }
}

function isUnusable(
  value: { db: Uint8Array; sig: Uint8Array } | Unusable,
): value is Unusable {
  return 'kind' in value;
}

function parseDatabase(
  tar: Uint8Array,
  query: PacmanRepositoryQuery,
): PacmanRepositoryResult {
  const archive = readPacmanDbTar(tar);
  if (!archive) return unusable('database-malformed');
  let selected: { version: string; pkgver: string; pkgrel: string } | null =
    null;
  for (const [dir, text] of archive.descs) {
    const fields = parsePacmanDescStrict(text);
    if (!fields) return unusable('database-malformed');
    const filename = fields.get('%FILENAME%');
    const name = fields.get('%NAME%');
    const version = fields.get('%VERSION%');
    const arch = fields.get('%ARCH%');
    if (
      filename?.length !== 1 ||
      name?.length !== 1 ||
      version?.length !== 1 ||
      arch?.length !== 1 ||
      !filename[0] ||
      !name[0] ||
      !version[0] ||
      !arch[0] ||
      dir !== `${name[0]}-${version[0]}`
    )
      return unusable('database-malformed');
    const parts = /^([^:/-]+)-([1-9]\d*(?:\.\d+)?)$/.exec(version[0]);
    if (!parts) return unusable('database-malformed');
    if (name[0] !== query.packageName) continue;
    if (selected) return unusable('duplicate-entry');
    if (arch[0] !== 'x86_64') return unusable('database-malformed');
    selected = { version: version[0], pkgver: parts[1], pkgrel: parts[2] };
  }
  if (!selected) return { kind: 'no-entry' };
  if (channelOfPkgver(selected.pkgver) !== query.channel)
    return unusable('channel-mismatch');
  return { kind: 'entry', ...selected };
}

async function waitForRetry(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, 2000);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Read the documented HTTPS origin afresh on every invocation. Never write pacman state. */
export async function readPacmanRepository(
  query: PacmanRepositoryQuery,
): Promise<PacmanRepositoryResult> {
  try {
    let base: URL;
    try {
      base = new URL(query.baseUrl);
    } catch {
      return unusable('not-configured');
    }
    if (
      base.protocol !== 'https:' ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      return unusable('not-configured');
    const url = `${query.baseUrl.replace(/\/+$/, '')}/arch/${encodeURIComponent(query.brandId)}/${query.channel}/x86_64/${encodeURIComponent(query.repoName)}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (query.signal.aborted) return unusable('aborted');
      const pair = await fetchPair(url, query);
      if (isUnusable(pair)) return pair;
      const verified = await verifyPacmanSignature(
        pair.db,
        pair.sig,
        query.keyringFiles,
        query.now ? query.now() : new Date(),
      );
      if (query.signal.aborted) return unusable('aborted');
      if (verified.kind === 'unusable') {
        if (verified.reason === 'signature-invalid' && attempt === 0) {
          if (!(await waitForRetry(query.signal))) return unusable('aborted');
          continue;
        }
        return {
          kind: 'unusable',
          reason: verified.reason,
          detail: verified.detail,
        };
      }
      let tar: Uint8Array;
      try {
        if (pair.db[0] !== 0x1f || pair.db[1] !== 0x8b)
          return unusable('database-malformed');
        tar = await decompress(pair.db, { maxOutputLength: 4 * 1024 * 1024 });
      } catch {
        return unusable('database-malformed');
      }
      if (query.signal.aborted) return unusable('aborted');
      return parseDatabase(tar, query);
    }
    return unusable('signature-invalid');
  } catch (error) {
    if (query.signal.aborted) return unusable('aborted');
    return unusable(
      'unexpected',
      error instanceof Error ? error.name : undefined,
    );
  }
}
