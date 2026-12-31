import { createHash } from 'node:crypto';
import { TarReader, WriteEntry, create } from 'tar';
import {
  asWrittenThenSpaced,
  containsSecretMaterial,
} from '@canopy/protocol/capability-files';
import {
  CANOPY_ISSUED_TOKEN_SOURCE,
  looksLikeSecret,
} from '@canopy/protocol/secret-redaction';
import {
  type InferLegacyExecutionHarness,
  readSessionManifest,
  safeSessionPath,
  type SessionManifest,
} from '@canopy/core-runtime/node/chat/session-transfer';
import { CanopyOperationError } from '@canopy/core-runtime';

const MAX_ARCHIVE = 32 * 1024 * 1024;
export const MAX_EXPANDED = 512 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const MANIFEST = 'canopy-session.json';

export function transferRefusal(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.transfer.failed',
    message,
    retry: { kind: 'never' },
  });
}
const TOO_LARGE = 'The session exceeds the archive limits.';
export function exceedsArchive(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.message === TOO_LARGE
  );
}
export function archiveHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export interface SessionBundle {
  readonly manifest: SessionManifest;
  readonly files: Map<string, Buffer>;
}

export const SESSION_SECRET_SHAPES: readonly {
  readonly shape: string;
  readonly pattern: RegExp;
}[] = [
  {
    shape: 'private_key',
    pattern: /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    shape: 'private_key',
    pattern: /---- BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY ----/,
  },
  { shape: 'private_key', pattern: /PuTTY-User-Key-File-[0-9]+:/ },
  {
    shape: 'jwt',
    pattern:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  },
  { shape: 'github_token', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { shape: 'github_token', pattern: /\bgh[opusr]_[A-Za-z0-9]{20,}/ },
  { shape: 'slack_token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { shape: 'npm_token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { shape: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { shape: 'provider_api_key', pattern: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { shape: 'stripe_key', pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { shape: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { shape: 'canopy_token', pattern: new RegExp(CANOPY_ISSUED_TOKEN_SOURCE) },
  {
    shape: 'basic_auth',
    pattern:
      /\b(?:Proxy-)?Authorization\s*:\s*Basic\s+[A-Za-z0-9+/]{12,}={0,2}/i,
  },
  {
    shape: 'auth_header',
    pattern:
      /\bProxy-Authorization\s*:\s*[A-Za-z]+\s+[A-Za-z0-9._~+/-]{12,}=*/i,
  },
  {
    shape: 'auth_header',
    pattern: /\b(?:Set-)?Cookie\s*:\s*[^\s=;:]+=[^\s;"']{12,}/i,
  },
  {
    shape: 'auth_header',
    pattern:
      /\b(?:X-Api-Key|X-Auth-Token|X-Amz-Security-Token)\s*:\s*["']?[A-Za-z0-9._~+/=-]{16,}/i,
  },
  {
    shape: 'bearer_token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/,
  },
];

export function sessionSecretShape(text: string): string | null {
  if (text.length === 0) return null;
  return asWrittenThenSpaced({}, (read) => {
    const value = read(text);
    return (
      SESSION_SECRET_SHAPES.find(({ pattern }) => pattern.test(value))?.shape ??
      null
    );
  });
}

function refuseSecretShape(text: string): void {
  if (sessionSecretShape(text) !== null)
    throw transferRefusal(
      'Remove credentials from the session before exporting it.',
    );
}

export function checkPortableBytes(bytes: Buffer): void {
  refuseSecretShape(bytes.toString('utf8'));
}

const LONG_RUN = /(?<![\w-])[\w-]{512}[\w-]+/g;
const RUN_HEAD = 64;
const CHANCE_PREFIX =
  /(?<=-)(?:s(?=k-(?!(?:ant|proj|svcacct|admin|None|or-v1)-))|g(?=h[opusr]_))|(?<=[-_])c(?=(?:sk|wc)_)/g;
const MAX_CHANCE_PREFIXES = 256;

function withoutChancePrefixes(text: string): string {
  let left = MAX_CHANCE_PREFIXES;
  const copy = text.replace(LONG_RUN, (run) => {
    const deep = run.slice(RUN_HEAD);
    const prefixes = deep.matchAll(CHANCE_PREFIX);
    while (left >= 0 && !prefixes.next().done) left -= 1;
    return left < 0
      ? run
      : run.slice(0, RUN_HEAD) + deep.replace(CHANCE_PREFIX, 'z');
  });
  return left < 0 ? text : copy;
}

function checkPortableHistoryBytes(bytes: Buffer): void {
  refuseSecretShape(withoutChancePrefixes(bytes.toString('utf8')));
}

export function checkProviderArtifactBytes(bytes: Buffer): void {
  const text = bytes.toString('utf8');
  const tokens = withoutChancePrefixes(text);
  if (
    /(?:^|[^\w-])(?:[\w-]*[_-])?(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)\s*=\s*\S+/i.test(
      text,
    ) ||
    containsSecretMaterial(tokens) ||
    looksLikeSecret(tokens) ||
    sessionSecretShape(tokens) !== null
  )
    throw transferRefusal(
      'Remove credentials from the session before exporting it.',
    );
}

const SCAN_BYTES = 8 * 1024 * 1024;
const RECORD_BREAK = Buffer.from('}\n{');

export async function checkInParts(
  bytes: Buffer,
  check: (part: Buffer) => void,
): Promise<void> {
  let start = 0;
  for (;;) {
    const cut =
      bytes.length - start > SCAN_BYTES
        ? bytes.indexOf(RECORD_BREAK, start + SCAN_BYTES)
        : -1;
    if (cut < 0) return check(bytes.subarray(start));
    check(bytes.subarray(start, cut + 2));
    start = cut + 2;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function unavailableHarness(): never {
  throw transferRefusal('The chat service is unavailable.');
}

export async function packTransfer(
  { manifest, files }: SessionBundle,
  inferHarness: InferLegacyExecutionHarness = unavailableHarness,
): Promise<Buffer> {
  files.set(MANIFEST, Buffer.from(JSON.stringify(manifest)));
  const { claudeSession, codexThread } = readSessionManifest(
    files.get(MANIFEST)?.toString() ?? '',
    files,
    inferHarness,
  );
  const history = new Set([claudeSession?.file, ...(codexThread?.files ?? [])]);
  const entries: WriteEntry[] = [];
  let total = 1024;
  for (const [path, bytes] of files) {
    total += 512 + Math.ceil(bytes.length / 512) * 512;
    if (
      !safeSessionPath(path) ||
      total > MAX_EXPANDED ||
      entries.length >= MAX_ENTRIES
    )
      throw transferRefusal(TOO_LARGE);
    await checkInParts(
      bytes,
      history.has(path) ? checkPortableHistoryBytes : checkPortableBytes,
    );
    entries.push(new WriteEntry({ path, mode: 0o600 }, bytes));
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const part of create({ portable: true, gzip: true }, entries)) {
    size += part.byteLength;
    if (size > MAX_ARCHIVE) throw transferRefusal(TOO_LARGE);
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

export async function openTransfer(
  bytes: Buffer,
  inferHarness: InferLegacyExecutionHarness = unavailableHarness,
): Promise<SessionBundle> {
  const invalid = (): CanopyOperationError =>
    transferRefusal('The session archive is invalid or too large.');
  if (bytes.length > MAX_ARCHIVE || bytes[0] !== 31 || bytes[1] !== 139)
    throw invalid();
  const reader = new TarReader(bytes, {
    strict: true,
    maxDecompressionRatio: 4096,
  });
  const files = new Map<string, Buffer>();
  const names = new Set<string>();
  let bodyBlocks = 0;
  try {
    for (;;) {
      const entry = reader.poll();
      const offset = reader.parser.offset;
      if (
        offset > MAX_EXPANDED ||
        offset / 512 - bodyBlocks - (entry ? 0 : 1) > MAX_ENTRIES
      )
        throw invalid();
      if (entry === null) break;
      if (entry === undefined) {
        await reader.fill();
        continue;
      }
      const directory = entry.type === 'Directory';
      const path = directory ? entry.path.replace(/\/$/, '') : entry.path;
      if (
        (entry.type !== 'File' && !directory) ||
        entry.linkpath ||
        !safeSessionPath(path) ||
        names.has(path.toLowerCase()) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        offset + entry.size > MAX_EXPANDED ||
        (directory && entry.size !== 0) ||
        names.size >= MAX_ENTRIES
      )
        throw invalid();
      names.add(path.toLowerCase());
      if (directory) continue;
      bodyBlocks += Math.ceil(entry.size / 512);
      const body = Buffer.alloc(entry.size);
      let filled = 0;
      for await (const part of entry.body) {
        if (filled + part.length > body.length) throw invalid();
        body.set(part, filled);
        filled += part.length;
      }
      if (filled !== body.length) throw invalid();
      files.set(path, body);
    }
    const raw = files.get(MANIFEST);
    if (!raw) throw invalid();
    return {
      manifest: readSessionManifest(raw.toString('utf8'), files, inferHarness),
      files,
    };
  } catch {
    throw invalid();
  } finally {
    await reader.return();
  }
}
